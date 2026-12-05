import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { currentTraceContext, missingStages, TraceRecorder, withTraceContext } from "../src/trace.js";

const dir = mkdtempSync(join(tmpdir(), "spcode-v2-trace-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("trace recorder", () => {
  it("emits readable JSONL spans with counts", () => {
    const recorder = new TraceRecorder({ dir: join(dir, "basic") });
    recorder.emit({ traceId: "run_1", stage: "run.start", event: "start", conversationId: "cv_1", runId: "run_1" });
    recorder.emit({ traceId: "run_1", stage: "pi.event", event: "tool_execution_start", data: { toolName: "bash" } });
    const spans = recorder.read("run_1");
    expect(spans).toHaveLength(2);
    expect(spans[0]?.stage).toBe("run.start");
    expect(spans[1]?.data?.toolName).toBe("bash");
    expect(recorder.spanCount("run_1")).toBe(2);
    expect(spans[0]?.spanId).toMatch(/^sp_/);
  });

  it("redacts secrets by key and pattern, truncates long text", () => {
    const recorder = new TraceRecorder({ dir: join(dir, "mask") });
    recorder.emit({
      traceId: "run_mask",
      stage: "child.spawn",
      event: "env",
      data: {
        apiKey: "sk-supersecretvalue123456",
        SPCODE_FEISHU_APP_SECRET: "plain-secret",
        note: "key sk-abcdefghijklmnopqrstuvwx end",
        text: "x".repeat(1000),
        command: "echo hello",
      },
    });
    const span = recorder.read("run_mask")[0]!;
    const data = span.data as Record<string, unknown>;
    expect(data.apiKey).toBe("[REDACTED]");
    expect(data.SPCODE_FEISHU_APP_SECRET).toBe("[REDACTED]");
    expect(data.note).toBe("key [REDACTED] end");
    expect(String(data.text)).toContain("[truncated 1000 chars]");
    expect(data.command).toBe("echo hello");
  });

  it("fullText keeps long text but still redacts secrets", () => {
    const recorder = new TraceRecorder({ dir: join(dir, "full"), fullText: true });
    recorder.emit({
      traceId: "run_full",
      stage: "pi.event",
      event: "x",
      data: { text: "y".repeat(1000), token: "abc" },
    });
    const data = recorder.read("run_full")[0]?.data as Record<string, unknown>;
    expect(data.text).toBe("y".repeat(1000));
    expect(data.token).toBe("[REDACTED]");
  });

  it("timed spans carry duration and parent link", () => {
    let now = 1000;
    const recorder = new TraceRecorder({ dir: join(dir, "timed"), now: () => now });
    const handle = recorder.startSpan({ traceId: "run_t", stage: "outbox.send", event: "start" });
    now = 1250;
    const end = handle.end("sent", { externalMessageId: "om_1" });
    expect(end.durationMs).toBe(250);
    expect(end.parentSpanId).toBe(handle.spanId);
  });

  it("rejects path traversal trace ids", () => {
    const recorder = new TraceRecorder({ dir: join(dir, "safe") });
    expect(() => recorder.emit({ traceId: "../evil", stage: "x", event: "y" })).toThrow();
    expect(() => recorder.read("../../etc/passwd")).toThrow();
    expect(() => recorder.removeTrace("a/b")).toThrow();
  });

  it("counts write failures without throwing", () => {
    const recorder = new TraceRecorder({ dir: join(dir, "fail") });
    // 目录被文件占位 → 写入失败计数
    const blocker = join(dir, "fail", "run_blocked.jsonl");
    mkdirSync(blocker, { recursive: true });
    expect(() => recorder.emit({ traceId: "run_blocked", stage: "x", event: "y" })).not.toThrow();
    expect(recorder.getWriteFailures()).toBeGreaterThan(0);
  });

  it("removeTrace deletes file and count", () => {
    const recorder = new TraceRecorder({ dir: join(dir, "remove") });
    recorder.emit({ traceId: "run_rm", stage: "x", event: "y" });
    recorder.removeTrace("run_rm");
    expect(recorder.read("run_rm")).toEqual([]);
    expect(recorder.spanCount("run_rm")).toBe(0);
  });

  it("propagates async context", () => {
    withTraceContext({ traceId: "run_ctx", runId: "run_ctx" }, () => {
      expect(currentTraceContext()?.traceId).toBe("run_ctx");
    });
    expect(currentTraceContext()).toBeUndefined();
  });
});

describe("stage completeness", () => {
  it("reports missing boundary stages", () => {
    const recorder = new TraceRecorder({ dir: join(dir, "stages") });
    recorder.emit({ traceId: "run_s", stage: "run.start", event: "x" });
    recorder.emit({ traceId: "run_s", stage: "run.end", event: "y" });
    const spans = recorder.read("run_s");
    expect(missingStages(spans, ["run.start", "run.end", "child.spawn"])).toEqual(["child.spawn"]);
    expect(missingStages(spans, ["run.start", "run.end"])).toEqual([]);
  });
});
