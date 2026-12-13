import type {
  FeishuApi,
  FeishuCardAction,
  FeishuChatMember,
  FeishuChatOption,
  FeishuHistoryMessage,
  FeishuHistoryQuery,
  FeishuInboundMessage,
  InboundAttachment,
} from "./api.js";
import { FeishuApiError } from "./api.js";

/** 可控 Fake：只替代飞书网络，不替代 Gate、Outbox、Worker 或 Git。 */
export class FakeFeishu implements FeishuApi {
  readonly messages: Array<{ kind: string; target: string; content: unknown; messageId: string }> = [];
  error: Error | null = null;
  hang = false;
  /** 一次性故障注入：下一次发送/更新已记录送达但抛超时错误（模拟响应丢失→outbox unknown）。 */
  timeoutNextSend = false;
  /** 历史消息 fixture：chatId → 消息列表（按 createTime 升序）；测试可直接赋值。 */
  history: Record<string, FeishuHistoryMessage[]> = {};
  /** 资源下载 fixture：`messageId:fileKey` → 附件（null 模拟失败）；未配置返回 null。 */
  resourceDownloads: Record<string, InboundAttachment | null> = {};
  /** downloadResource 调用记录（供去重断言）。 */
  downloadCalls: string[] = [];
  private messageCallback: ((message: FeishuInboundMessage) => Promise<void> | void) | null = null;
  private cardCallback: ((action: FeishuCardAction) => Promise<void> | void) | null = null;

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  onMessage(callback: (message: FeishuInboundMessage) => Promise<void> | void): void {
    this.messageCallback = callback;
  }
  onCardAction(callback: (action: FeishuCardAction) => Promise<void> | void): void {
    this.cardCallback = callback;
  }
  async emitMessage(message: FeishuInboundMessage): Promise<void> {
    await this.messageCallback?.(message);
  }
  async emitCard(action: FeishuCardAction): Promise<void> {
    await this.cardCallback?.(action);
  }
  async sendText(chatId: string, text: string): Promise<string> {
    return this.record("text", chatId, text);
  }
  async sendCard(chatId: string, card: Record<string, unknown>): Promise<string> {
    return this.record("card", chatId, card);
  }
  async sendPrivateText(openId: string, text: string): Promise<string> {
    return this.record("privateText", openId, text);
  }
  async sendPrivateCard(openId: string, card: Record<string, unknown>): Promise<string> {
    return this.record("privateCard", openId, card);
  }
  async replyText(messageId: string, text: string): Promise<string> {
    return this.record("reply", messageId, text);
  }
  async replyCard(messageId: string, card: Record<string, unknown>): Promise<string> {
    return this.record("replyCard", messageId, card);
  }
  async updateCard(messageId: string, card: Record<string, unknown>): Promise<void> {
    this.messages.push({ kind: "update", target: messageId, content: card, messageId });
    this.throwIfTimeoutInjected();
  }
  async listChats(): Promise<FeishuChatOption[]> {
    if (this.error) throw this.error;
    return [
      { chatId: "oc_engineering", name: "产品研发群", description: "产品、设计与研发协作" },
      { chatId: "oc_operations", name: "运营协作群", description: "运营日常协作" },
    ];
  }
  async listChatMembers(chatId: string): Promise<FeishuChatMember[]> {
    if (this.error) throw this.error;
    const fixture: Record<string, FeishuChatMember[]> = {
      oc_engineering: [
        { openId: "ou_zhangsan", name: "张三" },
        { openId: "ou_lisi", name: "李四" },
      ],
      oc_operations: [{ openId: "ou_wangwu", name: "王五" }],
    };
    return fixture[chatId] ?? [];
  }
  async listMessages(chatId: string, query: FeishuHistoryQuery = {}): Promise<FeishuHistoryMessage[]> {
    if (this.error) throw this.error;
    const maxItems = query.maxItems ?? 200;
    return (this.history[chatId] ?? [])
      .filter((message) => {
        if (query.startTime !== undefined && (message.createTime ?? 0) < query.startTime) return false;
        if (query.endTime !== undefined && (message.createTime ?? 0) > query.endTime) return false;
        return true;
      })
      .slice(0, maxItems);
  }

  async downloadResource(
    messageId: string,
    fileKey: string,
    _type: "image" | "file",
    _name?: string,
  ): Promise<InboundAttachment | null> {
    if (this.error) throw this.error;
    const key = `${messageId}:${fileKey}`;
    this.downloadCalls.push(key);
    return this.resourceDownloads[key] ?? null;
  }

  private throwIfTimeoutInjected(): void {
    if (this.timeoutNextSend) {
      this.timeoutNextSend = false;
      throw new FeishuApiError("飞书发送超时", { timeout: true });
    }
  }

  private async record(kind: string, target: string, content: unknown): Promise<string> {
    if (this.error) throw this.error;
    if (this.hang) return new Promise(() => {});
    const messageId = `om_${this.messages.length + 1}`;
    this.messages.push({ kind, target, content, messageId });
    this.throwIfTimeoutInjected();
    return messageId;
  }
}
