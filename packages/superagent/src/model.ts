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

// ---------------------------------------------------------------------------
// 模型备用顺序（纯函数，控制面与单测共用）
// ---------------------------------------------------------------------------

interface ModelRefLike {
  provider: string;
  modelId: string;
}

function sameModel(a: ModelRefLike, b: ModelRefLike): boolean {
  return a.provider === b.provider && a.modelId === b.modelId;
}

/** 按序返回第一个落在可用目录里的模型；都不可用返回 null。 */
export function firstAvailableModel<T extends ModelRefLike>(
  refs: readonly ModelRefLike[],
  available: readonly T[],
): T | null {
  for (const ref of refs) {
    const match = available.find((model) => sameModel(model, ref));
    if (match) return match;
  }
  return null;
}

/**
 * 运行期回退链：[当前模型, ...备用顺序] 过滤可用 + 去重。
 * 当前模型不可用时链从第一个可用备用开始；显式会话由调用方传单元素链（严格不回退）。
 */
export function modelFallbackChain<T extends ModelRefLike>(
  current: ModelRefLike | null,
  fallbackOrder: readonly ModelRefLike[],
  available: readonly T[],
): T[] {
  const refs = current ? [current, ...fallbackOrder] : [...fallbackOrder];
  const chain: T[] = [];
  for (const ref of refs) {
    const match = available.find((model) => sameModel(model, ref));
    if (match && !chain.some((model) => sameModel(model, match))) chain.push(match);
  }
  return chain;
}
