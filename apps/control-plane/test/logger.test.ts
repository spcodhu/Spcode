import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatLogLine, formatLogTimestamp, LogSink } from "@spcode/shared/logger";
import { afterEach, describe, expect, it } from "vitest";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe("统一日志", () => {
  it("时间戳为带毫秒与时区偏移的 ISO 8601 本地时间", () => {
    expect(formatLogTimestamp(0)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);
  });

  it("行格式：时间戳 + 对齐级别 + 来源 + 组件 + 正文", () => {
    const line = formatLogLine({ seq: 1, ts: 0, level: "warn", component: "worker-node", message: "hello" });
    expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T\S+ \[WARN \] \[server\] \[worker-node\] hello$/);
    const workerLine = formatLogLine({
      seq: 2,
      ts: 0,
      level: "error",
      component: "attempt:at_1",
      message: "boom",
      source: "worker",
      nodeId: "wn_abc",
    });
    expect(workerLine).toContain("[ERROR] [worker:wn_abc] [attempt:at_1] boom");
  });

  it("环形缓冲支持 after 增量与级别/来源/关键字过滤", () => {
    const sink = new LogSink({ terminal: false, ringSize: 100, minLevel: "debug" });
    sink.write({ level: "info", component: "a", message: "first" });
    sink.write({ level: "error", component: "b", message: "second boom", source: "worker", nodeId: "wn_1" });
    sink.write({ level: "debug", component: "a", message: "third" });
    expect(sink.query({ after: 1 }).map((entry) => entry.message)).toEqual(["second boom", "third"]);
    expect(sink.query({ minLevel: "warn" }).map((entry) => entry.message)).toEqual(["second boom"]);
    expect(sink.query({ source: "worker", nodeId: "wn_1" })).toHaveLength(1);
    expect(sink.query({ q: "boom" })).toHaveLength(1);
    expect(sink.query({ tail: 2 }).map((entry) => entry.message)).toEqual(["second boom", "third"]);
  });

  it("minLevel 之下的条目不落缓冲也不回调", () => {
    const seen: string[] = [];
    const sink = new LogSink({ terminal: false, minLevel: "info", onEntry: (entry) => seen.push(entry.message) });
    sink.write({ level: "debug", component: "a", message: "hidden" });
    sink.write({ level: "info", component: "a", message: "shown" });
    expect(seen).toEqual(["shown"]);
    expect(sink.query({ tail: 10 })).toHaveLength(1);
  });

  it("文件输出追加写入，超长消息截断", () => {
    const dir = mkdtempSync(join(tmpdir(), "spcode-log-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "logs", "test.log");
    const sink = new LogSink({ terminal: false, file });
    sink.write({ level: "info", component: "c", message: "line1" });
    sink.write({ level: "error", component: "c", message: "x".repeat(5000) });
    const content = readFileSync(file, "utf8");
    expect(content).toContain("line1");
    expect(content.split("\n")[1]!.length).toBeLessThan(4500);
    expect(existsSync(file)).toBe(true);
  });

  it("文件超过上限后轮转为 .1", () => {
    const dir = mkdtempSync(join(tmpdir(), "spcode-log-rotate-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "rotate.log");
    const sink = new LogSink({ terminal: false, file, fileMaxBytes: 200 });
    for (let index = 0; index < 20; index++) {
      sink.write({ level: "info", component: "c", message: `message-${index}-padding-padding-padding` });
    }
    expect(existsSync(`${file}.1`)).toBe(true);
  });
});
