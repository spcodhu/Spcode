/**
 * Run Trace 框架：每个边界默认落结构化 span（JSONL），联调不再补日志。
 *
 * - traceId：轮次 trace 用 runId；IM 入站前置阶段用 im_<eventId>（未授权消息也可查）。
 * - 关联：trace_index.feishu_event_id ↔ runId ↔ 子进程 pid ↔ outbox ↔ 外部 messageId。
 * - 脱敏：密钥/token 按字段名与模式永不入 trace；文本默认截断，fullText 开关供调试。
 * - 写入失败不阻塞业务，只计数告警。
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { TraceLevel, TraceSpan } from "@spcode/shared/superagent";
import { newId } from "@spcode/superagent";

export interface TraceContext {
  traceId: string;
  conversationId?: string;
  runId?: string;
}

const contextStorage = new AsyncLocalStorage<TraceContext>();

/** 在 trace 上下文中执行：期间运维日志可自动带 traceId（WP4 接线）。 */
export function withTraceContext<T>(context: TraceContext, fn: () => T): T {
  return contextStorage.run(context, fn);
}

export function currentTraceContext(): TraceContext | undefined {
  return contextStorage.getStore();
}

const SENSITIVE_KEY = /(api[_-]?key|secret|token|password|authorization|credential|private[_-]?key)/i;
const SENSITIVE_VALUE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._-]{16,})/g;

function redactString(value: string): string {
  return value.replace(SENSITIVE_VALUE, "[REDACTED]");
}

function maskValue(key: string, value: unknown, fullText: boolean, depth = 0): unknown {
  if (SENSITIVE_KEY.test(key)) return "[REDACTED]";
  if (typeof value === "string") {
    const redacted = redactString(value);
    const limit = /command|cmd/i.test(key) ? 2000 : 500;
    if (!fullText && redacted.length > limit) return `${redacted.slice(0, limit)}…[truncated ${redacted.length} chars]`;
    return redacted;
  }
  if (Array.isArray(value)) {
    if (depth > 4) return "[depth-limit]";
    return value.slice(0, 50).map((item) => maskValue(key, item, fullText, depth + 1));
  }
  if (value && typeof value === "object") {
    if (depth > 4) return "[depth-limit]";
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 60)) {
      out[k] = maskValue(k, v, fullText, depth + 1);
    }
    return out;
  }
  return value;
}

export interface TraceEmitInput {
  traceId: string;
  stage: string;
  event: string;
  level?: TraceLevel;
  conversationId?: string;
  runId?: string;
  parentSpanId?: string;
  data?: Record<string, unknown>;
  durationMs?: number;
}

export interface TraceSpanHandle {
  spanId: string;
  end(event: string, data?: Record<string, unknown>, level?: TraceLevel): TraceSpan;
}

export interface TraceRecorderOptions {
  dir: string;
  fullText?: boolean;
  now?: () => number;
  /** 每条 span 落盘后回调（WSS 转发/健康计数等）；抛错不影响主流程 */
  onSpan?: (span: TraceSpan) => void;
}

/** traceId 来自内部生成或 API 入参；只允许字母数字下划线连字符，杜绝路径穿越。 */
function assertTraceId(traceId: string): void {
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(traceId)) throw new Error("Invalid traceId");
}

export class TraceRecorder {
  private readonly dir: string;
  private readonly fullText: boolean;
  private readonly now: () => number;
  private readonly onSpan?: (span: TraceSpan) => void;
  private readonly counts = new Map<string, number>();
  private writeFailures = 0;

  constructor(options: TraceRecorderOptions) {
    this.dir = options.dir;
    this.fullText = options.fullText ?? false;
    this.now = options.now ?? Date.now;
    this.onSpan = options.onSpan;
    mkdirSync(this.dir, { recursive: true });
  }

  getWriteFailures(): number {
    return this.writeFailures;
  }

  spanCount(traceId: string): number {
    return this.counts.get(traceId) ?? 0;
  }

  emit(input: TraceEmitInput): TraceSpan {
    assertTraceId(input.traceId);
    const span: TraceSpan = {
      ts: this.now(),
      traceId: input.traceId,
      spanId: newId("sp"),
      ...(input.parentSpanId ? { parentSpanId: input.parentSpanId } : {}),
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      stage: input.stage,
      event: input.event,
      level: input.level ?? "info",
      ...(input.data ? { data: maskValue("data", input.data, this.fullText) as Record<string, unknown> } : {}),
      ...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
    };
    this.counts.set(span.traceId, (this.counts.get(span.traceId) ?? 0) + 1);
    try {
      appendFileSync(join(this.dir, `${span.traceId}.jsonl`), `${JSON.stringify(span)}\n`, "utf8");
    } catch {
      this.writeFailures += 1;
    }
    try {
      this.onSpan?.(span);
    } catch {
      // 订阅方异常不影响 trace 主通道
    }
    return span;
  }

  /** 计时 span：start → end 自动带 durationMs。 */
  startSpan(input: Omit<TraceEmitInput, "durationMs">): TraceSpanHandle {
    const startedAt = this.now();
    const start = this.emit(input);
    return {
      spanId: start.spanId,
      end: (event, data, level) =>
        this.emit({
          ...input,
          event,
          ...(data ? { data } : {}),
          ...(level ? { level } : {}),
          parentSpanId: start.spanId,
          durationMs: this.now() - startedAt,
        }),
    };
  }

  read(traceId: string, options: { offset?: number; limit?: number } = {}): TraceSpan[] {
    assertTraceId(traceId);
    const file = join(this.dir, `${traceId}.jsonl`);
    if (!existsSync(file)) return [];
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    const offset = Math.max(options.offset ?? 0, 0);
    const limit = Math.min(Math.max(options.limit ?? 2000, 1), 10_000);
    const spans: TraceSpan[] = [];
    for (const line of lines.slice(offset, offset + limit)) {
      try {
        spans.push(JSON.parse(line) as TraceSpan);
      } catch {
        // 坏行跳过，不让单条脏数据毁掉整条 trace
      }
    }
    return spans;
  }

  removeTrace(traceId: string): void {
    assertTraceId(traceId);
    this.counts.delete(traceId);
    try {
      rmSync(join(this.dir, `${traceId}.jsonl`), { force: true });
    } catch {
      this.writeFailures += 1;
    }
  }
}

/** 测试/验收用：断言一条 trace 覆盖了全部必需边界阶段，缺哪个补哪个（框架内置，不是事后补日志）。 */
export function missingStages(spans: TraceSpan[], required: string[]): string[] {
  const present = new Set(spans.map((span) => span.stage));
  return required.filter((stage) => !present.has(stage));
}

/** V2 全链必需阶段（轮次 trace）。IM 前置阶段在 im_<eventId> trace 中另行断言。 */
export const REQUIRED_RUN_STAGES = [
  "message.persist",
  "run.queue",
  "run.start",
  "child.spawn",
  "session.open",
  "prompt.send",
  "pi.event",
  "run.end",
] as const;

export const REQUIRED_IM_STAGES = ["im.inbound", "im.gate", "im.dedup"] as const;
