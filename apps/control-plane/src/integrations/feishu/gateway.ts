import { createHash } from "node:crypto";
import { classifyFeishuIntent, isAuthorizedSource, isAutoApprovedIntent } from "@spcode/superagent";
import type { SourceStore } from "../../source-store.js";
import type { FeishuApi, FeishuCardAction, FeishuInboundMessage } from "./api.js";

export interface FeishuGateConfig {
  enabled: boolean;
  allowedChats: string[];
  authorizedOperators: string[];
  defaultRepo: string;
  botOpenId: string;
  adminChatId?: string;
  adminOperatorOpenId?: string;
  repoForChat?: (chatId: string) => string | undefined;
}

export class FeishuGateway {
  constructor(
    readonly store: SourceStore,
    private readonly api: FeishuApi,
    private readonly config: () => FeishuGateConfig,
    private readonly approvePlan: (input: {
      workItemId: string;
      planId: string;
      planHash: string;
      actorId: string;
    }) => void,
    private readonly privateMessage?: (message: FeishuInboundMessage) => Promise<void>,
    private readonly privateCard?: (action: FeishuCardAction) => Promise<void>,
    private readonly rejectPlan?: (input: {
      workItemId: string;
      planId: string;
      planHash: string;
      actorId: string;
    }) => void,
  ) {}

  async start(): Promise<void> {
    this.api.onMessage(async (message) => {
      await this.handleMessage(message);
    });
    this.api.onCardAction(async (action) => {
      await this.handleCard(action);
    });
    await this.api.start();
  }

  async stop(): Promise<void> {
    await this.api.stop();
  }

  async handleMessage(
    message: FeishuInboundMessage,
  ): Promise<{ workItemId?: string; created: boolean; intent?: ReturnType<typeof classifyFeishuIntent> }> {
    if (message.chatType === "p2p") {
      await this.privateMessage?.(message);
      return { created: false };
    }
    const config = this.config();
    if (message.mentions.length > 0 || config.allowedChats.includes(message.chatId)) {
      console.info(
        `[feishu] 群消息入站 chatId=${message.chatId} operatorOpenId=${message.operatorOpenId} mentionIds=${message.mentions.map((item) => item.openId || "-").join(",")} mentionKeys=${message.mentions.map((item) => item.key).join(",")} fromBot=${message.fromBot}`,
      );
    }
    const mentionedBot = message.mentions.some((mention) => mention.openId === config.botOpenId);
    const chatAllowed = config.allowedChats.includes(message.chatId);
    const operatorAllowed = config.authorizedOperators.includes(message.operatorOpenId);
    if (message.mentions.length > 0 || chatAllowed) {
      console.info(
        `[feishu] Gate 判定 enabled=${config.enabled} mentionedBot=${mentionedBot} chatAllowed=${chatAllowed} operatorAllowed=${operatorAllowed} fromBot=${message.fromBot}`,
      );
    }
    if (
      !isAuthorizedSource({
        enabled: config.enabled,
        chatId: message.chatId,
        operatorId: message.operatorOpenId,
        allowedChats: config.allowedChats,
        authorizedOperators: config.authorizedOperators,
        mentionedBot,
        fromBot: message.fromBot,
      })
    ) {
      if (mentionedBot && !message.fromBot) {
        console.info(
          `[feishu] 未授权群消息 chatId=${message.chatId} operatorOpenId=${message.operatorOpenId} allowedChats=${config.allowedChats.length} authorizedOperators=${config.authorizedOperators.length}`,
        );
        if (config.enabled && (config.allowedChats.length === 0 || config.authorizedOperators.length === 0)) {
          await this.api.replyText(
            message.messageId,
            "Super Agent 尚未配置授权群或授权操作人。请管理员在 Web 设置中完成授权；服务器日志已显示本群 chatId 和你的 operatorOpenId。",
          );
        }
      }
      return { created: false };
    }
    const text = message.text
      .replace(/@_user_\d+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) return { created: false };
    const intent = classifyFeishuIntent(text);
    console.info(`[feishu] 意图分类 intent=${intent} autoApproved=${isAutoApprovedIntent(intent)}`);
    if (intent === "GREETING") {
      await this.api.replyText(
        message.messageId,
        "你好！我是 Spcode Super Agent。可以直接提问或让我做只读调研；涉及代码修改时，我会先生成计划并等待批准。",
      );
      return { created: false, intent };
    }
    const explicitRepo = text.match(/(?:^|\s)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\s|$)/)?.[1];
    const repo = explicitRepo ?? config.repoForChat?.(message.chatId) ?? config.defaultRepo;
    try {
      const result = this.store.enqueueGroupAcceptance({
        eventId: message.eventId,
        messageId: message.messageId,
        chatId: message.chatId,
        operatorId: message.operatorOpenId,
        text,
        repo,
        kind: isAutoApprovedIntent(intent) ? intent : "TASK",
        ...(message.createTime === undefined ? {} : { createTime: message.createTime }),
        ...(message.rootId ? { rootId: message.rootId } : {}),
        ...(message.threadId ? { threadId: message.threadId } : {}),
        mentions: message.mentions,
      });
      console.info(
        `[feishu] Gate 通过 workItemId=${result.workItemId ?? "-"} created=${result.created} chatId=${message.chatId}`,
      );
      return { ...result, intent };
    } catch (error) {
      console.error(`[feishu] 创建 WorkItem 失败 chatId=${message.chatId}`, error);
      throw error;
    }
  }

  async handleCard(action: FeishuCardAction): Promise<{ workItemId?: string; created: boolean }> {
    const value = action.value;
    if (value.action === "permission" || value.action === "question") {
      await this.privateCard?.(action);
      return { created: false };
    }
    const config = this.config();
    const groupAuthorized =
      config.allowedChats.includes(action.chatId) && config.authorizedOperators.includes(action.operatorOpenId);
    const adminAuthorized =
      !!config.adminChatId &&
      !!config.adminOperatorOpenId &&
      action.chatId === config.adminChatId &&
      action.operatorOpenId === config.adminOperatorOpenId;
    if (!config.enabled || (!groupAuthorized && !adminAuthorized)) return { created: false };
    if (value.action === "digest.trigger" || value.action === "digest.ignore") {
      const card = this.store.card(action.messageId);
      if (
        !card ||
        card.digestId !== value.digestId ||
        typeof value.digestId !== "string" ||
        typeof value.itemId !== "string" ||
        typeof value.digestHash !== "string"
      ) {
        return { created: false };
      }
      return this.store.resolveDigestItem({
        digestId: value.digestId,
        itemId: value.itemId,
        digestHash: value.digestHash,
        action: value.action === "digest.trigger" ? "approve" : "ignore",
        actorId: action.operatorOpenId,
        chatId: action.chatId,
      });
    }
    if (value.action === "plan.approve" || value.action === "plan.reject") {
      const card = this.store.card(action.messageId);
      if (
        !card?.workItemId ||
        card.workItemId !== value.workItemId ||
        typeof value.workItemId !== "string" ||
        typeof value.planId !== "string" ||
        typeof value.planHash !== "string"
      ) {
        return { created: false };
      }
      const input = {
        workItemId: value.workItemId,
        planId: value.planId,
        planHash: value.planHash,
        actorId: action.operatorOpenId,
      };
      if (value.action === "plan.approve") this.approvePlan(input);
      else {
        if (!this.rejectPlan) return { created: false };
        this.rejectPlan(input);
      }
      return { workItemId: value.workItemId, created: true };
    }
    return { created: false };
  }
}

export function feishuPayloadHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
