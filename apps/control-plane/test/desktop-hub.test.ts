import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopHub } from "../src/desktop-hub.js";

interface SentEvent {
  type: string;
  sequence: number;
  workItemId?: string;
}

function collectBroadcasts(hub: DesktopHub): SentEvent[] {
  const sent: SentEvent[] = [];
  (hub as unknown as { broadcast: (event: unknown) => void }).broadcast = (event) => {
    sent.push(event as SentEvent);
  };
  return sent;
}

describe("DesktopHub.publish 合并广播", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("高频 publish 合并为一轮广播，且保留最新序号", () => {
    const hub = new DesktopHub("token", () => {});
    const sent = collectBroadcasts(hub);
    hub.publish(1, "wi_1");
    hub.publish(2, "wi_1");
    hub.publish(3);
    expect(sent).toHaveLength(0);
    vi.advanceTimersByTime(500);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "superagent.changed", sequence: 3 });
    expect(sent[0]!.workItemId).toBeUndefined();
    hub.close();
  });

  it("持续高频 publish 时广播频率被限制在每 500ms 一轮", () => {
    const hub = new DesktopHub("token", () => {});
    const sent = collectBroadcasts(hub);
    for (let index = 1; index <= 100; index++) {
      hub.publish(index);
      vi.advanceTimersByTime(10);
    }
    // 100 次 publish 跨度 1s，最多 2 轮广播，而不是 100 次
    expect(sent.length).toBeLessThanOrEqual(3);
    expect(sent.at(-1)?.sequence ?? 0).toBeGreaterThan(0);
    hub.close();
  });

  it("close 后不再发出滞留的合并广播", () => {
    const hub = new DesktopHub("token", () => {});
    const sent = collectBroadcasts(hub);
    hub.publish(1);
    hub.close();
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(0);
  });
});
