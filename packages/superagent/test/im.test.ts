import type { ImContextMessage } from "@spcode/shared/superagent";
import { describe, expect, it } from "vitest";
import { buildGroupContextBlock, feishuConversationTarget, memberTag, prefixGroupMessage } from "../src/index.js";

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

describe("buildGroupContextBlock", () => {
  function ctx(messageId: string, overrides: Partial<ImContextMessage> = {}): ImContextMessage {
    return {
      chatId: "oc_group",
      messageId,
      operatorOpenId: "ou_abcdef123456",
      text: `内容 ${messageId}`,
      createTime: 1700000000000,
      updateTime: 1700000000000,
      isEdit: false,
      mentionedBot: false,
      receivedAt: 1700000000000,
      ...overrides,
    };
  }

  it("非@消息带成员/时间标签入背景", () => {
    const block = buildGroupContextBlock([ctx("om_a")], { timeZone: "Asia/Shanghai" });
    expect(block).toContain("[群聊近况]");
    expect(block).toContain("[成员 123456 · 2023-11-15 06:13] 内容 om_a");
  });

  it("排除触发消息与非编辑@消息，保留编辑后消息", () => {
    const block = buildGroupContextBlock(
      [
        ctx("om_trigger"),
        ctx("om_at", { mentionedBot: true }),
        ctx("om_at_edit", { mentionedBot: true, isEdit: true }),
        ctx("om_plain"),
      ],
      { excludeMessageId: "om_trigger" },
    );
    expect(block).not.toContain("om_trigger");
    expect(block).not.toContain("] 内容 om_at\n");
    expect(block).toContain("（已编辑） 内容 om_at_edit");
    expect(block).toContain("内容 om_plain");
  });

  it("maxMessages 取最近 N 条，空背景返回空串", () => {
    const messages = [ctx("om_1", { createTime: 1000 }), ctx("om_2", { createTime: 2000 }), ctx("om_3", { createTime: 3000 })];
    const block = buildGroupContextBlock(messages, { maxMessages: 2 });
    expect(block).not.toContain("om_1");
    expect(block).toContain("om_2");
    expect(block).toContain("om_3");
    expect(buildGroupContextBlock([])).toBe("");
    expect(buildGroupContextBlock([ctx("om_x", { mentionedBot: true })])).toBe("");
  });
});