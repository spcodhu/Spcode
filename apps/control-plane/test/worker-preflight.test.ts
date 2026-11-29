import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config.js";
import { checkBuiltInWorker } from "../src/worker-preflight.js";

const homes: string[] = [];
afterEach(() => {
  while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("内置 Worker 环境预检", () => {
  it("只检查环境，不启动 Worker；缺失本机模型 Profile 时失败", () => {
    const home = mkdtempSync(join(tmpdir(), "spcode-worker-preflight-"));
    homes.push(home);
    const repo = join(home, "repo");
    mkdirSync(repo);
    vi.stubEnv("SPCODE_SUPERAGENT_FAKE_WORKER", "1");
    const config = new ConfigStore(home).get();
    config.repositories = [{ repo: "owner/repo", localPath: repo, chatId: "", defaultBranch: "main", labels: [] }];
    expect(checkBuiltInWorker(home, home, config).ok).toBe(true);

    config.repositories[0]!.localPath = join(home, "missing-repo");
    const missing = checkBuiltInWorker(home, home, config);
    expect(missing.ok).toBe(false);
    expect(missing.checks.some((check) => check.key === "repository" && !check.ok)).toBe(false);
    expect(
      missing.checks.some((check) => check.key === `repository:${config.repositories[0]!.localPath}` && !check.ok),
    ).toBe(true);
  });

  it("真实模式没有本机 auth.json 时明确阻止启用", () => {
    const home = mkdtempSync(join(tmpdir(), "spcode-worker-preflight-model-"));
    homes.push(home);
    const result = checkBuiltInWorker(home, home, new ConfigStore(home).get());
    expect(result.ok).toBe(false);
    expect(result.checks.some((check) => check.key === "model" && !check.ok)).toBe(true);
    expect(result.checks.some((check) => check.key === "repository" && !check.ok)).toBe(true);
  });
});
