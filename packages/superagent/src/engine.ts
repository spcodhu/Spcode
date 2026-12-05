/**
 * 轮次与确认的纯状态机。所有迁移失败关闭：非法迁移抛错，
 * 服务层捕获后落 failed 并留 trace，绝不静默吞掉状态矛盾。
 */

import type { Confirmation, ConfirmationStatus, ConversationStatus, RunStatus } from "@spcode/shared/superagent";
import { isRunActive } from "@spcode/shared/superagent";

export type RunEvent =
  | "start"
  | "confirmationRequested"
  | "confirmationResolved"
  | "settled"
  | "fail"
  | "cancel"
  | "interrupt";

const TRANSITIONS: Record<RunStatus, Partial<Record<RunEvent, RunStatus>>> = {
  queued: { start: "running", fail: "failed", cancel: "cancelled", interrupt: "interrupted" },
  running: {
    confirmationRequested: "waiting_confirmation",
    settled: "completed",
    fail: "failed",
    cancel: "cancelled",
    interrupt: "interrupted",
  },
  waiting_confirmation: {
    confirmationResolved: "running",
    // 确认超时按拒绝收尾后模型仍会自然 settle
    settled: "completed",
    fail: "failed",
    cancel: "cancelled",
    interrupt: "interrupted",
  },
  completed: {},
  failed: {},
  cancelled: {},
  interrupted: {},
};

export function nextRunStatus(current: RunStatus, event: RunEvent): RunStatus {
  const next = TRANSITIONS[current]?.[event];
  if (!next) throw new Error(`Illegal run transition: ${current} + ${event}`);
  return next;
}

/** 会话状态由活跃轮次派生，不单独持久化第二份事实。 */
export function deriveConversationStatus(activeRunStatuses: RunStatus[]): ConversationStatus {
  if (activeRunStatuses.some((status) => status === "running" || status === "queued")) return "running";
  if (activeRunStatuses.some((status) => status === "waiting_confirmation")) return "waiting";
  return "idle";
}

export function assertRunActive(status: RunStatus): void {
  if (!isRunActive(status)) throw new Error(`Run is not active: ${status}`);
}

export interface ConfirmationDecision {
  approved: boolean;
  actor: string;
  now: number;
}

export interface ConfirmationResolution {
  confirmation: Confirmation;
  /** false = 已裁决/已过期的幂等返回（重复点击、双端竞争），调用方不得重复回传 runtime */
  changed: boolean;
}

/** 裁决失败关闭：只有 pending 且未过期才推进；其余幂等返回既有终态。 */
export function resolveConfirmation(
  confirmation: Confirmation,
  decision: ConfirmationDecision,
): ConfirmationResolution {
  if (confirmation.status !== "pending") return { confirmation, changed: false };
  if (decision.now >= confirmation.expiresAt) {
    return {
      confirmation: { ...confirmation, status: "expired", decidedAt: decision.now },
      changed: true,
    };
  }
  const status: ConfirmationStatus = decision.approved ? "approved" : "denied";
  return {
    confirmation: { ...confirmation, status, decidedBy: decision.actor, decidedAt: decision.now },
    changed: true,
  };
}

/** 服务侧计时器到期：pending → expired；已裁决的不动。 */
export function expireConfirmation(confirmation: Confirmation, now: number): ConfirmationResolution {
  if (confirmation.status !== "pending") return { confirmation, changed: false };
  return { confirmation: { ...confirmation, status: "expired", decidedAt: now }, changed: true };
}
