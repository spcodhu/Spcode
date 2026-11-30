import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ControlPlane } from "../../control-plane/src/server.js";
import { WorkerNodeApp } from "../src/node.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("Worker 图形化管理协议", () => {
  it("一次性配对、Owner/名称编辑、配置确认、Drain、重启、吊销和删除", async () => {
    const home = mkdtempSync(join(tmpdir(), "spcode-worker-admin-"));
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
    const started = await plane.start();
    const origin = `http://127.0.0.1:${started.port}`;
    const bootstrap = await fetch(`${origin}/api/v1/auth/bootstrap`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${started.deviceToken}`,
        Origin: origin,
        "X-Spcode-Control-Client": "1",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    const cookie = bootstrap.headers.get("set-cookie")!.split(";")[0]!;
    const headers = {
      Cookie: cookie,
      Origin: origin,
      "X-Spcode-Control-Client": "1",
      "Content-Type": "application/json",
    };
    const pairingResponse = await fetch(`${origin}/api/v1/worker-nodes/pairing`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "worker-one", owner: "alice", capacity: 2, repos: ["owner/repo"] }),
    });
    expect(pairingResponse.status).toBe(200);
    const pairing = await pairingResponse.json();
    const worker = new WorkerNodeApp({
      controlUrl: origin,
      name: "worker-one",
      dataDir: join(home, "worker-one"),
      pairToken: pairing.pairToken,
      capacity: 2,
      pollMs: 20,
    });
    cleanups.push(() => worker.stop());
    await worker.start();
    const duplicate = new WorkerNodeApp({
      controlUrl: origin,
      name: "worker-duplicate",
      dataDir: join(home, "worker-duplicate"),
      pairToken: pairing.pairToken,
      pollMs: 20,
    });
    cleanups.push(() => duplicate.stop());
    await expect(duplicate.start()).rejects.toThrow(/Worker 配对失败/);

    let nodeId = "";
    const readNode = async () => {
      const response = await fetch(`${origin}/api/v1/worker-nodes`, { headers: { Cookie: cookie } });
      const body = await response.json();
      if (!response.ok || !Array.isArray(body.nodes))
        throw new Error(JSON.stringify({ status: response.status, body }));
      return body.nodes.find((node: { id: string; name: string }) =>
        nodeId ? node.id === nodeId : node.name === "worker-one",
      );
    };
    const waitFor = async (predicate: (node: any) => boolean) => {
      const deadline = Date.now() + 5000;
      for (;;) {
        const node = await readNode();
        if (node && predicate(node)) return node;
        if (Date.now() > deadline) throw new Error("Worker 配置状态超时");
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
    };
    const initial = await waitFor((node) => node.configuration.appliedVersion === 1);
    nodeId = initial.id;
    expect(initial.owner).toBe("alice");
    expect(initial.configuration.capacity).toBe(2);
    expect(initial.configuration.repos).toEqual(["owner/repo"]);

    const metadata = await fetch(`${origin}/api/v1/worker-nodes/${initial.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ name: "worker-renamed", owner: "bob" }),
    });
    expect(metadata.status).toBe(200);
    expect((await metadata.json()).configuration.version).toBe(1);
    await waitFor((node) => node.name === "worker-renamed" && node.owner === "bob");

    const activeDelete = await fetch(`${origin}/api/v1/worker-nodes/${initial.id}`, {
      method: "DELETE",
      headers,
    });
    expect(activeDelete.status).toBe(400);

    const updated = await fetch(`${origin}/api/v1/worker-nodes/${initial.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ capacity: 3, drain: true }),
    });
    expect(updated.status).toBe(200);
    await waitFor((node) => node.configuration.version === 2 && node.configuration.appliedVersion === 2);

    const restarted = await fetch(`${origin}/api/v1/worker-nodes/${initial.id}/restart`, {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(restarted.status).toBe(200);
    expect((await restarted.json()).status).toBe("REQUESTED");
    await waitFor((node) => node.status === "ACTIVE" && node.configuration.appliedVersion === 2);

    const revoked = await fetch(`${origin}/api/v1/worker-nodes/revoke`, {
      method: "POST",
      headers,
      body: JSON.stringify({ nodeId: initial.id }),
    });
    expect(revoked.status).toBe(200);
    await waitFor((node) => node.status === "REVOKED");
    const revokedMetadata = await fetch(`${origin}/api/v1/worker-nodes/${initial.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ name: "worker-archived", owner: "archive-owner" }),
    });
    expect(revokedMetadata.status).toBe(200);
    await waitFor((node) => node.name === "worker-archived" && node.owner === "archive-owner");

    const deleted = await fetch(`${origin}/api/v1/worker-nodes/${initial.id}`, {
      method: "DELETE",
      headers,
    });
    expect(deleted.status).toBe(200);
    const nodes = await (await fetch(`${origin}/api/v1/worker-nodes`, { headers: { Cookie: cookie } })).json();
    expect(nodes.nodes.some((node: { id: string }) => node.id === initial.id)).toBe(false);
  });
});
