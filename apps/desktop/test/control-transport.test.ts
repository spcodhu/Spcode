import { ControlClient } from "@spcode/shared/control-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getControlClient, initializeControlTransport } from "../src/renderer/src/control";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("浏览器控制面传输初始化", () => {
  it("非 loopback HTTP 也创建账号客户端，但不在明文链路发送设备 Token", async () => {
    const replaceState = vi.fn();
    const login = vi.spyOn(ControlClient.prototype, "login").mockResolvedValue();
    vi.stubGlobal("location", {
      protocol: "http:",
      hostname: "8.130.150.210",
      hash: "#bootstrap=device-secret",
      pathname: "/",
      search: "",
    });
    vi.stubGlobal("history", { replaceState });

    const client = await initializeControlTransport();
    expect(client).toBeInstanceOf(ControlClient);
    expect(getControlClient()).toBe(client);
    expect(login).not.toHaveBeenCalled();
    expect(replaceState).toHaveBeenCalledWith(null, "", "/");
  });
});
