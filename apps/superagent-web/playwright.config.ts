import { defineConfig } from "@playwright/test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
// 注意：不能放 test-results/（Playwright 每轮清空 outputDir 会删掉运行中服务的家目录）；
// 清理在 e2e-serve.mjs 里做（config 顶层会在 worker 重复执行，不能在那里删）
const homeDir = resolve(root, "../../.tmp/superagent-e2e-home");

/** E2E 跑在临时 SPCODE_HOME 下（globalSetup 清理），fake runner 确定性注入确认与产物。 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:47833",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "node scripts/e2e-serve.mjs",
    url: "http://127.0.0.1:47833/api/v1/health",
    timeout: 30_000,
    reuseExistingServer: false,
    env: {
      SPCODE_HOME: homeDir,
      SPCODE_CONTROL_PORT: "47833",
      SPCODE_SUPERAGENT_FAKE_RUNNER: "1",
      SPCODE_FAKE_PERMISSION: "1",
      SPCODE_FAKE_OUTBOX: "1",
      SPCODE_FAKE_FEISHU: "1",
      SPCODE_WORKBENCH_DIR: resolve(root, "dist"),
    },
  },
});