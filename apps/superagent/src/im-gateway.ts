/**
 * 飞书 IM Gateway：授权群 @ 与授权私聊 → 会话引擎；回复/确认卡经 Outbox 可靠投递。
 *
 * - Gate 确定性授权（移植 isAuthorizedSource 语义）；未授权消息落 im_events 供一键加白。
 * - 会话映射：普通群共享一个会话，话题群按 threadId 独立，私聊按 operator 持久。
 * - 普通聊天只回一条文本；首次工具调用才进入任务模式，发送受理回执与结果卡。
 * - 全链 trace：im.inbound/im.gate/im.dedup 落 im_<eventId>，受理之后落轮次 trace。
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type {
  Confirmation,
  Conversation,
  ConversationSource,
  OutboxKind,
  Run,
  SuperAgentConfig,
  WireAttachment,
} from "@spcode/shared/superagent";
import {
  buildGroupContextBlock,
  feishuConversationTarget,
  isAuthorizedGroupContext,
  isAuthorizedGroupMessage,
  isAuthorizedPrivateMessage,
  newId,
  prefixGroupMessage,
} from "@spcode/superagent";
import type { ConfigCenter } from "./config-center.js";
import type { ConversationService, RunOutcome } from "./conversations.js";
import type {
  FeishuApi,
  FeishuCardAction,
  FeishuChatMember,
  FeishuChatOption,
  FeishuInboundMessage,
  InboundAttachment,
} from "./integrations/feishu/api.js";
import { FeishuApiError, LarkFeishuApi } from "./integrations/feishu/api.js";
import type { InboundResource } from "./integrations/feishu/content.js";
import { confirmationResolvedCard, fallbackAcceptedText, OutboxDispatcher } from "./integrations/feishu/outbox.js";
import { createShareLink } from "./share.js";
import type { SuperAgentStore } from "./store.js";
import type { TraceRecorder } from "./trace.js";
import { contextUploadPrefix, mimeOf, saveContextUploads } from "./workspace.js";

/** 单次回补资源下载总量上限，避免 @ 触发时集中网络开销。 */
const MAX_BACKFILL_DOWNLOADS = 20;
/** 单条上下文消息最多处理的资源数（与 IM 适配层对齐）。 */
const MAX_CONTEXT_RESOURCES = 9;
/** 每轮直送上下文图片张数上限（最新优先）。 */
const MAX_CONTEXT_IMAGES = 4;
/** 直送单张上下文图片原始大小上限。 */
const MAX_CONTEXT_IMAGE_BYTES = 5 * 1024 * 1024;
/** 直送上下文图片总量上限。 */
const MAX_CONTEXT_IMAGES_TOTAL_BYTES = 10 * 1024 * 1024;

/** 上下文附件附注：落盘成功用真实路径（模型可 read 查看），失败保留占位。 */
function contextResourceNote(kind: "image" | "file", name: string | undefined, fileName: string | null): string {
  if (!fileName) return kind === "image" ? "[图片]" : `[文件] ${name ?? ""}`;
  return kind === "image"
    ? `[图片] 已存工作区 uploads/${fileName}（read 工具可查看内容）`
    : `[文件] ${name ?? fileName} 已存工作区 uploads/${fileName}`;
}

export interface ImGatewayDeps {
  store: SuperAgentStore;
  trace: TraceRecorder;
  service: ConversationService;
  config: () => SuperAgentConfig;
  configCenter: ConfigCenter;
  apiFactory?: (config: { appId: string; appSecret: string; botOpenId: string }) => Promise<FeishuApi>;
  now?: () => number;
}

export class ImGateway {
  private api: FeishuApi | null = null;
  private dispatcher: OutboxDispatcher | null = null;
  private connected = false;
  private signature = "";
  private starting = false;
  /** 会话 → 最近触发消息：结果/确认卡回复到原消息（话题内聚） */
  private readonly lastTrigger = new Map<string, string>();
  /** 轮次 → 飞书触发消息：排队时也不会把受理/结果回复到后一条消息。 */
  private readonly runTriggers = new Map<string, { chatId: string; replyTo: string }>();
  /** 已进入任务模式的轮次：受理回执每轮最多一次。 */
  private readonly acknowledgedRuns = new Set<string>();

  constructor(private readonly deps: ImGatewayDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private configSignature(): string {
    const feishu = this.deps.configCenter.feishuConfig();
    const config = this.deps.config();
    return JSON.stringify([feishu, config.allowedChats, config.authorizedOperators]);
  }

  async start(): Promise<void> {
    if (this.starting) return;
    this.starting = true;
    try {
      const feishu = this.deps.configCenter.feishuConfig();
      if (!feishu) {
        this.connected = false;
        // 记录“未配置”快照，否则清除后恢复同一组密钥会被误判为无需重连。
        this.signature = this.configSignature();
        return;
      }
      const factory = this.deps.apiFactory ?? ((config) => LarkFeishuApi.create(config));
      const api = await factory(feishu);
      api.onMessage((message) => this.handleMessage(message));
      api.onCardAction((action) => this.handleCard(action));
      await api.start();
      this.api = api;
      this.dispatcher = new OutboxDispatcher(this.deps.store, api, { trace: this.deps.trace });
      this.dispatcher.start();
      this.connected = true;
      this.signature = this.configSignature();
      console.info("[feishu] 长连接已建立");
    } finally {
      this.starting = false;
    }
  }

  async stop(): Promise<void> {
    await this.dispatcher?.stop();
    await this.api?.stop();
    this.dispatcher = null;
    this.api = null;
    this.connected = false;
  }

  /** 配置/密钥变更后热重载（签名变化才重连）。 */
  reload(): void {
    if (this.configSignature() === this.signature) return;
    void (async () => {
      await this.stop();
      await this.start();
    })();
  }

  status(): Record<string, unknown> {
    const feishu = this.deps.configCenter.feishuConfig();
    return {
      enabled: !!feishu,
      connected: this.connected,
      botOpenId: feishu?.botOpenId ?? null,
      allowedChats: this.deps.config().allowedChats,
      authorizedOperators: this.deps.config().authorizedOperators,
      recentUnauthorized: this.deps.store.recentUnauthorized(20),
    };
  }

  async test(chatId: string): Promise<{ ok: boolean; messageId?: string; error?: string }> {
    if (!this.api) return { ok: false, error: "飞书未连接" };
    try {
      const messageId = await this.api.sendText(chatId, "Super Agent 连接测试 ✅");
      return { ok: true, messageId };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async listChats(): Promise<FeishuChatOption[]> {
    if (!this.api?.listChats) {
      throw new FeishuApiError("飞书未连接或当前适配器不支持群列表", { code: "IM_UNAVAILABLE" });
    }
    try {
      return await this.api.listChats();
    } catch (error) {
      if (error instanceof FeishuApiError) throw error;
      throw new FeishuApiError(error instanceof Error ? error.message : String(error), { code: "IM_UNAVAILABLE" });
    }
  }

  async listChatMembers(chatId: string): Promise<FeishuChatMember[]> {
    if (!this.api?.listChatMembers) {
      throw new FeishuApiError("飞书未连接或当前适配器不支持群成员列表", { code: "IM_UNAVAILABLE" });
    }
    try {
      return await this.api.listChatMembers(chatId);
    } catch (error) {
      if (error instanceof FeishuApiError) throw error;
      throw new FeishuApiError(error instanceof Error ? error.message : String(error), { code: "IM_UNAVAILABLE" });
    }
  }

  // -------------------------------------------------------------------------
  // 入站消息
  // -------------------------------------------------------------------------

  async handleMessage(message: FeishuInboundMessage): Promise<void> {
    const config = this.deps.config();
    const feishu = this.deps.configCenter.feishuConfig();
    const enabled = !!feishu;
    const text = message.text
      .replace(/@_user_\d+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const attachments = message.attachments ?? [];
    const attachmentNote = attachments
      .map((attachment) => (attachment.mimeType.startsWith("image/") ? "[图片]" : `[文件] ${attachment.name}`))
      .join(" ");
    // 展示文本：无文字附件消息也能形成标题/摘要/受理语
    let displayText = [text, attachmentNote].filter(Boolean).join(" ").trim();
    const mentionedBot = message.mentions.some((mention) => mention.openId === feishu?.botOpenId);
    const imTraceId = `im_${message.eventId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 100)}`;
    this.deps.trace.emit({
      traceId: imTraceId,
      stage: "im.inbound",
      event: "received",
      data: {
        eventId: message.eventId,
        messageId: message.messageId,
        chatId: message.chatId,
        chatType: message.chatType,
        operatorOpenId: message.operatorOpenId,
        messageType: message.messageType ?? "text",
        attachmentCount: attachments.length,
        unsupportedType: message.unsupportedType,
        mentions: message.mentions.map((mention) => mention.openId),
        text: displayText,
      },
    });
    // 纯 @ 消息（无文字无附件）不再静默丢弃：合成展示文本后走触发链路
    if (!displayText && !message.unsupportedType && !mentionedBot) return;
    if (!displayText && mentionedBot) displayText = "@机器人";
    const triggerAuthorized =
      message.chatType === "p2p"
        ? isAuthorizedPrivateMessage({
            enabled,
            operatorId: message.operatorOpenId,
            authorizedOperators: config.authorizedOperators,
            fromBot: message.fromBot,
          })
        : isAuthorizedGroupMessage({
            enabled,
            chatId: message.chatId,
            operatorId: message.operatorOpenId,
            allowedChats: config.allowedChats,
            authorizedOperators: config.authorizedOperators,
            mentionedBot,
            fromBot: message.fromBot,
          });
    // 免@背景上下文（与触发互斥）：只累积上下文，绝不触发轮次或回复
    const contextEligible =
      message.chatType === "group" &&
      isAuthorizedGroupContext({
        enabled,
        receiveAllGroupMessages: config.receiveAllGroupMessages,
        chatId: message.chatId,
        allowedChats: config.allowedChats,
        fromBot: message.fromBot,
        mentionedBot,
      });
    const authorized = triggerAuthorized || contextEligible;
    this.deps.trace.emit({
      traceId: imTraceId,
      stage: "im.gate",
      event: authorized ? "pass" : "deny",
      level: authorized ? "info" : "warn",
      data: {
        enabled,
        mentionedBot,
        kind: contextEligible ? "context" : triggerAuthorized ? "trigger" : "deny",
        chatAllowed: config.allowedChats.includes(message.chatId),
        operatorAllowed: config.authorizedOperators.includes(message.operatorOpenId),
        fromBot: message.fromBot,
        chatType: message.chatType,
      },
    });

    // 去重（含未授权事件也落库，供一键加白观测）
    const fresh = this.deps.store.insertImEvent({
      eventId: message.eventId,
      chatId: message.chatId,
      operatorOpenId: message.operatorOpenId,
      chatType: message.chatType,
      authorized,
      snippet: (message.unsupportedType ? `[不支持的消息类型: ${message.unsupportedType}]` : displayText).slice(0, 120),
      receivedAt: this.now(),
    });
    this.deps.trace.emit({ traceId: imTraceId, stage: "im.dedup", event: fresh ? "fresh" : "duplicate" });
    if (!fresh) return;

    // 非@背景上下文：仅累积，不触发轮次、不回复任何提示；
    // 图片/文件附件落群会话 uploads/，上下文引用真实路径（否则模型只看到占位符）
    if (contextEligible) {
      let contextText = displayText;
      let contextAttachments: WireAttachment[] = [];
      if (attachments.length) {
        const target = feishuConversationTarget({
          chatId: message.chatId,
          chatType: message.chatType,
          operatorOpenId: message.operatorOpenId,
          ...(message.threadId ? { threadId: message.threadId } : {}),
        });
        const persisted = this.saveContextAttachments(
          target,
          message.messageId,
          attachments,
          displayText || "[群聊附件]",
        );
        contextText = [text, ...persisted.notes].filter(Boolean).join(" ");
        contextAttachments = persisted.attachments;
      }
      if (contextText) {
        const now = this.now();
        this.deps.store.upsertContextMessage({
          chatId: message.chatId,
          messageId: message.messageId,
          operatorOpenId: message.operatorOpenId,
          text: contextText,
          createTime: message.createTime ?? now,
          updateTime: message.createTime ?? now,
          isEdit: false,
          mentionedBot: false,
          receivedAt: now,
          ...(contextAttachments.length ? { attachments: contextAttachments } : {}),
        });
        this.deps.trace.emit({
          traceId: imTraceId,
          stage: "im.context",
          event: "accumulated",
          data: { chatId: message.chatId, operatorOpenId: message.operatorOpenId, text: contextText },
        });
      }
      return;
    }

    if (!authorized) {
      if (
        enabled &&
        mentionedBot &&
        !message.fromBot &&
        (config.allowedChats.length === 0 || config.authorizedOperators.length === 0)
      ) {
        await this.api
          ?.replyText(
            message.messageId,
            "Super Agent 尚未配置授权群或授权操作人。请管理员在 Web 系统设置 → IM 集成中完成授权（最近未授权消息可一键加白）。",
          )
          .catch(() => {});
      }
      return;
    }

    // 不支持的消息类型（表情包/合并转发/语音/视频等）：已授权来源回复引导提示，不开轮次
    if (message.unsupportedType) {
      this.deps.trace.emit({
        traceId: imTraceId,
        stage: "im.unsupported",
        event: "replied_hint",
        level: "warn",
        data: { messageType: message.unsupportedType, chatId: message.chatId },
      });
      await this.api
        ?.replyText(
          message.messageId,
          "暂不支持这类消息（如表情包、合并转发、语音或视频）。请改用文字、图片或文件描述需求。",
        )
        .catch(() => {});
      return;
    }

    const target = feishuConversationTarget({
      chatId: message.chatId,
      chatType: message.chatType,
      operatorOpenId: message.operatorOpenId,
      ...(message.threadId ? { threadId: message.threadId } : {}),
    });
    const conversation = this.deps.service.createConversation(
      { title: displayText.slice(0, 40) },
      { source: target.source, sourceKey: target.sourceKey },
    );

    // 待决提问：本条纯文本消息作为答案，不另起轮次（带附件的消息一律开新轮次）
    const pendingQuestion = this.deps.store
      .pendingConfirmations(conversation.id)
      .find((confirmation) => confirmation.kind === "question");
    if (pendingQuestion && attachments.length === 0 && text) {
      this.deps.service.decideConfirmation(
        pendingQuestion.id,
        { approved: true, answers: { "0": text } },
        message.operatorOpenId,
      );
      this.enqueue("notice", conversation.id, {
        chatId: message.chatId,
        replyTo: message.messageId,
        text: "收到，我继续处理。",
        traceId: pendingQuestion.runId,
      });
      return;
    }

    const promptBase = text
      ? text
      : attachments.length
        ? `（用户发送了 ${attachments.length} 个附件：${attachmentNote || "附件"}，请查看处理）`
        : "（用户 @ 了你，未附带文字；请结合群聊近况与会话上下文回应）";
    const promptText =
      target.source === "feishu_group" ? prefixGroupMessage(promptBase, message.operatorOpenId) : promptBase;
    // 群聊背景：@触发时回补近期历史（含编辑后最新内容/启动前历史）并组装背景块
    let backgroundContext = "";
    if (target.source === "feishu_group") {
      await this.backfillGroupContext(message.chatId);
      backgroundContext = buildGroupContextBlock(this.deps.store.listContextMessages(message.chatId, { limit: 500 }), {
        excludeMessageId: message.messageId,
        maxMessages: config.contextMaxMessages,
        timeZone: config.timezone,
      });
    }
    // 上下文图片直送：非@消息的图片随本轮进模型（不依赖 agent 主动 read），上限控制 prompt 体积
    const contextAttachments =
      target.source === "feishu_group" ? this.collectContextImages(message.chatId, conversation) : [];
    this.lastTrigger.set(conversation.id, message.messageId);
    const { run } = this.deps.service.sendMessage(
      conversation.id,
      {
        text: promptText,
        ...(attachments.length ? { attachments } : {}),
        ...(contextAttachments.length ? { contextAttachments } : {}),
        ...(backgroundContext ? { backgroundContext } : {}),
        sentAt: message.createTime ?? this.now(),
      },
      {
        channel: "feishu",
        operatorOpenId: message.operatorOpenId,
      },
    );
    this.runTriggers.set(run.id, { chatId: message.chatId, replyTo: message.messageId });
    this.deps.store.upsertTraceIndex({
      runId: run.id,
      conversationId: conversation.id,
      feishuEventId: message.eventId,
      status: "queued",
      startedAt: this.now(),
      endedAt: null,
      spanCount: 0,
    });
    this.deps.trace.emit({
      traceId: run.id,
      stage: "im.accept",
      event: "accepted",
      conversationId: conversation.id,
      runId: run.id,
      data: {
        eventId: message.eventId,
        chatId: message.chatId,
        operatorOpenId: message.operatorOpenId,
        imTraceId,
        text: displayText,
      },
    });
  }

  /** @触发时回补群历史进 im_context（去重/编辑覆盖）；权限不足/失败降级不阻塞主流程。 */
  private async backfillGroupContext(chatId: string): Promise<void> {
    if (!this.api?.listMessages) return;
    const config = this.deps.config();
    const botOpenId = this.deps.configCenter.feishuConfig()?.botOpenId;
    const now = this.now();
    const windowMs = config.contextBackfillHours * 3600_000;
    const traceId = `ctx_${chatId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80)}`;
    try {
      const history = await this.api.listMessages(chatId, { startTime: now - windowMs, maxItems: 200 });
      const existing = new Map(
        this.deps.store.listContextMessages(chatId, { limit: 500 }).map((item) => [item.messageId, item]),
      );
      const budget = { left: MAX_BACKFILL_DOWNLOADS };
      let stored = 0;
      for (const item of history) {
        if (item.fromBot) continue;
        const prev = existing.get(item.messageId);
        // 实时累积/上次回补已落盘引用：保留旧行，不重复下载也不覆盖丢引用
        if (prev && !item.edited && prev.text.includes("uploads/")) continue;
        const resources = item.resources ?? [];
        const persisted = resources.length
          ? await this.downloadContextResources(
              feishuConversationTarget({
                chatId,
                chatType: "group",
                operatorOpenId: item.operatorOpenId,
                ...(item.threadId ? { threadId: item.threadId } : {}),
              }),
              item.messageId,
              resources,
              budget,
            )
          : { notes: [] as string[], attachments: [] as WireAttachment[] };
        const cleaned = item.text
          .replace(/@_user_\d+/g, " ")
          .replace(/\s+/g, " ")
          .trim();
        const text = item.unsupportedType
          ? `[不支持的消息类型: ${item.unsupportedType}]`
          : [cleaned, ...persisted.notes].filter(Boolean).join(" ");
        if (!text) continue;
        this.deps.store.upsertContextMessage({
          chatId,
          messageId: item.messageId,
          operatorOpenId: item.operatorOpenId,
          text,
          createTime: item.createTime ?? now,
          updateTime: item.updateTime ?? item.createTime ?? now,
          isEdit: item.edited,
          mentionedBot: item.mentions.some((mention) => mention.openId === botOpenId),
          receivedAt: now,
          ...(persisted.attachments.length ? { attachments: persisted.attachments } : {}),
        });
        stored += 1;
      }
      this.deps.store.trimContext(chatId, { before: now - windowMs, maxItems: 500 });
      this.deps.trace.emit({
        traceId,
        stage: "im.backfill",
        event: "done",
        data: { chatId, fetched: history.length, stored },
      });
    } catch (error) {
      this.deps.trace.emit({
        traceId,
        stage: "im.backfill",
        event: "failed",
        level: "warn",
        data: { chatId, error: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  /** 收集上下文已落盘图片（最新优先、去重、张数/大小上限）；文件缺失跳过。 */
  private collectContextImages(chatId: string, conversation: Conversation): WireAttachment[] {
    const rows = this.deps.store.listContextMessages(chatId, { limit: 500 });
    const out: WireAttachment[] = [];
    const seen = new Set<string>();
    let total = 0;
    for (const row of [...rows].reverse()) {
      for (const attachment of row.attachments ?? []) {
        if (out.length >= MAX_CONTEXT_IMAGES) return out;
        if (!attachment.mimeType.startsWith("image/") || !attachment.url) continue;
        const fileName = decodeURIComponent(attachment.url.split("/").pop() ?? "");
        if (seen.has(fileName)) continue;
        seen.add(fileName);
        const size = attachment.size ?? 0;
        if (size > MAX_CONTEXT_IMAGE_BYTES || total + size > MAX_CONTEXT_IMAGES_TOTAL_BYTES) continue;
        if (!existsSync(join(conversation.workspacePath, "uploads", fileName))) continue;
        total += size;
        out.push(attachment);
      }
    }
    return out;
  }

  /** 实时累积的附件落群会话 uploads/（确定性命名），返回上下文附注与落盘引用。 */
  private saveContextAttachments(
    target: { source: ConversationSource; sourceKey: string },
    messageId: string,
    attachments: InboundAttachment[],
    title: string,
  ): { notes: string[]; attachments: WireAttachment[] } {
    const conversation = this.deps.service.createConversation(
      { title: title.slice(0, 40) },
      { source: target.source, sourceKey: target.sourceKey },
    );
    const saved = saveContextUploads(conversation.workspacePath, conversation.id, messageId, attachments);
    const notes = saved.map((wire, index) => {
      const fileName = decodeURIComponent((wire.url ?? "").split("/").pop() ?? "");
      const attachment = attachments[index]!;
      return contextResourceNote(
        attachment.mimeType.startsWith("image/") ? "image" : "file",
        attachment.name,
        fileName,
      );
    });
    return { notes, attachments: saved };
  }

  /** 回补历史资源：文件已存在跳过下载（去重/旧占位自愈），否则预算内下载落盘；失败降级占位。 */
  private async downloadContextResources(
    target: { source: ConversationSource; sourceKey: string },
    messageId: string,
    resources: InboundResource[],
    budget: { left: number },
  ): Promise<{ notes: string[]; attachments: WireAttachment[] }> {
    const conversation = this.deps.service.createConversation(
      { title: "[群聊附件]" },
      { source: target.source, sourceKey: target.sourceKey },
    );
    let entries: string[] = [];
    try {
      entries = readdirSync(join(conversation.workspacePath, "uploads"));
    } catch {
      // uploads/ 尚未创建
    }
    const notes: string[] = [];
    const savedAttachments: WireAttachment[] = [];
    for (const [index, resource] of resources.slice(0, MAX_CONTEXT_RESOURCES).entries()) {
      const prefix = contextUploadPrefix(messageId, index);
      const existingName = entries.find((entry) => entry.startsWith(prefix));
      if (existingName) {
        let size = 0;
        try {
          size = statSync(join(conversation.workspacePath, "uploads", existingName)).size;
        } catch {
          // 读不到大小按 0 计（直送上限另有校验）
        }
        savedAttachments.push({
          name: resource.name ?? existingName,
          mimeType: mimeOf(existingName),
          size,
          url: `/api/v1/conversations/${conversation.id}/files/uploads/${encodeURIComponent(existingName)}`,
        });
        notes.push(contextResourceNote(resource.kind, resource.name, existingName));
        continue;
      }
      let attachment: InboundAttachment | null = null;
      if (budget.left > 0 && this.api?.downloadResource) {
        budget.left -= 1;
        try {
          attachment = await this.api.downloadResource(messageId, resource.key, resource.type, resource.name);
        } catch {
          attachment = null;
        }
      }
      if (!attachment) {
        notes.push(contextResourceNote(resource.kind, resource.name, null));
        continue;
      }
      const [saved] = saveContextUploads(conversation.workspacePath, conversation.id, messageId, [attachment], index);
      const fileName = decodeURIComponent((saved?.url ?? "").split("/").pop() ?? "");
      entries.push(fileName);
      if (saved) savedAttachments.push(saved);
      notes.push(contextResourceNote(resource.kind, resource.name, fileName));
    }
    return { notes, attachments: savedAttachments };
  }

  // -------------------------------------------------------------------------
  // 卡片回调（确认裁决 / 提问选项）
  // -------------------------------------------------------------------------

  async handleCard(action: FeishuCardAction): Promise<void> {
    const value = action.value;
    const confirmationId = typeof value.confirmationId === "string" ? value.confirmationId : null;
    if (!confirmationId) return;
    if (value.action !== "confirmation.decide" && value.action !== "question.answer") return;
    const confirmation = this.deps.store.getConfirmation(confirmationId);
    const conversation = confirmation ? this.deps.store.getConversation(confirmation.conversationId) : null;
    if (!confirmation || !conversation) {
      this.deps.trace.emit({
        traceId: `card_${action.eventId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 100)}`,
        stage: "im.card",
        event: "ignored",
        level: "warn",
        data: { confirmationId, reason: !confirmation ? "missing_confirmation" : "missing_conversation" },
      });
      return;
    }
    // 回调携带被点卡片的 message id：发送超时丢 imMessageId 时在此回填，终态更新不再被跳过
    if (!confirmation.imMessageId && action.messageId) {
      this.deps.store.updateConfirmation(confirmationId, { imMessageId: action.messageId });
      confirmation.imMessageId = action.messageId;
    }
    if (confirmation.status !== "pending") {
      // 残留卡自愈：已裁决/过期但卡片未更新（如此前终态更新投递失败）→ 幂等补发终态卡，不重复裁决
      this.deps.trace.emit({
        traceId: confirmation.runId,
        stage: "im.card",
        event: "stale_healed",
        conversationId: conversation.id,
        runId: confirmation.runId,
        data: { confirmationId, status: confirmation.status, operatorOpenId: action.operatorOpenId },
      });
      this.updateConfirmationCard(confirmation, conversation);
      return;
    }
    const config = this.deps.config();
    const chatId = conversation.sourceKey.split(":")[0]!;
    const authorized =
      conversation.source === "feishu_p2p"
        ? config.authorizedOperators.includes(action.operatorOpenId)
        : config.allowedChats.includes(chatId) && config.authorizedOperators.includes(action.operatorOpenId);
    this.deps.trace.emit({
      traceId: confirmation.runId,
      stage: "im.card",
      event: authorized ? "authorized" : "denied",
      level: authorized ? "info" : "warn",
      conversationId: conversation.id,
      runId: confirmation.runId,
      data: { confirmationId, operatorOpenId: action.operatorOpenId, action: value.action },
    });
    if (!authorized) return;
    if (value.action === "confirmation.decide") {
      this.deps.service.decideConfirmation(
        confirmationId,
        { approved: value.approved === "true" },
        action.operatorOpenId,
      );
    } else {
      this.deps.service.decideConfirmation(
        confirmationId,
        { approved: true, answers: { "0": String(value.answer ?? "") } },
        action.operatorOpenId,
      );
    }
  }

  // -------------------------------------------------------------------------
  // 服务钩子 → IM 投递
  // -------------------------------------------------------------------------

  /** 只有真实执行行为出现后才发受理回执，普通聊天不产生中间态。 */
  sendTaskAccepted(runId: string, conversation: Conversation): void {
    if (conversation.source === "web" || this.acknowledgedRuns.has(runId)) return;
    this.acknowledgedRuns.add(runId);
    const trigger = this.runTriggers.get(runId);
    this.enqueue("ack", conversation.id, {
      chatId: trigger?.chatId ?? conversation.sourceKey.split(":")[0],
      replyTo: trigger?.replyTo ?? this.lastTrigger.get(conversation.id),
      text: fallbackAcceptedText(false),
      traceId: runId,
    });
  }

  sendConfirmationCard(confirmation: Confirmation, conversation: Conversation): void {
    if (conversation.source === "web") return;
    this.sendTaskAccepted(confirmation.runId, conversation);
    this.enqueue(confirmation.kind === "question" ? "question" : "confirmation", conversation.id, {
      chatId: conversation.sourceKey.split(":")[0],
      replyTo: this.runTriggers.get(confirmation.runId)?.replyTo ?? this.lastTrigger.get(conversation.id),
      confirmationId: confirmation.id,
      toolName: confirmation.payload.toolName,
      risk: confirmation.payload.risk,
      args: confirmation.payload.args,
      questions: confirmation.payload.questions,
      traceId: confirmation.runId,
    });
  }

  updateConfirmationCard(confirmation: Confirmation, conversation: Conversation): void {
    if (conversation.source === "web" || !confirmation.imMessageId) return;
    this.enqueue("notice", conversation.id, {
      chatId: conversation.sourceKey.split(":")[0],
      updateMessageId: confirmation.imMessageId,
      card: confirmationResolvedCard({
        status: confirmation.status,
        toolName: confirmation.payload.toolName,
        decidedBy: confirmation.decidedBy,
      }),
      traceId: confirmation.runId,
    });
  }

  sendResult(run: Run, conversation: Conversation, outcome: RunOutcome): void {
    if (conversation.source === "web") return;
    if (outcome.status === "cancelled") return;
    const trigger = this.runTriggers.get(run.id);
    const chatId = trigger?.chatId ?? conversation.sourceKey.split(":")[0];
    const replyTo = trigger?.replyTo ?? this.lastTrigger.get(conversation.id);
    const taskRun = this.acknowledgedRuns.has(run.id) || outcome.toolCount > 0 || outcome.artifacts.length > 0;
    const text = outcome.status === "failed" ? `执行失败：${outcome.error ?? "未知错误"}` : outcome.text;

    if (!taskRun) {
      this.enqueue("notice", conversation.id, {
        chatId,
        replyTo,
        text: text.trim() || "已完成。",
        traceId: run.id,
      });
    } else {
      const config = this.deps.config();
      const links = outcome.artifacts
        .map((artifact) => {
          const link = createShareLink(this.deps.store, artifact.id, config.shareTtlHours);
          return link ? { name: artifact.name, url: `${config.publicUrl || ""}/api/v1/share/${link.token}` } : null;
        })
        .filter((link): link is { name: string; url: string } => link !== null);
      const detailUrl = config.publicUrl ? `${config.publicUrl}/?conversation=${conversation.id}` : undefined;
      this.enqueue("result", conversation.id, {
        chatId,
        replyTo,
        status: outcome.status,
        text,
        links,
        ...(detailUrl ? { detailUrl } : {}),
        traceId: run.id,
      });
    }
    this.runTriggers.delete(run.id);
    this.acknowledgedRuns.delete(run.id);
  }

  private enqueue(kind: OutboxKind, conversationId: string, payload: Record<string, unknown>): void {
    const id = newId("ob");
    this.deps.store.insertOutbox({
      id,
      conversationId,
      kind,
      payload,
      status: "pending",
      attempts: 0,
      nextRunAt: 0,
      externalMessageId: null,
      lastError: null,
      createdAt: this.now(),
    });
    this.deps.trace.emit({
      traceId: typeof payload.traceId === "string" ? payload.traceId : `ob_${id}`,
      stage: "outbox.enqueue",
      event: kind,
      conversationId,
      data: { outboxId: id, kind },
    });
  }
}
