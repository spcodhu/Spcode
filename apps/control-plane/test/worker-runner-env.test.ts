import { afterEach, describe, expect, it } from "vitest";
import { forkEnvironment } from "../src/worker-runner.js";

/** process.versions.electron 只读，测试用 defineProperty 模拟后需还原。 */
const electronDescriptor = Object.getOwnPropertyDescriptor(process.versions, "electron");
afterEach(() => {
  if (electronDescriptor) Object.defineProperty(process.versions, "electron", electronDescriptor);
  else delete (process.versions as Record<string, unknown>).electron;
  delete process.env.ELECTRON_RUN_AS_NODE;
});

function simulateElectron(version: string | undefined): void {
  Object.defineProperty(process.versions, "electron", { value: version, configurable: true });
}

describe("Worker 子进程 fork 环境", () => {
  it("Electron 宿主补回 ELECTRON_RUN_AS_NODE，避免子进程退化为 GUI 应用", () => {
    simulateElectron("39.0.0");
    const env = forkEnvironment({ SPCODE_WORKER_ROLE: "plan" });
    expect(env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(env.SPCODE_WORKER_ROLE).toBe("plan");
  });

  it("纯 Node 宿主不注入该标记", () => {
    simulateElectron(undefined);
    const env = forkEnvironment({});
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });
});
