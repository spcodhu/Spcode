/**
 * 事件聚合器：bridge 的全量 HostEvent → 远程协议 RemoteEvent。
 *
 * - session.event（pi 原生流式事件）按需转成远程输出：
 *   text_delta / thinking_delta 按 400ms 窗口聚合；message_end(role=user) 以完整 user chunk 即时下发；
 *   agent_start / agent_settled 映射为 session.status（running / idle）。
 * - todo / usage / renamed / planmode 等结构化事件直接映射；
 *   permission.request / question.request 原样透传（含 risk 级别）；
 *   permission.resolved 透传（双端撤卡，见 4.3 / M3）。
 * - 非文本事件到达前先 flush 挂起的文本缓冲，保证事件时序。
 */

import type { HostEvent, RemoteEvent, RemoteToolCall } from "@spcode/shared";
import { historyToRemoteChunks, remoteToolPatch, remoteToolResultText } from "@spcode/shared/remote-history";

const DEFAULT_WINDOW_MS = 400;

type ChunkKind = "text" | "thinking";

interface PendingChunk {
  kind: ChunkKind;
  text: string;
  timer: ReturnType<typeof setTimeout>;
}

export interface RemoteEventAggregatorOptions {
  windowMs?: number;
  emit: (event: RemoteEvent) => void;
}

export class RemoteEventAggregator {
  private readonly windowMs: number;
  private readonly emit: (event: RemoteEvent) => void;
  private readonly pending = new Map<string, PendingChunk>();
  private readonly tools = new Map<string, Map<string, RemoteToolCall>>();
  private readonly seqs = new Map<string, number>();

  constructor(opts: RemoteEventAggregatorOptions) {
    this.windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
    this.emit = opts.emit;
  }

  handle(event: HostEvent): void {
    switch (event.type) {
      case "session.event":
        this.handleSessionEvent(event.sessionId, event.event);
        break;
      case "session.todo":
        this.flush(event.sessionId);
        this.emit({ type: "session.todo", sessionId: event.sessionId, todos: event.todos });
        break;
      case "session.usage":
        this.flush(event.sessionId);
        this.emit({ type: "session.usage", sessionId: event.sessionId, usage: event.usage });
        break;
      case "session.renamed":
        this.flush(event.sessionId);
        this.emit({ type: "session.renamed", sessionId: event.sessionId, title: event.title });
        break;
      case "session.model":
        this.flush(event.sessionId);
        this.emit({
          type: "session.model",
          sessionId: event.sessionId,
          model: event.model,
          thinkingLevel: event.thinkingLevel,
          supportedThinkingLevels: event.supportedThinkingLevels,
        });
        break;
      case "session.planmode":
        this.flush(event.sessionId);
        this.emit({ type: "session.planmode", sessionId: event.sessionId, enabled: event.enabled });
        break;
      case "session.plan":
        // WritePlan 落盘：移动端据此更新会话的 planFile（「查看计划」入口）
        this.flush(event.sessionId);
        this.emit({ type: "session.plan", sessionId: event.sessionId, path: event.path });
        break;
      case "session.permissionmode":
        this.flush(event.sessionId);
        this.emit({ type: "session.permissionmode", sessionId: event.sessionId, mode: event.mode });
        break;
      case "permission.request":
        this.flush(event.request.sessionId);
        this.emit({ type: "permission.request", request: event.request });
        this.emit({ type: "session.status", sessionId: event.request.sessionId, status: "waiting_permission" });
        break;
      case "permission.resolved":
        // 双端撤卡：任一端裁决后透传给全部远程端，对端关闭同 requestId 的批准卡
        this.emit({
          type: "permission.resolved",
          requestId: event.requestId,
          approved: event.approved,
          by: event.by,
        });
        break;
      case "question.request":
        this.flush(event.request.sessionId);
        this.emit({ type: "question.request", request: event.request });
        break;
      case "question.resolved":
        // 与权限同语义的双端撤卡（评审 R3-C11）：任一端回答/超时后对端撤下提问卡
        this.emit({ type: "question.resolved", requestId: event.requestId });
        break;
      case "schedule.fired":
        this.emit({ type: "schedule.fired", taskId: event.taskId, name: event.name, sessionId: event.sessionId });
        break;
      case "sessions.changed":
        this.emit({ type: "sessions.changed" });
        break;
      default:
        // history / ready / response / host.error 不透传给远程端
        break;
    }
  }

  private handleSessionEvent(sessionId: string, raw: unknown): void {
    const e = raw as {
      type?: string;
      assistantMessageEvent?: { type?: string; delta?: string };
    } | null;
    if (!e || typeof e.type !== "string") return;
    if (e.type === "message_end") {
      const message = (e as { message?: unknown }).message;
      if ((message as { role?: unknown } | null)?.role === "user") {
        // 与历史读取共用文本提取；join("") 还原历史分页器的 8KB 安全切片，不产生额外换行。
        const text = historyToRemoteChunks([message])
          .filter((chunk) => chunk.kind === "user")
          .map((chunk) => chunk.chunk)
          .join("");
        if (text) {
          this.flush(sessionId);
          this.emitChunk(sessionId, "user", text);
        }
      }
      return;
    }
    if (e.type === "message_update" && e.assistantMessageEvent) {
      const ame = e.assistantMessageEvent;
      if (ame.type === "text_delta" && ame.delta) this.append(sessionId, "text", ame.delta);
      else if (ame.type === "thinking_delta" && ame.delta) this.append(sessionId, "thinking", ame.delta);
      return;
    }
    if (e.type === "tool_execution_start") {
      const toolCallId = (e as { toolCallId?: unknown }).toolCallId;
      const toolName = (e as { toolName?: unknown }).toolName;
      if (typeof toolCallId !== "string" || typeof toolName !== "string") return;
      this.flush(sessionId);
      const tool: RemoteToolCall = {
        id: toolCallId,
        name: toolName,
        args: (e as { args?: unknown }).args,
        status: "running",
        output: "",
      };
      let calls = this.tools.get(sessionId);
      if (!calls) {
        calls = new Map();
        this.tools.set(sessionId, calls);
      }
      calls.set(toolCallId, tool);
      this.emitTool(sessionId, tool);
      return;
    }
    if (e.type === "tool_execution_update" || e.type === "tool_execution_end") {
      const toolCallId = (e as { toolCallId?: unknown }).toolCallId;
      if (typeof toolCallId !== "string") return;
      const current = this.tools.get(sessionId)?.get(toolCallId);
      if (!current) return;
      this.flush(sessionId);
      if (e.type === "tool_execution_update") {
        current.output = remoteToolResultText((e as { partialResult?: unknown }).partialResult);
      } else {
        const result = (e as { result?: unknown }).result;
        current.status = (e as { isError?: unknown }).isError === true ? "error" : "done";
        current.output = remoteToolResultText(result);
        const patch = remoteToolPatch(result);
        if (patch) current.patch = patch;
      }
      this.emitTool(sessionId, current);
      return;
    }
    if (e.type === "agent_start") {
      this.flush(sessionId);
      this.emit({ type: "session.status", sessionId, status: "running" });
      return;
    }
    if (e.type === "agent_settled") {
      this.flush(sessionId);
      this.emit({ type: "session.status", sessionId, status: "idle" });
    }
  }

  private append(sessionId: string, kind: ChunkKind, delta: string): void {
    const cur = this.pending.get(sessionId);
    // text / thinking 交替时先冲刷，保证两类增量不混在同一 chunk 且时序正确
    if (cur && cur.kind !== kind) this.flush(sessionId);
    const buf = this.pending.get(sessionId);
    if (buf) {
      buf.text += delta;
      return;
    }
    const timer = setTimeout(() => this.flush(sessionId), this.windowMs);
    this.pending.set(sessionId, { kind, text: delta, timer });
  }

  /** 冲刷某会话的挂起文本缓冲（若无则空操作）；seq 每会话从 0 单调递增 */
  flush(sessionId: string): void {
    const buf = this.pending.get(sessionId);
    if (!buf) return;
    clearTimeout(buf.timer);
    this.pending.delete(sessionId);
    this.emitChunk(sessionId, buf.kind, buf.text);
  }

  /** 用户完整消息与助手增量共享同一 seq，确保实时、离线补拉和历史高水位能对齐。 */
  private emitChunk(sessionId: string, kind: "user" | ChunkKind, text: string): void {
    const seq = this.seqs.get(sessionId) ?? 0;
    this.seqs.set(sessionId, seq + 1);
    this.emit({ type: "session.output", sessionId, chunk: text, kind, seq });
  }

  /** 工具快照共享输出 seq；移动端按 tool.id 覆盖此前快照，断线补拉也走同一逻辑。 */
  private emitTool(sessionId: string, tool: RemoteToolCall): void {
    const seq = this.seqs.get(sessionId) ?? 0;
    this.seqs.set(sessionId, seq + 1);
    this.emit({ type: "session.output", sessionId, chunk: "", kind: "tool", tool: { ...tool }, seq });
  }

  flushAll(): void {
    for (const sessionId of [...this.pending.keys()]) this.flush(sessionId);
  }

  /** 停止时清理全部定时器（不再 emit） */
  dispose(): void {
    for (const buf of this.pending.values()) clearTimeout(buf.timer);
    this.pending.clear();
  }
}
