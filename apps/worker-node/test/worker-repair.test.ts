import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ControlPlane } from "../../control-plane/src/server.js";
import { WorkerNodeApp } from "../src/node.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("Worker 失效凭据自动修复", () => {
  it("旧 node.json 触发 401 时，使用本次一次性配对码强制重配一次", async () => {
    const home = mkdtempSync(join(tmpdir(), "spcode-worker-repair-"));
    const workbenchDir = join(home, "workbench");
    mkdirSync(workbenchDir, { recursive: true });
    writeFileSync(join(workbenchDir, "index.html"), "<title>Spcode</title>");
    const plane = new ControlPlane({
      baseDir: home,
      workbenchDir,
      port: 0,
      superAgentEnabled: true,
      localWorkerEnabled: false,
      watchdogEnabled: false,
      digestSchedulerEnabled: false,
    });
    cleanups.push(async () => {
      await plane.close().catch(() => {});
      rmSync(home, { recursive: true, force: true });
    });
    const { port, deviceToken } = await plane.start();
    const origin = `http://127.0.0.1:${port}`;
    const bootstrap = await fetch(`${origin}/api/v1/auth/bootstrap`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        Origin: origin,
        "X-Spcode-Control-Client": "1",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    const cookie = bootstrap.headers.get("set-cookie")!.split(";")[0]!;
    const pairing = await fetch(`${origin}/api/v1/worker-nodes/pairing`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: origin,
        "X-Spcode-Control-Client": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "worker-repaired", capacity: 1, repos: [] }),
    });
    const { pairToken } = await pairing.json();
    const dataDir = join(home, "worker");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      join(dataDir, "node.json"),
      JSON.stringify({ nodeId: "wn_stale", nodeToken: "stale-secret", controlUrl: origin }),
      { mode: 0o600 },
    );
    const worker = new WorkerNodeApp({
      controlUrl: origin,
      name: "worker-repaired",
      dataDir,
      pairToken,
      capacity: 1,
      pollMs: 20,
    });
    cleanups.push(() => worker.stop());
    await worker.start();

    const deadline = Date.now() + 5000;
    let node: any;
    while (Date.now() < deadline) {
      const response = await fetch(`${origin}/api/v1/worker-nodes`, { headers: { Cookie: cookie } });
      const body = await response.json();
      node = body.nodes.find((candidate: { name: string }) => candidate.name === "worker-repaired");
      if (node?.status === "ACTIVE") break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    expect(node?.status).toBe("ACTIVE");
    const saved = JSON.parse(readFileSync(join(dataDir, "node.json"), "utf8"));
    expect(saved.nodeId).not.toBe("wn_stale");
    expect(saved.nodeToken).not.toBe("stale-secret");
  });
});
