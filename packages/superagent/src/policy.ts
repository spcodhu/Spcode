/**
 * 确定性授权 Gate。IM 文本只是输入，不是授权；
 * 只有 Gate 返回 true 的消息才允许进入会话引擎。
 */

import type { Conversation } from "@spcode/shared/superagent";

/** 授权群 @ 机器人： enabled、非 bot 自身、真正 @ 到 bot、群在白名单、操作人在白名单，缺一不可。 */
export function isAuthorizedGroupMessage(input: {
  enabled: boolean;
  chatId: string;
  operatorId: string;
  allowedChats: string[];
  authorizedOperators: string[];
  mentionedBot: boolean;
  fromBot: boolean;
}): boolean {
  return (
    input.enabled &&
    !input.fromBot &&
    input.mentionedBot &&
    input.allowedChats.includes(input.chatId) &&
    input.authorizedOperators.includes(input.operatorId)
  );
}

/**
 * 授权群背景上下文：开启免@接收后，授权群内非 bot、未@ 的消息可累积为背景上下文。
 * 与触发授权互斥（未@）：只积累上下文，绝不触发轮次或回复。不要求操作人在白名单
 * （群已授权，成员闲聊皆为背景）；是否触发仍由 isAuthorizedGroupMessage 把关。
 */
export function isAuthorizedGroupContext(input: {
  enabled: boolean;
  receiveAllGroupMessages: boolean;
  chatId: string;
  allowedChats: string[];
  fromBot: boolean;
  mentionedBot: boolean;
}): boolean {
  return (
    input.enabled &&
    input.receiveAllGroupMessages &&
    !input.fromBot &&
    !input.mentionedBot &&
    input.allowedChats.includes(input.chatId)
  );
}

/** 授权私聊：操作人在白名单即可（私聊天然指向 bot，无需 @）。 */
export function isAuthorizedPrivateMessage(input: {
  enabled: boolean;
  operatorId: string;
  authorizedOperators: string[];
  fromBot: boolean;
}): boolean {
  return input.enabled && !input.fromBot && input.authorizedOperators.includes(input.operatorId);
}

export function assertConversationOperable(conversation: Conversation): void {
  if (conversation.deletedAt !== null) throw new Error("Conversation is deleted");
}
