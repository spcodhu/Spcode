import { describe, expect, it } from "vitest";
import {
  DEFAULT_SUPERAGENT_CONFIG,
  parseConfirmationDecision,
  parseConversationPatch,
  parseCreateConversation,
  parseSendMessage,
  sanitizeSuperAgentConfig,
} from "@spcode/shared/superagent";

describe("config sanitize", () => {
  it("falls back to defaults on garbage", () => {
    expect(sanitizeSuperAgentConfig(null)).toEqual(DEFAULT_SUPERAGENT_CONFIG);
    expect(sanitizeSuperAgentConfig({ concurrency: 99 })).toEqual(DEFAULT_SUPERAGENT_CONFIG);
    expect(sanitizeSuperAgentConfig({ concurrency: 0 }).concurrency).toBe(2);
  });

  it("keeps valid values and trims lists", () => {
    const config = sanitizeSuperAgentConfig({
      concurrency: 4,
      allowedChats: [" oc_a ", "oc_a", "", "oc_b"],
      authorizedOperators: ["ou_a"],
      defaultModel: { provider: " deepseek ", modelId: " deepseek-chat " },
      publicUrl: "https://agent.example.com/",
      traceFullText: true,
      disabledProviders: [" openai ", "openai"],
      disabledModels: ["deepseek/deepseek-chat"],
      modelCatalogAutoSync: false,
      modelPricing: {
        "deepseek/deepseek-chat": { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
      },
    });
    expect(config.concurrency).toBe(4);
    expect(config.allowedChats).toEqual(["oc_a", "oc_b"]);
    expect(config.defaultModel).toEqual({ provider: "deepseek", modelId: "deepseek-chat" });
    expect(config.publicUrl).toBe("https://agent.example.com");
    expect(config.traceFullText).toBe(true);
    expect(config.disabledProviders).toEqual(["openai"]);
    expect(config.disabledModels).toEqual(["deepseek/deepseek-chat"]);
    expect(config.modelCatalogAutoSync).toBe(false);
    expect(config.modelPricing["deepseek/deepseek-chat"]).toEqual({
      input: 1,
      output: 2,
      cacheRead: 0.1,
      cacheWrite: 0.2,
    });
  });

  it("sanitizes model toggles and pricing without sharing mutable defaults", () => {
    const config = sanitizeSuperAgentConfig({
      disabledProviders: "openai",
      disabledModels: [1, " a/b "],
      modelCatalogAutoSync: "yes",
      modelPricing: { "a/b": { input: -1, output: 2, cacheRead: 0, cacheWrite: 0 } },
    });
    expect(config.disabledProviders).toEqual([]);
    expect(config.disabledModels).toEqual(["a/b"]);
    expect(config.modelCatalogAutoSync).toBe(true);
    expect(config.modelPricing).toEqual({});
    expect(DEFAULT_SUPERAGENT_CONFIG.modelPricing).toEqual({});
  });

  it("rejects invalid publicUrl", () => {
    expect(sanitizeSuperAgentConfig({ publicUrl: "ftp://x" }).publicUrl).toBe("");
    expect(sanitizeSuperAgentConfig({ publicUrl: "not a url" }).publicUrl).toBe("");
  });

  it("receiveAllGroupMessages 默认 false，仅 true 生效", () => {
    expect(sanitizeSuperAgentConfig({}).receiveAllGroupMessages).toBe(false);
    expect(sanitizeSuperAgentConfig({ receiveAllGroupMessages: true }).receiveAllGroupMessages).toBe(true);
    expect(sanitizeSuperAgentConfig({ receiveAllGroupMessages: "yes" }).receiveAllGroupMessages).toBe(false);
  });

  it("timezone 默认 Asia/Shanghai，非法回落", () => {
    expect(sanitizeSuperAgentConfig({}).timezone).toBe("Asia/Shanghai");
    expect(sanitizeSuperAgentConfig({ timezone: "UTC" }).timezone).toBe("UTC");
    expect(sanitizeSuperAgentConfig({ timezone: "Not/Zone" }).timezone).toBe("Asia/Shanghai");
    expect(sanitizeSuperAgentConfig({ timezone: 123 }).timezone).toBe("Asia/Shanghai");
  });

  it("时效压缩阈值：默认 12/30，0 合法（禁用），越界回落", () => {
    const d = sanitizeSuperAgentConfig({});
    expect(d.compactionMaxAgeHours).toBe(12);
    expect(d.compactionMaxTurns).toBe(30);
    expect(sanitizeSuperAgentConfig({ compactionMaxAgeHours: 0, compactionMaxTurns: 0 }).compactionMaxAgeHours).toBe(0);
    expect(sanitizeSuperAgentConfig({ compactionMaxAgeHours: 9999 }).compactionMaxAgeHours).toBe(12);
    expect(sanitizeSuperAgentConfig({ compactionMaxTurns: -5 }).compactionMaxTurns).toBe(30);
  });

  it("sanitizes modelFallbackOrder: trim, dedup, drop invalid, cap", () => {
    const config = sanitizeSuperAgentConfig({
      modelFallbackOrder: [
        { provider: " p ", modelId: " a " },
        { provider: "p", modelId: "a" }, // 重复
        { provider: "", modelId: "x" }, // 非法
        { provider: "q", modelId: "b" },
        "garbage",
      ],
    });
    expect(config.modelFallbackOrder).toEqual([
      { provider: "p", modelId: "a" },
      { provider: "q", modelId: "b" },
    ]);
    expect(sanitizeSuperAgentConfig({}).modelFallbackOrder).toEqual([]);
    const many = Array.from({ length: 30 }, (_, i) => ({ provider: "p", modelId: `m${i}` }));
    expect(sanitizeSuperAgentConfig({ modelFallbackOrder: many }).modelFallbackOrder).toHaveLength(20);
  });
});

describe("message parse", () => {
  it("accepts text", () => {
    expect(parseSendMessage({ text: "你好" })).toEqual({ text: "你好" });
  });

  it("accepts attachments without text", () => {
    const parsed = parseSendMessage({
      text: "",
      attachments: [{ name: "a.png", mimeType: "image/png", data: "aGVsbG8=" }],
    });
    expect(parsed.attachments).toHaveLength(1);
  });

  it("backgroundContext 可选：空/非串丢弃，有值保留", () => {
    expect(parseSendMessage({ text: "你好" }).backgroundContext).toBeUndefined();
    expect(parseSendMessage({ text: "你好", backgroundContext: "  " }).backgroundContext).toBeUndefined();
    expect(parseSendMessage({ text: "你好", backgroundContext: 123 }).backgroundContext).toBeUndefined();
    expect(parseSendMessage({ text: "你好", backgroundContext: "[群聊近况] x" }).backgroundContext).toBe("[群聊近况] x");
  });

  it("sentAt 可选：仅正有限数生效", () => {
    expect(parseSendMessage({ text: "你好" }).sentAt).toBeUndefined();
    expect(parseSendMessage({ text: "你好", sentAt: 0 }).sentAt).toBeUndefined();
    expect(parseSendMessage({ text: "你好", sentAt: -1 }).sentAt).toBeUndefined();
    expect(parseSendMessage({ text: "你好", sentAt: "1700000000000" }).sentAt).toBeUndefined();
    expect(parseSendMessage({ text: "你好", sentAt: 1700000000000 }).sentAt).toBe(1700000000000);
  });

  it("rejects empty and oversized input", () => {
    expect(() => parseSendMessage({})).toThrow();
    expect(() => parseSendMessage({ text: "   " })).toThrow();
    expect(() => parseSendMessage({ text: "x".repeat(200_001) })).toThrow();
    expect(() =>
      parseSendMessage({ text: "x", attachments: Array.from({ length: 21 }, () => ({ name: "a", mimeType: "b", data: "c" })) }),
    ).toThrow();
  });
});

describe("confirmation decision parse", () => {
  it("accepts boolean decision", () => {
    expect(parseConfirmationDecision({ approved: true })).toEqual({ approved: true });
  });

  it("accepts question answers", () => {
    expect(parseConfirmationDecision({ approved: true, answers: { q1: "选项 A" } })).toEqual({
      approved: true,
      answers: { q1: "选项 A" },
    });
  });

  it("rejects malformed input", () => {
    expect(() => parseConfirmationDecision({})).toThrow();
    expect(() => parseConfirmationDecision({ approved: "yes" })).toThrow();
    expect(() => parseConfirmationDecision({ approved: true, answers: { q1: 3 } })).toThrow();
  });
});

describe("conversation patch/create parse", () => {
  it("accepts partial patch", () => {
    expect(parseConversationPatch({ title: "新名字", permissionMode: "never" })).toEqual({
      title: "新名字",
      permissionMode: "never",
    });
  });

  it("rejects invalid permission mode and repo url", () => {
    expect(() => parseConversationPatch({ permissionMode: "yolo" })).toThrow();
    expect(() => parseConversationPatch({ repoUrl: "git@github.com:x/y.git" })).toThrow();
  });

  it("create accepts empty and rejects garbage", () => {
    expect(parseCreateConversation(undefined)).toEqual({});
    expect(parseCreateConversation({ repoUrl: "https://github.com/x/y" })).toEqual({
      repoUrl: "https://github.com/x/y",
    });
    expect(() => parseCreateConversation("x")).toThrow();
  });
});