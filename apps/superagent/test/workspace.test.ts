import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  contextUploadPrefix,
  ensureWorkspace,
  mimeOf,
  OUTBOX_MAX_FILES,
  saveContextUploads,
  saveUploads,
  scanOutbox,
} from "../src/workspace.js";

const dir = mkdtempSync(join(tmpdir(), "spcode-v2-ws-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("workspace", () => {
  it("creates isolated per-conversation directories", () => {
    const a = ensureWorkspace(dir, "cv_a");
    const b = ensureWorkspace(dir, "cv_b");
    expect(a).not.toBe(b);
  });

  it("saves uploads with safe names and wire urls", () => {
    const ws = ensureWorkspace(dir, "cv_up");
    const attachments = saveUploads(ws, "cv_up", [
      { name: "../../evil.png", mimeType: "image/png", data: Buffer.from("png").toString("base64") },
    ]);
    expect(attachments[0]?.url).toContain("/api/v1/conversations/cv_up/files/uploads/");
    expect(attachments[0]?.size).toBe(3);
    expect(attachments[0]?.name).toBe("../../evil.png");
    // 落盘名不含路径穿越
    const fileName = decodeURIComponent(attachments[0]!.url!.split("/").pop()!);
    expect(fileName).not.toContain("..");
    expect(readFileSync(join(ws, "uploads", fileName)).toString()).toBe("png");
  });

  it("context uploads use deterministic names and idempotent overwrite", () => {
    const ws = ensureWorkspace(dir, "cv_ctx");
    const attachments = [{ name: "img.png", mimeType: "image/png", data: Buffer.from("png").toString("base64") }];
    const first = saveContextUploads(ws, "cv_ctx", "om_1", attachments);
    const fileName = decodeURIComponent(first[0]!.url!.split("/").pop()!);
    expect(fileName).toBe(`${contextUploadPrefix("om_1", 0)}img.png`);
    // 同消息同资源重复落盘：同名覆盖不产生重复文件
    const second = saveContextUploads(ws, "cv_ctx", "om_1", attachments);
    expect(second[0]?.url).toBe(first[0]?.url);
    expect(readdirSync(join(ws, "uploads"))).toHaveLength(1);
    // startIndex 与资源序号对齐（回补逐条落盘）
    const third = saveContextUploads(ws, "cv_ctx", "om_1", attachments, 2);
    expect(decodeURIComponent(third[0]!.url!.split("/").pop()!)).toBe(`${contextUploadPrefix("om_1", 2)}img.png`);
  });
});

describe("outbox scan", () => {
  it("registers new files with hash and mime", () => {
    const ws = ensureWorkspace(dir, "cv_scan");
    mkdirSync(join(ws, "outbox"), { recursive: true });
    writeFileSync(join(ws, "outbox", "report.md"), "# hi");
    const result = scanOutbox(ws, "cv_scan", "run_1", [], 1000);
    expect(result.artifacts).toHaveLength(1);
    expect(result.artifacts[0]?.mimeType).toBe("text/markdown");
    expect(result.artifacts[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.artifacts[0]?.relPath).toBe(join("outbox", "report.md"));
  });

  it("dedups by path+sha and skips unchanged", () => {
    const ws = ensureWorkspace(dir, "cv_dedup");
    mkdirSync(join(ws, "outbox"), { recursive: true });
    writeFileSync(join(ws, "outbox", "a.txt"), "x");
    const first = scanOutbox(ws, "cv_dedup", "run_1", [], 1000);
    const second = scanOutbox(ws, "cv_dedup", "run_2", first.artifacts, 2000);
    expect(second.artifacts).toHaveLength(0);
    writeFileSync(join(ws, "outbox", "a.txt"), "changed");
    const third = scanOutbox(ws, "cv_dedup", "run_3", first.artifacts, 3000);
    expect(third.artifacts).toHaveLength(1);
  });

  it("enforces file count limit", () => {
    const ws = ensureWorkspace(dir, "cv_limit");
    mkdirSync(join(ws, "outbox"), { recursive: true });
    for (let i = 0; i < OUTBOX_MAX_FILES + 5; i++) writeFileSync(join(ws, "outbox", `f${i}.txt`), "x");
    const result = scanOutbox(ws, "cv_limit", "run_1", [], 1000);
    expect(result.artifacts).toHaveLength(OUTBOX_MAX_FILES);
    expect(result.skipped.length).toBe(5);
  });

  it("missing outbox is empty result", () => {
    const ws = ensureWorkspace(dir, "cv_none");
    expect(scanOutbox(ws, "cv_none", "run_1", [], 1000).artifacts).toEqual([]);
  });
});

describe("mime", () => {
  it("maps common extensions", () => {
    expect(mimeOf("a.md")).toBe("text/markdown");
    expect(mimeOf("a.PNG")).toBe("image/png");
    expect(mimeOf("a.unknown")).toBe("application/octet-stream");
  });
});
