/**
 * Super Agent 统一日志：控制面 / Worker Node / 看门狗共用。
 *
 * 行格式（ISO 8601 本地时间 + 毫秒 + 时区偏移，级别对齐 5 字符）：
 *   2026-12-01T09:07:00.123+08:00 [INFO ] [worker-node] connected to http://...
 *
 * - 终端输出：默认开启（Worker 用户期望直接在终端看日志）；
 * - 文件输出：传入 file 即 append 写入，超过 fileMaxBytes 轮转为 <file>.1；
 * - 环形缓冲：ringSize > 0 时保留最近 N 条，供管理端 API / UI 增量拉取（seq 单调递增）；
 * - console 桥接：installConsoleBridge 之后，散落各处的 console.* 全部进入同一通道，
 *   且保持原终端行为不变（桥内部仍调用原 console 方法，不会重复打印）。
 */

import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  /** 单调递增序号：管理端增量拉取（after=seq）与丢条检测用 */
  seq: number;
  ts: number;
  level: LogLevel;
  component: string;
  message: string;
  /** 缺省 server；Worker Node 上报的日志为 worker 并带 nodeId */
  source?: "server" | "worker";
  nodeId?: string;
}

export interface LogQuery {
  after?: number;
  tail?: number;
  minLevel?: LogLevel;
  source?: "server" | "worker";
  nodeId?: string;
  q?: string;
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const LEVEL_LABEL: Record<LogLevel, string> = { debug: "DEBUG", info: "INFO ", warn: "WARN ", error: "ERROR" };

function pad(value: number, length = 2): string {
  return String(value).padStart(length, "0");
}

/** ISO 8601 本地时间（含毫秒与时区偏移），如 2026-12-01T09:07:00.123+08:00 */
export function formatLogTimestamp(ts: number): string {
  const date = new Date(ts);
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absolute = Math.abs(offsetMinutes);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`
  );
}

export function formatLogLine(entry: LogEntry): string {
  const origin = entry.source === "worker" ? `worker:${entry.nodeId ?? "?"}` : "server";
  return `${formatLogTimestamp(entry.ts)} [${LEVEL_LABEL[entry.level]}] [${origin}] [${entry.component}] ${entry.message}`;
}

export interface LogSinkOptions {
  /** 输出到终端（沿用原 console 行为），缺省 true */
  terminal?: boolean;
  /** 追加写入的日志文件路径；缺省不写文件 */
  file?: string;
  /** 单文件上限，超过后轮转为 <file>.1（只保留一份历史），缺省 32MB */
  fileMaxBytes?: number;
  /** 内存环形缓冲条数（供 API/UI 拉取），缺省 2000；0 关闭 */
  ringSize?: number;
  /** 低于该级别的条目直接丢弃，缺省 info */
  minLevel?: LogLevel;
  /** 每条落缓冲后回调（实时推送等），抛错不影响主流程 */
  onEntry?: (entry: LogEntry) => void;
}

export class LogSink {
  private seq = 0;
  private readonly ring: LogEntry[] = [];
  private readonly terminal: boolean;
  private readonly file?: string;
  private readonly fileMaxBytes: number;
  private readonly ringSize: number;
  private readonly minLevel: LogLevel;
  private readonly onEntry?: (entry: LogEntry) => void;

  constructor(options: LogSinkOptions = {}) {
    this.terminal = options.terminal ?? true;
    this.file = options.file;
    this.fileMaxBytes = options.fileMaxBytes ?? 32 * 1024 * 1024;
    this.ringSize = options.ringSize ?? 2000;
    this.minLevel = options.minLevel ?? "info";
    this.onEntry = options.onEntry;
    if (this.file) mkdirSync(dirname(this.file), { recursive: true });
  }

  get filePath(): string | undefined {
    return this.file;
  }

  write(input: Omit<LogEntry, "seq" | "ts"> & { ts?: number }): LogEntry | null {
    if (LEVEL_ORDER[input.level] < LEVEL_ORDER[this.minLevel]) return null;
    const entry: LogEntry = {
      ...input,
      ts: input.ts ?? Date.now(),
      seq: ++this.seq,
      message: input.message.length > 4000 ? `${input.message.slice(0, 4000)}…` : input.message,
    };
    if (this.ringSize > 0) {
      this.ring.push(entry);
      if (this.ring.length > this.ringSize) this.ring.splice(0, this.ring.length - this.ringSize);
    }
    const line = formatLogLine(entry);
    if (this.terminal) {
      // 走原 console 引用：与桥接前的终端行为完全一致，不重复输出
      const target =
        entry.level === "error"
          ? originalConsole.error
          : entry.level === "warn"
            ? originalConsole.warn
            : originalConsole.log;
      target.call(console, line);
    }
    if (this.file) {
      try {
        if (existsSync(this.file) && statSync(this.file).size > this.fileMaxBytes) {
          renameSync(this.file, `${this.file}.1`);
        }
        appendFileSync(this.file, `${line}\n`, "utf-8");
      } catch {
        // 磁盘满/权限问题不阻塞主流程
      }
    }
    try {
      this.onEntry?.(entry);
    } catch {
      // 订阅方异常不影响日志主通道
    }
    return entry;
  }

  /** 增量查询：after 之后的条目，或最近 tail 条；可按级别/来源/关键字过滤 */
  query(filter: LogQuery = {}): LogEntry[] {
    let entries = this.ring;
    if (filter.after !== undefined) entries = entries.filter((entry) => entry.seq > filter.after!);
    if (filter.source) entries = entries.filter((entry) => (entry.source ?? "server") === filter.source);
    if (filter.nodeId) entries = entries.filter((entry) => entry.nodeId === filter.nodeId);
    if (filter.minLevel) entries = entries.filter((entry) => LEVEL_ORDER[entry.level] >= LEVEL_ORDER[filter.minLevel!]);
    if (filter.q) {
      const needle = filter.q.toLowerCase();
      entries = entries.filter(
        (entry) => entry.message.toLowerCase().includes(needle) || entry.component.toLowerCase().includes(needle),
      );
    }
    const tail = filter.tail ?? 500;
    return entries.slice(-Math.min(Math.max(tail, 1), 2000));
  }
}

export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

function stringify(value: unknown): string {
  if (value instanceof Error) return value.stack ?? value.message;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** 进程级默认 sink：桥接后的 console.* 与各处 getLogger 都写到这里 */
let defaultSink: LogSink = new LogSink({ ringSize: 0, minLevel: "debug" });

export function setDefaultLogSink(sink: LogSink): void {
  defaultSink = sink;
}

export function getDefaultLogSink(): LogSink {
  return defaultSink;
}

/** 轻量组件日志器；args 以空格拼接，Error 取堆栈 */
export function getLogger(component: string, sink: () => LogSink = getDefaultLogSink): Logger {
  const emit = (level: LogLevel, message: string, args: unknown[]) => {
    sink().write({
      level,
      component,
      message: args.length ? `${message} ${args.map(stringify).join(" ")}` : message,
    });
  };
  return {
    debug: (message, ...args) => emit("debug", message, args),
    info: (message, ...args) => emit("info", message, args),
    warn: (message, ...args) => emit("warn", message, args),
    error: (message, ...args) => emit("error", message, args),
  };
}

/** 桥接前的原 console 引用：sink 终端输出与桥接实现共用，避免递归 */
const originalConsole = {
  log: console.log,
  info: console.info,
  warn: console.warn,
  error: console.error,
  debug: console.debug,
};

const BRIDGE_MARKER = Symbol.for("spcode.consoleBridge.installed");
const CONSOLE_PREFIX = /^\[([^\]]{1,40})\]\s*/;

/**
 * 把 console.* 接入默认 sink（幂等）：已有代码无需逐行改造即可获得
 * 时间戳、文件落盘与 UI 拉取能力；消息自带的 [prefix] 提取为组件名。
 */
export function installConsoleBridge(component = "app"): void {
  const globalRef = globalThis as unknown as Record<symbol, boolean>;
  if (globalRef[BRIDGE_MARKER]) return;
  globalRef[BRIDGE_MARKER] = true;
  const wrap =
    (level: LogLevel, original: (...args: unknown[]) => void) =>
    (...args: unknown[]) => {
      const raw = args.map(stringify).join(" ");
      const matched = CONSOLE_PREFIX.exec(raw);
      // 终端输出由 sink 统一负责（走桥接前的原 console 引用），这里不再回拷，避免重复打印
      getDefaultLogSink().write({
        level,
        component: matched?.[1] ?? component,
        message: matched ? raw.slice(matched[0].length) : raw,
      });
      void original;
    };
  console.log = wrap("info", originalConsole.log);
  console.info = wrap("info", originalConsole.info);
  console.warn = wrap("warn", originalConsole.warn);
  console.error = wrap("error", originalConsole.error);
  console.debug = wrap("debug", originalConsole.debug);
}
