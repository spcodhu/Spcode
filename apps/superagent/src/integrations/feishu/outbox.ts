/**
 * V2 Outbox 投递器：IM 消息可靠投递（同会话保序、退避重试、超时 UNKNOWN 不盲目重发）。
 * 移植 phase-2 投递骨架，卡片内容改为 V2 语义（受理/结果/确认/提问/通知）。
 *
 * IM 纪律：普通聊天仅一条文本；任务每轮最多两条（受理 + 结果）；不透出内部 ID 与状态机措辞。
 */

import type { OutboxRecord } from "@spcode/shared/superagent";
import type { SuperAgentStore } from "../../store.js";
import type { TraceRecorder } from "../../trace.js";
import { type FeishuApi, FeishuApiError } from "./api.js";

function button(text: string, type: string, value: Record<string, unknown>): Record<string, unknown> {
  return { tag: "button", text: { tag: "plain_text", content: text }, type, value };
}

export function card(title: string, template: string, elements: Record<string, unknown>[]): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: title }, template },
    elements,
  };
}

export function markdown(content: string): Record<string, unknown> {
  return { tag: "div", text: { tag: "lark_md", content } };
}

/** 任务受理回执：确认已进入执行状态后发送。 */
export function fallbackAcceptedText(queued: boolean): string {
  return queued ? "收到，我处理完手头这条就看。" : "收到，我来处理，有结果了直接发你。";
}

export interface OutboxOptions {
  timeoutMs?: number;
  pollMs?: number;
  /** unknown 记录对账宽限期：超时投递可能已送达，宽限后对账/重试，不永久阻塞保序队列 */
  reconcileGraceMs?: number;
  trace?: TraceRecorder;
  /** 发送后回调（测试故障注入） */
  afterSend?: () => void;
}

export class OutboxDispatcher {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopping = false;

  constructor(
    private readonly store: SuperAgentStore,
    private readonly api: FeishuApi,
    private readonly options: OutboxOptions = {},
  ) {}

  start(): void {
    this.stopping = false;
    this.store.recoverSending();
    this.timer = setInterval(() => void this.dispatchOne(), this.options.pollMs ?? 500);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const deadline = Date.now() + 2000;
    while (this.running && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  }

  async dispatchOne(): Promise<boolean> {
    if (this.running || this.stopping) return false;
    const record = this.store.claimOutbox(Date.now());
    if (!record) return this.reconcileUnknown();
    this.running = true;
    const traceId = typeof record.payload.traceId === "string" ? record.payload.traceId : `ob_${record.id}`;
    const span = this.options.trace?.startSpan({
      traceId,
      stage: "outbox.send",
      event: "start",
      conversationId: record.conversationId,
      data: { outboxId: record.id, kind: record.kind, attempts: record.attempts },
    });
    try {
      const send = this.send(record);
      let timeout: NodeJS.Timeout | undefined;
      const result = await Promise.race([
        send,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new FeishuApiError("飞书发送超时", { timeout: true })),
            this.options.timeoutMs ?? 30_000,
          );
        }),
      ]).finally(() => clearTimeout(timeout!));
      this.options.afterSend?.();
      if (this.stopping) return true;
      this.store.updateOutbox(record.id, { status: "sent", externalMessageId: result || record.externalMessageId });
      // 确认卡送达后回填 imMessageId，供终态更新
      if (record.kind === "confirmation" || record.kind === "question") {
        const confirmationId = record.payload.confirmationId;
        if (typeof confirmationId === "string" && result) {
          this.store.updateConfirmation(confirmationId, { imMessageId: result });
        }
      }
      span?.end("sent", { externalMessageId: result });
      return true;
    } catch (error) {
      if (this.stopping) return true;
      const cause = error instanceof Error ? error : new Error(String(error));
      if (
        (error instanceof FeishuApiError && error.options.timeout) ||
        /timeout|timed out|ETIMEDOUT/i.test(cause.message)
      ) {
        this.store.updateOutbox(record.id, { status: "unknown", lastError: cause.message });
        span?.end("unknown", { error: cause.message }, "warn");
      } else if (error instanceof FeishuApiError && error.options.retryable && record.attempts < 8) {
        const backoff = Math.min(record.attempts * 30_000, 300_000);
        this.store.updateOutbox(record.id, {
          status: "pending",
          nextRunAt: Date.now() + backoff,
          lastError: cause.message,
        });
        span?.end("retry", { error: cause.message, backoffMs: backoff }, "warn");
      } else {
        this.store.updateOutbox(record.id, { status: "failed", lastError: cause.message });
        span?.end("failed", { error: cause.message }, "error");
      }
      return true;
    } finally {
      this.running = false;
    }
  }

  /** unknown 对账：幂等终态更新直接重试；其余按历史消息对账 sent/bounded 重发/failed，绝不永久阻塞保序队列。 */
  async reconcileUnknown(): Promise<boolean> {
    if (this.running || this.stopping) return false;
    const now = Date.now();
    const record = this.store.listUnknownOutbox(now - (this.options.reconcileGraceMs ?? 30_000), 1)[0];
    if (!record) return false;
    this.running = true;
    const traceId = typeof record.payload.traceId === "string" ? record.payload.traceId : `ob_${record.id}`;
    const span = this.options.trace?.startSpan({
      traceId,
      stage: "outbox.reconcile",
      event: "start",
      conversationId: record.conversationId,
      data: { outboxId: record.id, kind: record.kind, attempts: record.attempts },
    });
    try {
      // 卡片更新是幂等 patch：无需对账，直接退避重试
      if (record.kind === "notice" && typeof record.payload.updateMessageId === "string" && record.payload.card) {
        if (record.attempts < 8) {
          // 幂等 patch 重试无需长退避：1s 起步，限流时随 attempts 递增
          const backoff = Math.min(record.attempts * 1_000, 30_000);
          this.store.updateOutbox(record.id, { status: "pending", nextRunAt: now + backoff });
          span?.end("retry", { backoffMs: backoff });
        } else {
          this.store.updateOutbox(record.id, { status: "failed", lastError: "终态更新重试耗尽" });
          span?.end("failed", {}, "error");
        }
        return true;
      }
      const delivered = await this.findDeliveredMessage(record);
      if (delivered) {
        this.store.updateOutbox(record.id, { status: "sent", externalMessageId: delivered });
        if (record.kind === "confirmation" || record.kind === "question") {
          const confirmationId = record.payload.confirmationId;
          if (typeof confirmationId === "string") {
            this.store.updateConfirmation(confirmationId, { imMessageId: delivered });
          }
        }
        span?.end("matched", { externalMessageId: delivered });
        return true;
      }
      // 对账未命中（或历史接口不可用）：bounded 重发，避免永久静默
      const resendBudget = record.kind === "confirmation" || record.kind === "question" ? 3 : 2;
      if (record.attempts < resendBudget) {
        this.store.updateOutbox(record.id, { status: "pending", nextRunAt: now });
        span?.end("resend", { attempts: record.attempts });
      } else {
        this.store.updateOutbox(record.id, { status: "failed", lastError: "对账未命中且重发预算耗尽" });
        span?.end("failed", {}, "error");
      }
      return true;
    } finally {
      this.running = false;
    }
  }

  /** 对账 unknown 记录是否实际已送达：确认/提问卡按 rawContent 的 confirmationId 匹配，文本精确匹配、结果卡前缀匹配。 */
  private async findDeliveredMessage(record: OutboxRecord): Promise<string | null> {
    if (!this.api.listMessages) return null;
    const payload = record.payload;
    const chatId = String(payload.chatId ?? record.conversationId);
    try {
      const history = await this.api.listMessages(chatId, { startTime: record.createdAt - 60_000, maxItems: 100 });
      for (const item of history) {
        if (!item.fromBot) continue;
        if (record.kind === "confirmation" || record.kind === "question") {
          const confirmationId = payload.confirmationId;
          if (
            typeof confirmationId === "string" &&
            (item.rawContent ?? "").includes(`"confirmationId":"${confirmationId}"`)
          ) {
            return item.messageId;
          }
          continue;
        }
        const text = String(payload.text ?? "");
        if (!text) continue;
        if (record.kind === "result") {
          // 卡片 content 是 JSON 字符串：换行等被转义，用转义后的前缀匹配
          const needle = JSON.stringify(text.slice(0, 200)).slice(1, -1);
          if ((item.rawContent ?? "").includes(needle)) return item.messageId;
          continue;
        }
        if (item.text === text) return item.messageId;
      }
    } catch {
      // 历史接口不可用/权限缺失：降级 bounded 重发
    }
    return null;
  }

  private async send(record: OutboxRecord): Promise<string> {
    const payload = record.payload;
    const chatId = String(payload.chatId ?? record.conversationId);
    const replyTo = typeof payload.replyTo === "string" ? payload.replyTo : undefined;
    switch (record.kind) {
      case "ack":
      case "notice": {
        if (typeof payload.updateMessageId === "string" && payload.card) {
          await this.api.updateCard(payload.updateMessageId, payload.card as Record<string, unknown>);
          return payload.updateMessageId;
        }
        const text = String(payload.text ?? "");
        return replyTo ? this.api.replyText(replyTo, text) : this.api.sendText(chatId, text);
      }
      case "result": {
        const built = resultCard(payload);
        return replyTo ? this.api.replyCard(replyTo, built) : this.api.sendCard(chatId, built);
      }
      case "confirmation": {
        const built = confirmationCard(payload);
        return replyTo ? this.api.replyCard(replyTo, built) : this.api.sendCard(chatId, built);
      }
      case "question": {
        const built = questionCard(payload);
        return replyTo ? this.api.replyCard(replyTo, built) : this.api.sendCard(chatId, built);
      }
      default:
        throw new FeishuApiError(`未知 Outbox 类型：${record.kind}`);
    }
  }
}

export function resultCard(payload: Record<string, unknown>): Record<string, unknown> {
  const failed = payload.status === "failed" || payload.status === "interrupted";
  const text = String(payload.text ?? "").trim();
  const lines = [
    text ? (text.length > 1500 ? `${text.slice(0, 1500)}…` : text) : failed ? "执行中断，详见控制台。" : "已完成。",
  ];
  const links = Array.isArray(payload.links) ? (payload.links as Array<{ name: string; url: string }>) : [];
  if (links.length) {
    lines.push("", "**产物**");
    for (const link of links.slice(0, 10)) lines.push(`- [${link.name}](${link.url})`);
  }
  const elements: Record<string, unknown>[] = [markdown(lines.join("\n"))];
  if (typeof payload.detailUrl === "string" && payload.detailUrl) {
    elements.push({
      tag: "action",
      actions: [
        {
          tag: "button",
          text: { tag: "plain_text", content: "完整过程与详情" },
          type: "default",
          url: payload.detailUrl,
        },
      ],
    });
  }
  return card(failed ? "任务需要人工处理" : "任务结果", failed ? "red" : "green", elements);
}

export function confirmationCard(payload: Record<string, unknown>): Record<string, unknown> {
  const toolName = String(payload.toolName ?? "操作");
  const risk = String(payload.risk ?? "outward");
  const command =
    payload.args && typeof payload.args === "object" && "command" in (payload.args as Record<string, unknown>)
      ? String((payload.args as Record<string, unknown>).command ?? "")
      : "";
  const lines = [
    `执行中需要你确认一步**${risk === "danger" ? "高风险" : "外向"}操作**：`,
    `工具：${toolName}`,
    command ? `命令：\`${command.slice(0, 600)}\`` : "",
    "",
    "同意后继续执行；拒绝或超时（10 分钟）将按拒绝收尾。",
  ].filter(Boolean);
  return card("等待确认", "orange", [
    markdown(lines.join("\n")),
    {
      tag: "action",
      actions: [
        button("同意执行", "primary", {
          action: "confirmation.decide",
          confirmationId: payload.confirmationId,
          approved: "true",
        }),
        button("拒绝", "danger", {
          action: "confirmation.decide",
          confirmationId: payload.confirmationId,
          approved: "false",
        }),
      ],
    },
  ]);
}

export function confirmationResolvedCard(payload: Record<string, unknown>): Record<string, unknown> {
  const status = String(payload.status ?? "expired");
  const title =
    status === "approved" ? "已同意 · 继续执行" : status === "denied" ? "已拒绝 · 按拒绝收尾" : "已超时 · 按拒绝收尾";
  return card(title, status === "approved" ? "green" : "grey", [
    markdown(`操作：${String(payload.toolName ?? "操作")}\n裁决人：${String(payload.decidedBy ?? "-")}`),
  ]);
}

export function questionCard(payload: Record<string, unknown>): Record<string, unknown> {
  const questions = Array.isArray(payload.questions)
    ? (payload.questions as Array<{ id: string; question: string; options?: string[] }>)
    : [];
  const first = questions[0];
  const elements: Record<string, unknown>[] = [markdown(first?.question ?? "需要你补充信息")];
  if (first?.options?.length) {
    elements.push({
      tag: "action",
      actions: first.options.slice(0, 6).map((option) =>
        button(option, "default", {
          action: "question.answer",
          confirmationId: payload.confirmationId,
          answer: option,
        }),
      ),
    });
  }
  elements.push(markdown("也可以直接回复本话题给出答案。"));
  return card("需要你的回答", "blue", elements);
}
