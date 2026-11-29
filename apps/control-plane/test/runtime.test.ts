import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_SUPERAGENT_CONFIG } from "@spcode/shared/superagent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalControlPlane } from "../src/runtime.js";
import { NodeWorkerRunner } from "../src/worker-runner.js";

const root = dirname(fileURLToPath(import.meta.url));
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.unstubAllEnvs();
});

describe("运行时 Worker 模式", () => {
  it("内置 Worker 默认关闭", () => {
    expect(DEFAULT_SUPERAGENT_CONFIG.localWorkerEnabled).toBe(false);
  });

  it("SPCODE_LOCAL_WORKER_ENABLED=0 时不为待办工作创建本地 Attempt", async () => {
    const home = mkdtempSync(join(tmpdir(), "spcode-runtime-remote-worker-"));
    const repo = join(home, "repo");
    const workbenchDir = join(home, "workbench");
    mkdirSync(workbenchDir, { recursive: true });
    writeFileSync(join(workbenchDir, "index.html"), "<title>Spcode</title>");
    execFileSync("git", ["init", repo]);
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    writeFileSync(join(repo, "README.md"), "base\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
    vi.stubEnv("SPCODE_LOCAL_WORKER_ENABLED", "0");

    const plane = createLocalControlPlane({
      baseDir: home,
      spcodeHome: home,
      workbenchDir,
      port: 0,
      superAgentEnabled: true,
      resolveRepoPath: () => repo,
      workerRunner: new NodeWorkerRunner(home, resolve(root, "../src/fake-worker.ts"), { SPCODE_HOME: home }),
      workerPollMs: 10,
      watchdogEnabled: false,
    });
    cleanups.push(async () => {
      await plane.close().catch(() => {});
      rmSync(home, { recursive: true, force: true });
    });
    const { port, deviceToken } = await plane.start();
    const origin = `http://127.0.0.1:${port}`;
    const bootstrap = await fetch(`${origin}/api/v1/auth/bootstrap`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        Origin: origin,
        "X-Spcode-Control-Client": "1",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    const cookie = bootstrap.headers.get("set-cookie")!.split(";")[0]!;
    const created = await fetch(`${origin}/api/v1/superagent/commands`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: origin,
        "X-Spcode-Control-Client": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        type: "workitem.create",
        requestId: "req_remote_worker_only",
        repo: "owner/repo",
        title: "仅远程 Worker",
        request: "等待远程 Worker Node 执行",
      }),
    });
    expect(created.status).toBe(200);
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));

    const response = await fetch(`${origin}/api/v1/superagent/snapshot`, { headers: { Cookie: cookie } });
    const state = await response.json();
    expect(state.workItems[0].status).toBe("PLANNING");
    expect(state.attempts).toHaveLength(0);
  });
});
