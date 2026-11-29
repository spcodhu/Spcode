import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AccountAuthService } from "../src/account-auth.js";
import { SqliteSuperAgentStore } from "../src/store-sqlite.js";

const root = dirname(fileURLToPath(import.meta.url));
const homes: string[] = [];
afterEach(() => {
  while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true });
});

describe("超管本机恢复", () => {
  it("reset-admin 生成一次性密码、撤销旧会话且不改初始密码", async () => {
    const home = mkdtempSync(join(tmpdir(), "spcode-account-recovery-"));
    homes.push(home);
    const initialPassword = "Initial-admin-12345";
    const initialStore = new SqliteSuperAgentStore(join(home, "superagent", "control.sqlite"));
    const initialAuth = new AccountAuthService(initialStore.db, { initialAdminPassword: initialPassword });
    await initialAuth.initialize();
    const previous = await initialAuth.login("admin", initialPassword);
    initialStore.close();

    const output = execFileSync(process.execPath, [resolve(root, "../dist/account-admin.mjs"), "reset-admin"], {
      env: { ...process.env, SPCODE_HOME: home, SPCODE_POSTGRES_URL: "" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const match = output.match(/一次性初始密码：([A-Za-z0-9_-]+)/);
    expect(match).toBeTruthy();
    const temporaryPassword = match![1]!;
    expect(temporaryPassword).not.toBe(initialPassword);

    const store = new SqliteSuperAgentStore(join(home, "superagent", "control.sqlite"));
    const auth = new AccountAuthService(store.db);
    expect(auth.authenticate(previous.token)).toBeNull();
    await expect(auth.login("admin", initialPassword)).rejects.toThrow("账号或密码错误");
    const recovered = await auth.login("admin", temporaryPassword);
    expect(recovered.user.mustChangePassword).toBe(true);
    store.close();
  });
});
