import type { OutboxRecord, SourceStore } from "../../source-store.js";
import { type FeishuApi, FeishuApiError } from "./api.js";

function button(text: string, type: string, value: Record<string, unknown>): Record<string, unknown> {
  return { tag: "button", text: { tag: "plain_text", content: text }, type, value };
}

function card(title: string, template: string, elements: Record<string, unknown>[]): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: title }, template },
    elements,
  };
}

function markdown(content: string): Record<string, unknown> {
  return { tag: "div", text: { tag: "lark_md", content } };
}

export class InjectedOutboxFault extends Error {}

/**
 * 受理回执的口语化兜底：模型不可用/超时时使用。
 * 设计约束——机器人最多两条消息（受理 + 结果），受理这条要像人说话，不暴露 WorkItem 等内部概念。
 */
function fallbackAcceptedText(kind: string): string {
  return kind === "RESEARCH" ? "收到，这个调研我来做，有结果了直接发你。" : "收到，我看一下，马上回复你。";
}

export class OutboxDispatcher {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopping = false;

  constructor(
    readonly store: SourceStore,
    private readonly api: FeishuApi,
    private readonly options: {
      timeoutMs?: number;
      pollMs?: number;
      afterSend?: () => void;
      /**
       * 用模型生成口语化受理回执；返回 null/抛错时回落到内置模板。
       * 实现方需自带短超时（建议 ≤8s），不要吃掉发送超时预算。
       */
      composeAccepted?: (input: { kind: string; text: string }) => Promise<string | null>;
    } = {},
  ) {}

  start(): void {
    this.stopping = false;
    this.store.recoverSending();
    this.timer = setInterval(() => void this.dispatchOne(), this.options.pollMs ?? 1000);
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
    const record = this.store.claimOutbox();
    if (!record) return false;
    this.running = true;
    try {
      const send = this.send(record);
      let timeout: NodeJS.Timeout;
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
      this.store.markSent(record.id, result || record.externalId || "");
      return true;
    } catch (error) {
      if (error instanceof InjectedOutboxFault) throw error;
      if (this.stopping) return true;
      const cause = error instanceof Error ? error : new Error(String(error));
      if (
        (error instanceof FeishuApiError && error.options.timeout) ||
        /timeout|timed out|ETIMEDOUT/i.test(cause.message)
      ) {
        this.store.markUnknown(record.id, cause.message);
        // 迟到的 Promise 只记录日志，不把 UNKNOWN 擅自改成 SENT，也不重放。
        void Promise.resolve(this.sendLateObservation(record)).catch(() => {});
      } else if (error instanceof FeishuApiError && error.options.retryable && record.attemptCount < 8) {
        this.store.markRetry(record.id, cause.message);
      } else {
        this.store.markFailed(record.id, cause.message);
      }
      return true;
    } finally {
      this.running = false;
    }
  }

  private async send(record: OutboxRecord): Promise<string> {
    const payload = record.payload;
    if (record.kind.startsWith("admin.")) return this.sendAdmin(record);
    switch (record.kind) {
      case "digest.card":
        return this.api.sendCard(record.conversationId, this.digestCard(payload));
      case "group.accepted": {
        const automatic = payload.kind === "QUESTION" || payload.kind === "RESEARCH";
        if (automatic) {
          let text: string | null = null;
          if (this.options.composeAccepted) {
            text = await this.options
              .composeAccepted({ kind: String(payload.kind), text: String(payload.text ?? "") })
              .catch(() => null);
          }
          return this.api.replyText(payload.replyToMessageId, text ?? fallbackAcceptedText(String(payload.kind)));
        }
        return this.api.replyText(
          payload.replyToMessageId,
          "收到，这个任务我先做只读调研并拆解成计划，计划发出来你确认后我就开工。",
        );
      }
      case "workitem.accepted":
        return this.api.sendText(
          record.conversationId,
          `已生成 Trigger / WorkItem ${payload.workItemId}，不会跳过计划审批。`,
        );
      case "plan.pending":
        return this.api.sendCard(record.conversationId, this.planCard(payload));
      case "plan.resolved": {
        const row = this.planCardRow(payload.workItemId, record.conversationId);
        if (!row) return this.api.sendText(record.conversationId, this.planResolutionText(payload));
        await this.api.updateCard(row.message_id, this.planResolvedCard(payload));
        return row.message_id;
      }
      case "digest.resolved": {
        const row = this.store.db
          .prepare("SELECT message_id FROM feishu_cards WHERE digest_id = ? ORDER BY updated_at DESC LIMIT 1")
          .get(payload.digestId) as { message_id: string } | undefined;
        if (!row)
          return this.api.sendText(
            record.conversationId,
            `Issue 快照已${payload.resolution === "IGNORED" ? "忽略" : "处理"}`,
          );
        await this.api.updateCard(
          row.message_id,
          card("Spcode Issue 摘要", "grey", [
            markdown(`${payload.issue.title}\n\n当前快照已${payload.resolution === "IGNORED" ? "忽略" : "处理"}。`),
          ]),
        );
        return row.message_id;
      }
      case "workitem.completed":
        if (payload.kind === "QUESTION" || payload.kind === "RESEARCH") {
          const summary = String(payload.summary || "").trim();
          const lines = [`${payload.kind === "RESEARCH" ? "调研" : "问答"}完成：${payload.title}`];
          if (summary) lines.push("", summary.length > 1500 ? `${summary.slice(0, 1500)}…` : summary);
          if (payload.reportUrl) lines.push("", `完整报告：${payload.reportUrl}`);
          return this.api.sendText(record.conversationId, lines.join("\n"));
        }
        return this.api.sendText(
          record.conversationId,
          `WorkItem ${payload.workItemId} 已完成。\n本地 commit：${payload.commitSha}\n验证：${payload.tests ?? "见工作台"}\n不会自动 push 或 merge。`,
        );
      case "workitem.failed":
        return this.api.sendText(
          record.conversationId,
          `WorkItem ${payload.workItemId} 需要人工处理：${payload.error}`,
        );
      default:
        throw new FeishuApiError(`未知 Outbox 类型：${record.kind}`);
    }
  }

  private digestCard(payload: any): Record<string, unknown> {
    const issues = Array.isArray(payload.issues) ? payload.issues : [];
    if (issues.length === 0) {
      return card(`Spcode ${payload.repo} Issue 摘要`, "blue", [
        markdown("自上次成功游标以来没有新增或实质更新的 open Issue。"),
      ]);
    }
    const elements: Record<string, unknown>[] = [];
    for (const issue of issues) {
      elements.push(
        markdown(
          `**#${issue.number} ${issue.title}**\n作者：${issue.author} · ${issue.labels.join(", ") || "无标签"}\n${String(issue.body).slice(0, 500)}\n${issue.url}`,
        ),
      );
      elements.push({
        tag: "action",
        actions: [
          button("生成 Trigger", "primary", {
            action: "digest.trigger",
            digestId: payload.digestId,
            itemId: this.itemId(payload.digestId, issue.id),
            digestHash: payload.digestHash,
          }),
          button("忽略当前快照", "default", {
            action: "digest.ignore",
            digestId: payload.digestId,
            itemId: this.itemId(payload.digestId, issue.id),
            digestHash: payload.digestHash,
          }),
        ],
      });
    }
    return card(`Spcode ${payload.repo} Issue 摘要`, "blue", elements);
  }

  private planCard(payload: any, administrator = false): Record<string, unknown> {
    const content =
      `**${payload.title}**\n仓库：${payload.repo}\n需求：${String(payload.request ?? "").slice(0, 1200)}\n` +
      `baseSha：${payload.baseSha}\n范围：${payload.changeScope}\n验证：${payload.verification}\n` +
      `风险：${payload.risk || "见完整计划"}\nplanHash：${payload.planHash}` +
      (payload.content ? `\n\n**计划摘要**\n${String(payload.content).slice(0, 3000)}` : "");
    return card(administrator ? "超管审批 · 等待处理" : "Spcode 计划等待批准", "orange", [
      markdown(content),
      {
        tag: "action",
        actions: [
          button("同意并开始执行", "primary", {
            action: "plan.approve",
            workItemId: payload.workItemId,
            planId: payload.planId,
            planHash: payload.planHash,
          }),
          button("拒绝并终止", "danger", {
            action: "plan.reject",
            workItemId: payload.workItemId,
            planId: payload.planId,
            planHash: payload.planHash,
          }),
        ],
      },
    ]);
  }

  private async sendAdmin(record: OutboxRecord): Promise<string> {
    if (!this.api.sendPrivateCard) throw new FeishuApiError("当前飞书 Provider 不支持超管私聊卡片");
    const payload = record.payload;
    if (typeof payload.openId !== "string" || !payload.openId) throw new FeishuApiError("超管 openId 缺失");
    if (record.kind === "admin.plan.pending") {
      return this.api.sendPrivateCard(payload.openId, this.planCard(payload, true));
    }
    if (record.kind === "admin.plan.resolved") {
      const row = this.planCardRow(payload.workItemId, record.conversationId);
      if (row) {
        await this.api.updateCard(row.message_id, this.planResolvedCard(payload));
        return row.message_id;
      }
      return this.api.sendPrivateCard(payload.openId, this.planResolvedCard(payload));
    }
    if (record.kind === "admin.management") {
      return this.api.sendPrivateCard(
        payload.openId,
        card("Super Agent 管理端动态", "blue", [
          markdown(
            `**${payload.action}**\n时间：${new Date(payload.at).toLocaleString()}\n\n${JSON.stringify(payload.detail, null, 2).slice(0, 2500)}`,
          ),
        ]),
      );
    }
    const failed = record.kind === "admin.workitem.failed";
    return this.api.sendPrivateCard(
      payload.openId,
      card(failed ? "WorkItem 需要人工处理" : "WorkItem 已完成", failed ? "red" : "green", [
        markdown(
          `**${payload.title ?? payload.workItemId}**\n仓库：${payload.repo ?? "-"}\nWorkItem：${payload.workItemId}\n` +
            (failed
              ? `原因：${payload.error ?? "见工作台"}`
              : `${payload.kind === "QUESTION" || payload.kind === "RESEARCH" ? "回答" : "结果"}：${payload.summary ?? "见工作台"}\n本地 commit：${payload.commitSha ?? "无（只读任务）"}`),
        ),
      ]),
    );
  }

  private planCardRow(workItemId: string, conversationId: string): { message_id: string } | undefined {
    return this.store.db
      .prepare(
        `SELECT fc.message_id FROM feishu_cards fc JOIN outbox o ON o.id = fc.outbox_id
         WHERE fc.work_item_id = ? AND o.conversation_id = ? ORDER BY fc.updated_at DESC LIMIT 1`,
      )
      .get(workItemId, conversationId) as { message_id: string } | undefined;
  }

  private planResolutionText(payload: any): string {
    return payload.status === "APPROVED"
      ? `计划已批准，任务 ${payload.workItemId} 已开始执行。操作人：${payload.actorId ?? "unknown"}`
      : `计划已拒绝，任务 ${payload.workItemId} 已终止，不会执行。操作人：${payload.actorId ?? "unknown"}`;
  }

  private planResolvedCard(payload: any): Record<string, unknown> {
    const approved = payload.status === "APPROVED";
    return card(approved ? "计划已批准 · 开始执行" : "计划已拒绝 · 任务终止", approved ? "green" : "red", [
      markdown(
        `**${payload.title ?? payload.workItemId}**\n${this.planResolutionText(payload)}\n\n后续状态仍会同步到此会话。`,
      ),
    ]);
  }

  private itemId(digestId: string, externalId: string): string {
    const row = this.store.db
      .prepare("SELECT id FROM digest_items WHERE digest_id = ? AND external_id = ?")
      .get(digestId, externalId) as { id: string } | undefined;
    return row?.id ?? "";
  }

  private async sendLateObservation(record: OutboxRecord): Promise<void> {
    // Provider 对账钩子：没有 externalId 可证明时保持 UNKNOWN。真实 Provider 可凭资源标识查询。
    if (record.externalId)
      this.store.db.prepare("UPDATE outbox SET observed_status = 'NEEDS_REVIEW' WHERE id = ?").run(record.id);
  }
}
