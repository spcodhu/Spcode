import { describe, expect, it } from "vitest";
import { formatTimestamp } from "../src/index.js";

describe("formatTimestamp", () => {
  it("按 Asia/Shanghai 输出 YYYY-MM-DD HH:mm", () => {
    // 1700000000000 = 2023-11-14T22:13:20Z → +8 = 2023-11-15 06:13
    expect(formatTimestamp(1700000000000, "Asia/Shanghai")).toBe("2023-11-15 06:13");
  });

  it("默认时区为 Asia/Shanghai", () => {
    expect(formatTimestamp(1700000000000)).toBe("2023-11-15 06:13");
  });

  it("支持其他时区", () => {
    expect(formatTimestamp(1700000000000, "UTC")).toBe("2023-11-14 22:13");
  });

  it("非法输入返回空串", () => {
    expect(formatTimestamp(0)).toBe("");
    expect(formatTimestamp(-1)).toBe("");
    expect(formatTimestamp(Number.NaN)).toBe("");
  });
});