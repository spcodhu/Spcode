import { describe, expect, it } from "vitest";
import { sessionEnvironment } from "../src/env.js";

describe("session environment whitelist", () => {
  it("never passes IM/GitHub secrets to children", () => {
    process.env.SPCODE_FEISHU_APP_SECRET = "feishu-secret";
    process.env.SPCODE_GITHUB_TOKEN = "ghp_secret";
    process.env.SPCODE_CONFIG_ENCRYPTION_KEY = "key";
    try {
      const env = sessionEnvironment({ SPCODE_HOME: "/data" });
      expect(env.SPCODE_FEISHU_APP_SECRET).toBeUndefined();
      expect(env.SPCODE_GITHUB_TOKEN).toBeUndefined();
      expect(env.SPCODE_CONFIG_ENCRYPTION_KEY).toBeUndefined();
      expect(env.SPCODE_HOME).toBe("/data");
      expect(env.CI).toBe("1");
      expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    } finally {
      delete process.env.SPCODE_FEISHU_APP_SECRET;
      delete process.env.SPCODE_GITHUB_TOKEN;
      delete process.env.SPCODE_CONFIG_ENCRYPTION_KEY;
    }
  });

  it("passes proxy and model provider env", () => {
    process.env.HTTPS_PROXY = "http://127.0.0.1:7890";
    process.env.DEEPSEEK_API_KEY = "sk-model";
    try {
      const env = sessionEnvironment();
      expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
      expect(env.DEEPSEEK_API_KEY).toBe("sk-model");
    } finally {
      delete process.env.HTTPS_PROXY;
      delete process.env.DEEPSEEK_API_KEY;
    }
  });

  it("extra overrides win", () => {
    const env = sessionEnvironment({ SPCODE_SUPERAGENT_CONVERSATION: "cv_1" });
    expect(env.SPCODE_SUPERAGENT_CONVERSATION).toBe("cv_1");
  });
});
