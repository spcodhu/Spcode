import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LogSink } from "@spcode/shared/logger";
import { DEFAULT_SUPERAGENT_CONFIG, type SuperAgentEvent } from "@spcode/shared/superagent";
import { afterAll, describe, expect, it } from "vitest";
import { AccountAuthService, migrateAccountSchema } from "../src/account-auth.js";
import { AuthService, ensureDeviceToken } from "../src/auth.js";
import { ConfigStore } from "../src/config.js";
import { ConfigCenter } from "../src/config-center.js";
import { ConversationService } from "../src/conversations.js";
import { FakeSessionRunner } from "../src/fake-runner.js";
import { FeishuApiError } from "../src/integrations/feishu/api.js";
import { FakeFeishu } from "../src/integrations/feishu/fake-api.js";
import type { PiModelService } from "../src/model-service.js";
import { PluginManager } from "../src/plugin-manager.js";
import { SuperAgentServer } from "../src/server.js";
import { SuperAgentStore } from "../src/store.js";
import { TraceRecorder } from "../src/trace.js";

const dir = mkdtempSync(join(tmpdir(), "spcode-v2-server-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let counter = 0;

async function makeServer(
  options: { publicMode?: boolean; tls?: boolean; feishu?: boolean; realPlugins?: boolean } = {},
) {
  const name = `srv_${counter++}`;
  const dataDir = join(dir, name);
  mkdirSync(dataDir, { recursive: true });
  const workbenchDir = join(dataDir, "web");
  mkdirSync(workbenchDir, { recursive: true });
  writeFileSync(join(workbenchDir, "index.html"), "<html><body>workbench</body></html>");
  const store = new SuperAgentStore(join(dataDir, "superagent.sqlite"));
  migrateAccountSchema(store.db);
  const config = new ConfigStore(dataDir);
  const configCenter = new ConfigCenter(store.db, dataDir, config);
  const accounts = new AccountAuthService(store.db, { initialAdminPassword: "initial-password-123" });
  const initialAdmin = await accounts.initialize();
  const deviceToken = options.publicMode ? null : ensureDeviceToken(dataDir);
  const deviceAuth = deviceToken ? new AuthService(store.db, deviceToken) : null;
  const trace = new TraceRecorder({ dir: join(dataDir, "traces") });
  const runner = new FakeSessionRunner();
  const events: SuperAgentEvent[] = [];
  let server: SuperAgentServer;
  const service = new ConversationService({
    store,
    trace,
    config: () => ({ ...DEFAULT_SUPERAGENT_CONFIG }),
    dataDir,
    runner,
    emit: (event) => {
      events.push(event);
      server?.broadcast(event);
    },
  });
  const modelCommands: unknown[] = [];
  const models = {
    execute: async (input: unknown) => {
      modelCommands.push(input);
      if ((input as { type?: string }).type === "models.addProvider") return undefined;
      if ((input as { type?: string }).type === "models.list") {
        return [
          { provider: "p1", modelId: "m1", displayName: "Model 1" },
          { provider: "p2", modelId: "m2", displayName: "Model 2" },
          { provider: "p3", modelId: "m3", displayName: "Model 3" },
        ];
      }
      return { state: "ready" };
    },
    syncPreferences: async () => {},
    close: async () => {},
  } as unknown as PiModelService;
  const publicOpts = options.publicMode
    ? {
        publicUrl: "https://agent.test",
        trustedHosts: [] as string[],
        trustedOrigins: ["https://agent.test"],
        trustProxy: true,
        requireTls: options.tls !== false,
        allowInsecureForTest: options.tls === false,
        rateLimitPerMinute: 1000,
      }
    : undefined;
  let restarted = 0;
  const feishu = options.feishu ? new FakeFeishu() : null;
  const plugins = options.realPlugins
    ? new PluginManager({ baseDir: dataDir, store, onChange: () => service.notePluginConfigChanged() })
    : ({
        list: () => [],
        snapshot: () => ({ revision: 0, packages: [] }),
      } as unknown as PluginManager);
  server = new SuperAgentServer({
    store,
    service,
    trace,
    config,
    configCenter,
    accounts,
    deviceAuth,
    models,
    plugins,
    logSink: new LogSink({ ringSize: 100, terminal: false }),
    workbenchDir,
    dataDir,
    port: 0,
    public: publicOpts,
    version: "test",
    im: feishu
      ? {
          status: () => ({ enabled: true, connected: true, botOpenId: "ou_bot" }),
          test: async (chatId) => ({ ok: true, messageId: await feishu.sendText(chatId, "test") }),
          listChats: () => feishu.listChats(),
          listChatMembers: (chatId) => feishu.listChatMembers(chatId),
          reload: () => {},
        }
      : undefined,
    requestRestart: () => {
      restarted += 1;
    },
  });
  const { port } = await server.start();
  if (publicOpts) publicOpts.trustedHosts = [`127.0.0.1:${port}`];
  const base = `http://127.0.0.1:${port}`;
  return {
    server,
    store,
    service,
    trace,
    runner,
    accounts,
    config,
    configCenter,
    deviceToken,
    initialAdmin,
    feishu,
    base,
    port,
    events,
    dataDir,
    modelCommands,
    plugins,
    restarted: () => restarted,
    async cleanup() {
      await server.stop();
      await service.dispose();
      store.close();
    },
  };
}

async function call(
  base: string,
  method: string,
  path: string,
  options: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any; headers: Headers }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(options.cookie ? { Cookie: options.cookie } : {}),
      ...options.headers,
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body, headers: response.headers };
}

function cookieOf(headers: Headers): string {
  const raw = headers.get("set-cookie") ?? "";
  return raw.split(";")[0] ?? "";
}

describe("device mode (local)", () => {
  it("requires bootstrap and serves full flow", async () => {
    const h = await makeServer();
    expect((await call(h.base, "GET", "/api/v1/health")).body.authMode).toBe("device");
    expect((await call(h.base, "GET", "/api/v1/conversations")).status).toBe(401);
    expect((await call(h.base, "POST", "/api/v1/auth/bootstrap", { body: { token: "wrong" } })).status).toBe(401);
    const bootstrap = await call(h.base, "POST", "/api/v1/auth/bootstrap", { body: { token: h.deviceToken } });
    expect(bootstrap.status).toBe(200);
    const cookie = cookieOf(bootstrap.headers);
    const created = await call(h.base, "POST", "/api/v1/conversations", { body: { title: "测试" }, cookie });
    expect(created.status).toBe(201);
    const id = created.body.conversation.id;
    const sent = await call(h.base, "POST", `/api/v1/conversations/${id}/messages`, { body: { text: "你好" }, cookie });
    expect(sent.status).toBe(201);
    const runId = sent.body.run.id;
    const deadline = Date.now() + 3000;
    while (h.store.getRun(runId)?.status !== "completed" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const detail = await call(h.base, "GET", `/api/v1/conversations/${id}`, { cookie });
    expect(detail.body.messages.some((m: any) => m.role === "assistant")).toBe(true);
    // trace API
    const trace = await call(h.base, "GET", `/api/v1/conversations/${id}/runs/${runId}/trace`, { cookie });
    expect(trace.body.spans.length).toBeGreaterThan(5);
    // 静态 Web
    const staticRes = await call(h.base, "GET", "/");
    expect(staticRes.body).toContain("workbench");
    const spa = await call(h.base, "GET", "/settings/accounts");
    expect(spa.body).toContain("workbench");
    await h.cleanup();
  });
});

describe("account mode (public)", () => {
  it("login, forced password change, roles and CSRF/TLS/Host boundaries", async () => {
    const h = await makeServer({ publicMode: true, tls: false });
    expect((await call(h.base, "GET", "/api/v1/health")).body.authMode).toBe("account");
    // 错误密码
    expect(
      (await call(h.base, "POST", "/api/v1/auth/login", { body: { username: "admin", password: "nope-nope-nope" } }))
        .status,
    ).toBe(401);
    // 不可信 Host（fetch 禁止改 Host 头，用原始 http 请求；health 免校验供容器探针，用业务路由断言）
    const { request: httpRequest } = await import("node:http");
    const hostStatus = await new Promise<number>((resolvePromise) => {
      const req = httpRequest(`${h.base}/api/v1/conversations`, { headers: { Host: "evil.test" } }, (res) => {
        res.resume();
        resolvePromise(res.statusCode ?? 0);
      });
      req.on("error", () => resolvePromise(0));
      req.end();
    });
    expect(hostStatus).toBe(421);
    // 登录
    const login = await call(h.base, "POST", "/api/v1/auth/login", {
      body: { username: "admin", password: "initial-password-123" },
    });
    expect(login.status).toBe(200);
    expect(login.body.mustChangePassword).toBe(true);
    const cookie = cookieOf(login.headers);
    // 强制改密前业务 API 被拦
    expect((await call(h.base, "GET", "/api/v1/conversations", { cookie })).body.code).toBe("PASSWORD_CHANGE_REQUIRED");
    // 不可信 Origin 的写请求被拦
    expect(
      (
        await call(h.base, "POST", "/api/v1/auth/change-password", {
          body: { currentPassword: "initial-password-123", nextPassword: "brand-new-password-456" },
          cookie,
          headers: { Origin: "https://evil.test" },
        })
      ).status,
    ).toBe(403);
    // 改密
    const changed = await call(h.base, "POST", "/api/v1/auth/change-password", {
      body: { currentPassword: "initial-password-123", nextPassword: "brand-new-password-456" },
      cookie,
      headers: { Origin: "https://agent.test" },
    });
    expect(changed.status).toBe(200);
    const adminCookie = cookieOf(changed.headers);
    // 创建 operator 与 viewer
    const operator = await call(h.base, "POST", "/api/v1/admin/users", {
      body: { username: "op", role: "operator" },
      cookie: adminCookie,
    });
    expect(operator.status).toBe(201);
    const viewer = await call(h.base, "POST", "/api/v1/admin/users", {
      body: { username: "view", role: "viewer" },
      cookie: adminCookie,
    });
    expect(viewer.status).toBe(201);
    // operator 登录改密后可发消息，但管理 API 被拒
    const opLogin = await call(h.base, "POST", "/api/v1/auth/login", {
      body: { username: "op", password: operator.body.temporaryPassword },
    });
    const opChanged = await call(h.base, "POST", "/api/v1/auth/change-password", {
      body: { currentPassword: operator.body.temporaryPassword, nextPassword: "operator-password-789" },
      cookie: cookieOf(opLogin.headers),
    });
    const opCookie = cookieOf(opChanged.headers);
    const conv = await call(h.base, "POST", "/api/v1/conversations", { body: {}, cookie: opCookie });
    expect(conv.status).toBe(201);
    expect((await call(h.base, "GET", "/api/v1/admin/users", { cookie: opCookie })).status).toBe(403);
    expect((await call(h.base, "GET", "/api/v1/admin/im/options", { cookie: opCookie })).status).toBe(403);
    // viewer 只读
    const vLogin = await call(h.base, "POST", "/api/v1/auth/login", {
      body: { username: "view", password: viewer.body.temporaryPassword },
    });
    const vChanged = await call(h.base, "POST", "/api/v1/auth/change-password", {
      body: { currentPassword: viewer.body.temporaryPassword, nextPassword: "viewer-password-789" },
      cookie: cookieOf(vLogin.headers),
    });
    const vCookie = cookieOf(vChanged.headers);
    expect((await call(h.base, "GET", "/api/v1/conversations", { cookie: vCookie })).status).toBe(200);
    expect((await call(h.base, "POST", "/api/v1/conversations", { body: {}, cookie: vCookie })).status).toBe(403);
    await h.cleanup();
  });

  it("enforces TLS via proxy header when required", async () => {
    const h = await makeServer({ publicMode: true, tls: true });
    // health 免 Host/TLS 校验（容器探针）；业务路由必须 HTTPS
    expect((await call(h.base, "GET", "/api/v1/health")).status).toBe(200);
    expect((await call(h.base, "GET", "/api/v1/conversations")).status).toBe(403);
    expect(
      (await call(h.base, "GET", "/api/v1/conversations", { headers: { "X-Forwarded-Proto": "https" } })).status,
    ).toBe(401);
    await h.cleanup();
  });
});

describe("confirmation, artifacts and share via HTTP", () => {
  it("decides confirmation and shares artifact anonymously", async () => {
    const h = await makeServer();
    const bootstrap = await call(h.base, "POST", "/api/v1/auth/bootstrap", { body: { token: h.deviceToken } });
    const cookie = cookieOf(bootstrap.headers);
    const conv = await call(h.base, "POST", "/api/v1/conversations", { body: {}, cookie });
    const id = conv.body.conversation.id;
    h.runner.scripts.set(id, { permissionRequest: { requestId: "req_http", risk: "outward" }, finalText: "完成" });
    const sent = await call(h.base, "POST", `/api/v1/conversations/${id}/messages`, { body: { text: "push" }, cookie });
    const runId = sent.body.run.id;
    const deadline = Date.now() + 3000;
    while (h.store.pendingConfirmations(id).length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const confirmation = h.store.pendingConfirmations(id)[0]!;
    const decided = await call(h.base, "POST", `/api/v1/confirmations/${confirmation.id}/decide`, {
      body: { approved: true },
      cookie,
    });
    expect(decided.status).toBe(200);
    expect(decided.body.confirmation.status).toBe("approved");
    while (h.store.getRun(runId)?.status !== "completed" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    // 产物：写 outbox 后新一轮注册（重置脚本，避免再次挂权限确认）
    h.runner.scripts.set(id, { finalText: "交付完成" });
    mkdirSync(join(h.store.getConversation(id)!.workspacePath, "outbox"), { recursive: true });
    writeFileSync(join(h.store.getConversation(id)!.workspacePath, "outbox", "r.md"), "# 报告");
    const sent2 = await call(h.base, "POST", `/api/v1/conversations/${id}/messages`, {
      body: { text: "交付" },
      cookie,
    });
    const deadline2 = Date.now() + 3000;
    while (h.store.getRun(sent2.body.run.id)?.status !== "completed" && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const artifacts = h.store.listArtifacts(id);
    expect(artifacts).toHaveLength(1);
    const download = await call(h.base, "GET", `/api/v1/artifacts/${artifacts[0]!.id}/download`, { cookie });
    expect(download.body).toContain("# 报告");
    // 分享：匿名可访问，撤销后失效
    const share = await call(h.base, "POST", `/api/v1/artifacts/${artifacts[0]!.id}/share`, {
      body: { ttlHours: 1 },
      cookie,
    });
    expect(share.status).toBe(201);
    const anonymous = await call(h.base, "GET", `/api/v1/share/${share.body.token}`);
    expect(anonymous.status).toBe(200);
    expect(anonymous.body).toContain("# 报告");
    await call(h.base, "POST", `/api/v1/share-links/${share.body.id}/revoke`, { body: {}, cookie });
    expect((await call(h.base, "GET", `/api/v1/share/${share.body.token}`)).status).toBe(404);
    // 路径穿越被拒
    expect(
      (await call(h.base, "GET", `/api/v1/conversations/${id}/files/..%2F..%2F..%2Fetc%2Fpasswd`, { cookie })).status,
    ).toBe(403);
    await h.cleanup();
  });
});

describe("admin operations", () => {
  it("config, secrets write-only, traces search, restart hook", async () => {
    const h = await makeServer();
    const bootstrap = await call(h.base, "POST", "/api/v1/auth/bootstrap", { body: { token: h.deviceToken } });
    const cookie = cookieOf(bootstrap.headers);
    // 配置
    const configRes = await call(h.base, "PUT", "/api/v1/admin/config", {
      body: { concurrency: 3, allowedChats: ["oc_a"] },
      cookie,
    });
    expect(configRes.body.config.concurrency).toBe(3);
    // 密钥只写不回显
    const secrets = await call(h.base, "POST", "/api/v1/admin/secrets", {
      body: { SPCODE_FEISHU_APP_SECRET: { value: "super-secret" } },
      cookie,
    });
    expect(secrets.body.credentials.feishu).toBe(false); // appId 未配
    expect(JSON.stringify(secrets.body)).not.toContain("super-secret");
    expect(h.configCenter.getSecret("SPCODE_FEISHU_APP_SECRET")).toBe("super-secret");
    const publicConfig = await call(h.base, "GET", "/api/v1/admin/config", { cookie });
    expect(JSON.stringify(publicConfig.body)).not.toContain("super-secret");
    // trace 搜索（先造一条轮次）
    const conv = await call(h.base, "POST", "/api/v1/conversations", { body: {}, cookie });
    const sent = await call(h.base, "POST", `/api/v1/conversations/${conv.body.conversation.id}/messages`, {
      body: { text: "x" },
      cookie,
    });
    const deadline = Date.now() + 3000;
    while (h.store.getRun(sent.body.run.id)?.status !== "completed" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    h.store.upsertTraceIndex({
      runId: sent.body.run.id,
      conversationId: conv.body.conversation.id,
      feishuEventId: "ev_search",
      status: "completed",
      startedAt: Date.now(),
      endedAt: Date.now(),
      spanCount: 1,
    });
    const search = await call(h.base, "GET", "/api/v1/admin/traces?eventId=ev_search", { cookie });
    expect(search.body.traces[0].runId).toBe(sent.body.run.id);
    // 重启钩子
    const restart = await call(h.base, "POST", "/api/v1/admin/service/restart", { body: {}, cookie });
    expect(restart.status).toBe(200);
    await new Promise((r) => setTimeout(r, 400));
    expect(h.restarted()).toBe(1);
    await h.cleanup();
  });
});

describe("metrics and usage summary APIs", () => {
  it("config modelFallbackOrder roundtrip and metrics/summary shapes", async () => {
    const h = await makeServer();
    const bootstrap = await call(h.base, "POST", "/api/v1/auth/bootstrap", { body: { token: h.deviceToken } });
    const cookie = cookieOf(bootstrap.headers);
    const put = await call(h.base, "PUT", "/api/v1/admin/config", {
      body: {
        modelFallbackOrder: [
          { provider: "p", modelId: "b" },
          { provider: "p", modelId: "b" },
        ],
      },
      cookie,
    });
    expect(put.body.config.modelFallbackOrder).toEqual([{ provider: "p", modelId: "b" }]);
    // 造一条用量流水 + 采样（ts 落在查询区间内）
    const now = Date.now();
    h.store.addUsage({
      day: "2026-12-01",
      ts: now - 1000,
      conversationId: "cv_1",
      provider: "p",
      modelId: "a",
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.01,
    });
    h.store.addServiceSample({ ts: now - 1000, activeRuns: 1, queuedRuns: 0, children: 1, outboxBacklog: 0 });
    const metrics = await call(h.base, "GET", `/api/v1/admin/metrics?from=${now - 3_600_000}&to=${now}&bucket=60000`, {
      cookie,
    });
    expect(metrics.status).toBe(200);
    expect(metrics.body.buckets.length).toBe(60);
    expect(metrics.body.totals.inputTokens).toBe(10);
    expect(metrics.body.tokenSeries[0].modelId).toBe("a");
    const summary = await call(h.base, "GET", `/api/v1/admin/usage/summary?from=${now - 3_600_000}&to=${now}`, {
      cookie,
    });
    expect(summary.body.totals.inputTokens).toBe(10);
    expect(summary.body.byModel[0].modelId).toBe("a");
    const bad = await call(h.base, "GET", `/api/v1/admin/metrics?from=${now}&to=${now - 1000}`, { cookie });
    expect(bad.status).toBe(400);
    await h.cleanup();
  });
});

describe("model administration", () => {
  it("filters enabled models and publishes config revisions after mutations", async () => {
    const h = await makeServer();
    const bootstrap = await call(h.base, "POST", "/api/v1/auth/bootstrap", { body: { token: h.deviceToken } });
    const cookie = cookieOf(bootstrap.headers);
    const configured = await call(h.base, "PUT", "/api/v1/admin/config", {
      body: { disabledProviders: ["p1"], disabledModels: ["p2/m2"] },
      cookie,
    });
    expect(configured.status).toBe(200);
    const enabled = await call(h.base, "GET", "/api/v1/models", { cookie });
    expect(enabled.status).toBe(200);
    expect(enabled.body).toEqual([{ provider: "p3", modelId: "m3", displayName: "Model 3" }]);
    const withDefault = await call(h.base, "PUT", "/api/v1/admin/config", {
      body: { defaultModel: { provider: "p3", modelId: "m3" } },
      cookie,
    });
    expect(withDefault.status).toBe(200);
    const defaultCleared = await call(h.base, "PUT", "/api/v1/admin/config", {
      body: { disabledProviders: ["p3"] },
      cookie,
    });
    expect(defaultCleared.status).toBe(200);
    expect(defaultCleared.body.config.defaultModel).toBeNull();

    const added = await call(h.base, "POST", "/api/v1/admin/models", {
      body: {
        type: "models.addProvider",
        payload: {
          provider: "custom",
          name: "Custom",
          baseUrl: "https://llm.example.com/v1",
          api: "openai-completions",
          apiKey: "not-in-response",
        },
      },
      cookie,
    });
    expect(added.status).toBe(200);
    expect(JSON.stringify(added.body)).not.toContain("not-in-response");
    expect(h.events.some((event) => event.type === "models.changed" && event.revision === 2)).toBe(true);
    expect(h.modelCommands.some((input) => (input as { type?: string }).type === "models.addProvider")).toBe(true);
    await h.cleanup();
  });
});

describe("plugin administration", () => {
  it("installs, enables, orders and removes a trusted local Pi package", async () => {
    const h = await makeServer({ realPlugins: true });
    const bootstrap = await call(h.base, "POST", "/api/v1/auth/bootstrap", { body: { token: h.deviceToken } });
    const cookie = cookieOf(bootstrap.headers);
    expect((await call(h.base, "GET", "/api/v1/admin/plugins", { cookie })).body.plugins).toEqual([]);
    const installed = await call(h.base, "POST", "/api/v1/admin/plugins/install", {
      body: { source: resolve("test/fixtures/plugins/basic") },
      cookie,
    });
    expect(installed.status).toBe(201);
    expect(installed.body.plugin.id).toBe("@spcode/e2e-plugin");
    expect(installed.body.plugin.enabled).toBe(false);
    const enabled = await call(h.base, "POST", "/api/v1/admin/plugins/%40spcode%2Fe2e-plugin/enable", {
      body: { enabled: true },
      cookie,
    });
    expect(enabled.status).toBe(200);
    expect(enabled.body.snapshot.packages).toHaveLength(1);
    expect(h.events.some((event) => event.type === "plugins.changed")).toBe(true);
    const ordered = await call(h.base, "POST", "/api/v1/admin/plugins/order", {
      body: { ids: ["@spcode/e2e-plugin"] },
      cookie,
    });
    expect(ordered.status).toBe(200);
    const removed = await call(h.base, "POST", "/api/v1/admin/plugins/%40spcode%2Fe2e-plugin/remove", {
      body: {},
      cookie,
    });
    expect(removed.status).toBe(200);
    expect(removed.body.plugins).toEqual([]);
    expect(removed.body.snapshot.packages).toEqual([]);
    await h.cleanup();
  });
});

describe("IM directory admin APIs", () => {
  it("returns deterministic chats and members for administrators", async () => {
    const h = await makeServer({ feishu: true });
    expect((await call(h.base, "GET", "/api/v1/admin/im/options")).status).toBe(401);
    const bootstrap = await call(h.base, "POST", "/api/v1/auth/bootstrap", { body: { token: h.deviceToken } });
    const cookie = cookieOf(bootstrap.headers);
    const options = await call(h.base, "GET", "/api/v1/admin/im/options", { cookie });
    expect(options.status).toBe(200);
    expect(options.body.botOpenId).toBe("ou_bot");
    expect(options.body.chats).toHaveLength(2);
    expect(options.body.chats.map((chat: any) => chat.chatId)).toEqual(["oc_engineering", "oc_operations"]);
    const members = await call(h.base, "GET", "/api/v1/admin/im/chats/oc_engineering/members", { cookie });
    expect(members.status).toBe(200);
    expect(members.body.members).toEqual([
      { openId: "ou_zhangsan", name: "张三" },
      { openId: "ou_lisi", name: "李四" },
    ]);
    await h.cleanup();
  });

  it("maps unavailable and missing scope to structured non-500 errors", async () => {
    const unavailable = await makeServer();
    const bootstrap = await call(unavailable.base, "POST", "/api/v1/auth/bootstrap", {
      body: { token: unavailable.deviceToken },
    });
    const unavailableResult = await call(unavailable.base, "GET", "/api/v1/admin/im/options", {
      cookie: cookieOf(bootstrap.headers),
    });
    expect(unavailableResult.status).toBe(503);
    expect(unavailableResult.body.code).toBe("IM_UNAVAILABLE");
    await unavailable.cleanup();

    const h = await makeServer({ feishu: true });
    h.feishu!.error = new FeishuApiError("缺少 im:chat:read 权限", { code: "SCOPE_MISSING" });
    const scopedBootstrap = await call(h.base, "POST", "/api/v1/auth/bootstrap", { body: { token: h.deviceToken } });
    const scoped = await call(h.base, "GET", "/api/v1/admin/im/options", {
      cookie: cookieOf(scopedBootstrap.headers),
    });
    expect(scoped.status).toBe(403);
    expect(scoped.body).toEqual({ code: "SCOPE_MISSING", error: "缺少 im:chat:read 权限" });
    await h.cleanup();
  });
});

describe("WSS events", () => {
  it("broadcasts run lifecycle to authenticated clients", async () => {
    const h = await makeServer();
    const bootstrap = await call(h.base, "POST", "/api/v1/auth/bootstrap", { body: { token: h.deviceToken } });
    const cookie = cookieOf(bootstrap.headers);
    const { WebSocket } = await import("ws");
    const client = new WebSocket(`ws://127.0.0.1:${h.port}/api/v1/events`, { headers: { Cookie: cookie } });
    const received: any[] = [];
    await new Promise<void>((resolvePromise, rejectPromise) => {
      client.on("message", (data) => {
        received.push(JSON.parse(String(data)));
        if (received.length === 1) resolvePromise();
      });
      client.on("error", rejectPromise);
      setTimeout(() => rejectPromise(new Error("wss timeout")), 3000);
    });
    expect(received[0].type).toBe("control.hello");
    const conv = await call(h.base, "POST", "/api/v1/conversations", { body: {}, cookie });
    await call(h.base, "POST", `/api/v1/conversations/${conv.body.conversation.id}/messages`, {
      body: { text: "x" },
      cookie,
    });
    const deadline = Date.now() + 3000;
    while (!received.some((e) => e.type === "run.updated" && e.run?.status === "completed") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(received.some((e) => e.type === "conversation.created")).toBe(true);
    expect(received.some((e) => e.type === "message.appended")).toBe(true);
    expect(received.some((e) => e.type === "run.updated" && e.run?.status === "completed")).toBe(true);
    client.terminate();
    // 未认证 WSS 被拒
    const anonymous = new WebSocket(`ws://127.0.0.1:${h.port}/api/v1/events`);
    await new Promise<void>((resolvePromise) => {
      anonymous.on("error", () => resolvePromise());
      anonymous.on("unexpected-response", () => resolvePromise());
      setTimeout(resolvePromise, 1000);
    });
    anonymous.terminate();
    await h.cleanup();
  });
});
