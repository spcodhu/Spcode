import { type ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelPricingOverrides } from "@spcode/shared";

const ALLOWED_COMMANDS = new Set([
  "models.list",
  "models.catalog",
  "models.catalogSyncStatus",
  "models.refreshCatalog",
  "models.discoverModels",
  "models.importModels",
  "models.addModel",
  "models.removeModel",
  "models.addProvider",
  "models.updateProvider",
  "models.removeProvider",
  "auth.setApiKey",
  "auth.listProviders",
  // IM 回执等一次性短文本生成；无会话、无工具，与 models.* 同属低危只读类调用
  "assistant.compose",
  // 沙盒运行状态只读查询（健康页可观测性）
  "sandbox.status",
]);

const MUTATING_COMMANDS = new Set([
  "models.refreshCatalog",
  "models.importModels",
  "models.addModel",
  "models.removeModel",
  "models.addProvider",
  "models.updateProvider",
  "models.removeProvider",
  "auth.setApiKey",
]);

export function isModelMutation(input: unknown): boolean {
  return (
    !!input &&
    typeof input === "object" &&
    !Array.isArray(input) &&
    typeof (input as { type?: unknown }).type === "string" &&
    MUTATING_COMMANDS.has((input as { type: string }).type)
  );
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** 控制面直接复用 Pi 模型运行时；桌面适配器是否在线不影响供应商配置。 */
export class PiModelService {
  private child: ChildProcess | null = null;
  private ready: Promise<void> | null = null;
  private markReady: (() => void) | null = null;
  private readonly pending = new Map<string, PendingCall>();
  private writeQueue: Promise<void> = Promise.resolve();
  private closing = false;

  constructor(
    private readonly homeDir: string,
    private readonly preferences: () => {
      modelCatalogAutoSync: boolean;
      modelPricing: ModelPricingOverrides;
    },
    private readonly entry = resolve(dirname(fileURLToPath(import.meta.url)), "../dist/agent-runtime.mjs"),
  ) {}

  /** 供应商、目录和凭证写操作串行执行，避免并发合成/覆盖 models.managed.json。 */
  async execute<T = unknown>(input: unknown): Promise<T> {
    if (!isModelMutation(input)) return this.executeDirect<T>(input);
    const task = this.writeQueue.then(() => this.executeDirect<T>(input));
    this.writeQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /** 将最新非密钥偏好推给已运行的管理子进程。 */
  async syncPreferences(): Promise<void> {
    await this.ensureStarted();
    const preferences = this.preferences();
    this.child?.send({ type: "modelCatalog.setAutoSync", payload: { enabled: preferences.modelCatalogAutoSync } });
    this.child?.send({ type: "pricing.setConfig", payload: { config: preferences.modelPricing } });
  }

  private async executeDirect<T = unknown>(input: unknown): Promise<T> {
    if (this.closing) throw new Error("模型服务正在停止");
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("模型命令格式无效");
    const command = input as { type?: unknown };
    if (typeof command.type !== "string" || !ALLOWED_COMMANDS.has(command.type)) {
      throw new Error("该模型命令未开放");
    }
    await this.ensureStarted();
    const child = this.child;
    if (!child) throw new Error("Pi 模型服务不可用");
    const id = randomUUID();
    return new Promise<T>((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCall(new Error(`Pi 模型命令超时：${command.type}`));
      }, 120_000);
      this.pending.set(id, { resolve: resolveCall as (value: unknown) => void, reject: rejectCall, timer });
      child.send({ ...command, id }, (error) => {
        if (!error) return;
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(error);
      });
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    const child = this.child;
    this.rejectPending(new Error("Pi 模型服务已停止"));
    if (!child) return;
    try {
      child.send({ type: "shutdown" });
    } catch {
      // 进程已退出。
    }
    const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
    await Promise.race([exited, new Promise((resolveWait) => setTimeout(resolveWait, 1000))]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    this.child = null;
  }

  private async ensureStarted(): Promise<void> {
    if (this.ready) return this.ready;
    const child = fork(this.entry, [], {
      env: { ...process.env, SPCODE_HOME: this.homeDir },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      execArgv: [],
    });
    // 不打印模型子进程输出，避免 Provider 错误中可能携带的敏感信息进入控制面日志。
    child.stdout?.resume();
    child.stderr?.resume();
    this.child = child;
    this.ready = new Promise<void>((resolveReady, rejectReady) => {
      const timeout = setTimeout(() => rejectReady(new Error("Pi 模型服务 ready 超时")), 30_000);
      this.markReady = () => {
        clearTimeout(timeout);
        resolveReady();
      };
      child.once("error", (error) => {
        clearTimeout(timeout);
        rejectReady(error);
      });
      child.once("exit", (code) => {
        clearTimeout(timeout);
        rejectReady(new Error(`Pi 模型服务退出：${code ?? "unknown"}`));
      });
    });
    child.on("message", (message: unknown) => {
      if (!message || typeof message !== "object") return;
      const event = message as { type?: string; id?: string; success?: boolean; data?: unknown; error?: string };
      if (event.type === "ready") {
        const preferences = this.preferences();
        // 无 id 的配置命令按 IPC 顺序先于后续 models.* 生效，不等待不存在的响应。
        child.send({ type: "memory.setDistillEnabled", payload: { enabled: false } });
        child.send({ type: "subagent.setMode", payload: { mode: "off" } });
        child.send({ type: "modelCatalog.setAutoSync", payload: { enabled: preferences.modelCatalogAutoSync } });
        child.send({ type: "pricing.setConfig", payload: { config: preferences.modelPricing } });
        this.markReady?.();
        return;
      }
      if (event.type !== "response" || !event.id) return;
      const pending = this.pending.get(event.id);
      if (!pending) return;
      this.pending.delete(event.id);
      clearTimeout(pending.timer);
      if (event.success) pending.resolve(event.data);
      else pending.reject(new Error(event.error || "Pi 模型命令失败"));
    });
    child.on("exit", () => {
      if (this.child === child) this.child = null;
      this.ready = null;
      this.markReady = null;
      this.rejectPending(new Error("Pi 模型服务已退出"));
    });
    return this.ready;
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}
