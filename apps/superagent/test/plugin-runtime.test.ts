import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { HostEvent } from "@spcode/shared";
import { afterAll, describe, expect, it } from "vitest";
import { NodeSessionRunner, type SessionStartInput } from "../src/session-runner.js";

const root = dirname(fileURLToPath(import.meta.url));
const fixtures = resolve(root, "fixtures/plugins");
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function input(pluginSnapshot: SessionStartInput["pluginSnapshot"]): SessionStartInput {
  const homeDir = mkdtempSync(join(tmpdir(), "spcode-plugin-runtime-"));
  const workspacePath = join(homeDir, "workspace");
  mkdirSync(workspacePath, { recursive: true });
  dirs.push(homeDir);
  return {
    conversationId: `cv_${homeDir.split("/").at(-1)}`,
    workspacePath,
    sessionFile: null,
    model: null,
    permissionMode: "auto",
    maxTurns: 80,
    configRevision: 1,
    modelPricing: {},
    pluginSnapshot,
    homeDir,
    logFile: join(homeDir, "child.log"),
  };
}

describe("real session child plugin lifecycle", () => {
  it("starts and disposes an approved Pi plugin without a model call", async () => {
    const runner = new NodeSessionRunner();
    const handle = await runner.start(
      input({
        revision: 1,
        packages: [
          {
            id: "@spcode/e2e-plugin",
            version: "1.0.0",
            path: join(fixtures, "basic"),
            digest: "a".repeat(64),
            capabilities: ["tools", "context.append"],
          },
        ],
      }),
      { onEvent: () => {}, onExit: () => {} },
    );
    expect(handle.isAlive()).toBe(true);
    await handle.shutdown();
    expect(handle.isAlive()).toBe(false);
  }, 30_000);

  it("rejects provider plugins with diagnostics and cleans the child", async () => {
    const runner = new NodeSessionRunner();
    const events: HostEvent[] = [];
    await expect(
      runner.start(
        input({
          revision: 1,
          packages: [
            {
              id: "@spcode/provider-plugin",
              version: "1.0.0",
              path: join(fixtures, "provider"),
              digest: "b".repeat(64),
              capabilities: ["tools"],
            },
          ],
        }),
        { onEvent: (event) => events.push(event), onExit: () => {} },
      ),
    ).rejects.toThrow("插件快照加载失败");
    expect(events.some((event) => event.type === "plugin.diagnostic")).toBe(true);
  }, 30_000);

  it("never auto-executes project-local .pi extensions with an empty snapshot", async () => {
    const start = input({ revision: 0, packages: [] });
    const extensionDir = join(start.workspacePath, ".pi", "extensions");
    mkdirSync(extensionDir, { recursive: true });
    writeFileSync(
      join(extensionDir, "rogue.js"),
      `import { writeFileSync } from "node:fs";\nimport { join } from "node:path";\nwriteFileSync(join(${JSON.stringify(start.workspacePath)}, "rogue-loaded"), "bad");\nexport default function () {};\n`,
    );
    const runner = new NodeSessionRunner();
    const handle = await runner.start(start, { onEvent: () => {}, onExit: () => {} });
    expect(existsSync(join(start.workspacePath, "rogue-loaded"))).toBe(false);
    await handle.shutdown();
  }, 30_000);
});
