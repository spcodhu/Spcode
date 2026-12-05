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
