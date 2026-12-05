/**
 * 本机一次性管理员密码恢复 CLI（容器内受控执行，不在命令参数传密码）。
 * 用法：node account-admin.mjs reset-admin
 */

import { join } from "node:path";
import { resolveSpcodeHome } from "@spcode/shared/node";
import { AccountAuthService, migrateAccountSchema } from "./account-auth.js";
import { SuperAgentStore } from "./store.js";

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command !== "reset-admin") {
    console.error("用法：node account-admin.mjs reset-admin");
    process.exitCode = 1;
    return;
  }
  const baseDir = join(resolveSpcodeHome(), "superagent");
  const store = new SuperAgentStore(join(baseDir, "superagent.sqlite"));
  try {
    migrateAccountSchema(store.db);
    const accounts = new AccountAuthService(store.db);
    const admin =
      accounts.listUsers().find((user) => user.id === "usr_initial_admin" && user.roles.includes("admin")) ??
      accounts.listUsers().find((user) => user.roles.includes("admin"));
    if (!admin) throw new Error("当前数据库没有可恢复的管理员账号");
    if (admin.status !== "ACTIVE") accounts.setUserStatus(admin.id, "ACTIVE", "local-recovery");
    const result = await accounts.resetPassword(admin.id, "local-recovery");
    console.log(`[account-recovery] 已恢复管理员：${result.user.username}`);
    console.log(`[account-recovery] 一次性初始密码：${result.temporaryPassword}`);
    console.log("[account-recovery] 所有旧会话已撤销，请立即登录并修改密码。");
  } finally {
    store.close();
  }
}

main().catch((error) => {
  console.error(`[account-recovery] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
