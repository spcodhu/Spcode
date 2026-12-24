import { IPC, type SettingsNavigationTarget } from "@spcode/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  listeners: new Map<string, ((event: unknown, ...args: unknown[]) => void)[]>(),
  exposed: null as unknown,
}));

vi.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, api: unknown) => {
      mock.exposed = api;
    },
  },
  ipcRenderer: {
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
      mock.listeners.set(channel, [...(mock.listeners.get(channel) ?? []), listener]);
    },
    removeListener: vi.fn(),
    invoke: vi.fn(),
    send: vi.fn(),
  },
}));

function emitOpenSettings(target: string): void {
  for (const listener of mock.listeners.get(IPC.openSettings) ?? []) listener({}, target);
}

describe("preload 设置页导航事件缓冲", () => {
  beforeEach(async () => {
    vi.resetModules();
    mock.listeners.clear();
    mock.exposed = null;
    await import("../src/preload/index.ts");
  });

  it("渲染层订阅前到达的请求会暂存并投递一次，退订后不再收到", () => {
    const api = mock.exposed as { onOpenSettings: (cb: (target: SettingsNavigationTarget) => void) => () => void };
    emitOpenSettings("usage");
    emitOpenSettings("unexpected-page" as string);

    const cb = vi.fn();
    const unsubscribe = api.onOpenSettings(cb);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith("usage");

    emitOpenSettings("usage");
    expect(cb).toHaveBeenCalledTimes(2);

    unsubscribe();
    emitOpenSettings("usage");
    expect(cb).toHaveBeenCalledTimes(2);

    // 无人监听期间的新请求会暂存给下一个订阅者，消费一次后不再重放
    const later = vi.fn();
    const stopLater = api.onOpenSettings(later);
    expect(later).toHaveBeenCalledTimes(1);
    expect(later).toHaveBeenCalledWith("usage");
    stopLater();

    const last = vi.fn();
    api.onOpenSettings(last);
    expect(last).not.toHaveBeenCalled();
  });
});
