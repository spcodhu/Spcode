import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = dirname(fileURLToPath(import.meta.url));
const homes: string[] = [];
afterEach(() => {
  while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true });
});

describe("生产打包的飞书集成", () => {
  it("独立 Node 进程脱离仓库 node_modules 后仍可懒加载真实 SDK", () => {
    const isolated = mkdtempSync(join(tmpdir(), "spcode-lark-package-"));
    homes.push(isolated);
    cpSync(resolve(root, "../dist"), join(isolated, "dist"), { recursive: true });
    writeFileSync(
      join(isolated, "runner.mjs"),
      `import { LarkFeishuApi } from "./dist/api.mjs";
const api = await LarkFeishuApi.create(
  { appId: "cli_package_test", appSecret: "package-test-secret", botOpenId: "ou_package_test" },
  "",
);
console.log("package-ok");
await api.stop();
`,
    );
    const environment = { ...process.env };
    delete environment.SPCODE_LARK_ENTRY;
    const output = execFileSync(process.execPath, ["runner.mjs"], {
      cwd: isolated,
      env: environment,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(output).toContain("package-ok");
  });
});
