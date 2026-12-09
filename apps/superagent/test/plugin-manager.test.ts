import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPermissionResourceLoader } from "@spcode/agent-runtime/permission-extension.js";
import { createSpcodeResourceLoader } from "@spcode/agent-runtime/pi-session-config.js";
import { createSuperAgentPluginGuard } from "@spcode/agent-runtime/plugin-contract.js";
import type { SuperAgentPluginSnapshot } from "@spcode/shared/superagent-plugin";
import { afterAll, describe, expect, it } from "vitest";
import { PluginManager } from "../src/plugin-manager.js";
import { SuperAgentStore } from "../src/store.js";

const root = dirname(fileURLToPath(import.meta.url));
const fixtures = resolve(root, "fixtures/plugins");
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function setup() {
  const baseDir = temp("spcode-plugin-manager-");
  const store = new SuperAgentStore(join(baseDir, "superagent.sqlite"));
  let changes = 0;
  const manager = new PluginManager({ baseDir, store, onChange: () => changes++ });
  return { baseDir, store, manager, changes: () => changes };
}

describe("PluginManager immutable registry", () => {
  it("installs, enables, updates and removes exact local packages without mutating old versions", async () => {
    const { store, manager, changes } = setup();
    const source = join(fixtures, "basic");
    const installed = await manager.install(source);
    expect(installed.id).toBe("@spcode/e2e-plugin");
    expect(installed.enabled).toBe(false);
    expect(installed.path).not.toBe(source);
    expect(existsSync(installed.path)).toBe(true);
    expect(manager.snapshot().packages).toEqual([]);

    await manager.setEnabled(installed.id, true);
    const firstPath = manager.snapshot().packages[0]!.path;
    expect(manager.snapshot().revision).toBe(2);
    expect(changes()).toBe(1);

    const updatedSource = temp("spcode-plugin-update-");
    const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8").replace("1.0.0", "1.0.1"));
    writeFileSync(join(updatedSource, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(join(updatedSource, "index.js"), readFileSync(join(source, "index.js")));
    const updated = await manager.install(updatedSource);
    expect(updated.version).toBe("1.0.1");
    expect(updated.enabled).toBe(true);
    expect(manager.snapshot().packages[0]!.path).toBe(updated.path);
    expect(updated.path).not.toBe(firstPath);
    expect(existsSync(firstPath)).toBe(true);

    await manager.remove(updated.id);
    expect(manager.snapshot().packages).toEqual([]);
    expect(existsSync(updated.path)).toBe(true);
    expect(changes()).toBe(3);
    store.close();
  });

  it("rejects floating npm sources before invoking the installer", async () => {
    const { store, manager } = setup();
    await expect(manager.install("npm:@example/plugin@latest")).rejects.toThrow("精确SemVer");
    store.close();
  });

  it("persists registry and enabled state across restart", async () => {
    const { baseDir, store, manager } = setup();
    await manager.install(join(fixtures, "basic"));
    await manager.setEnabled("@spcode/e2e-plugin", true);
    store.close();
    const reopened = new SuperAgentStore(join(baseDir, "superagent.sqlite"));
    const revived = new PluginManager({ baseDir, store: reopened, onChange: () => {} });
    expect(revived.snapshot().packages).toHaveLength(1);
    expect(revived.snapshot().revision).toBe(2);
    reopened.close();
  });
});

describe("Pi resource loader guard", () => {
  it("loads the approved basic package and rejects provider registration and host tool overrides", async () => {
    const baseDir = temp("spcode-plugin-loader-");
    const agentDir = join(baseDir, "agent");
    const cwd = join(baseDir, "workspace");
    const snapshot: SuperAgentPluginSnapshot = {
      revision: 2,
      packages: [
        {
          id: "@spcode/e2e-plugin",
          version: "1.0.0",
          path: join(fixtures, "basic"),
          digest: "a".repeat(64),
          capabilities: ["tools", "context.append"],
        },
        {
          id: "@spcode/provider-plugin",
          version: "1.0.0",
          path: join(fixtures, "provider"),
          digest: "b".repeat(64),
          capabilities: ["tools"],
        },
        {
          id: "@spcode/override-plugin",
          version: "1.0.0",
          path: join(fixtures, "override"),
          digest: "c".repeat(64),
          capabilities: ["tools"],
        },
        {
          id: "@spcode/context-plugin",
          version: "1.0.0",
          path: join(fixtures, "context"),
          digest: "d".repeat(64),
          capabilities: ["context.append"],
        },
      ],
    };
    const loader = createSpcodeResourceLoader({
      cwd,
      agentDir,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      additionalExtensionPaths: snapshot.packages.map((record) => record.path),
      extensionsOverride: createSuperAgentPluginGuard(snapshot),
    });
    await loader.reload();
    const loaded = loader.getExtensions();
    expect(loaded.errors.some((error) => error.error.includes("模型供应商"))).toBe(true);
    expect(loaded.errors.some((error) => error.error.includes("不能覆盖宿主工具 read"))).toBe(true);
    expect(loaded.extensions.some((extension) => extension.tools.has("e2e_echo"))).toBe(true);
    const basic = loaded.extensions.find((extension) => extension.tools.has("e2e_echo"))!;
    const event: { systemPromptOptions: { sections: Record<string, string> } } = {
      systemPromptOptions: { sections: {} },
    };
    await basic.handlers.get("before_agent_start")![0]!(event, {});
    expect(event.systemPromptOptions.sections["plugin-spcode-e2e-plugin-demo"]).toBe("E2E plugin context is additive.");
    const context = loaded.extensions.find((extension) => extension.path.includes("context/index.js"))!;
    await expect(context.handlers.get("before_agent_start")![0]!(event, {})).rejects.toThrow(
      "只允许返回 custom message",
    );
  });

  it("keeps the mandatory permission gate last with managed plugins", async () => {
    const baseDir = temp("spcode-plugin-gate-");
    const agentDir = join(baseDir, "agent");
    const cwd = join(baseDir, "workspace");
    const snapshot: SuperAgentPluginSnapshot = {
      revision: 2,
      packages: [
        {
          id: "@spcode/e2e-plugin",
          version: "1.0.0",
          path: join(fixtures, "basic"),
          digest: "a".repeat(64),
          capabilities: ["tools", "context.append"],
        },
      ],
    };
    const loader = createPermissionResourceLoader(
      {
        cwd,
        agentDir,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        additionalExtensionPaths: snapshot.packages.map((record) => record.path),
        extensionsOverride: createSuperAgentPluginGuard(snapshot),
      },
      {
        sessionId: "test",
        isPlanMode: () => false,
        getPermissionMode: () => "auto",
        getFsPolicy: () => ({ cwd, spcodeHome: baseDir, extraDenyRead: [], extraAllowWrite: [] }),
        getSandboxState: async () => ({ state: "disabled" }),
        requestPermission: async () => false,
      },
    );
    await loader.reload();
    const loaded = loader.getExtensions();
    expect(loaded.errors).toEqual([]);
    expect(loaded.extensions.at(-1)?.path).toBe("<inline:spcode-permission-gate>");
    expect(loaded.extensions.at(-1)?.replaceable).toBe(false);
  });
});
