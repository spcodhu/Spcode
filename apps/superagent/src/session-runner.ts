/**
 * 会话子进程运行器：每活跃会话一个独立 Node 进程（pi agent-runtime 宿主）。
 *
 * 继承 phase-2 worker-runner 的全部已修坑：
 * - session.prompt 的 IPC 响应只表示"已接受"，真实结束点是 agent_settled 事件；
 * - 子进程异常退出把日志尾部带进错误（缺模块/模型配置等可定位）；
 * - ELECTRON_RUN_AS_NODE / Kimi node shim 兼容在 env.ts；
 * - 停止三段式：shutdown 命令 → SIGTERM → SIGKILL。
 *
 * 与旧 Worker 的本质区别：长生命周期（跨轮次复用）、权限/提问上抛服务裁决（绝不自动拒绝）、
 * 不设 SPCODE_WORKER_ROLE（普通会话，沙盒内自动执行）。
 */

import { type ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { HostCommand, HostEvent, ModelPricingOverrides, ModelRef, QuestionAnswers } from "@spcode/shared";
import { DEFAULT_COMPACTION_SETTINGS, DEFAULT_SANDBOX_SETTINGS } from "@spcode/shared";
import type { ConversationPermissionMode } from "@spcode/shared/superagent";
import type { SuperAgentPluginSnapshot } from "@spcode/shared/superagent-plugin";
import { sessionEnvironment } from "./env.js";

const here = dirname(fileURLToPath(import.meta.url));

export interface SessionStartInput {
  conversationId: string;
  workspacePath: string;
  sessionFile: string | null;
  model: ModelRef | null;
  permissionMode: ConversationPermissionMode;
  maxTurns: number;
  /** 控制面配置快照；revision 不同则不得复用旧子进程 */
  configRevision: number;
  modelPricing: ModelPricingOverrides;
  pluginSnapshot: SuperAgentPluginSnapshot;
  homeDir: string;
  logFile: string;
}

export interface SessionHandlers {
  onEvent(event: HostEvent): void;
  onExit(info: { code: number | null; signal: string | null; unexpected: boolean }): void;
}

export interface ImageAttachment {
  name: string;
  mimeType: string;
  data: string;
}

export interface SessionHandle {
  pid: number;
  sessionFile(): string | null;
  isAlive(): boolean;
  /** 投递一轮消息；resolve 于 agent_settled，reject 于错误/崩溃/超时 */
  prompt(text: string, images?: ImageAttachment[]): Promise<void>;
  /** 切换当前 Pi 会话模型并持久化 model_change；成功后才允许控制面落库 */
  setModel(model: ModelRef): Promise<void>;
  /** 手动压缩上下文（可附摘要侧重点）；resolve 于压缩完成 */
  compact(customInstructions?: string): Promise<{ tokensBefore: number; estimatedTokensAfter?: number }>;
  replyPermission(requestId: string, approved: boolean): void;
  replyQuestion(requestId: string, answers: QuestionAnswers): void;
  abort(): Promise<void>;
  shutdown(): Promise<void>;
}

export interface SessionRunner {
  start(input: SessionStartInput, handlers: SessionHandlers): Promise<SessionHandle>;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

type CommandInput = HostCommand extends infer Command
  ? Command extends { id: string }
    ? Omit<Command, "id">
    : never
  : never;

export class NodeSessionRunner implements SessionRunner {
  constructor(
    private readonly entry = resolve(here, "../dist/agent-runtime.mjs"),
    private readonly extraEnv: Record<string, string> = {},
    private readonly promptTimeoutMs = Number(process.env.SPCODE_PROMPT_TIMEOUT_MS ?? 2 * 60 * 60_000),
  ) {}

  async start(input: SessionStartInput, handlers: SessionHandlers): Promise<SessionHandle> {
    mkdirSync(dirname(input.logFile), { recursive: true });
    const log = createWriteStream(input.logFile, { flags: "a" });
    const child = fork(this.entry, [], {
      cwd: input.workspacePath,
      execArgv: [],
      env: sessionEnvironment({
        SPCODE_HOME: input.homeDir,
        SPCODE_SUPERAGENT_CONVERSATION: input.conversationId,
        SPCODE_SUPERAGENT_PLUGIN_SNAPSHOT: JSON.stringify(input.pluginSnapshot),
        ...this.extraEnv,
      }),
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    if (!child.pid) throw new Error("会话子进程启动失败");
    log.on("error", () => {});
    child.once("exit", () => log.end());
    child.stdout?.pipe(log);
    child.stderr?.pipe(log);
    const { handle, started } = this.attach(child, input, handlers);
    await started;
    return handle;
  }

  private attach(
    child: ChildProcess,
    input: SessionStartInput,
    handlers: SessionHandlers,
  ): { handle: SessionHandle; started: Promise<void> } {
    const pending = new Map<string, PendingCall>();
    let ready = false;
    let settled = false;
    let intentional = false;
    let sessionFile: string | null = input.sessionFile;
    let turnReject: ((error: Error) => void) | null = null;
    let turnResolve: (() => void) | null = null;

    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      for (const call of pending.values()) {
        clearTimeout(call.timer);
        call.reject(new Error("会话子进程已结束"));
      }
      pending.clear();
      callback();
    };

    const call = <T = unknown>(command: CommandInput): Promise<T> => {
      const id = randomUUID();
      return new Promise<T>((resolveCall, rejectCall) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectCall(new Error(`会话命令超时：${command.type}`));
        }, 30 * 60_000);
        pending.set(id, { resolve: resolveCall as (value: unknown) => void, reject: rejectCall, timer });
        child.send({ ...command, id });
      });
    };
    const push = (command: HostCommand) => {
      if (child.exitCode === null && child.signalCode === null) child.send(command);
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
        else call.reject(new Error(message.error || "会话命令失败"));
        return;
      }
      handlers.onEvent(message);
      if (message.type === "session.event") {
        const event = (message as { event?: { type?: unknown } }).event;
        if (event?.type === "agent_settled") {
          turnResolve?.();
          turnResolve = null;
          turnReject = null;
        }
      }
      if (message.type === "host.error") {
        // prompt 投递失败（模型未配置/鉴权失败等）：尽快失败，不干等 settle
        turnReject?.(new Error(message.message));
        turnResolve = null;
        turnReject = null;
      }
    });

    child.once("error", (error) => {
      finish(() => {
        turnReject?.(error);
        handlers.onExit({ code: null, signal: null, unexpected: !intentional });
      });
    });
    child.once("exit", (code, signal) => {
      // 日志尾部带进错误：界面只有 code=1 无法定位
      setTimeout(() => {
        let detail = "";
        try {
          const tail = readFileSync(input.logFile, "utf8").trim().slice(-2000);
          if (tail) detail = `\n${tail}`;
        } catch {
          // 日志不可读时保留退出码
        }
        finish(() => {
          turnReject?.(new Error(`会话子进程退出：code=${code} signal=${signal}${detail}`));
          handlers.onExit({ code, signal, unexpected: !intentional });
        });
      }, 50);
    });

    const handle: SessionHandle = {
      pid: child.pid!,
      sessionFile: () => sessionFile,
      isAlive: () => !settled && child.exitCode === null && child.signalCode === null,
      prompt: async (text, images) => {
        if (settled) throw new Error("会话子进程已结束");
        if (turnResolve || turnReject) throw new Error("上一轮尚未结束");
        const turn = new Promise<void>((resolveTurn, rejectTurn) => {
          turnResolve = resolveTurn;
          turnReject = rejectTurn;
        });
        await call({
          type: "session.prompt",
          payload: {
            sessionId: input.conversationId,
            text,
            ...(images?.length ? { images } : {}),
          },
        });
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            turn,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(
                () => reject(new Error(`会话执行超时：${Math.round(this.promptTimeoutMs / 60_000)} 分钟未结束`)),
                this.promptTimeoutMs,
              );
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
          turnResolve = null;
          turnReject = null;
        }
      },
      setModel: async (model) => {
        if (settled) throw new Error("会话子进程已结束");
        await call({ type: "session.setModel", payload: { sessionId: input.conversationId, model } });
      },
      compact: async (customInstructions) => {
        if (settled) throw new Error("会话子进程已结束");
        return await call<{ tokensBefore: number; estimatedTokensAfter?: number }>({
          type: "session.compact",
          payload: { sessionId: input.conversationId, ...(customInstructions ? { customInstructions } : {}) },
        });
      },
      replyPermission: (requestId, approved) => {
        push({ type: "permission.reply", payload: { requestId, approved } });
      },
      replyQuestion: (requestId, answers) => {
        push({ type: "question.reply", payload: { requestId, answers } });
      },
      abort: async () => {
        if (settled) return;
        await call({ type: "session.abort", payload: { sessionId: input.conversationId } }).catch(() => {});
      },
      shutdown: async () => {
        if (intentional || settled) return;
        intentional = true;
        push({ type: "shutdown" });
        const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
        await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        finish(() => {
          turnReject?.(new Error("会话已停止"));
          handlers.onExit({ code: child.exitCode, signal: child.signalCode, unexpected: false });
        });
      },
    };

    // 启动序列：等 ready → 配置下发 → 建会话/恢复会话；完成后 start() 才返回 handle
    const started = (async () => {
      const deadline = Date.now() + 30_000;
      while (!ready) {
        if (settled) return;
        if (Date.now() > deadline) throw new Error("会话子进程 ready 超时");
        await new Promise((r) => setTimeout(r, 20));
      }
      push({ type: "memory.setDistillEnabled", payload: { enabled: false } });
      push({ type: "subagent.setMode", payload: { mode: "off" } });
      push({ type: "modelCatalog.setAutoSync", payload: { enabled: false } });
      push({ type: "mcp.setServers", payload: { servers: {} } });
      push({ type: "sandbox.setConfig", payload: { config: DEFAULT_SANDBOX_SETTINGS } });
      push({ type: "compaction.setConfig", payload: { config: DEFAULT_COMPACTION_SETTINGS } });
      push({ type: "runGuard.setConfig", payload: { maxTurns: input.maxTurns } });
      push({ type: "pricing.setConfig", payload: { config: input.modelPricing } });
      const info = input.sessionFile
        ? await call<{ sessionFile?: string }>({
            type: "session.open",
            payload: {
              sessionId: input.conversationId,
              sessionFile: input.sessionFile,
              cwd: input.workspacePath,
              permissionMode: input.permissionMode,
            },
          })
        : await call<{ sessionFile?: string }>({
            type: "session.create",
            payload: {
              sessionId: input.conversationId,
              mode: "project",
              cwd: input.workspacePath,
              ...(input.model ? { model: input.model } : {}),
              permissionMode: input.permissionMode,
            },
          });
      if (info.sessionFile) sessionFile = info.sessionFile;
      // 恢复时 Pi 会优先使用 sessionFile 中最后选择的模型；控制面的显式选择必须覆盖它，
      // 否则“跟随默认模型”或切供应商只改了 SQLite，实际仍走旧模型。
      if (input.sessionFile && input.model) {
        await call({ type: "session.setModel", payload: { sessionId: input.conversationId, model: input.model } });
      }
    })();
    started.catch((error) => {
      finish(() => {
        turnReject?.(error instanceof Error ? error : new Error(String(error)));
        handlers.onExit({ code: null, signal: null, unexpected: true });
      });
      // 插件/会话初始化失败也必须回收子进程，不能把 ready 前的失败变成孤儿进程。
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    });

    return { handle, started };
  }
}
