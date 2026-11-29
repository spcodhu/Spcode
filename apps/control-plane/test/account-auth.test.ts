import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AccountAuthService } from "../src/account-auth.js";
import { ControlPlane } from "../src/server.js";
import { SqliteSuperAgentStore } from "../src/store-sqlite.js";

const initialPassword = "Initial-admin-12345";
const nextPassword = "New-super-admin-67890";
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("内置账号认证", () => {
  it("初始化幂等、密码不明文落库、改密撤销旧会话并保护最后管理员", async () => {
    const home = mkdtempSync(join(tmpdir(), "spcode-account-store-"));
    const store = new SqliteSuperAgentStore(join(home, "control.sqlite"));
    cleanups.push(() => {
      store.close();
      rmSync(home, { recursive: true, force: true });
    });
    const auth = new AccountAuthService(store.db, { initialAdminPassword: initialPassword });
    expect(await auth.initialize()).toMatchObject({ username: "admin", generated: false });
    expect(await auth.initialize()).toBeNull();

    const first = await auth.login("admin", initialPassword);
    expect(first.user.mustChangePassword).toBe(true);
    expect(auth.authenticate(first.token)?.mustChangePassword).toBe(true);
    const databaseRaw = readFileSync(store.file, "utf8");
    expect(databaseRaw).not.toContain(initialPassword);
    expect(
      store.db.prepare("SELECT password_hash FROM account_users WHERE id = ?").get(first.user.id)!.password_hash,
    ).toMatch(/^scrypt\$/);

    const changed = await auth.changePassword(first.user.id, initialPassword, nextPassword);
    expect(changed.user.mustChangePassword).toBe(false);
    expect(auth.authenticate(first.token)).toBeNull();
    expect(auth.authenticate(changed.token)?.mustChangePassword).toBe(false);
    await expect(auth.login("admin", initialPassword)).rejects.toThrow("账号或密码错误");

    const viewer = await auth.createUser({ username: "viewer", role: "viewer" }, "account:admin");
    expect(viewer.temporaryPassword).not.toContain(initialPassword);
    const viewerLogin = await auth.login("viewer", viewer.temporaryPassword);
    expect(viewerLogin.user.mustChangePassword).toBe(true);
    auth.setUserStatus(viewer.user.id, "DISABLED", "account:admin");
    expect(auth.authenticate(viewerLogin.token)).toBeNull();
    expect(() => auth.setUserStatus(first.user.id, "DISABLED", "account:admin")).toThrow("有效管理员");
  });

  it("公网账号登录后由服务端强制改密，改密后可访问，退出后会话失效", async () => {
    const home = mkdtempSync(join(tmpdir(), "spcode-account-http-"));
    const workbenchDir = join(home, "workbench");
    mkdirSync(workbenchDir, { recursive: true });
    writeFileSync(join(workbenchDir, "index.html"), "<title>Spcode account</title>");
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
      },
      initialAdminPassword: initialPassword,
      watchdogEnabled: false,
    });
    cleanups.push(async () => {
      await plane.close().catch(() => {});
      rmSync(home, { recursive: true, force: true });
    });
    const { port } = await plane.start();
    const origin = `http://127.0.0.1:${port}`;
    const headers = (cookie = "") => ({
      Cookie: cookie,
      Origin: "https://agent.example.com",
      "X-Forwarded-Proto": "https",
      "X-Spcode-Control-Client": "1",
      "Content-Type": "application/json",
    });
    const health = await (await fetch(`${origin}/api/v1/health`, { headers: headers() })).json();
    expect(health.authMode).toBe("account");
    const login = await fetch(`${origin}/api/v1/auth/login`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ username: "admin", password: initialPassword }),
    });
    expect(login.status).toBe(200);
    const initialCookie = login.headers.get("set-cookie")!.split(";")[0]!;
    expect(login.headers.get("set-cookie")).toContain("Secure");

    const blocked = await fetch(`${origin}/api/v1/superagent/snapshot`, { headers: headers(initialCookie) });
    expect(blocked.status).toBe(403);
    expect((await blocked.json()).error.code).toBe("PASSWORD_CHANGE_REQUIRED");
    expect((await fetch(`${origin}/api/v1/auth/me`, { headers: headers(initialCookie) })).status).toBe(200);

    const changed = await fetch(`${origin}/api/v1/auth/change-password`, {
      method: "POST",
      headers: headers(initialCookie),
      body: JSON.stringify({ currentPassword: initialPassword, nextPassword }),
    });
    expect(changed.status).toBe(200);
    const cookie = changed.headers.get("set-cookie")!.split(";")[0]!;
    expect((await fetch(`${origin}/api/v1/superagent/snapshot`, { headers: headers(initialCookie) })).status).toBe(401);
    expect((await fetch(`${origin}/api/v1/superagent/snapshot`, { headers: headers(cookie) })).status).toBe(200);

    const logout = await fetch(`${origin}/api/v1/auth/logout`, {
      method: "POST",
      headers: headers(cookie),
      body: "{}",
    });
    expect(logout.status).toBe(200);
    expect((await fetch(`${origin}/api/v1/superagent/snapshot`, { headers: headers(cookie) })).status).toBe(401);
  });
});
