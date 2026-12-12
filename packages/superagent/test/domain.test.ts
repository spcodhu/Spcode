import { describe, expect, it } from "vitest";
import {
  deriveConversationStatus,
  expireConfirmation,
  firstAvailableModel,
  modelFallbackChain,
  newId,
  nextRunStatus,
  resolveConfirmation,
} from "../src/index.js";
import type { Confirmation, RunStatus } from "../src/index.js";

function confirmation(overrides: Partial<Confirmation> = {}): Confirmation {
  return {
    id: "cf_test",
    conversationId: "cv_test",
    runId: "run_test",
    kind: "permission",
    payload: { requestId: "req_1", toolName: "bash", risk: "outward" },
    status: "pending",
    decidedBy: null,
    decidedAt: null,
    expiresAt: 10_000,
    imMessageId: null,
    createdAt: 1_000,
    ...overrides,
  };
}

describe("run state machine", () => {
  it("walks the happy path", () => {
    expect(nextRunStatus("queued", "start")).toBe("running");
    expect(nextRunStatus("running", "settled")).toBe("completed");
  });

  it("walks the confirmation path", () => {
    expect(nextRunStatus("running", "confirmationRequested")).toBe("waiting_confirmation");
    expect(nextRunStatus("waiting_confirmation", "confirmationResolved")).toBe("running");
    // 超时拒绝后模型自然收尾
    expect(nextRunStatus("waiting_confirmation", "settled")).toBe("completed");
  });

  it("allows cancel/fail/interrupt from every active state", () => {
    for (const status of ["queued", "running", "waiting_confirmation"] as RunStatus[]) {
      expect(nextRunStatus(status, "cancel")).toBe("cancelled");
      expect(nextRunStatus(status, "fail")).toBe("failed");
      expect(nextRunStatus(status, "interrupt")).toBe("interrupted");
    }
  });

  it("fails closed on illegal transitions", () => {
    expect(() => nextRunStatus("completed", "start")).toThrow();
    expect(() => nextRunStatus("queued", "settled")).toThrow();
    expect(() => nextRunStatus("running", "confirmationResolved")).toThrow();
    expect(() => nextRunStatus("interrupted", "cancel")).toThrow();
    expect(() => nextRunStatus("cancelled", "start")).toThrow();
  });
});

describe("conversation status derivation", () => {
  it("derives from active runs only", () => {
    expect(deriveConversationStatus([])).toBe("idle");
    expect(deriveConversationStatus(["completed", "failed"])).toBe("idle");
    expect(deriveConversationStatus(["queued"])).toBe("running");
    expect(deriveConversationStatus(["running"])).toBe("running");
    expect(deriveConversationStatus(["waiting_confirmation"])).toBe("waiting");
    expect(deriveConversationStatus(["waiting_confirmation", "queued"])).toBe("running");
  });
});

describe("confirmation resolution", () => {
  it("approves pending before expiry", () => {
    const result = resolveConfirmation(confirmation(), { approved: true, actor: "usr_a", now: 5_000 });
    expect(result.changed).toBe(true);
    expect(result.confirmation.status).toBe("approved");
    expect(result.confirmation.decidedBy).toBe("usr_a");
  });

  it("denies pending before expiry", () => {
    const result = resolveConfirmation(confirmation(), { approved: false, actor: "usr_b", now: 5_000 });
    expect(result.confirmation.status).toBe("denied");
  });

  it("expires at deadline instead of deciding", () => {
    const result = resolveConfirmation(confirmation(), { approved: true, actor: "usr_a", now: 10_000 });
    expect(result.confirmation.status).toBe("expired");
    expect(result.confirmation.decidedBy).toBeNull();
  });

  it("is idempotent for double clicks and dual-channel races", () => {
    const first = resolveConfirmation(confirmation(), { approved: true, actor: "web", now: 2_000 });
    const second = resolveConfirmation(first.confirmation, { approved: false, actor: "im", now: 3_000 });
    expect(second.changed).toBe(false);
    expect(second.confirmation.status).toBe("approved");
    expect(second.confirmation.decidedBy).toBe("web");
  });

  it("expire timer does not touch decided confirmations", () => {
    const decided = resolveConfirmation(confirmation(), { approved: true, actor: "web", now: 2_000 }).confirmation;
    const result = expireConfirmation(decided, 20_000);
    expect(result.changed).toBe(false);
    expect(result.confirmation.status).toBe("approved");
  });

  it("expire timer closes pending", () => {
    const result = expireConfirmation(confirmation(), 20_000);
    expect(result.changed).toBe(true);
    expect(result.confirmation.status).toBe("expired");
  });
});

describe("identifiers", () => {
  it("uses recognizable prefixes", () => {
    expect(newId("cv")).toMatch(/^cv_[a-f0-9]{32}$/);
    expect(newId("run")).toMatch(/^run_[a-f0-9]{32}$/);
    expect(newId("cv")).not.toBe(newId("cv"));
  });
});

describe("model fallback order", () => {
  const a = { provider: "p", modelId: "a" };
  const b = { provider: "p", modelId: "b" };
  const c = { provider: "q", modelId: "c" };

  it("firstAvailableModel picks the first available in order", () => {
    expect(firstAvailableModel([a, b, c], [b, c])).toEqual(b);
    expect(firstAvailableModel([a, b], [c])).toBeNull();
    expect(firstAvailableModel([], [a])).toBeNull();
  });

  it("chain starts with current then follows order, dedup and filter unavailable", () => {
    expect(modelFallbackChain(a, [b, a, c], [a, b, c])).toEqual([a, b, c]);
    // 当前模型不可用：链从第一个可用备用开始
    expect(modelFallbackChain(a, [b, c], [b, c])).toEqual([b, c]);
    // 备用里不可用的被跳过
    expect(modelFallbackChain(a, [b, c], [a, c])).toEqual([a, c]);
  });

  it("chain without current uses order only", () => {
    expect(modelFallbackChain(null, [b, c], [a, b, c])).toEqual([b, c]);
    expect(modelFallbackChain(null, [], [a])).toEqual([]);
  });
});