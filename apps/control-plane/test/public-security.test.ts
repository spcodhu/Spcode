import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ControlPlane } from "../src/server.js";

const initialPassword = "Initial-admin-12345";
const adminPassword = "New-super-admin-67890";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture(rateLimitPerMinute = 120) {
  const home = mkdtempSync(join(tmpdir(), "spcode-public-test-"));
  const workbenchDir = join(home, "workbench");
  mkdirSync(workbenchDir, { recursive: true });
  writeFileSync(join(workbenchDir, "index.html"), "<title>Spcode public</title>");
  const plane = new ControlPlane({
    baseDir: home,
    workbenchDir,
    port: 0,
    public: {
      publicUrl: "https://agent.example.com",
      trustedHosts: ["agent.example.com"],
      trustedOrigins: ["https://agent.example.com"],
      trustProxy: true,
      requireTls: true,
      rateLimitPerMinute,
    },
    initialAdminPassword: initialPassword,
    watchdogEnabled: false,
  });
  const { port } = await plane.start();
  cleanups.push(async () => {
    await plane.close().catch(() => {});
    rmSync(home, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${port}`;
  const headers = (extra: Record<string, string> = {}) => ({
    Origin: "https://agent.example.com",
    "X-Forwarded-Proto": "https",
    "X-Spcode-Control-Client": "1",
    "Content-Type": "application/json",
    ...extra,
  });
  const login = async (username: string, password: string, originOverride?: string) => {
    const response = await fetch(`${origin}/api/v1/auth/login`, {
      method: "POST",
      headers: headers(originOverride ? { Origin: originOverride } : {}),
      body: JSON.stringify({ username, password }),
    });
    return { response, cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "" };
  };
  const changePassword = async (cookie: string, currentPassword: string, nextPassword: string) =>
    fetch(`${origin}/api/v1/auth/change-password`, {
      method: "POST",
      headers: headers({ Cookie: cookie }),
      body: JSON.stringify({ currentPassword, nextPassword }),
    });
  const adminLogin = await login("admin", initialPassword);
  const adminChanged = await changePassword(adminLogin.cookie, initialPassword, adminPassword);
  const adminCookie = adminChanged.headers.get("set-cookie")!.split(";")[0]!;
  const createUser = async (username: string, role: "viewer" | "operator" | "admin") => {
    const response = await fetch(`${origin}/api/v1/admin/users`, {
      method: "POST",
      headers: headers({ Cookie: adminCookie }),
      body: JSON.stringify({ username, role }),
    });
    expect(response.status).toBe(200);
    return (await response.json()).temporaryPassword as string;
  };
  const userCookie = async (username: string, temporaryPassword: string) => {
    const logged = await login(username, temporaryPassword);
    const next = `${temporaryPassword}-changed`;
    const changed = await changePassword(logged.cookie, temporaryPassword, next);
    return changed.headers.get("set-cookie")!.split(";")[0]!;
  };
  return { origin, headers, login, createUser, userCookie, adminCookie };
}

describe("公网内置账号 / TLS / Origin / 限流", () => {
  it("viewer 只读、operator 工作、admin 配置，审批审计记录账号", async () => {
    const app = await fixture();
    const health = await (await fetch(`${app.origin}/api/v1/health`, { headers: app.headers() })).json();
    expect(health.authMode).toBe("account");
    const viewerPassword = await app.createUser("viewer-1", "viewer");
    const viewerCookie = await app.userCookie("viewer-1", viewerPassword);
    const snapshot = await fetch(`${app.origin}/api/v1/superagent/snapshot`, {
      headers: app.headers({ Cookie: viewerCookie }),
    });
    expect(snapshot.status).toBe(200);
    const denied = await fetch(`${app.origin}/api/v1/superagent/commands`, {
      method: "POST",
      headers: app.headers({ Cookie: viewerCookie }),
      body: JSON.stringify({
        type: "workitem.create",
        requestId: "viewer_denied",
        repo: "owner/repo",
        title: "deny",
        request: "deny",
      }),
    });
    expect(denied.status).toBe(403);
    const modelDenied = await fetch(`${app.origin}/api/v1/admin/models`, {
      method: "POST",
      headers: app.headers({ Cookie: viewerCookie }),
      body: JSON.stringify({ command: { type: "models.catalog" } }),
    });
    expect(modelDenied.status).toBe(403);

    const operatorPassword = await app.createUser("operator-1", "operator");
    const operatorCookie = await app.userCookie("operator-1", operatorPassword);
    const created = await fetch(`${app.origin}/api/v1/superagent/commands`, {
      method: "POST",
      headers: app.headers({ Cookie: operatorCookie }),
      body: JSON.stringify({
        type: "workitem.create",
        requestId: "operator_allowed",
        repo: "owner/repo",
        title: "allow",
        request: "allow",
      }),
    });
    expect(created.status).toBe(200);
    const state = await created.json();
    expect(state.audit[0].actorId).toBe("account:operator-1");
    const configDenied = await fetch(`${app.origin}/api/v1/superagent/commands`, {
      method: "POST",
      headers: app.headers({ Cookie: operatorCookie }),
      body: JSON.stringify({ type: "config.update", patch: { concurrency: 1 } }),
    });
    expect(configDenied.status).toBe(403);
    const submitted = await fetch(`${app.origin}/api/v1/superagent/commands`, {
      method: "POST",
      headers: app.headers({ Cookie: operatorCookie }),
      body: JSON.stringify({
        type: "plan.submit",
        workItemId: state.workItems[0].id,
        content: "# 计划\n\n账号审批",
        baseSha: "a8ad263",
        verification: ["pnpm test"],
        changeScope: ["src/**"],
      }),
    });
    const pending = await submitted.json();
    const approved = await fetch(`${app.origin}/api/v1/superagent/commands`, {
      method: "POST",
      headers: app.headers({ Cookie: operatorCookie }),
      body: JSON.stringify({
        type: "plan.approve",
        workItemId: state.workItems[0].id,
        planId: pending.plans[0].id,
        planHash: pending.plans[0].planHash,
      }),
    });
    expect(approved.status).toBe(200);
    const approvedState = await approved.json();
    expect(approvedState.workItems[0].status).toBe("QUEUED");
    expect(approvedState.audit[0]).toMatchObject({ actorId: "account:operator-1", action: "plan.approve" });
    const configAllowed = await fetch(`${app.origin}/api/v1/superagent/commands`, {
      method: "POST",
      headers: app.headers({ Cookie: app.adminCookie }),
      body: JSON.stringify({ type: "config.update", patch: { concurrency: 1 } }),
    });
    expect(configAllowed.status).toBe(200);
  });

  it("错误密码、本地 bootstrap、恶意 Origin 和非 TLS 请求失败", async () => {
    const app = await fixture();
    expect((await app.login("admin", "not-the-password")).response.status).toBe(401);
    const bootstrap = await fetch(`${app.origin}/api/v1/auth/bootstrap`, {
      method: "POST",
      headers: app.headers(),
      body: "{}",
    });
    expect(bootstrap.status).toBe(403);
    const noTls = await fetch(`${app.origin}/api/v1/health`, { headers: app.headers({ "X-Forwarded-Proto": "http" }) });
    expect(noTls.status).toBe(403);
    expect((await app.login("admin", adminPassword, "https://evil.example")).response.status).toBe(403);
  });

  it("每 IP/路由限流并返回 Retry-After", async () => {
    const app = await fixture(2);
    expect((await fetch(`${app.origin}/api/v1/health`, { headers: app.headers() })).status).toBe(200);
    expect((await fetch(`${app.origin}/api/v1/health`, { headers: app.headers() })).status).toBe(200);
    const limited = await fetch(`${app.origin}/api/v1/health`, { headers: app.headers() });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});
