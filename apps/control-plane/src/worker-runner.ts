import { type ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { HostCommand, HostEvent, ModelRef, SessionInfo } from "@spcode/shared";
import { DEFAULT_COMPACTION_SETTINGS, DEFAULT_SANDBOX_SETTINGS } from "@spcode/shared";
import { resolveSpcodeHome } from "@spcode/shared/node";
import type { AttemptSnapshot, PlanRevision, WorkerWorkReport } from "@spcode/shared/superagent";
import type { GitWorkspace } from "./git-workspace.js";
import { workerEnvironment } from "./git-workspace.js";
import type { ManagedWorkItem } from "./worker-store.js";

const here = dirname(fileURLToPath(import.meta.url));

export interface WorkerRunInput {
  attempt: AttemptSnapshot;
  item: ManagedWorkItem;
  workspace: GitWorkspace;
  plan: PlanRevision | null;
  model?: ModelRef;
}

export interface WorkerRunOutcome {
  planContent?: string;
  report?: WorkerWorkReport;
  question?: unknown;
  logPath: string;
  /** 会话内的最近错误（host.error / 模型调用失败等）；缺产出时拼进失败原因，避免"未返回结构化报告"无迹可查 */
  lastError?: string;
}

export interface WorkerHandle {
  pid: number;
  done: Promise<WorkerRunOutcome>;
  stop(): Promise<void>;
}

export interface WorkerRunner {
  start(input: WorkerRunInput, onEvent: (seq: number, type: string, payload: unknown) => void): Promise<WorkerHandle>;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

type WorkerCommandInput = HostCommand extends infer Command
  ? Command extends { id: string }
    ? Omit<Command, "id">
    : never
  : never;

/** 每 Attempt 一个独立 Node 进程；等待审批/停止时物理进程完全退出。 */
export function forkEnvironment(extra: Record<string, string>): NodeJS.ProcessEnv {
  return workerEnvironment({
    ...extra,
    // 控制面是 Electron 以 ELECTRON_RUN_AS_NODE=1 拉起的（desktop local-service），
    // fork 默认复用 process.execPath（即 Electron 二进制）。cleanEnv 白名单会清掉该标记，
    // 必须显式补回，否则子进程按 GUI 应用启动并立即 code=1 退出。
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
  });
}

export class NodeWorkerRunner implements WorkerRunner {
  constructor(
    readonly baseDir: string,
    private readonly entry = resolve(here, "../dist/agent-runtime.mjs"),
    private readonly extraEnv: Record<string, string> = {},
    /** 子进程 stdout/stderr 逐行回调：Worker Node 用它把执行日志实时回传控制面 */
    private readonly onLog?: (attemptId: string, stream: "stdout" | "stderr", line: string) => void,
  ) {}

  async start(
    input: WorkerRunInput,
    onEvent: (seq: number, type: string, payload: unknown) => void,
  ): Promise<WorkerHandle> {
    mkdirSync(join(this.baseDir, "logs"), { recursive: true });
    const logPath = join(this.baseDir, "logs", `${input.attempt.id}.log`);
    const log = createWriteStream(logPath, { flags: "a" });
    const child = fork(this.entry, [], {
      cwd: input.workspace.worktreePath,
      execArgv: [],
      env: forkEnvironment({
        SPCODE_WORKER_ROLE: input.attempt.role,
        SPCODE_WORK_ITEM_ID: input.item.id,
        SPCODE_ATTEMPT_ID: input.attempt.id,
        SPCODE_WORKTREE: input.workspace.worktreePath,
        SPCODE_BASE_SHA: input.workspace.baseSha,
        ...this.extraEnv,
      }),
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    if (!child.pid) throw new Error("Worker 进程启动失败");
    log.on("error", (error) => console.warn(`[worker-log] ${logPath}: ${error.message}`));
    child.once("exit", () => log.end());
    child.stdout?.pipe(log);
    child.stderr?.pipe(log);
    if (this.onLog) {
      const forward = this.onLog;
      pipeLines(child.stdout, (line) => forward(input.attempt.id, "stdout", line));
      pipeLines(child.stderr, (line) => forward(input.attempt.id, "stderr", line));
    }
    return this.attach(child, input, logPath, onEvent);
  }

  private attach(
    child: ChildProcess,
    input: WorkerRunInput,
    logPath: string,
    onEvent: (seq: number, type: string, payload: unknown) => void,
  ): WorkerHandle {
    const pending = new Map<string, PendingCall>();
    let seq = 0;
    let ready = false;
    let settled = false;
    let intentionallyStopped = false;
    let planPath: string | null = null;
    let report: WorkerWorkReport | undefined;
    let question: unknown;
    let lastError: string | undefined;
    const settleWaiters = new Set<() => void>();
    let resolveDone!: (value: WorkerRunOutcome) => void;
    let rejectDone!: (error: Error) => void;
    const done = new Promise<WorkerRunOutcome>((resolveDonePromise, rejectDonePromise) => {
      resolveDone = resolveDonePromise;
      rejectDone = rejectDonePromise;
    });

    const call = <T = unknown>(command: WorkerCommandInput): Promise<T> => {
      const id = randomUUID();
      return new Promise<T>((resolveCall, rejectCall) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectCall(new Error(`Worker 命令超时：${command.type}`));
        }, 30 * 60_000);
        pending.set(id, { resolve: resolveCall as (value: unknown) => void, reject: rejectCall, timer });
        child.send({ ...command, id });
      });
    };
    const push = (command: HostCommand) => child.send(command);
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      for (const call of pending.values()) {
        clearTimeout(call.timer);
        call.reject(new Error("Worker 已结束"));
      }
      pending.clear();
      for (const waiter of settleWaiters) waiter();
      settleWaiters.clear();
      callback();
    };

    child.on("message", (message: HostEvent) => {
      if (!message || typeof message !== "object") return;
      if (message.type === "ready") {
        ready = true;
        return;
      }
      if (message.type === "response") {
        const call = pending.get(message.id);
        if (!call) return;
        pending.delete(message.id);
        clearTimeout(call.timer);
        if (message.success) call.resolve(message.data);
        else call.reject(new Error(message.error || "Worker 命令失败"));
        return;
      }
      seq++;
      onEvent(seq, message.type, message);
      if (message.type === "session.plan") planPath = message.path;
      if (message.type === "session.workReport") report = message.report;
      if (message.type === "host.error") {
        lastError = message.message;
        // prompt 投递失败（模型未配置/鉴权失败等）：唤醒等待方尽快失败，不再干等 settle
        for (const waiter of settleWaiters) waiter();
        settleWaiters.clear();
        return;
      }
      // agent_settled 经 session.event 转发：一轮模型运行的真实结束点
      if (message.type === "session.event") {
        const event = (message as { event?: { type?: unknown } }).event;
        if (event?.type === "agent_settled") {
          for (const waiter of settleWaiters) waiter();
          settleWaiters.clear();
        }
      }
      if (message.type === "question.request") {
        question = message.request;
        push({ type: "question.reply", payload: { requestId: message.request.requestId, answers: {} } });
      }
      if (message.type === "permission.request") {
        // Worker 不继承桌面免审；无人值守时 outward/danger/bypass 默认拒绝并留下证据。
        push({ type: "permission.reply", payload: { requestId: message.request.requestId, approved: false } });
      }
    });
    child.once("error", (error) => finish(() => rejectDone(error)));
    child.once("exit", (code, signal) => {
      if (!settled && !intentionallyStopped) {
        // 子进程退出时把日志尾部带进错误：stdout/stderr 全部落 logPath，
        // 界面只有 code=1 无法定位，必须附上真实报错（缺模块、模型配置等）。
        setTimeout(() => {
          let detail = "";
          try {
            const tail = readFileSync(logPath, "utf8").trim().slice(-2000);
            if (tail) detail = `\n${tail}`;
          } catch {
            // 日志不可读时保留退出码即可。
          }
          finish(() => rejectDone(new Error(`Worker 异常退出：code=${code} signal=${signal}${detail}`)));
        }, 50);
      }
    });

    /**
     * session.prompt 的 IPC 响应只表示"已接受"（phase-2 语义），真正的运行结束
     * 靠 agent_settled 事件。每个 Attempt 只发一轮 prompt，必须等到 settle 再盘点产出，
     * 否则模型还没跑完就被判定"未返回结构化报告"（phase-2 全量失败的根因）。
     */
    const promptAndSettle = async (text: string): Promise<void> => {
      let resolveWait!: () => void;
      const settledWait = new Promise<void>((resolve) => {
        resolveWait = resolve;
      });
      settleWaiters.add(resolveWait);
      await call({
        type: "session.prompt",
        payload: { sessionId: input.item.id, text },
      });
      const timeoutMs = Number(process.env.SPCODE_WORKER_PROMPT_TIMEOUT_MS ?? 2 * 60 * 60_000);
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          settledWait,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Worker 执行超时：${Math.round(timeoutMs / 60_000)} 分钟未结束`)),
              timeoutMs,
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        settleWaiters.delete(resolveWait);
      }
      if (settled) throw new Error("Worker 已停止");
    };

    void (async () => {
      const deadline = Date.now() + 30_000;
      while (!ready) {
        if (settled) return;
        if (Date.now() > deadline) throw new Error("Worker ready 超时");
        await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      }
      push({ type: "memory.setDistillEnabled", payload: { enabled: false } });
      push({ type: "subagent.setMode", payload: { mode: "off" } });
      push({ type: "modelCatalog.setAutoSync", payload: { enabled: false } });
      push({ type: "mcp.setServers", payload: { servers: {} } });
      push({ type: "sandbox.setConfig", payload: { config: DEFAULT_SANDBOX_SETTINGS } });
      push({ type: "compaction.setConfig", payload: { config: DEFAULT_COMPACTION_SETTINGS } });
      let info: SessionInfo;
      if (input.item.workerSessionFile) {
        info = await call<SessionInfo>({
          type: "session.open",
          payload: {
            sessionId: input.item.id,
            sessionFile: input.item.workerSessionFile,
            cwd: input.workspace.worktreePath,
            planMode: input.attempt.role !== "execute",
            permissionMode: "auto",
          },
        });
      } else {
        info = await call<SessionInfo>({
          type: "session.create",
          payload: {
            sessionId: input.item.id,
            mode: "project",
            cwd: input.workspace.worktreePath,
            ...(input.model ? { model: input.model } : {}),
            permissionMode: "auto",
          },
        });
      }
      if (input.attempt.role !== "execute") {
        await call({ type: "session.setPlanMode", payload: { sessionId: input.item.id, enabled: true } });
      }
      if (info.sessionFile && info.sessionFile !== input.item.workerSessionFile) {
        onEvent(++seq, "session.file", { sessionFile: info.sessionFile });
      }
      if (input.attempt.role === "plan") {
        await promptAndSettle(
          `请为以下授权工作生成只读计划。仓库：${input.item.repo}\nbaseSha：${input.workspace.baseSha}\n需求：${input.item.request}\n\n计划必须包含 Markdown 二级标题“验证命令”和“拟改范围”，验证命令每行一条、必须真实可执行；同时说明 commit/publish/effect 意图与风险。只读调研结束后调用 WritePlan，禁止修改仓库。`,
        );
        if (!planPath) {
          // 模型偶尔只用文本作答而漏掉 WritePlan：补问一次，仍无产出才算失败
          await promptAndSettle(
            "你还没有调用 WritePlan 落盘计划。请立即调用一次 WritePlan，计划必须包含 Markdown 二级标题“验证命令”和“拟改范围”。不要执行其他操作。",
          );
        }
      } else if (input.attempt.role === "respond") {
        await promptAndSettle(
          `请直接回答以下${input.item.kind === "RESEARCH" ? "只读调研" : "问题"}。仓库：${input.item.repo}\n\n${input.item.request}\n\n可以阅读代码、检索资料和进行只读命令，但禁止修改任何文件、Git 状态或外部系统。完成后必须调用一次 ReportWork：status=ready，summary 写完整中文答案，tests=[]，不要提供 commitMessage。`,
        );
        if (!report) {
          await promptAndSettle(
            "你还没有调用 ReportWork 汇报结果。请立即调用一次 ReportWork：status=ready（或 blocked/failed），summary 写完整中文答案，tests=[]。不要执行其他操作。",
          );
        }
      } else {
        await promptAndSettle(
          `执行下面已批准的计划，不得扩大范围，不得执行任何 Git 写命令。完成后运行验证并调用 ReportWork。\n\n${input.plan?.content ?? ""}`,
        );
      }
      const planContent = planPath ? readFileSync(planPath, "utf8") : undefined;
      finish(() =>
        resolveDone({
          ...(planContent ? { planContent } : {}),
          ...(report ? { report } : {}),
          ...(question ? { question } : {}),
          ...(lastError ? { lastError } : {}),
          logPath,
        }),
      );
    })().catch((error) => finish(() => rejectDone(error instanceof Error ? error : new Error(String(error)))));

    return {
      pid: child.pid!,
      done,
      stop: async () => {
        if (intentionallyStopped || child.exitCode !== null || child.signalCode !== null) return;
        intentionallyStopped = true;
        try {
          push({ type: "shutdown" });
        } catch {
          // 进程已退出。
        }
        const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
        await Promise.race([exited, new Promise((resolveWait) => setTimeout(resolveWait, 1500))]);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        await Promise.race([exited, new Promise((resolveWait) => setTimeout(resolveWait, 1500))]);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        finish(() => rejectDone(new Error("Worker 已停止")));
      },
    };
  }
}

export function createDefaultWorkerRunner(
  baseDir: string,
  homeDir = resolveSpcodeHome(),
  onLog?: (attemptId: string, stream: "stdout" | "stderr", line: string) => void,
): WorkerRunner {
  const fake = process.env.SPCODE_SUPERAGENT_FAKE_WORKER === "1";
  return new NodeWorkerRunner(
    baseDir,
    fake ? resolve(here, "../dist/fake-worker.mjs") : resolve(here, "../dist/agent-runtime.mjs"),
    { SPCODE_HOME: homeDir },
    onLog,
  );
}

/** 子进程输出按行切分（跨 chunk 的半行先缓冲）；行过长截断，防止单行打爆日志通道 */
function pipeLines(stream: NodeJS.ReadableStream | null, onLine: (line: string) => void): void {
  if (!stream) return;
  let buffered = "";
  stream.on("data", (chunk) => {
    buffered += String(chunk);
    let index = buffered.indexOf("\n");
    while (index >= 0) {
      const line = buffered.slice(0, index).replace(/\r$/, "");
      buffered = buffered.slice(index + 1);
      if (line) onLine(line.length > 2000 ? `${line.slice(0, 2000)}…` : line);
      index = buffered.indexOf("\n");
    }
    if (buffered.length > 4000) {
      onLine(`${buffered.slice(0, 2000)}…`);
      buffered = "";
    }
  });
  stream.on("end", () => {
    if (buffered.trim()) onLine(buffered.length > 2000 ? `${buffered.slice(0, 2000)}…` : buffered);
    buffered = "";
  });
}
