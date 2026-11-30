import { createRequestId } from "@spcode/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

describe("浏览器请求 ID", () => {
  it("优先使用原生 randomUUID", () => {
    const randomUUID = vi.fn(() => "11111111-1111-4111-8111-111111111111");
    vi.stubGlobal("crypto", { randomUUID });
    expect(createRequestId()).toBe("11111111-1111-4111-8111-111111111111");
  });

  it("非安全上下文没有 randomUUID 时仍生成合法幂等 ID", () => {
    let seed = 7;
    vi.stubGlobal("crypto", {
      getRandomValues: (bytes: Uint8Array) => {
        bytes.fill(seed++);
        return bytes;
      },
    });
    const first = createRequestId();
    const second = createRequestId();
    expect(first).toMatch(/^[a-f0-9-]{36}$/);
    expect(second).toMatch(/^[a-f0-9-]{36}$/);
    expect(first).not.toBe(second);
  });
});
