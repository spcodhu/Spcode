import { describe, expect, it } from "vitest";
import { feishuConversationTarget, memberTag, prefixGroupMessage } from "../src/index.js";

describe("feishu conversation mapping", () => {
  it("maps p2p to a persistent per-operator conversation", () => {
    expect(
      feishuConversationTarget({ chatId: "oc_p2p", chatType: "p2p", operatorOpenId: "ou_alice" }),
    ).toEqual({ source: "feishu_p2p", sourceKey: "ou_alice" });
  });

  it("maps normal group to one shared conversation", () => {
    expect(feishuConversationTarget({ chatId: "oc_group", chatType: "group", operatorOpenId: "ou_alice" })).toEqual({
      source: "feishu_group",
      sourceKey: "oc_group",
    });
  });

  it("maps topic group threads to independent conversations", () => {
    expect(
      feishuConversationTarget({
        chatId: "oc_group",
        chatType: "group",
        operatorOpenId: "ou_alice",
        threadId: "omt_topic1",
      }),
    ).toEqual({ source: "feishu_group", sourceKey: "oc_group:omt_topic1" });
  });

  it("keeps different operators in the same group conversation", () => {
    const a = feishuConversationTarget({ chatId: "oc_group", chatType: "group", operatorOpenId: "ou_alice" });
    const b = feishuConversationTarget({ chatId: "oc_group", chatType: "group", operatorOpenId: "ou_bob" });
    expect(a.sourceKey).toBe(b.sourceKey);
  });
});

describe("member tags", () => {
  it("produces stable short tags", () => {
    expect(memberTag("ou_abcdef123456")).toBe("123456");
    expect(prefixGroupMessage("你好", "ou_abcdef123456")).toBe("[成员 123456] 你好");
  });
});