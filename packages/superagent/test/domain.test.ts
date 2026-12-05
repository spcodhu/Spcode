import { describe, expect, it } from "vitest";
import { SUPERAGENT_V2_PROTOCOL_VERSION } from "../src/index.js";

describe("superagent domain skeleton", () => {
  it("exposes protocol version", () => {
    expect(SUPERAGENT_V2_PROTOCOL_VERSION).toBe(1);
  });
});