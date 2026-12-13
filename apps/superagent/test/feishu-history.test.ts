import { describe, expect, it } from "vitest";
import { normalizeFeishuHistoryMessage, normalizeFeishuTimestamp } from "../src/integrations/feishu/api.js";

const BOT = "ou_bot";

function rawItem(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    message_id: "om_1",
    chat_id: "oc_group",
    msg_type: "text",
    create_time: "1700000000",
    update_time: "1700000000",
    sender: { id: "ou_zhangsan", id_type: "open_id", sender_type: "user" },
    body: { content: JSON.stringify({ text: "你好" }) },
    mentions: [],
    ...overrides,
  };
}

describe("normalizeFeishuTimestamp", () => {
  it("秒级（10 位）转毫秒", () => {
    expect(normalizeFeishuTimestamp("1700000000")).toBe(1700000000000);
  });

  it("毫秒级（13 位）原样", () => {
    expect(normalizeFeishuTimestamp("1700000000000")).toBe(1700000000000);
  });

  it("非法/非正数返回 undefined", () => {
    expect(normalizeFeishuTimestamp(undefined)).toBeUndefined();
    expect(normalizeFeishuTimestamp("abc")).toBeUndefined();
    expect(normalizeFeishuTimestamp(0)).toBeUndefined();
    expect(normalizeFeishuTimestamp(-5)).toBeUndefined();
  });
});

describe("normalizeFeishuHistoryMessage", () => {
  it("text 消息归一化：时间转毫秒、未编辑", () => {
    const message = normalizeFeishuHistoryMessage(rawItem(), "oc_group", BOT);
    expect(message).toMatchObject({
      messageId: "om_1",
      chatId: "oc_group",
      operatorOpenId: "ou_zhangsan",
      fromBot: false,
      text: "你好",
      createTime: 1700000000000,
      edited: false,
    });
  });

  it("updated 标记或 update_time 晚于 create_time 判为编辑", () => {
    expect(normalizeFeishuHistoryMessage(rawItem({ updated: true }), "oc_group", BOT)?.edited).toBe(true);
    expect(
      normalizeFeishuHistoryMessage(rawItem({ create_time: "1700000000", update_time: "1700000999" }), "oc_group", BOT)
        ?.edited,
    ).toBe(true);
  });

  it("已删除/缺 message_id 返回 null", () => {
    expect(normalizeFeishuHistoryMessage(rawItem({ deleted: true }), "oc_group", BOT)).toBeNull();
    expect(normalizeFeishuHistoryMessage(rawItem({ message_id: "" }), "oc_group", BOT)).toBeNull();
  });

  it("图片消息暴露 resources 供网关下载落盘，归一化不下载", () => {
    const message = normalizeFeishuHistoryMessage(
      rawItem({ msg_type: "image", body: { content: JSON.stringify({ image_key: "img_v3_x" }) } }),
      "oc_group",
      BOT,
    );
    expect(message?.text).toBe("");
    expect(message?.resources).toEqual([{ key: "img_v3_x", type: "image", kind: "image" }]);
  });

  it("rawContent 透传原始 body.content（interactive 卡对账依赖）", () => {
    const cardContent = JSON.stringify({ header: { title: { content: "等待确认" } }, elements: [] });
    const message = normalizeFeishuHistoryMessage(
      rawItem({ msg_type: "interactive", body: { content: cardContent } }),
      "oc_group",
      BOT,
    );
    expect(message?.unsupportedType).toBe("interactive");
    expect(message?.rawContent).toBe(cardContent);
  });

  it("不支持类型标记 unsupportedType", () => {
    const message = normalizeFeishuHistoryMessage(
      rawItem({ msg_type: "sticker", body: { content: JSON.stringify({}) } }),
      "oc_group",
      BOT,
    );
    expect(message?.unsupportedType).toBe("sticker");
    expect(message?.text).toBe("");
  });

  it("bot 自身消息判 fromBot", () => {
    expect(
      normalizeFeishuHistoryMessage(rawItem({ sender: { id: BOT, sender_type: "user" } }), "oc_group", BOT)?.fromBot,
    ).toBe(true);
    expect(
      normalizeFeishuHistoryMessage(rawItem({ sender: { id: "ou_other_bot", sender_type: "app" } }), "oc_group", BOT)
        ?.fromBot,
    ).toBe(true);
  });

  it("mentions 归一化（list 接口 id 为字符串）", () => {
    const message = normalizeFeishuHistoryMessage(
      rawItem({ mentions: [{ key: "@_user_1", id: BOT, name: "助手" }] }),
      "oc_group",
      BOT,
    );
    expect(message?.mentions).toEqual([{ openId: BOT, name: "助手", key: "@_user_1" }]);
  });
});
