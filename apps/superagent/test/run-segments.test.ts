import {
  applyRunSegmentEvent,
  capRunSegments,
  RUN_SEGMENT_OUTPUT_CHARS,
  RUN_SEGMENTS_TOTAL_CHARS,
  type RunProcessSegment,
} from "@spcode/shared";
import { describe, expect, it } from "vitest";

function toolStart(id: string, name = "bash", args: unknown = { command: "echo hi" }): Record<string, unknown> {
  return { type: "tool_execution_start", toolCallId: id, toolName: name, args };
}

describe("applyRunSegmentEvent", () => {
  it("工具 start/update/end 累积为 tools 段并回填输出与状态", () => {
    const segments: RunProcessSegment[] = [];
    applyRunSegmentEvent(segments, toolStart("t1"));
    applyRunSegmentEvent(segments, {
      type: "tool_execution_update",
      toolCallId: "t1",
      partialResult: { content: [{ type: "text", text: "partial" }] },
    });
    expect(segments).toHaveLength(1);
    const call = () => (segments[0] as Extract<RunProcessSegment, { kind: "tools" }>).calls[0]!;
    expect(call().status).toBe("running");
    expect(call().output).toBe("partial");
    applyRunSegmentEvent(segments, {
      type: "tool_execution_end",
      toolCallId: "t1",
      isError: false,
      result: { content: [{ type: "text", text: "hi" }] },
    });
    expect(call().status).toBe("done");
    expect(call().output).toBe("hi");
  });

  it("连续工具累积同段（渲染层按同名分组）；error 状态与 patch 保留", () => {
    const segments: RunProcessSegment[] = [];
    applyRunSegmentEvent(segments, toolStart("t1"));
    applyRunSegmentEvent(segments, toolStart("t2"));
    applyRunSegmentEvent(segments, toolStart("t3", "read", { path: "a.ts" }));
    // 与桌面 store 同语义：段内按到达顺序累积，同名分组在 buildRunBlocks 渲染层完成
    expect(segments).toHaveLength(1);
    applyRunSegmentEvent(segments, {
      type: "tool_execution_end",
      toolCallId: "t2",
      isError: true,
      result: { content: [{ type: "text", text: "boom" }], details: { patch: "--- a\n+++ b" } },
    });
    const tools = segments[0] as Extract<RunProcessSegment, { kind: "tools" }>;
    expect(tools.calls).toHaveLength(3);
    expect(tools.calls[1]!.status).toBe("error");
    expect(tools.calls[1]!.patch).toBe("--- a\n+++ b");
  });

  it("text/thinking delta 追加段，message_end 思考定格并无 delta 回填正文", () => {
    const segments: RunProcessSegment[] = [];
    applyRunSegmentEvent(segments, {
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "想想" },
    });
    applyRunSegmentEvent(segments, {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "你好" },
    });
    applyRunSegmentEvent(segments, {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "世界" },
    });
    expect(segments.map((s) => s.kind)).toEqual(["thinking", "text"]);
    applyRunSegmentEvent(segments, { type: "message_end", message: { role: "assistant", content: [] } });
    expect((segments[0] as Extract<RunProcessSegment, { kind: "thinking" }>).done).toBe(true);
    expect((segments[1] as Extract<RunProcessSegment, { kind: "text" }>).text).toBe("你好世界");

    const fresh: RunProcessSegment[] = [];
    applyRunSegmentEvent(fresh, {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "最终答复" }] },
    });
    expect(fresh).toHaveLength(1);
    expect((fresh[0] as Extract<RunProcessSegment, { kind: "text" }>).text).toBe("最终答复");
  });

  it("输出与参数字符串截断上限", () => {
    const segments: RunProcessSegment[] = [];
    const long = "x".repeat(RUN_SEGMENT_OUTPUT_CHARS + 500);
    applyRunSegmentEvent(segments, toolStart("t1", "write", { path: "a.ts", content: long }));
    applyRunSegmentEvent(segments, {
      type: "tool_execution_end",
      toolCallId: "t1",
      result: { content: [{ type: "text", text: long }] },
    });
    const call = (segments[0] as Extract<RunProcessSegment, { kind: "tools" }>).calls[0]!;
    expect(call.output.length).toBeLessThanOrEqual(RUN_SEGMENT_OUTPUT_CHARS + 1);
    expect(String((call.args as { content: string }).content).length).toBeLessThanOrEqual(2001);
  });

  it("capRunSegments 总量超限从最旧段收紧", () => {
    const segments: RunProcessSegment[] = [];
    for (let i = 0; i < 40; i++) {
      applyRunSegmentEvent(segments, toolStart(`t${i}`));
      applyRunSegmentEvent(segments, {
        type: "tool_execution_end",
        toolCallId: `t${i}`,
        result: { content: [{ type: "text", text: "y".repeat(RUN_SEGMENT_OUTPUT_CHARS) }] },
      });
    }
    expect(JSON.stringify(segments).length).toBeGreaterThan(RUN_SEGMENTS_TOTAL_CHARS);
    capRunSegments(segments);
    expect(JSON.stringify(segments).length).toBeLessThanOrEqual(RUN_SEGMENTS_TOTAL_CHARS);
  });
});
