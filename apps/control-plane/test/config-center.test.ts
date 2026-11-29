import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config.js";
import { ConfigCenter } from "../src/config-center.js";
import type { FeishuApi } from "../src/integrations/feishu/api.js";
import { ControlPlane } from "../src/server.js";
import { SqliteSuperAgentStore } from "../src/store-sqlite.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.unstubAllEnvs();
});

describe("图形化集成配置中心", () => {
  it("密钥加密落库、不回显、清除后禁用环境回退，Executor 同步版本可追踪", async () => {
    const home = mkdtempSync(join(tmpdir(), "spcode-config-center-"));
    const store = new SqliteSuperAgentStore(join(home, "control.sqlite"));
    cleanups.push(() => {
      store.close();
      rmSync(home, { recursive: true, force: true });
    });
    const configuration = new ConfigStore(home);
    const center = new ConfigCenter(store.db, home, configuration);
    vi.stubEnv("SPCODE_GITHUB_TOKEN", "environment-github-token");
    center.updateSecrets(
      {
        SPCODE_GITHUB_TOKEN: { value: "github-secret" },
        SPCODE_FEISHU_APP_ID: { value: "cli_app_id" },
        SPCODE_FEISHU_APP_SECRET: { value: "feishu-secret" },
        SPCODE_FEISHU_BOT_OPEN_ID: { value: "ou_bot" },
        SPCODE_CLOUDFLARE_API_TOKEN: { value: "cloudflare-secret" },
      },
      "account:admin",
    );
    expect(center.getSecret("SPCODE_GITHUB_TOKEN")).toBe("github-secret");
    expect(center.credentials()).toEqual({ github: true, feishu: true, botIdentity: true, cloudflare: true });
    const metadata = store.db.prepare("SELECT value FROM metadata").all() as unknown as Array<{ value: string }>;
    expect(JSON.stringify(metadata)).not.toContain("github-secret");
    expect(JSON.stringify(center.publicConfig())).not.toContain("feishu-secret");
    expect(center.executorConfig()).toMatchObject({ version: 1, cloudflareApiToken: "cloudflare-secret" });
    center.recordExecutorSync("executor-1", 1);
    expect(center.publicConfig().providerConfig).toEqual({
      version: 1,
      executors: [{ id: "executor-1", appliedVersion: 1, updatedAt: expect.any(Number) }],
    });

    center.updateSecrets({ SPCODE_GITHUB_TOKEN: { clear: true } }, "account:admin");
    expect(center.getSecret("SPCODE_GITHUB_TOKEN")).toBeUndefined();
    expect(center.publicConfig().providerConfig?.version).toBe(2);
    const reopened = new ConfigCenter(store.db, home, configuration);
    expect(reopened.getSecret("SPCODE_FEISHU_APP_SECRET")).toBe("feishu-secret");
  });

  it("管理 API 保存配置、热重载飞书并处理 Executor ACK", async () => {
    const home = mkdtempSync(join(tmpdir(), "spcode-config-api-"));
    const workbenchDir = join(home, "workbench");
    mkdirSync(workbenchDir, { recursive: true });
    writeFileSync(join(workbenchDir, "index.html"), "<title>Spcode</title>");
    const feishu = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      onMessage: vi.fn(),
      onCardAction: vi.fn(),
      sendText: vi.fn(),
      sendCard: vi.fn(),
      replyText: vi.fn(),
      updateCard: vi.fn(),
    } as unknown as FeishuApi;
    vi.stubEnv("SPCODE_EXECUTOR_TOKEN", "executor-test-token");
    const plane = new ControlPlane({
      baseDir: home,
      workbenchDir,
      port: 0,
      superAgentEnabled: true,
      localWorkerEnabled: false,
      feishuApi: feishu,
      watchdogEnabled: false,
      digestSchedulerEnabled: false,
    });
    cleanups.push(async () => {
      await plane.close().catch(() => {});
      rmSync(home, { recursive: true, force: true });
    });
    const started = await plane.start();
    const origin = `http://127.0.0.1:${started.port}`;
    const bootstrap = await fetch(`${origin}/api/v1/auth/bootstrap`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${started.deviceToken}`,
        Origin: origin,
        "X-Spcode-Control-Client": "1",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    const cookie = bootstrap.headers.get("set-cookie")!.split(";")[0]!;
    const response = await fetch(`${origin}/api/v1/admin/integrations`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: origin,
        "X-Spcode-Control-Client": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        nginxRoot: "/etc/nginx",
        deploymentRoot: "/opt/deploy",
        secrets: {
          SPCODE_GITHUB_TOKEN: { value: "github-api-secret" },
          SPCODE_FEISHU_APP_ID: { value: "cli_api" },
          SPCODE_FEISHU_APP_SECRET: { value: "feishu-api-secret" },
          SPCODE_FEISHU_BOT_OPEN_ID: { value: "ou_api" },
          SPCODE_CLOUDFLARE_API_TOKEN: { value: "cloudflare-api-secret" },
        },
      }),
    });
    expect(response.status).toBe(200);
    const saved = await response.json();
    expect(saved.feishuReloaded).toBe(true);
    expect(saved.config).toMatchObject({ nginxRoot: "/etc/nginx", deploymentRoot: "/opt/deploy" });
    expect(JSON.stringify(saved)).not.toContain("feishu-api-secret");
    expect(feishu.stop).toHaveBeenCalled();
    expect(vi.mocked(feishu.start).mock.calls.length).toBeGreaterThanOrEqual(2);

    const executorHeaders = {
      Authorization: "Bearer executor-test-token",
      "X-Spcode-Control-Client": "1",
      "X-Spcode-Executor-Id": "executor-api",
      "Content-Type": "application/json",
    };
    const config = await fetch(`${origin}/api/v1/executor/config`, { headers: executorHeaders });
    expect(config.status).toBe(200);
    expect(await config.json()).toMatchObject({
      version: 1,
      nginxRoot: "/etc/nginx",
      deploymentRoot: "/opt/deploy",
      cloudflareApiToken: "cloudflare-api-secret",
    });
    const ack = await fetch(`${origin}/api/v1/executor/config/ack`, {
      method: "POST",
      headers: executorHeaders,
      body: JSON.stringify({ version: 1 }),
    });
    expect(ack.status).toBe(200);
    const publicConfig = await fetch(`${origin}/api/v1/superagent/config`, { headers: { Cookie: cookie } });
    expect((await publicConfig.json()).providerConfig.executors[0]).toMatchObject({
      id: "executor-api",
      appliedVersion: 1,
    });
  });
});
