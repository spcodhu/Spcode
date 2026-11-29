import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EffectRequestInput } from "@spcode/shared/effect";
import { afterEach, describe, expect, it } from "vitest";
import { NginxProvider } from "../src/providers.js";

const homes: string[] = [];
afterEach(() => {
  while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true });
});

describe("Executor 动态 Provider 配置", () => {
  it("Nginx 每次执行读取最新允许目录", async () => {
    const root = mkdtempSync(join(tmpdir(), "spcode-nginx-root-a-"));
    const nextRoot = mkdtempSync(join(tmpdir(), "spcode-nginx-root-b-"));
    homes.push(root, nextRoot);
    let currentRoot = root;
    const provider = new NginxProvider(
      async () => ({ code: 0, stdout: "", stderr: "" }),
      () => currentRoot,
    );
    const request = {
      type: "nginx.reload",
      workItemId: "wi_config",
      planHash: "plan",
      resource: "nginx",
      idempotencyKey: "config",
      expectedRevision: 0,
      effectId: "ef_config",
      fence: 1,
      input: { config: "worker_processes 1;", targetPath: join(root, "spcode.conf"), reload: false },
    } as EffectRequestInput & { effectId: string; fence: number };
    expect((await provider.execute(request)).status).toBe("SUCCEEDED");
    currentRoot = nextRoot;
    expect((await provider.execute(request)).status).toBe("FAILED");
    request.input.targetPath = join(nextRoot, "spcode.conf");
    expect((await provider.execute(request)).status).toBe("SUCCEEDED");
  });
});
