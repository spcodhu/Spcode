import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { GitWorkspaceManager } from "@spcode/control-plane/git-workspace";
import { verifyAndCommitWorkspace } from "@spcode/control-plane/worker-execution";
import { createDefaultWorkerRunner, type WorkerHandle } from "@spcode/control-plane/worker-runtime";
import type { ManagedWorkItem } from "@spcode/control-plane/worker-store";
import { getLogger, type LogEntry } from "@spcode/shared/logger";
import { readJsonFile, writeJsonFileAtomic } from "@spcode/shared/node";
import type { WorkerWorkReport } from "@spcode/shared/superagent";
import type { WorkerAssignment, WorkerNodeCapabilities, WorkerNodeServerMessage } from "@spcode/shared/worker-node";
import { WORKER_NODE_PROTOCOL_VERSION } from "@spcode/shared/worker-node";
import WebSocket from "ws";

const logger = getLogger("worker-node");

export interface WorkerNodeOptions {
  controlUrl: string;
  name: string;
  dataDir: string;
  pairToken?: string;
  nodeId?: string;
  nodeToken?: string;
  capacity?: number;
  repoSource?: (repo: string) => string;
  pollMs?: number;
  /** 执行子进程的 SPCODE_HOME（模型供应商凭据所在）；缺省由入口传入本机 ~/.spcode */
  homeDir?: string;
}

interface Credentials {
  nodeId: string;
  nodeToken: string;
  controlUrl: string;
}

function validateCredentials(value: unknown): Credentials | null {
  if (!value || typeof value !== "object") return null;
  const input = value as Partial<Credentials>;
  return typeof input.nodeId === "string" && typeof input.nodeToken === "string" && typeof input.controlUrl === "string"
    ? { nodeId: input.nodeId, nodeToken: input.nodeToken, controlUrl: input.controlUrl }
    : null;
}

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** 回传控制面的日志条（不含本端 seq/source，由服务端重新编号与标记） */
interface ForwardedLog {
  ts: number;
  level: LogEntry["level"];
  component: string;
  message: string;
}

export class WorkerNodeApp {
  private readonly git: GitWorkspaceManager;
  private readonly runner;
  private socket: WebSocket | null = null;
  private readonly handles = new Map<string, WorkerHandle>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private pullTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  private restarting = false;
  private credentials: Credentials | null = null;
  private capacity: number;
  private repos: string[] = [];
  private draining = false;
  private logQueue: ForwardedLog[] = [];
  private logFlushTimer: NodeJS.Timeout | null = null;
  private droppedLogs = 0;

  constructor(private readonly options: WorkerNodeOptions) {
    this.capacity = options.capacity ?? 1;
    this.git = new GitWorkspaceManager(options.dataDir, options.repoSource ?? ((repo) => repo));
    this.runner = createDefaultWorkerRunner(
      options.dataDir,
      options.homeDir ?? options.dataDir,
      (attemptId, stream, line) =>
        logger.info(`[attempt:${attemptId.slice(0, 13)}] ${stream === "stderr" ? "!" : ""}${line}`),
    );
  }

  /**
   * 日志转发器：挂在本地 LogSink.onEntry 上，把本机日志批量回传控制面。
   * 队列封顶 500 条（约两次 flush），超出丢弃并计数， reconnect 后补一条丢弃说明。
   */
  createLogForwarder(): (entry: LogEntry) => void {
    return (entry) => {
      if (this.logQueue.length >= 500) {
        this.droppedLogs++;
        return;
      }
      this.logQueue.push({ ts: entry.ts, level: entry.level, component: entry.component, message: entry.message });
      if (!this.logFlushTimer) {
        this.logFlushTimer = setTimeout(() => {
          this.logFlushTimer = null;
          this.flushLogs();
        }, 1000);
      }
    };
  }

  private flushLogs(): void {
    if (this.droppedLogs > 0) {
      this.logQueue.push({
        ts: Date.now(),
        level: "warn",
        component: "worker-node",
        message: `日志回传溢出，已丢弃 ${this.droppedLogs} 条`,
      });
      this.droppedLogs = 0;
    }
    if (this.logQueue.length === 0) return;
    if (this.socket?.readyState !== WebSocket.OPEN) {
      // 断线期间保留最近 100 条，重连后补发；更早的直接丢弃，避免重连风暴
      this.logQueue = this.logQueue.slice(-100);
      return;
    }
    const entries = this.logQueue;
    this.logQueue = [];
    this.send({ type: "worker.log", entries });
  }

  async start(): Promise<void> {
    this.stopping = false;
    await this.ensurePaired();
    try {
      await this.connect();
    } catch (error) {
      if (
        !this.options.pairToken ||
        !(error instanceof Error) ||
        !/Unexpected server response:\s*401/.test(error.message)
      ) {
        throw error;
      }
      // 旧 node.json 或已撤销凭据可能抢先于新配对码使用；只允许本次显式配对码修复一次。
      this.stopping = true;
      this.socket?.close(1000, "worker credential repair");
      this.socket = null;
      logger.warn("服务端拒绝了本地凭据，使用本次一次性配对码重新配对");
      await this.ensurePaired(true);
      this.stopping = false;
      await this.connect();
    }
    this.heartbeatTimer = setInterval(() => this.heartbeat(), 5000);
    this.pullTimer = setInterval(() => this.pull(), this.options.pollMs ?? 250);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const timer of [this.heartbeatTimer, this.pullTimer, this.reconnectTimer]) if (timer) clearInterval(timer);
    this.heartbeatTimer = null;
    this.pullTimer = null;
    this.reconnectTimer = null;
    for (const handle of this.handles.values()) await handle.stop().catch(() => {});
    this.handles.clear();
    this.flushLogs();
    this.socket?.close(1000, "worker stopping");
    this.socket = null;
  }

  /** 重启节点运行态，不依赖本机 systemd；现有 Attempt 由控制面进入恢复流程。 */
  async restart(): Promise<void> {
    if (this.restarting) return;
    this.restarting = true;
    try {
      await this.stop();
      await this.start();
    } finally {
      this.restarting = false;
    }
  }

  /** 故障注入专用：只断网络，保留本地 Worker 进程以模拟失联。 */
  disconnect(): void {
    this.stopping = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.pullTimer) clearInterval(this.pullTimer);
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.pullTimer = null;
    this.socket?.close(4000, "simulated network loss");
    this.socket = null;
  }

  private async ensurePaired(force = false): Promise<void> {
    if (!force && this.options.nodeId && this.options.nodeToken) {
      this.credentials = {
        nodeId: this.options.nodeId,
        nodeToken: this.options.nodeToken,
        controlUrl: this.options.controlUrl,
      };
      return;
    }
    const saved = readJsonFile(join(this.options.dataDir, "node.json"), validateCredentials);
    if (saved && !force) {
      this.credentials = saved;
      logger.info(`使用已保存凭据 nodeId=${saved.nodeId}`);
      return;
    }
    if (!this.options.pairToken) throw new Error("首次启动需要 SPCODE_WORKER_PAIR_TOKEN");
    logger.info(`使用一次性配对码向 ${this.options.controlUrl} 配对…`);
    const response = await fetch(new URL("/api/v1/worker-nodes/pair", this.options.controlUrl), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.options.pairToken}`,
        "X-Spcode-Control-Client": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: this.options.name,
        protocolVersion: WORKER_NODE_PROTOCOL_VERSION,
        capabilities: this.capabilities(),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Worker 配对失败：${response.status} ${await response.text()}`);
    const paired = (await response.json()) as Credentials;
    this.credentials = { ...paired, controlUrl: this.options.controlUrl };
    writeJsonFileAtomic(join(this.options.dataDir, "node.json"), this.credentials, { mode: 0o600 });
    logger.info(`配对成功 nodeId=${paired.nodeId}，凭据已保存（后续启动无需再提供配对码）`);
  }

  private async connect(): Promise<void> {
    if (!this.credentials) throw new Error("Worker 尚未配对");
    const base = new URL(this.credentials.controlUrl);
    const protocol = base.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${protocol}//${base.host}/api/v1/worker-node`, {
      headers: {
        Authorization: `Bearer ${this.credentials.nodeId}:${this.credentials.nodeToken}`,
        "X-Spcode-Worker-Protocol": String(WORKER_NODE_PROTOCOL_VERSION),
      },
      maxPayload: 2 * 1024 * 1024,
    });
    this.socket = socket;
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Worker WSS 连接超时")), 15_000);
      socket.on("message", (data) => {
        const message = JSON.parse(data.toString()) as WorkerNodeServerMessage;
        if (message.type === "worker.hello") {
          clearTimeout(timeout);
          logger.info(`控制面握手成功 nodeId=${message.nodeId}`);
          this.send({ type: "worker.capabilities", capabilities: this.capabilities() });
          this.flushLogs();
          this.pull();
          resolve();
        }
        if (message.type === "worker.config") {
          this.capacity = message.config.capacity;
          this.repos = message.config.repos;
          this.draining = message.config.drain;
          logger.info(
            `运行配置 v${message.config.version}：capacity=${this.capacity} drain=${this.draining} repos=${this.repos.length ? this.repos.join(",") : "（全部仓库）"}`,
          );
          this.send({ type: "worker.configAck", version: message.config.version });
        }
        if (message.type === "worker.restart") {
          logger.warn("收到控制面重启请求");
          void this.restart().catch((error) => logger.error("重启失败", error));
        }
        if (message.type === "worker.assignment") void this.execute(message.assignment);
        if (message.type === "worker.cancel") {
          const handle = this.handles.get(message.attemptId);
          logger.warn(`收到取消指令 attempt=${message.attemptId}`);
          if (handle)
            void handle.stop().finally(() => this.fail(message.attemptId, message.fence, "控制面取消", false));
        }
        if (message.type === "worker.error") logger.error(`控制面回执错误 ${message.code}: ${message.message}`);
      });
      socket.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      socket.on("close", (code) => {
        if (this.socket === socket) this.socket = null;
        if (!this.stopping && code !== 4003) {
          logger.warn(`连接断开 code=${code}，1.5s 后重连`);
          this.reconnectTimer = setTimeout(
            () =>
              void this.connect().catch((error) =>
                logger.warn("重连失败", error instanceof Error ? error.message : error),
              ),
            1500,
          );
        }
      });
    });
  }

  private async execute(assignment: WorkerAssignment): Promise<void> {
    const { attempt, workItem, plan } = assignment;
    if (this.stopping || this.handles.has(attempt.id)) return;
    const attemptLog = getLogger(`attempt:${attempt.id.slice(0, 13)}`);
    attemptLog.info(
      `领取任务 workItem=${workItem.id} role=${assignment.role} repo=${workItem.repo} fence=${attempt.fence} 标题=${workItem.title.slice(0, 80)}`,
    );
    const startedAt = Date.now();
    let handle: WorkerHandle | null = null;
    let seq = 0;
    try {
      const workspace = await this.git.prepare(workItem.id, workItem.repo, assignment.baseSha ?? undefined);
      attemptLog.info(`工作区就绪 branch=${workspace.branch} baseSha=${workspace.baseSha.slice(0, 12)}`);
      if (assignment.recoveryBundle) {
        const recovered = await this.git.reconcile(workspace);
        if (recovered.status === "committed" && recovered.commitSha) {
          const report = assignment.recoveryBundle.payload.report ?? {
            status: "ready" as const,
            summary: "RecoveryBundle 对账发现既有本地 commit",
            tests: [],
          };
          await this.complete(attempt, report, recovered.commitSha, await this.git.diff(workspace), undefined, true);
          return;
        }
        if (recovered.status === "unknown") {
          await this.fail(attempt.id, attempt.fence, "RecoveryBundle 需要人工对账，未盲目重跑", false);
          return;
        }
      }
      this.send({
        type: "worker.assignmentAck",
        attemptId: attempt.id,
        fence: attempt.fence,
        workspace: {
          worktreePath: workspace.worktreePath,
          branch: workspace.branch,
          baseSha: workspace.baseSha,
          mirrorPath: workspace.mirrorPath,
          sourcePath: workspace.sourcePath,
        },
        pid: process.pid,
      });
      handle = await this.runner.start(
        {
          attempt,
          item: {
            ...workItem,
            workerSessionFile: workItem.workerSessionFile ?? null,
            worktreePath: workItem.worktreePath ?? null,
            branch: workItem.branch ?? null,
            baseSha: workItem.baseSha ?? null,
            commitSha: workItem.commitSha ?? null,
            diff: workItem.diff ?? null,
            report: workItem.report ?? null,
            lastError: workItem.lastError ?? null,
          } satisfies ManagedWorkItem,
          workspace,
          plan,
          model: assignment.model,
        },
        (eventSeq, eventType, payload) => {
          seq = Math.max(seq, eventSeq);
          this.send({ type: "worker.event", attemptId: attempt.id, fence: attempt.fence, seq, eventType, payload });
        },
      );
      this.handles.set(attempt.id, handle);
      attemptLog.info(`执行子进程已启动 pid=${handle.pid}`);
      const outcome = await handle.done;
      const logArtifactId = await this.uploadIfPresent(attempt.id, attempt.fence, outcome.logPath);
      if (assignment.role === "plan") {
        if (!outcome.planContent)
          throw new Error(`计划 Worker 未生成 PlanRevision${outcome.lastError ? `：${outcome.lastError}` : ""}`);
        this.send({
          type: "worker.complete",
          attemptId: attempt.id,
          fence: attempt.fence,
          report: { status: "ready", summary: "计划已生成", tests: [] },
          planContent: outcome.planContent,
          logArtifactId,
        });
        attemptLog.info(`计划已生成并回执（${Math.round((Date.now() - startedAt) / 1000)}s）`);
        return;
      }
      if (assignment.role === "respond") {
        if (!outcome.report)
          throw new Error(`只读 Worker 未返回结构化报告${outcome.lastError ? `：${outcome.lastError}` : ""}`);
        this.send({
          type: "worker.complete",
          attemptId: attempt.id,
          fence: attempt.fence,
          report: outcome.report,
          logArtifactId,
        });
        attemptLog.info(
          `只读任务已回执 status=${outcome.report.status}（${Math.round((Date.now() - startedAt) / 1000)}s）`,
        );
        return;
      }
      if (!outcome.report || !plan) throw new Error("执行 Worker 未返回结构化报告");
      if (outcome.report.status !== "ready") {
        this.send({
          type: "worker.complete",
          attemptId: attempt.id,
          fence: attempt.fence,
          report: outcome.report,
          logArtifactId,
        });
        return;
      }
      const committed = await verifyAndCommitWorkspace(this.git, workspace, plan, outcome.report);
      const diffArtifactId = await this.upload(
        attempt.id,
        attempt.fence,
        `${committed.diff.stat}\n\n${committed.diff.patch}\n`,
      );
      await this.complete(
        attempt,
        committed.report,
        committed.sha,
        committed.diff,
        diffArtifactId,
        false,
        logArtifactId,
      );
      attemptLog.info(
        `执行完成 commit=${committed.sha.slice(0, 12)}（${Math.round((Date.now() - startedAt) / 1000)}s）`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      attemptLog.error(`任务失败：${message}`);
      await this.fail(attempt.id, attempt.fence, message, false);
    } finally {
      if (handle) await handle.stop().catch(() => {});
      this.handles.delete(attempt.id);
      this.flushLogs();
    }
  }

  private async complete(
    attempt: { id: string; fence: number },
    report: WorkerWorkReport,
    commitSha: string,
    diff: unknown,
    diffArtifactId?: string,
    recovered = false,
    logArtifactId?: string,
  ): Promise<void> {
    this.send({
      type: "worker.complete",
      attemptId: attempt.id,
      fence: attempt.fence,
      report,
      commitSha,
      diff,
      diffArtifactId,
      logArtifactId,
      recovered,
    });
  }

  private async fail(attemptId: string, fence: number, error: string, retry: boolean): Promise<void> {
    this.send({ type: "worker.fail", attemptId, fence, error, retry });
  }

  private async uploadIfPresent(attemptId: string, fence: number, file?: string): Promise<string | undefined> {
    if (!file || !existsSync(file)) return undefined;
    return this.upload(attemptId, fence, readFileSync(file));
  }

  private async upload(attemptId: string, fence: number, content: string | Buffer): Promise<string> {
    if (!this.credentials) throw new Error("Worker 尚未配对");
    const body = Buffer.isBuffer(content) ? content : Buffer.from(content);
    if (body.byteLength === 0) return "";
    const response = await fetch(new URL("/api/v1/worker-node/artifacts", this.credentials.controlUrl), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.credentials.nodeId}:${this.credentials.nodeToken}`,
        "X-Spcode-Attempt-Id": attemptId,
        "X-Spcode-Fence": String(fence),
        "X-Spcode-Sha256": sha256(body),
        "X-Spcode-Control-Client": "1",
        "Content-Type": "application/octet-stream",
      },
      body: new Uint8Array(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`Artifact 上传失败：${response.status}`);
    const result = (await response.json()) as { id: string };
    logger.info(`Artifact 已上传 id=${result.id} attempt=${attemptId.slice(0, 13)} size=${body.byteLength}B`);
    return result.id;
  }

  private capabilities(): WorkerNodeCapabilities {
    return {
      platform: process.platform,
      hostname: hostname(),
      capacity: this.capacity,
      repos: this.repos,
      models: [],
    };
  }

  private heartbeat(): void {
    this.send({
      type: "worker.heartbeat",
      activeAttempts: this.handles.size,
      freeCapacity: Math.max(0, this.capacity - this.handles.size),
    });
  }

  private pull(): void {
    this.send({ type: "worker.pull", maxItems: this.draining ? 0 : this.capacity });
  }

  private send(message: unknown): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }
}
