import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { getDefaultLogSink, getLogger } from "@spcode/shared/logger";
import type {
  RecoveryBundle,
  WorkerAssignment,
  WorkerNodeCapabilities,
  WorkerNodeClientMessage,
  WorkerNodeRuntimeConfig,
} from "@spcode/shared/worker-node";
import { WORKER_NODE_PROTOCOL_VERSION } from "@spcode/shared/worker-node";
import type { SuperAgentEngine } from "@spcode/superagent";
import { WebSocket, WebSocketServer } from "ws";
import type { ArtifactRecord } from "./artifact-store.js";
import { tokensEqual } from "./auth.js";
import type { GitWorkspace } from "./git-workspace.js";
import type { RouterStore } from "./router-store.js";
import type { SqliteSuperAgentStore } from "./store-sqlite.js";
import type { WorkerStore } from "./worker-store.js";

function planList(content: string, headings: string[]): string[] {
  const lines = content.split(/\r?\n/);
  const start = lines.findIndex((line) =>
    headings.some((heading) => new RegExp(`^##\\s+${heading}\\s*$`, "i").test(line.trim())),
  );
  if (start < 0) return [];
  const result: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s+/.test(line)) break;
    const value = line
      .replace(/^(?:[-*+] |\d+\.\s+)/, "")
      .replace(/^`|`$/g, "")
      .trim();
    if (value && !/^```/.test(value)) result.push(value);
  }
  return result;
}

function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

const logger = getLogger("worker-nodes");

/** worker.log 回传限速：每节点每秒最多 100 条，超出丢弃并定期汇总一条警告 */
const NODE_LOG_RATE_PER_SECOND = 100;

export class WorkerNodeService {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  private readonly connections = new Map<string, WebSocket>();
  private timer: NodeJS.Timeout | null = null;
  private engine?: SuperAgentEngine;
  private kickTimer: NodeJS.Timeout | null = null;
  private kicking = false;
  private readonly nodeLogBudget = new Map<string, { windowStart: number; count: number; dropped: number }>();

  constructor(
    private readonly store: SqliteSuperAgentStore,
    private readonly workers: WorkerStore,
    private readonly router: RouterStore,
    private readonly enabled: () => boolean = () => true,
    private readonly model: () => import("@spcode/shared").ModelRef | undefined = () => undefined,
  ) {}

  start(): void {
    this.recoverStale();
    this.timer = setInterval(() => this.recoverStale(), 5000);
  }

  attachEngine(engine: SuperAgentEngine): void {
    this.engine = engine;
  }

  /**
   * 新事实落库后主动唤醒节点；startAttempt 的再入事件由 kicking 去重。
   * 延迟 300ms 有两个目的：合并同一批事实的多次触发；
   * 失联恢复场景下等 WS close 事件先清理半开连接，避免 assignment 发进黑洞（对端永不 ack）。
   */
  kick(): void {
    if (this.kickTimer) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      if (this.kicking || this.connections.size === 0) return;
      this.kicking = true;
      void this.dispatchAll()
        .catch((error) => console.warn("[worker] 主动派工失败", error))
        .finally(() => {
          this.kicking = false;
        });
    }, 300);
  }

  async dispatchAll(): Promise<number> {
    let dispatched = 0;
    for (const [nodeId, socket] of this.connections) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      dispatched += await this.dispatch(nodeId, this.configuration(nodeId).capacity);
    }
    return dispatched;
  }

  diagnostics(repo: string, builtInAvailable: boolean): import("@spcode/shared/superagent").WorkItemDispatchSnapshot {
    const result = {
      onlineNodes: 0,
      matchingNodes: 0,
      idleCapacity: 0,
      matchingIdleCapacity: 0,
      drainingNodes: 0,
      repoFilteredNodes: 0,
      builtInAvailable,
    };
    for (const [nodeId, socket] of this.connections) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      result.onlineNodes++;
      const configuration = this.configuration(nodeId);
      const active = this.router
        .leases()
        .filter((lease) => lease.nodeId === nodeId && lease.status === "ACTIVE").length;
      const idle = Math.max(0, configuration.capacity - active);
      result.idleCapacity += idle;
      if (configuration.drain) {
        result.drainingNodes++;
        continue;
      }
      if (configuration.repos.length > 0 && !configuration.repos.includes(repo)) {
        result.repoFilteredNodes++;
        continue;
      }
      result.matchingNodes++;
      result.matchingIdleCapacity += idle;
    }
    return result;
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.kickTimer) clearTimeout(this.kickTimer);
    this.kickTimer = null;
    for (const socket of this.connections.values()) socket.terminate();
    this.connections.clear();
    this.wss.close();
  }

  pair(
    name: string,
    protocolVersion: number,
    capabilities: WorkerNodeCapabilities,
    owner = "",
  ): { nodeId: string; nodeToken: string } {
    if (protocolVersion !== WORKER_NODE_PROTOCOL_VERSION) throw new Error("不兼容 Worker 协议版本");
    if (!name.trim() || name.length > 100) throw new Error("节点名称无效");
    if (owner.trim().length > 100) throw new Error("Owner 长度无效");
    const nodeId = `wn_${randomUUID()}`;
    const nodeToken = randomBytes(32).toString("base64url");
    const now = Date.now();
    this.store.db
      .prepare(
        "INSERT INTO worker_nodes(id, name, owner, token_hash, protocol_version, capabilities_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)",
      )
      .run(nodeId, name, owner.trim(), hash(nodeToken), protocolVersion, JSON.stringify(capabilities), now, now);
    this.ensureConfiguration(nodeId, capabilities);
    return { nodeId, nodeToken };
  }

  createPairing(
    input: { name: string; owner?: string; capacity: number; repos: string[] },
    ttlMs = 10 * 60_000,
  ): { pairToken: string; expiresAt: number; name: string; owner: string; capacity: number; repos: string[] } {
    const name = input.name.trim();
    const owner = input.owner?.trim() ?? "";
    if (!name || name.length > 100) throw new Error("节点名称无效");
    if (owner.length > 100) throw new Error("Owner 长度无效");
    const capacity =
      Number.isSafeInteger(input.capacity) && input.capacity >= 1 && input.capacity <= 4 ? input.capacity : 1;
    const repos = [...new Set(input.repos.map((repo) => repo.trim()).filter(Boolean))].slice(0, 50);
    const id = `wp_${randomUUID()}`;
    const secret = randomBytes(32).toString("base64url");
    const pairToken = `${id}.${secret}`;
    const expiresAt = Date.now() + ttlMs;
    this.writeMetadata(`worker.pairing:${id}`, {
      tokenHash: hash(secret),
      name,
      owner,
      capacity,
      repos,
      expiresAt,
    });
    return { pairToken, expiresAt, name, owner, capacity, repos };
  }

  pairWithToken(
    pairToken: string,
    protocolVersion: number,
    capabilities: WorkerNodeCapabilities,
  ): { nodeId: string; nodeToken: string } {
    if (protocolVersion !== WORKER_NODE_PROTOCOL_VERSION) throw new Error("不兼容 Worker 协议版本");
    const separator = pairToken.lastIndexOf(".");
    const id = pairToken.slice(0, separator);
    const secret = pairToken.slice(separator + 1);
    if (!/^wp_[a-f0-9-]+$/.test(id) || !secret) throw new Error("一次性配对码无效或已过期");
    const key = `worker.pairing:${id}`;
    const current = this.readMetadata<{
      tokenHash: string;
      name: string;
      owner?: string;
      capacity: number;
      repos: string[];
      expiresAt: number;
    }>(key);
    if (!current || current.expiresAt <= Date.now() || !tokensEqual(hash(secret), current.tokenHash)) {
      throw new Error("一次性配对码无效或已过期");
    }
    const raw = this.store.db.prepare("SELECT value FROM metadata WHERE key = ?").get(key) as { value: string };
    const consumed = this.store.db.prepare("DELETE FROM metadata WHERE key = ? AND value = ?").run(key, raw.value);
    if (consumed.changes !== 1) throw new Error("一次性配对码已被使用");
    const paired = this.pair(
      current.name,
      protocolVersion,
      {
        ...capabilities,
        capacity: Math.min(capabilities.capacity, current.capacity),
        repos: current.repos,
      },
      current.owner,
    );
    return paired;
  }

  updateNode(
    nodeId: string,
    patch: { name?: string; owner?: string; capacity?: number; repos?: string[]; drain?: boolean },
  ): WorkerNodeRuntimeConfig & { appliedVersion: number } {
    const node = this.store.db.prepare("SELECT revoked_at, deleted_at FROM worker_nodes WHERE id = ?").get(nodeId) as
      | { revoked_at: number | null; deleted_at: number | null }
      | undefined;
    if (!node || node.deleted_at !== null) throw new Error("Worker 节点不存在或已删除");
    const operational = patch.capacity !== undefined || patch.repos !== undefined || patch.drain !== undefined;
    if (node.revoked_at !== null && operational) throw new Error("已吊销 Worker 只能编辑名称和 Owner");
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (!name || name.length > 100) throw new Error("节点名称无效");
      this.store.db
        .prepare("UPDATE worker_nodes SET name = ?, updated_at = ? WHERE id = ?")
        .run(name, Date.now(), nodeId);
    }
    if (patch.owner !== undefined) {
      const owner = patch.owner.trim();
      if (owner.length > 100) throw new Error("Owner 长度无效");
      this.store.db
        .prepare("UPDATE worker_nodes SET owner = ?, updated_at = ? WHERE id = ?")
        .run(owner, Date.now(), nodeId);
    }
    const current = this.configuration(nodeId);
    if (!operational) return current;
    const next = {
      version: current.version + 1,
      capacity:
        patch.capacity !== undefined &&
        Number.isSafeInteger(patch.capacity) &&
        patch.capacity >= 1 &&
        patch.capacity <= 4
          ? patch.capacity
          : current.capacity,
      repos: patch.repos
        ? [...new Set(patch.repos.map((repo) => repo.trim()).filter(Boolean))].slice(0, 50)
        : current.repos,
      drain: patch.drain ?? current.drain,
      appliedVersion: current.appliedVersion,
    };
    this.writeMetadata(`worker.config:${nodeId}`, next);
    this.sendConfiguration(nodeId);
    return next;
  }

  configuration(nodeId: string): WorkerNodeRuntimeConfig & { appliedVersion: number } {
    const saved = this.readMetadata<WorkerNodeRuntimeConfig & { appliedVersion: number }>(`worker.config:${nodeId}`);
    if (saved) return saved;
    const row = this.store.db.prepare("SELECT capabilities_json FROM worker_nodes WHERE id = ?").get(nodeId) as
      | { capabilities_json: string }
      | undefined;
    const capabilities = row ? (JSON.parse(row.capabilities_json) as WorkerNodeCapabilities) : null;
    return {
      version: 0,
      capacity: capabilities?.capacity ?? 1,
      repos: capabilities?.repos ?? [],
      drain: false,
      appliedVersion: 0,
    };
  }

  restart(nodeId: string): boolean {
    const connection = this.connections.get(nodeId);
    if (!connection || connection.readyState !== WebSocket.OPEN) return false;
    connection.send(JSON.stringify({ type: "worker.restart" }));
    return true;
  }

  revoke(nodeId: string): void {
    this.router.revokeNode(nodeId);
    this.connections.get(nodeId)?.close(4003, "node revoked");
    this.connections.delete(nodeId);
  }

  delete(nodeId: string): void {
    const node = this.store.db.prepare("SELECT revoked_at, deleted_at FROM worker_nodes WHERE id = ?").get(nodeId) as
      | { revoked_at: number | null; deleted_at: number | null }
      | undefined;
    if (!node || node.deleted_at !== null || node.revoked_at === null) {
      throw new Error("只有已吊销且尚未删除的 Worker 可以删除");
    }
    this.connections.get(nodeId)?.terminate();
    this.connections.delete(nodeId);
    this.store.db
      .prepare("UPDATE worker_nodes SET status = 'DELETED', deleted_at = ?, updated_at = ? WHERE id = ?")
      .run(Date.now(), Date.now(), nodeId);
  }

  onlineCount(): number {
    return [...this.connections.values()].filter((socket) => socket.readyState === WebSocket.OPEN).length;
  }

  totalCount(): number {
    const row = this.store.db
      .prepare("SELECT COUNT(*) AS count FROM worker_nodes WHERE revoked_at IS NULL AND deleted_at IS NULL")
      .get() as { count: number };
    return Number(row.count);
  }

  nodes(): Array<Record<string, unknown>> {
    const rows = this.store.db
      .prepare(
        "SELECT id, name, owner, protocol_version, capabilities_json, status, last_heartbeat_at, revoked_at, created_at, updated_at FROM worker_nodes WHERE deleted_at IS NULL ORDER BY created_at",
      )
      .all() as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const nodeId = String(row.id);
      const online = this.connections.get(nodeId)?.readyState === WebSocket.OPEN;
      return {
        ...row,
        // 持久化 ACTIVE 表示凭据可用；展示状态必须叠加真实 socket，断线后不应继续冒充在线。
        status: row.revoked_at !== null ? "REVOKED" : online ? "ACTIVE" : "OFFLINE",
        capabilities: JSON.parse(String(row.capabilities_json)),
        configuration: this.configuration(nodeId),
      };
    });
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const nodeId = this.authenticate(request);
    const protocol = Number(request.headers["x-spcode-worker-protocol"] ?? 0);
    if (!nodeId || protocol !== WORKER_NODE_PROTOCOL_VERSION) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.connections.set(nodeId, ws);
      this.store.db
        .prepare("UPDATE worker_nodes SET status = 'ACTIVE', last_heartbeat_at = ?, updated_at = ? WHERE id = ?")
        .run(Date.now(), Date.now(), nodeId);
      ws.on("message", (data) => void this.accept(nodeId, data.toString()));
      ws.on("close", () => {
        if (this.connections.get(nodeId) === ws) this.connections.delete(nodeId);
      });
      ws.on("error", () => {});
      ws.send(
        JSON.stringify({
          type: "worker.hello",
          protocolVersion: WORKER_NODE_PROTOCOL_VERSION,
          nodeId,
          serverTime: Date.now(),
        }),
      );
      this.sendConfiguration(nodeId);
    });
  }

  async handleArtifact(request: IncomingMessage, body: Buffer): Promise<ArtifactRecord> {
    const nodeId = this.authenticate(request);
    if (!nodeId) throw new Error("Worker 节点未认证");
    const attemptId = String(request.headers["x-spcode-attempt-id"] ?? "");
    const fence = Number(request.headers["x-spcode-fence"] ?? 0);
    if (!this.router.renew(attemptId, nodeId, fence)) throw new Error("stale fence：Artifact 上传被拒绝");
    const attempt = this.workers.getAttempt(attemptId);
    const declared = String(request.headers["x-spcode-sha256"] ?? "");
    if (body.byteLength === 0 || body.byteLength > 16 * 1024 * 1024 || hash(body) !== declared) {
      throw new Error("Artifact hash/size 校验失败");
    }
    const record = this.store.artifacts.put({
      workItemId: attempt.workItemId,
      kind: "worker-upload",
      content: body,
      mimeType: "application/octet-stream",
    });
    return record;
  }

  private readMetadata<T>(key: string): T | null {
    const row = this.store.db.prepare("SELECT value FROM metadata WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  private writeMetadata(key: string, value: unknown): void {
    this.store.db
      .prepare("INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, JSON.stringify(value));
  }

  private ensureConfiguration(nodeId: string, capabilities: WorkerNodeCapabilities): void {
    if (this.readMetadata(`worker.config:${nodeId}`)) return;
    this.writeMetadata(`worker.config:${nodeId}`, {
      version: 1,
      capacity: capabilities.capacity,
      repos: capabilities.repos,
      drain: false,
      appliedVersion: 0,
    });
  }

  private sendConfiguration(nodeId: string): void {
    const connection = this.connections.get(nodeId);
    if (!connection || connection.readyState !== WebSocket.OPEN) return;
    const configuration = this.configuration(nodeId);
    connection.send(JSON.stringify({ type: "worker.config", config: configuration }));
  }

  private authenticate(request: IncomingMessage): string | null {
    const authorization = request.headers.authorization ?? "";
    if (!authorization.startsWith("Bearer ")) return null;
    const [nodeId, token] = authorization.slice(7).split(":");
    if (!nodeId || !token) return null;
    const row = this.store.db
      .prepare("SELECT token_hash, status, revoked_at, deleted_at, protocol_version FROM worker_nodes WHERE id = ?")
      .get(nodeId) as
      | {
          token_hash: string;
          status: string;
          revoked_at: number | null;
          deleted_at: number | null;
          protocol_version: number;
        }
      | undefined;
    if (
      row?.status !== "ACTIVE" ||
      row.revoked_at !== null ||
      row.deleted_at !== null ||
      row.protocol_version !== WORKER_NODE_PROTOCOL_VERSION
    )
      return null;
    return tokensEqual(hash(token), row.token_hash) ? nodeId : null;
  }

  private async accept(nodeId: string, raw: string): Promise<void> {
    if (!this.connections.has(nodeId)) return;
    let message: WorkerNodeClientMessage;
    try {
      message = JSON.parse(raw) as WorkerNodeClientMessage;
    } catch {
      return;
    }
    try {
      switch (message.type) {
        case "worker.configAck": {
          const current = this.configuration(nodeId);
          if (message.version === current.version) {
            this.writeMetadata(`worker.config:${nodeId}`, { ...current, appliedVersion: message.version });
          }
          break;
        }
        case "worker.capabilities":
          this.store.db
            .prepare("UPDATE worker_nodes SET capabilities_json = ?, updated_at = ? WHERE id = ?")
            .run(JSON.stringify(message.capabilities), Date.now(), nodeId);
          await this.dispatch(nodeId, message.capabilities.capacity);
          break;
        case "worker.heartbeat":
          this.store.db
            .prepare("UPDATE worker_nodes SET status = 'ACTIVE', last_heartbeat_at = ?, updated_at = ? WHERE id = ?")
            .run(Date.now(), Date.now(), nodeId);
          for (const lease of this.router
            .leases()
            .filter((lease) => lease.nodeId === nodeId && lease.status === "ACTIVE")) {
            this.router.renew(lease.id, nodeId, lease.fence);
          }
          break;
        case "worker.pull":
          await this.dispatch(nodeId, message.maxItems);
          break;
        case "worker.log":
          this.ingestNodeLogs(nodeId, message.entries);
          break;
        case "worker.assignmentAck": {
          if (!this.router.renew(message.attemptId, nodeId, message.fence)) return;
          const attempt = this.workers.getAttempt(message.attemptId);
          const workspace: GitWorkspace = {
            workItemId: attempt.workItemId,
            repo: this.workers.getItem(attempt.workItemId).repo,
            ...message.workspace,
          };
          this.workers.attachWorker(attempt.id, attempt.fence, message.pid, workspace);
          break;
        }
        case "worker.event":
          if (this.router.renew(message.attemptId, nodeId, message.fence)) {
            if (message.eventType === "session.file") {
              const sessionFile = (message.payload as { sessionFile?: unknown }).sessionFile;
              if (typeof sessionFile === "string")
                this.workers.saveSessionFile(message.attemptId, message.fence, sessionFile);
            }
            this.workers.appendEvent(message.attemptId, message.fence, message.seq, message.eventType, message.payload);
          }
          break;
        case "worker.complete":
          await this.complete(nodeId, message);
          break;
        case "worker.fail":
          this.fail(nodeId, message);
          break;
      }
    } catch (error) {
      const connection = this.connections.get(nodeId);
      connection?.send(
        JSON.stringify({
          type: "worker.error",
          code: "WORKER_REJECTED",
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  /** 节点日志落统一通道：source=worker + nodeId，管理端按节点筛选实时查看 */
  private ingestNodeLogs(
    nodeId: string,
    entries: Array<{ ts: number; level: "debug" | "info" | "warn" | "error"; component: string; message: string }>,
  ): void {
    if (!Array.isArray(entries)) return;
    const now = Date.now();
    let budget = this.nodeLogBudget.get(nodeId);
    if (!budget || now - budget.windowStart >= 1000) {
      if (budget?.dropped) {
        getDefaultLogSink().write({
          ts: now,
          level: "warn",
          component: "worker-node",
          message: `节点回传日志超速，已丢弃 ${budget.dropped} 条`,
          source: "worker",
          nodeId,
        });
      }
      budget = { windowStart: now, count: 0, dropped: 0 };
      this.nodeLogBudget.set(nodeId, budget);
    }
    for (const entry of entries.slice(0, 500)) {
      if (!entry || typeof entry.message !== "string") continue;
      if (budget.count >= NODE_LOG_RATE_PER_SECOND) {
        budget.dropped++;
        continue;
      }
      budget.count++;
      const level = ["debug", "info", "warn", "error"].includes(entry.level) ? entry.level : "info";
      getDefaultLogSink().write({
        ts: typeof entry.ts === "number" ? entry.ts : now,
        level,
        component:
          typeof entry.component === "string" && entry.component ? entry.component.slice(0, 80) : "worker-node",
        message: entry.message,
        source: "worker",
        nodeId,
      });
    }
  }

  /**
   * 仓库白名单语义（前期从宽）：
   * - 只读任务（QUESTION/RESEARCH）不受 repos 限制，任何在线节点都可执行；
   * - 代码任务优先派给 repos 命中的节点；没有任何在线节点显式服务该仓库时，
   *   回落到任意有空闲容量的节点，避免工作项永远排队。
   */
  private repoMatches(configuration: WorkerNodeRuntimeConfig, item: { repo: string; kind?: string }): boolean {
    if (item.kind === "QUESTION" || item.kind === "RESEARCH") return true;
    return configuration.repos.length === 0 || configuration.repos.includes(item.repo);
  }

  private anyOtherNodeServes(repo: string, excludeNodeId: string): boolean {
    for (const [otherId, socket] of this.connections) {
      if (otherId === excludeNodeId || socket.readyState !== WebSocket.OPEN) continue;
      const configuration = this.configuration(otherId);
      if (configuration.drain) continue;
      if (configuration.repos.length === 0 || configuration.repos.includes(repo)) return true;
    }
    return false;
  }

  private async dispatch(nodeId: string, maxItems: number): Promise<number> {
    if (!this.enabled()) return 0;
    const connection = this.connections.get(nodeId);
    if (!connection || connection.readyState !== WebSocket.OPEN) return 0;
    const configuration = this.configuration(nodeId);
    if (configuration.drain) return 0;
    const activeForNode = this.router
      .leases()
      .filter((lease) => lease.nodeId === nodeId && lease.status === "ACTIVE").length;
    const capacity = Math.max(0, Math.min(maxItems, configuration.capacity, 4) - activeForNode);
    if (capacity <= 0) return 0;
    const dispatchable = this.workers.listDispatchable();
    const preferred = dispatchable.filter((item) => this.repoMatches(configuration, item));
    const fallback = dispatchable.filter(
      (item) => !preferred.includes(item) && !this.anyOtherNodeServes(item.repo, nodeId),
    );
    if (fallback.length > 0) {
      logger.info(
        `节点 ${nodeId} 白名单未覆盖 ${fallback.map((item) => item.repo).join(",")}，且无其他节点服务该仓库，按兜底策略派工`,
      );
    }
    const items = [...preferred, ...fallback].slice(0, capacity);
    let dispatched = 0;
    for (const item of items) {
      const role =
        item.kind === "QUESTION" || item.kind === "RESEARCH"
          ? "respond"
          : item.status === "PLANNING"
            ? "plan"
            : "execute";
      let attempt: import("@spcode/shared/superagent").AttemptSnapshot;
      try {
        attempt = this.workers.startAttempt(item.id, role);
        this.router.assignAttempt(attempt.id, nodeId);
      } catch {
        continue;
      }
      const plan =
        role === "execute"
          ? (this.store.snapshot().plans.find((candidate) => candidate.id === item.currentPlanId) ?? null)
          : null;
      const assignment: WorkerAssignment = {
        workItem: item,
        plan,
        attempt,
        role,
        baseSha: plan?.baseSha ?? item.baseSha,
        model: this.model(),
        ...(this.recoveryBundle(item.id) ? { recoveryBundle: this.recoveryBundle(item.id)! } : {}),
      };
      connection.send(JSON.stringify({ type: "worker.assignment", assignment }));
      logger.info(`派工 node=${nodeId} attempt=${attempt.id} role=${role} workItem=${item.id} repo=${item.repo}`);
      dispatched++;
    }
    return dispatched;
  }

  private async complete(
    nodeId: string,
    message: Extract<WorkerNodeClientMessage, { type: "worker.complete" }>,
  ): Promise<void> {
    if (!this.router.renew(message.attemptId, nodeId, message.fence)) throw new Error("stale fence：完成回执被拒绝");
    const attempt = this.workers.getAttempt(message.attemptId);
    if (attempt.role === "plan") {
      if (!message.planContent || !this.engine) throw new Error("计划回执缺少 planContent 或执行引擎");
      const verification = planList(message.planContent, ["验证命令", "Verification", "Verification Commands"]);
      if (verification.length === 0) throw new Error("计划缺少验证命令");
      const item = this.workers.getItem(attempt.workItemId);
      if (!item.baseSha) throw new Error("计划缺少批准基线");
      this.engine.execute(
        {
          type: "plan.submit",
          workItemId: item.id,
          content: message.planContent,
          baseSha: item.baseSha,
          verification,
          changeScope: planList(message.planContent, ["拟改范围", "Change Scope", "Scope"]),
        },
        "local-device",
      );
      this.workers.finishAttempt(attempt.id, attempt.fence, "COMPLETED");
      this.router.finish(attempt.id, nodeId, message.fence);
      return;
    }
    if (attempt.role === "respond" && message.report.status === "ready") {
      this.workers.completeResponse(attempt.id, attempt.fence, message.report);
      this.router.finish(attempt.id, nodeId, message.fence);
      return;
    }
    if (message.report.status !== "ready") {
      this.workers.setStatus(
        attempt.id,
        attempt.fence,
        message.report.status === "failed" ? "FAILED" : "BLOCKED",
        message.report.summary,
      );
      this.workers.finishAttempt(attempt.id, attempt.fence, "FAILED");
      this.router.finish(attempt.id, nodeId, message.fence);
      return;
    }
    if (!message.commitSha || !message.diff) throw new Error("ready 回执缺少实际 commit/diff");
    this.workers.setStatus(attempt.id, attempt.fence, "VALIDATING");
    this.workers.setStatus(attempt.id, attempt.fence, "COMMITTING");
    this.workers.completeCommit(attempt.id, attempt.fence, message.commitSha, message.diff as any, message.report);
    if (message.diffArtifactId) this.attachArtifact(attempt.workItemId, message.diffArtifactId, "diff_artifact_id");
    if (message.logArtifactId)
      this.attachArtifact(attempt.workItemId, message.logArtifactId, "log_artifact_id", attempt.id);
    this.router.finish(attempt.id, nodeId, message.fence);
  }

  private fail(nodeId: string, message: Extract<WorkerNodeClientMessage, { type: "worker.fail" }>): void {
    if (!this.router.renew(message.attemptId, nodeId, message.fence)) return;
    const attempt = this.workers.getAttempt(message.attemptId);
    if (message.retry) {
      this.recoverAttempt(attempt.id);
      return;
    }
    this.workers.setStatus(attempt.id, attempt.fence, "FAILED", message.error);
    this.workers.finishAttempt(attempt.id, attempt.fence, "FAILED");
    this.router.finish(attempt.id, nodeId, message.fence);
  }

  recoverStale(): void {
    const now = Date.now();
    for (const lease of this.router.leases()) {
      if (lease.status !== "ACTIVE" || lease.expiresAt > now) continue;
      this.recoverAttempt(lease.id);
    }
    // assignment 可能发往半开连接而丢失：对端永远收不到、也不会 ack。
    // STARTING 超过确认时限的 Attempt 按失联回收重派，避免工作项永久卡在 RUNNING。
    // 阈值取 60s：ack 前的 git prepare 在大仓库上可能较慢，不能误伤正常准备中的 Attempt。
    for (const attempt of this.workers.listActiveAttempts()) {
      if (attempt.status !== "STARTING" || now - attempt.updatedAt < 60_000) continue;
      this.recoverAttempt(attempt.id);
    }
  }

  private recoverAttempt(attemptId: string): void {
    const attempt = this.workers.getAttempt(attemptId);
    if (attempt.role !== "execute") {
      this.workers.releasePlanningAfterCrash(attemptId);
      return;
    }
    this.sealRecovery(attemptId);
    this.workers.markExecutionRecovering(attemptId);
    const lease = this.router.leases().find((candidate) => candidate.id === attemptId);
    if (lease) this.router.finish(attemptId, lease.nodeId, lease.fence);
    this.workers.finishReconciliation(attemptId, {
      status: "clean-base",
      detail: "节点失联，已封存 RecoveryBundle，等待新节点对账",
    });
  }

  private sealRecovery(attemptId: string): void {
    const attempt = this.workers.getAttempt(attemptId);
    const item = this.workers.getItem(attempt.workItemId);
    const plan = item.currentPlanId
      ? this.store.snapshot().plans.find((candidate) => candidate.id === item.currentPlanId)
      : null;
    const payload = {
      worktreePath: attempt.worktreePath,
      branch: attempt.branch,
      baseSha: item.baseSha,
      sessionFile: item.workerSessionFile,
      planHash: plan?.planHash ?? null,
      report: attempt.report,
      diff: item.diff,
    };
    const bundleHash = hash(JSON.stringify(payload));
    this.store.db
      .prepare(
        "INSERT INTO recovery_bundles(id, work_item_id, attempt_id, bundle_hash, snapshot_version, fence, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(work_item_id, bundle_hash, fence) DO NOTHING",
      )
      .run(
        `rb_${randomUUID()}`,
        item.id,
        attemptId,
        bundleHash,
        this.store.snapshot().revision,
        attempt.fence,
        JSON.stringify(payload),
        Date.now(),
      );
  }

  private recoveryBundle(workItemId: string): RecoveryBundle | null {
    const row = this.store.db
      .prepare("SELECT * FROM recovery_bundles WHERE work_item_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(workItemId) as Record<string, any> | undefined;
    if (!row) return null;
    return {
      id: row.id,
      workItemId,
      attemptId: row.attempt_id,
      bundleHash: row.bundle_hash,
      snapshotVersion: row.snapshot_version,
      fence: row.fence,
      mode: "review",
      payload: JSON.parse(row.payload_json),
    };
  }

  private attachArtifact(
    workItemId: string,
    artifactId: string,
    column: "diff_artifact_id" | "log_artifact_id",
    attemptId?: string,
  ): void {
    const artifact = this.store.artifacts.get(artifactId);
    if (!artifact || artifact.workItemId !== workItemId) throw new Error("Artifact 与 WorkItem 不匹配");
    if (column === "diff_artifact_id")
      this.store.db.prepare("UPDATE work_items SET diff_artifact_id = ? WHERE id = ?").run(artifactId, workItemId);
    else if (attemptId)
      this.store.db.prepare("UPDATE attempts SET log_artifact_id = ? WHERE id = ?").run(artifactId, attemptId);
  }
}
