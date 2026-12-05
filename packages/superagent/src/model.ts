/**
 * V2 领域类型与标识符。wire 类型的唯一事实源是 @spcode/shared/superagent；
 * 本包只补充领域侧 helper，不复制类型。
 */

export type {
  Artifact,
  Confirmation,
  ConfirmationKind,
  ConfirmationPayload,
  ConfirmationStatus,
  Conversation,
  ConversationPermissionMode,
  ConversationSource,
  ConversationStatus,
  ConversationSummary,
  ImEvent,
  Message,
  MessageContent,
  MessageKind,
  MessageOrigin,
  MessageRole,
  OutboxKind,
  OutboxRecord,
  OutboxStatus,
  Run,
  RunStatus,
  RunUsage,
  ShareLink,
  SuperAgentConfig,
  SuperAgentEvent,
  TraceIndexEntry,
  TraceLevel,
  TraceSpan,
} from "@spcode/shared/superagent";
export { isRunActive, SUPERAGENT_PROTOCOL_VERSION } from "@spcode/shared/superagent";

export type IdPrefix = "cv" | "msg" | "run" | "cf" | "ar" | "sl" | "ob" | "sp";

/** 领域标识符：前缀 + 无连字符 UUID，日志与 trace 里一眼可辨。 */
export function newId(prefix: IdPrefix): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}
