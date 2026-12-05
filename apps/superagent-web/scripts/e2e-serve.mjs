/**
 * E2E 服务启动器：先清理临时家目录再拉起服务（只执行一次；
 * Playwright 会在 worker 里重复加载 config，清理逻辑不能放 config 顶层）。
 */

import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const home = process.env.SPCODE_HOME;
if (!home) {
  console.error("[e2e-serve] 缺少 SPCODE_HOME");
  process.exit(1);
}
rmSync(home, { recursive: true, force: true });
const child = spawn(process.execPath, [resolve(root, "../../superagent/dist/index.mjs")], {
  stdio: "inherit",
  env: process.env,
});
child.on("exit", (code) => process.exit(code ?? 0));
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => child.kill(signal));
}
