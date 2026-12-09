import { describe, expect, it } from "vitest";
import { parseInboundContent } from "../src/integrations/feishu/content.js";

describe("parseInboundContent", () => {
  it("text 消息提取纯文本", () => {
    const parsed = parseInboundContent("text", JSON.stringify({ text: "@_user_1 你好" }));
    expect(parsed).toEqual({ text: "@_user_1 你好", resources: [] });
  });

  it("image 消息产生图片资源", () => {
    const parsed = parseInboundContent("image", JSON.stringify({ image_key: "img_v3_abc" }));
    expect(parsed).toEqual({ text: "", resources: [{ key: "img_v3_abc", type: "image", kind: "image" }] });
  });

  it("file 消息带文件名", () => {
    const parsed = parseInboundContent("file", JSON.stringify({ file_key: "file_v3_x", file_name: "需求.pdf" }));
    expect(parsed).toEqual({
      text: "",
      resources: [{ key: "file_v3_x", type: "file", kind: "file", name: "需求.pdf" }],
    });
  });

  it("post 图文混排：文本+链接+@+图片", () => {
    const content = {
      zh_cn: {
        title: "看看这个",
        content: [
          [
            { tag: "text", text: "请分析这张图 " },
            { tag: "at", user_id: "ou_bot", user_name: "bot" },
            { tag: "a", text: "文档", href: "https://example.com/doc" },
          ],
          [{ tag: "img", image_key: "img_v3_p1" }],
          [{ tag: "text", text: "第二段" }],
        ],
      },
    };
    const parsed = parseInboundContent("post", JSON.stringify(content));
    expect(parsed).toEqual({
      text: ["看看这个", "请分析这张图 @_user_1 文档（https://example.com/doc）", "第二段"].join("\n"),
      resources: [{ key: "img_v3_p1", type: "image", kind: "image" }],
    });
  });

  it("post 非 zh_cn locale 也能解析（遍历兜底）", () => {
    const content = { en_us: { content: [[{ tag: "text", text: "hello" }]] } };
    const parsed = parseInboundContent("post", JSON.stringify(content));
    expect(parsed?.text).toBe("hello");
  });

  it("post 中的 media（视频）以占位文本提示", () => {
    const content = { zh_cn: { content: [[{ tag: "media", file_key: "file_v3_v" }]] } };
    const parsed = parseInboundContent("post", JSON.stringify(content));
    expect(parsed?.text).toBe("[视频]");
    expect(parsed?.resources).toEqual([]);
  });

  it("不支持类型返回 null（sticker/merge_forward 等）", () => {
    expect(parseInboundContent("sticker", JSON.stringify({ file_key: "x" }))).toBeNull();
    expect(parseInboundContent("merge_forward", JSON.stringify({}))).toBeNull();
    expect(parseInboundContent("audio", JSON.stringify({ file_key: "x" }))).toBeNull();
    expect(parseInboundContent("media", JSON.stringify({ file_key: "x" }))).toBeNull();
  });

  it("非法 JSON 返回 null", () => {
    expect(parseInboundContent("text", "not-json")).toBeNull();
  });

  it("image/file 缺 key 返回 null", () => {
    expect(parseInboundContent("image", JSON.stringify({}))).toBeNull();
    expect(parseInboundContent("file", JSON.stringify({}))).toBeNull();
  });
});
