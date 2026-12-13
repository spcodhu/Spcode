import { createRequire } from "node:module";
import type * as Lark from "@larksuiteoapi/node-sdk";
import axios from "axios";
import { HttpsProxyAgent } from "https-proxy-agent";
import { type InboundResource, parseInboundContent } from "./content.js";

/** 入站附件：与 SendMessageInput.attachments 对齐（base64），经网关直接透传会话引擎。 */
export interface InboundAttachment {
  name: string;
  mimeType: string;
  data: string;
}

export interface FeishuInboundMessage {
  eventId: string;
  messageId: string;
  chatId: string;
  chatType: "p2p" | "group";
  operatorOpenId: string;
  text: string;
  /** 原始消息类型（text/post/image/file/…）；测试构造 fixture 时可省略 */
  messageType?: string;
  /** 下载完成的图片/文件附件（base64） */
  attachments?: InboundAttachment[];
  /** 解析出的资源清单（与 attachments 顺序对应，失败项缺失）；供网关上下文落盘引用 */
  resources?: InboundResource[];
  /** 不支持的消息类型（sticker/merge_forward/…）；此时 text/attachments 为空 */
  unsupportedType?: string;
  createTime?: number;
  rootId?: string;
  threadId?: string;
  mentions: Array<{ openId: string; name: string; key: string }>;
  fromBot: boolean;
}

export interface FeishuCardAction {
  eventId: string;
  operatorOpenId: string;
  chatId: string;
  messageId: string;
  value: Record<string, unknown>;
}

export interface FeishuChatOption {
  chatId: string;
  name: string;
  description?: string;
}

export interface FeishuChatMember {
  openId: string;
  name: string;
}

/** 历史消息（im.message.list 归一化形态）：用于触发时回补上下文，返回的是编辑后的最新内容。 */
export interface FeishuHistoryMessage {
  messageId: string;
  chatId: string;
  operatorOpenId: string;
  fromBot: boolean;
  messageType: string;
  /** 纯文本（不含资源附注；占位/落盘引用由网关组装） */
  text: string;
  /** 图片/文件资源清单（归一化不下载，由网关按需下载落盘） */
  resources?: InboundResource[];
  unsupportedType?: string;
  /** 原始 body.content（interactive 卡等无法解析为文本时供 outbox 对账匹配） */
  rawContent?: string;
  /** 毫秒级时间戳 */
  createTime?: number;
  updateTime?: number;
  /** 被编辑过（updated 标记或 update_time > create_time） */
  edited: boolean;
  rootId?: string;
  threadId?: string;
  mentions: Array<{ openId: string; name: string; key: string }>;
}

export interface FeishuHistoryQuery {
  /** 起始时间（ms，含）；缺省不限 */
  startTime?: number;
  /** 结束时间（ms，含）；缺省不限 */
  endTime?: number;
  /** 单页条数，默认 50（接口上限） */
  pageSize?: number;
  /** 跨页累计上限，默认 200 */
  maxItems?: number;
}

/**
 * 飞书时间戳归一化为毫秒：receive 事件与 list 接口的秒/毫秒口径不一致，
 * 按位数判定（10 位秒级 → ×1000；13 位毫秒级原样），避免单位错配。
 */
export function normalizeFeishuTimestamp(value: unknown): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
}

/**
 * 历史消息归一化（纯函数，导出供单测）：跳过已删除；附件不下载（暴露 resources 供网关落盘）；
 * 编辑判定（updated 标记或 update_time > create_time）供上层覆盖旧内容。
 */
export function normalizeFeishuHistoryMessage(
  item: Record<string, any>,
  chatId: string,
  botOpenId: string,
): FeishuHistoryMessage | null {
  const messageId = String(item.message_id ?? "");
  if (!messageId || item.deleted) return null;
  const messageType = String(item.msg_type ?? "");
  const operatorOpenId = String(item.sender?.id ?? "");
  const fromBot = item.sender?.sender_type !== "user" || operatorOpenId === botOpenId;
  const mentions = Array.isArray(item.mentions)
    ? item.mentions.map((mention: any) => ({
        openId: String(mention.id ?? ""),
        name: String(mention.name ?? ""),
        key: String(mention.key ?? ""),
      }))
    : [];
  const createTime = normalizeFeishuTimestamp(item.create_time);
  const updateTime = normalizeFeishuTimestamp(item.update_time);
  const edited =
    item.updated === true || (createTime !== undefined && updateTime !== undefined && updateTime > createTime);
  const base = {
    messageId,
    chatId: String(item.chat_id ?? chatId),
    operatorOpenId,
    fromBot,
    messageType,
    ...(item.body?.content ? { rawContent: String(item.body.content) } : {}),
    createTime,
    updateTime,
    edited,
    ...(item.root_id ? { rootId: String(item.root_id) } : {}),
    ...(item.thread_id ? { threadId: String(item.thread_id) } : {}),
    mentions,
  };
  const parsed = parseInboundContent(messageType, String(item.body?.content ?? ""));
  if (parsed === null) {
    return { ...base, text: "", unsupportedType: messageType || "unknown" };
  }
  return { ...base, text: parsed.text, ...(parsed.resources.length ? { resources: parsed.resources } : {}) };
}

export interface FeishuApi {
  start(): Promise<void>;
  stop(): Promise<void>;
  onMessage(callback: (message: FeishuInboundMessage) => Promise<void> | void): void;
  onCardAction(callback: (action: FeishuCardAction) => Promise<void> | void): void;
  sendText(chatId: string, text: string): Promise<string>;
  sendCard(chatId: string, card: Record<string, unknown>): Promise<string>;
  replyText(messageId: string, text: string): Promise<string>;
  replyCard(messageId: string, card: Record<string, unknown>): Promise<string>;
  updateCard(messageId: string, card: Record<string, unknown>): Promise<void>;
  sendPrivateText?(openId: string, text: string): Promise<string>;
  sendPrivateCard?(openId: string, card: Record<string, unknown>): Promise<string>;
  listChats?(): Promise<FeishuChatOption[]>;
  listChatMembers?(chatId: string): Promise<FeishuChatMember[]>;
  /** 获取会话历史消息（含未@消息与编辑后最新内容）；权限不足时抛 SCOPE_MISSING。 */
  listMessages?(chatId: string, query?: FeishuHistoryQuery): Promise<FeishuHistoryMessage[]>;
  /** 下载消息内图片/文件资源（历史回补落盘用）；超限或失败返回 null，调用侧降级为占位附注。 */
  downloadResource?(
    messageId: string,
    fileKey: string,
    type: "image" | "file",
    name?: string,
  ): Promise<InboundAttachment | null>;
}

export class FeishuApiError extends Error {
  constructor(
    message: string,
    readonly options: { retryable?: boolean; timeout?: boolean; code?: "IM_UNAVAILABLE" | "SCOPE_MISSING" } = {},
  ) {
    super(message);
    this.name = "FeishuApiError";
  }
}

/** 单个附件下载上限（接口上限 100MB；为保护内存收紧到 20MB） */
const MAX_RESOURCE_BYTES = 20 * 1024 * 1024;
/** 单条消息最多处理的附件数（IM 收紧到 9，Web 上传为 20） */
const MAX_ATTACHMENTS = 9;

export class LarkFeishuApi implements FeishuApi {
  private readonly client: InstanceType<typeof Lark.Client>;
  private readonly wsClient: InstanceType<typeof Lark.WSClient>;
  private readonly eventDispatcher: typeof Lark.EventDispatcher;
  private messageCallback: ((message: FeishuInboundMessage) => Promise<void> | void) | null = null;
  private cardCallback: ((action: FeishuCardAction) => Promise<void> | void) | null = null;

  private constructor(
    private readonly config: { appId: string; appSecret: string; botOpenId: string },
    client: InstanceType<typeof Lark.Client>,
    wsClient: InstanceType<typeof Lark.WSClient>,
    eventDispatcher: typeof Lark.EventDispatcher,
  ) {
    this.client = client;
    this.wsClient = wsClient;
    this.eventDispatcher = eventDispatcher;
  }

  static async create(
    config: { appId: string; appSecret: string; botOpenId: string },
    proxyUrl = process.env.HTTPS_PROXY ?? process.env.https_proxy,
  ): Promise<LarkFeishuApi> {
    const customEntry = process.env.SPCODE_LARK_ENTRY?.trim();
    const Lark = (
      customEntry ? await import(customEntry) : createRequire(import.meta.url)("./lark-sdk/index.cjs")
    ) as typeof import("@larksuiteoapi/node-sdk");
    const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
    const httpInstance = agent ? axios.create({ httpAgent: agent, httpsAgent: agent, proxy: false }) : undefined;
    const client = new Lark.Client({
      appId: config.appId,
      appSecret: config.appSecret,
      ...(httpInstance ? { httpInstance: httpInstance as unknown as Lark.HttpInstance } : {}),
    });
    const wsClient = new Lark.WSClient({
      appId: config.appId,
      appSecret: config.appSecret,
      ...(agent ? { agent } : {}),
    });
    return new LarkFeishuApi(config, client, wsClient, Lark.EventDispatcher);
  }

  onMessage(callback: (message: FeishuInboundMessage) => void): void {
    this.messageCallback = callback;
  }

  onCardAction(callback: (action: FeishuCardAction) => void): void {
    this.cardCallback = callback;
  }

  async start(): Promise<void> {
    const dispatcher = new this.eventDispatcher({}).register({
      "im.message.receive_v1": async (raw: unknown) => {
        const data = raw as Record<string, any>;
        const message = data.message;
        const openId = data.sender?.sender_id?.open_id;
        if (!message?.message_id || !message.chat_id || !openId) return;
        const messageType = String(message.message_type ?? "");
        const parsed = parseInboundContent(messageType, String(message.content ?? ""));
        const mentions = Array.isArray(message.mentions)
          ? message.mentions.map((mention: any) => ({
              openId: String(mention.id?.open_id ?? ""),
              name: String(mention.name ?? ""),
              key: String(mention.key ?? ""),
            }))
          : [];
        const base = {
          eventId: String(data.header?.event_id ?? data.event_id ?? message.message_id),
          messageId: String(message.message_id),
          chatId: String(message.chat_id),
          chatType: (message.chat_type === "group" ? "group" : "p2p") as "group" | "p2p",
          operatorOpenId: openId,
          messageType,
          createTime: Number(message.create_time) > 0 ? Number(message.create_time) * 1000 : undefined,
          ...(message.root_id ? { rootId: String(message.root_id) } : {}),
          ...(message.thread_id ? { threadId: String(message.thread_id) } : {}),
          mentions,
          fromBot: data.sender?.sender_type !== "user" || openId === this.config.botOpenId,
        };
        // 不支持的消息类型（表情包/合并转发/语音/视频等）：透传给网关按提示策略处理
        if (parsed === null) {
          await this.messageCallback?.({ ...base, text: "", unsupportedType: messageType || "unknown" });
          return;
        }
        // 下载图片/文件资源；失败降级为文本附注，不阻塞主流程
        const attachments: InboundAttachment[] = [];
        const notes: string[] = [];
        for (const resource of parsed.resources.slice(0, MAX_ATTACHMENTS)) {
          try {
            const attachment = await this.downloadResource(
              String(message.message_id),
              resource.key,
              resource.type,
              resource.name,
            );
            if (attachment) attachments.push(attachment);
            else
              notes.push(
                resource.kind === "image"
                  ? "[图片下载失败或超过 20MB]"
                  : `[文件下载失败或超过 20MB] ${resource.name ?? ""}`,
              );
          } catch (error) {
            notes.push(
              resource.kind === "image"
                ? `[图片下载失败] ${error instanceof Error ? error.message : String(error)}`
                : `[文件下载失败] ${resource.name ?? ""}：${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        if (parsed.resources.length > MAX_ATTACHMENTS) {
          notes.push(`[超出附件上限] 仅处理前 ${MAX_ATTACHMENTS} 个附件`);
        }
        const text = [parsed.text, ...notes].filter(Boolean).join("\n");
        await this.messageCallback?.({
          ...base,
          text,
          ...(attachments.length ? { attachments } : {}),
          ...(parsed.resources.length ? { resources: parsed.resources } : {}),
        });
      },
      "card.action.trigger": async (raw: unknown) => {
        const data = raw as Record<string, any>;
        const openId = data.operator?.open_id;
        const messageId = data.context?.open_message_id ?? data.open_message_id;
        const chatId = data.context?.open_chat_id ?? data.open_chat_id;
        if (!openId || !messageId || !chatId) return {};
        await this.cardCallback?.({
          eventId: String(
            data.header?.event_id ?? data.event_id ?? `${messageId}:${JSON.stringify(data.action?.value ?? {})}`,
          ),
          operatorOpenId: String(openId),
          chatId: String(chatId),
          messageId: String(messageId),
          value: data.action?.value ?? {},
        });
        return {};
      },
    } as Parameters<InstanceType<typeof Lark.EventDispatcher>["register"]>[0]);
    await this.wsClient.start({ eventDispatcher: dispatcher });
  }

  async stop(): Promise<void> {
    this.messageCallback = null;
    this.cardCallback = null;
    this.wsClient.close({ force: true });
  }

  async sendText(chatId: string, text: string): Promise<string> {
    return this.create(chatId, "text", { text });
  }

  async sendCard(chatId: string, card: Record<string, unknown>): Promise<string> {
    const response = (await this.client.im.message.create({
      params: { receive_id_type: "chat_id" },
      data: { receive_id: chatId, msg_type: "interactive", content: JSON.stringify(card) },
    })) as { code?: number; msg?: string; data?: { message_id?: string } };
    this.assert(response);
    return response.data?.message_id ?? "";
  }

  async sendPrivateText(openId: string, text: string): Promise<string> {
    const response = (await this.client.im.message.create({
      params: { receive_id_type: "open_id" },
      data: { receive_id: openId, msg_type: "text", content: JSON.stringify({ text }) },
    })) as { code?: number; msg?: string; data?: { message_id?: string } };
    this.assert(response);
    return response.data?.message_id ?? "";
  }

  async sendPrivateCard(openId: string, card: Record<string, unknown>): Promise<string> {
    const response = (await this.client.im.message.create({
      params: { receive_id_type: "open_id" },
      data: { receive_id: openId, msg_type: "interactive", content: JSON.stringify(card) },
    })) as { code?: number; msg?: string; data?: { message_id?: string } };
    this.assert(response);
    return response.data?.message_id ?? "";
  }

  async replyText(messageId: string, text: string): Promise<string> {
    const response = (await this.client.im.message.reply({
      path: { message_id: messageId },
      data: { msg_type: "text", content: JSON.stringify({ text }) },
    })) as { code?: number; msg?: string; data?: { message_id?: string } };
    this.assert(response);
    return response.data?.message_id ?? "";
  }

  async replyCard(messageId: string, card: Record<string, unknown>): Promise<string> {
    const response = (await this.client.im.message.reply({
      path: { message_id: messageId },
      data: { msg_type: "interactive", content: JSON.stringify(card) },
    })) as { code?: number; msg?: string; data?: { message_id?: string } };
    this.assert(response);
    return response.data?.message_id ?? "";
  }

  async updateCard(messageId: string, card: Record<string, unknown>): Promise<void> {
    const response = (await this.client.im.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) },
    })) as { code?: number; msg?: string };
    this.assert(response);
  }

  /** 下载消息内图片/文件资源；超限或失败返回 null，调用侧降级为文本附注。 */
  async downloadResource(
    messageId: string,
    fileKey: string,
    type: "image" | "file",
    name?: string,
  ): Promise<InboundAttachment | null> {
    const result = await this.client.im.messageResource.get({
      path: { message_id: messageId, file_key: fileKey },
      params: { type },
    });
    const stream = result.getReadableStream();
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > MAX_RESOURCE_BYTES) return null;
      chunks.push(buffer);
    }
    const headers = (result.headers ?? {}) as Record<string, string>;
    const contentType = String(
      headers["content-type"] ?? (type === "image" ? "image/jpeg" : "application/octet-stream"),
    );
    const mimeType = contentType.split(";")[0]!.trim();
    const disposition = String(headers["content-disposition"] ?? "");
    const match = /filename\*?=(?:UTF-8''|"([^"]+)")?([^;]+)/i.exec(disposition);
    const decoded = match?.[2] ? decodeURIComponent(match[2].trim().replace(/^"|"$/g, "")) : undefined;
    const ext = mimeType.includes("png") ? ".png" : mimeType.includes("jpeg") ? ".jpg" : "";
    const fallback =
      type === "image" ? `image_${fileKey.slice(0, 8)}${ext || ".jpg"}` : `file_${fileKey.slice(0, 8)}${ext}`;
    return {
      name: name ?? decoded ?? fallback,
      mimeType,
      data: Buffer.concat(chunks).toString("base64"),
    };
  }

  async listChats(): Promise<FeishuChatOption[]> {
    const chats: FeishuChatOption[] = [];
    let pageToken: string | undefined;
    do {
      const response = await this.client.im.chat.list({
        params: { page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
      });
      this.assert(response);
      for (const item of response.data?.items ?? []) {
        if (!item.chat_id) continue;
        chats.push({
          chatId: item.chat_id,
          name: item.name?.trim() || item.chat_id,
          ...(item.description ? { description: item.description } : {}),
        });
      }
      pageToken = response.data?.has_more ? response.data.page_token : undefined;
    } while (pageToken);
    return chats;
  }

  async listChatMembers(chatId: string): Promise<FeishuChatMember[]> {
    const members: FeishuChatMember[] = [];
    let pageToken: string | undefined;
    do {
      const response = await this.client.im.chatMembers.get({
        path: { chat_id: chatId },
        params: {
          member_id_type: "open_id",
          page_size: 100,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      this.assert(response);
      for (const item of response.data?.items ?? []) {
        if (!item.member_id) continue;
        members.push({ openId: item.member_id, name: item.name?.trim() || item.member_id });
      }
      pageToken = response.data?.has_more ? response.data.page_token : undefined;
    } while (pageToken);
    return members;
  }

  async listMessages(chatId: string, query: FeishuHistoryQuery = {}): Promise<FeishuHistoryMessage[]> {
    const pageSize = Math.min(Math.max(query.pageSize ?? 50, 1), 50);
    const maxItems = Math.min(Math.max(query.maxItems ?? 200, 1), 1000);
    const out: FeishuHistoryMessage[] = [];
    let pageToken: string | undefined;
    do {
      const response = await this.client.im.message.list({
        params: {
          container_id_type: "chat",
          container_id: chatId,
          sort_type: "ByCreateTimeAsc",
          page_size: pageSize,
          // list 接口 start_time/end_time 为秒级
          ...(query.startTime ? { start_time: String(Math.floor(query.startTime / 1000)) } : {}),
          ...(query.endTime ? { end_time: String(Math.floor(query.endTime / 1000)) } : {}),
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      this.assert(response);
      for (const item of response.data?.items ?? []) {
        const normalized = normalizeFeishuHistoryMessage(item as Record<string, any>, chatId, this.config.botOpenId);
        if (normalized) out.push(normalized);
        if (out.length >= maxItems) return out.slice(0, maxItems);
      }
      pageToken = response.data?.has_more ? response.data.page_token : undefined;
    } while (pageToken);
    return out;
  }

  private async create(chatId: string, msgType: "text", content: { text: string }): Promise<string> {
    const response = (await this.client.im.message.create({
      params: { receive_id_type: "chat_id" },
      data: { receive_id: chatId, msg_type: msgType, content: JSON.stringify(content) },
    })) as { code?: number; msg?: string; data?: { message_id?: string } };
    this.assert(response);
    return response.data?.message_id ?? "";
  }

  private assert(response: { code?: number; msg?: string }): void {
    if (response.code === 0) return;
    const message = response.msg ?? `飞书 API code=${response.code}`;
    const retryable = response.code === 429 || (response.code !== undefined && response.code >= 500);
    const scopeMissing =
      [99991661, 99991663, 99991672, 99991679].includes(response.code ?? 0) || /scope|permission|权限/i.test(message);
    throw new FeishuApiError(message, { retryable, ...(scopeMissing ? { code: "SCOPE_MISSING" as const } : {}) });
  }
}
