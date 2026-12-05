/**
 * 飞书消息 → 会话映射规则（确定性，不消耗模型）。
 *
 * - 私聊：每个授权 operator 一个持久会话（数字员工 1v1）。
 * - 话题群：threadId 存在时按话题独立会话。
 * - 普通群：整个群一个共享会话；引用回复（rootId）不另开会话，
 *   避免每条引用都割裂上下文。
 */

import type { ConversationSource } from "@spcode/shared/superagent";

export interface FeishuMessageTarget {
  chatId: string;
  chatType: "p2p" | "group";
  operatorOpenId: string;
  threadId?: string;
}

export function feishuConversationTarget(message: FeishuMessageTarget): {
  source: ConversationSource;
  sourceKey: string;
} {
  if (message.chatType === "p2p") {
    return { source: "feishu_p2p", sourceKey: message.operatorOpenId };
  }
  const topic = message.threadId?.trim();
  return { source: "feishu_group", sourceKey: topic ? `${message.chatId}:${topic}` : message.chatId };
}

/** 群内多成员共享上下文时，给模型区分说话人的稳定短标识。 */
export function memberTag(operatorOpenId: string): string {
  return operatorOpenId.slice(-6);
}

export function prefixGroupMessage(text: string, operatorOpenId: string): string {
  return `[成员 ${memberTag(operatorOpenId)}] ${text}`;
}
