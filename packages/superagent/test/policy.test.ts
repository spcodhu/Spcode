import { describe, expect, it } from "vitest";
import { isAuthorizedGroupMessage, isAuthorizedPrivateMessage } from "../src/index.js";

const base = {
  enabled: true,
  chatId: "oc_allowed",
  operatorId: "ou_alice",
  allowedChats: ["oc_allowed"],
  authorizedOperators: ["ou_alice"],
  mentionedBot: true,
  fromBot: false,
};

describe("group gate", () => {
  it("accepts authorized @ in allowed chat", () => {
    expect(isAuthorizedGroupMessage(base)).toBe(true);
  });

  it("fails closed on every missing condition", () => {
    expect(isAuthorizedGroupMessage({ ...base, enabled: false })).toBe(false);
    expect(isAuthorizedGroupMessage({ ...base, fromBot: true })).toBe(false);
    expect(isAuthorizedGroupMessage({ ...base, mentionedBot: false })).toBe(false);
    expect(isAuthorizedGroupMessage({ ...base, chatId: "oc_other" })).toBe(false);
    expect(isAuthorizedGroupMessage({ ...base, operatorId: "ou_bob" })).toBe(false);
    expect(isAuthorizedGroupMessage({ ...base, allowedChats: [] })).toBe(false);
    expect(isAuthorizedGroupMessage({ ...base, authorizedOperators: [] })).toBe(false);
  });
});

describe("private gate", () => {
  const priv = { enabled: true, operatorId: "ou_alice", authorizedOperators: ["ou_alice"], fromBot: false };

  it("accepts authorized operator without mention", () => {
    expect(isAuthorizedPrivateMessage(priv)).toBe(true);
  });

  it("fails closed", () => {
    expect(isAuthorizedPrivateMessage({ ...priv, enabled: false })).toBe(false);
    expect(isAuthorizedPrivateMessage({ ...priv, fromBot: true })).toBe(false);
    expect(isAuthorizedPrivateMessage({ ...priv, operatorId: "ou_bob" })).toBe(false);
  });
});