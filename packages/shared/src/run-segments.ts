/**
 * 双端共用的执行过程段流纯 reducer：pi 事件 → RunProcessSegment[]。
 * 服务端据此累积并持久化轮次过程（activity.segments），Web 实时活动用同一 reducer 累积，
 * 渲染复用 @spcode/ui 的 RunActivityTimeline（与桌面端同款时间线）。
 *
 * 语义镜像桌面 store 的最小集：工具 start/update/end、text/thinking delta、message_end 回填。
 * 原位修改传入的 segments（调用方拥有数组）；Web 侧靠替换外层 live 对象触发渲染。
 */

import type { RemoteToolCall } from "./remote.js";

export type RunProcessSegment =
  | { kind: "thinking"; id: string; text: string; done: boolean }
  | { kind: "text"; id: string; text: string }
  | { kind: "tools"; id: string; calls: RemoteToolCall[] };

/** 单工具输出上限（与 RunActivityTimeline 展示截断一致） */
export const RUN_SEGMENT_OUTPUT_CHARS = 4000;
/** 工具参数字符串字段上限（write/edit 大内容不整段落库） */
export const RUN_SEGMENT_ARGS_CHARS = 2000;
/** 单思考段上限（保留尾部） */
export const RUN_SEGMENT_THINKING_CHARS = 8000;
/** 持久化总量上限：超限从最旧段开始收紧输出/思考 */
export const RUN_SEGMENTS_TOTAL_CHARS = 150_000;

function extractResultText(result: unknown): string {
  if (result == null) return "";
  if (typeof result === "string") return result;
  const content = (result as { content?: unknown }).content;
  if (Array.isArray(content)) {
    return (content as Array<{ type?: string; text?: string }>)
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text)
      .join("\n");
  }
  try {
    return JSON.stringify(result).slice(0, RUN_SEGMENT_OUTPUT_CHARS);
  } catch {
    return String(result);
  }
}

function capOutput(text: string): string {
  return text.length > RUN_SEGMENT_OUTPUT_CHARS ? `${text.slice(0, RUN_SEGMENT_OUTPUT_CHARS)}…` : text;
}

/** 参数字符串字段截断（保留 path/command 等摘要字段可读） */
export function capToolArgs(args: unknown): unknown {
  if (!args || typeof args !== "object") return args;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    out[key] =
      typeof value === "string" && value.length > RUN_SEGMENT_ARGS_CHARS
        ? `${value.slice(0, RUN_SEGMENT_ARGS_CHARS)}…`
        : value;
  }
  return out;
}

function findCall(segments: RunProcessSegment[], id: string): RemoteToolCall | undefined {
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!;
    if (seg.kind !== "tools") continue;
    const call = seg.calls.find((c) => c.id === id);
    if (call) return call;
  }
  return undefined;
}

function appendDelta(segments: RunProcessSegment[], kind: "text" | "thinking", delta: string): void {
  const last = segments[segments.length - 1];
  if (last?.kind === kind) {
    last.text = kind === "thinking" ? (last.text + delta).slice(-RUN_SEGMENT_THINKING_CHARS) : last.text + delta;
    return;
  }
  if (kind === "thinking") {
    segments.push({
      kind,
      id: `thinking:${segments.length}`,
      text: delta.slice(-RUN_SEGMENT_THINKING_CHARS),
      done: false,
    });
  } else {
    segments.push({ kind, id: `text:${segments.length}`, text: delta });
  }
}

/** 将一条 pi 事件累积进 segments；未知事件类型忽略。 */
export function applyRunSegmentEvent(segments: RunProcessSegment[], event: Record<string, unknown>): void {
  const type = String(event.type ?? "");
  if (type === "message_update") {
    const ame = event.assistantMessageEvent as { type?: string; delta?: string } | undefined;
    if (ame?.type === "text_delta" && ame.delta) appendDelta(segments, "text", ame.delta);
    else if (ame?.type === "thinking_delta" && ame.delta) appendDelta(segments, "thinking", ame.delta);
    return;
  }
  if (type === "message_end") {
    const msg = event.message as { role?: string; content?: unknown } | undefined;
    if (msg?.role !== "assistant") return;
    for (const seg of segments) if (seg.kind === "thinking") seg.done = true;
    if (!Array.isArray(msg.content)) return;
    const blocks = msg.content as Array<{ type?: string; text?: string; thinking?: string }>;
    // 无流式 delta 时回填正文/思考（非流式模型或历史回放）
    if (!segments.some((s) => s.kind === "text" && s.text.trim())) {
      const texts = blocks.filter((b) => b.type === "text" && b.text).map((b) => b.text!);
      if (texts.length) segments.push({ kind: "text", id: `text:${segments.length}`, text: texts.join("\n\n") });
    }
    if (!segments.some((s) => s.kind === "thinking" && s.text.trim())) {
      const thoughts = blocks.filter((b) => b.type === "thinking" && b.thinking).map((b) => b.thinking!);
      if (thoughts.length) {
        segments.push({
          kind: "thinking",
          id: `thinking:${segments.length}`,
          text: thoughts.join("\n\n").slice(-RUN_SEGMENT_THINKING_CHARS),
          done: true,
        });
      }
    }
    return;
  }
  if (type === "tool_execution_start") {
    const call: RemoteToolCall = {
      id: String(event.toolCallId ?? `t${segments.length}`),
      name: String(event.toolName ?? "tool"),
      args: capToolArgs(event.args),
      status: "running",
      output: "",
    };
    const last = segments[segments.length - 1];
    if (last?.kind === "tools") last.calls.push(call);
    else segments.push({ kind: "tools", id: `tools:${call.id}`, calls: [call] });
    return;
  }
  if (type === "tool_execution_update") {
    const call = findCall(segments, String(event.toolCallId ?? ""));
    if (call) call.output = capOutput(extractResultText((event as { partialResult?: unknown }).partialResult));
    return;
  }
  if (type === "tool_execution_end") {
    const call = findCall(segments, String(event.toolCallId ?? ""));
    if (!call) return;
    call.status = event.isError ? "error" : "done";
    const result = (event as { result?: unknown }).result;
    call.output = capOutput(extractResultText(result));
    const patch = (result as { details?: { patch?: unknown } } | null)?.details?.patch;
    if (typeof patch === "string" && patch) call.patch = patch;
    return;
  }
}

/** 持久化前总量收紧：超限从最旧段开始把输出/思考截到 500 字符。 */
export function capRunSegments(segments: RunProcessSegment[]): RunProcessSegment[] {
  let total = segments.reduce((n, seg) => n + JSON.stringify(seg).length, 0);
  if (total <= RUN_SEGMENTS_TOTAL_CHARS) return segments;
  for (const seg of segments) {
    if (total <= RUN_SEGMENTS_TOTAL_CHARS) break;
    if (seg.kind === "thinking" && seg.text.length > 500) {
      total -= seg.text.length - 500;
      seg.text = `${seg.text.slice(0, 500)}…`;
    } else if (seg.kind === "tools") {
      for (const call of seg.calls) {
        if (total <= RUN_SEGMENTS_TOTAL_CHARS) break;
        if (call.output.length > 500) {
          total -= call.output.length - 500;
          call.output = `${call.output.slice(0, 500)}…`;
        }
      }
    }
  }
  return segments;
}
