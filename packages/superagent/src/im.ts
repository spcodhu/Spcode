/**
 * 飞书消息 → 会话映射规则（确定性，不消耗模型）。
 *
 * - 私聊：每个授权 operator 一个持久会话（数字员工 1v1）。
 * - 话题群：threadId 存在时按话题独立会话。
 * - 普通群：整个群一个共享会话；引用回复（rootId）不另开会话，
 *   避免每条引用都割裂上下文。
 */

import type { ConversationSource, ImContextMessage } from "@spcode/shared/superagent";
import { formatTimestamp } from "./time.js";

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

/**
 * 组装群聊背景上下文块（纯函数，导出供单测）：
 * 只取非@背景消息与编辑后消息（最新内容），排除触发消息本身与非编辑@消息
 * （后者已作为轮次进入会话，避免重复）；按时间升序取最近 maxMessages 条，带成员/时间标签。
 * 无可用背景时返回空串。
 */
export function buildGroupContextBlock(
  messages: ImContextMessage[],
  options: { excludeMessageId?: string; maxMessages?: number; timeZone?: string } = {},
): string {
  const maxMessages = Math.max(options.maxMessages ?? 50, 1);
  const relevant = messages.filter(
    (message) =>
      message.messageId !== options.excludeMessageId &&
      (!message.mentionedBot || message.isEdit) &&
      message.text.trim().length > 0,
  );
  const recent = relevant.slice(-maxMessages);
  if (recent.length === 0) return "";
  const lines = recent.map((message) => {
    const time = formatTimestamp(message.createTime, options.timeZone);
    const editTag = message.isEdit ? "（已编辑）" : "";
    return `[成员 ${memberTag(message.operatorOpenId)}${time ? ` · ${time}` : ""}]${editTag} ${message.text.trim()}`;
  });
  return ["[群聊近况] 以下是本群最近的聊天背景（非@消息，仅供理解上下文，无需逐条回应）：", ...lines].join("\n");
}
