import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Confirmation, Conversation, Message, OutboxRecord, Run } from "@spcode/shared/superagent";
import { afterAll, describe, expect, it } from "vitest";
import { SuperAgentStore } from "../src/store.js";

const dir = mkdtempSync(join(tmpdir(), "spcode-v2-store-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function makeStore(name: string): SuperAgentStore {
  return new SuperAgentStore(join(dir, `${name}.sqlite`));
}

function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: "cv_1",
    title: "测试会话",
    source: "web",
    sourceKey: "cv_1",
    workspacePath: join(dir, "ws", "cv_1"),
    repoUrl: null,
    repoBranch: null,
    modelProvider: null,
    modelId: null,
    permissionMode: "auto",
    status: "idle",
    sessionFile: null,
    ownerAccountId: null,
    createdAt: 1000,
    lastActiveAt: 1000,
    deletedAt: null,
    ...overrides,
  };
}

function message(id: string, createdAt: number, overrides: Partial<Message> = {}): Message {
  return {
    id,
    conversationId: "cv_1",
    role: "user",
    kind: "text",
    content: { text: `内容 ${id}` },
    origin: { channel: "web" },
    runId: null,
    createdAt,
    ...overrides,
  };
}

function run(id: string, status: Run["status"], overrides: Partial<Run> = {}): Run {
  return {
    id,
    conversationId: "cv_1",
    triggerMessageId: "msg_1",
    status,
    pid: null,
    startedAt: null,
    endedAt: null,
    error: null,
    usage: null,
    createdAt: 1000,
    ...overrides,
  };
}

function confirmation(id: string, overrides: Partial<Confirmation> = {}): Confirmation {
  return {
    id,
    conversationId: "cv_1",
    runId: "run_1",
    kind: "permission",
    payload: { requestId: "req_1" },
    status: "pending",
    decidedBy: null,
    decidedAt: null,
    expiresAt: 10_000,
    imMessageId: null,
    createdAt: 1000,
    ...overrides,
  };
}

function outbox(id: string, createdAt: number, overrides: Partial<OutboxRecord> = {}): OutboxRecord {
  return {
    id,
    conversationId: "cv_1",
    kind: "ack",
    payload: { text: "收到" },
    status: "pending",
    attempts: 0,
    nextRunAt: 0,
    externalMessageId: null,
    lastError: null,
    createdAt,
    ...overrides,
  };
}

describe("schema", () => {
  it("initializes v2 and records version", () => {
    const store = makeStore("schema");
    expect(store.getMetadata<number>("schema.version")).toBe(2);
    store.close();
  });

  it("reopens existing database without data loss", () => {
    const store = makeStore("reopen");
    store.insertConversation(conversation());
    store.close();
    const again = new SuperAgentStore(join(dir, "reopen.sqlite"));
    expect(again.getConversation("cv_1")?.title).toBe("测试会话");
    again.close();
  });
});

describe("conversations", () => {
  it("enforces one live conversation per source key", () => {
    const store = makeStore("conv");
    store.insertConversation(conversation());
    store.insertConversation(conversation({ id: "cv_2", source: "feishu_group", sourceKey: "oc_a" }));
    expect(() => store.insertConversation(conversation({ id: "cv_3" }))).toThrow();
    // 软删除后同一 sourceKey 可再建
    store.updateConversation("cv_2", { deletedAt: 5000 });
    store.insertConversation(conversation({ id: "cv_4", source: "feishu_group", sourceKey: "oc_a" }));
    expect(store.getConversationBySourceKey("feishu_group", "oc_a")?.id).toBe("cv_4");
    expect(store.listConversations().map((c) => c.id)).toEqual(["cv_4", "cv_1"]);
    store.close();
  });

  it("lists with preview and search", () => {
    const store = makeStore("conv-list");
    store.insertConversation(conversation());
    store.insertMessage(message("msg_1", 2000));
    const list = store.listConversations();
    expect(list[0]?.lastMessagePreview).toBe("内容 msg_1");
    expect(store.listConversations({ query: "测试" })).toHaveLength(1);
    expect(store.listConversations({ query: "不存在" })).toHaveLength(0);
    store.close();
  });
});

describe("messages", () => {
  it("lists in chronological order", () => {
    const store = makeStore("msg");
    store.insertConversation(conversation());
    store.insertMessage(message("msg_b", 2000));
    store.insertMessage(message("msg_a", 1000));
    expect(store.listMessages("cv_1").map((m) => m.id)).toEqual(["msg_a", "msg_b"]);
    store.close();
  });
});

describe("runs", () => {
  it("tracks active runs and restart interruption", () => {
    const store = makeStore("runs");
    store.insertConversation(conversation());
    store.insertRun(run("run_q", "queued"));
    store.insertRun(run("run_r", "running", { pid: 123 }));
    store.insertRun(run("run_w", "waiting_confirmation"));
    store.insertRun(run("run_done", "completed"));
    expect(store.activeRuns("cv_1").map((r) => r.id)).toEqual(["run_q", "run_r", "run_w"]);
    const interrupted = store.markInterruptedRuns(9000);
    expect(interrupted.map((r) => r.id).sort()).toEqual(["run_r", "run_w"]);
    // queued 保留（重启后可继续派发），在途标 interrupted
    expect(store.getRun("run_q")?.status).toBe("queued");
    expect(store.getRun("run_r")?.status).toBe("interrupted");
    expect(store.getRun("run_r")?.endedAt).toBe(9000);
    expect(store.getRun("run_done")?.status).toBe("completed");
    store.close();
  });

  it("updates usage and error", () => {
    const store = makeStore("runs-update");
    store.insertConversation(conversation());
    store.insertRun(run("run_1", "running"));
    store.updateRun("run_1", {
      status: "completed",
      endedAt: 5000,
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, costUsd: 0.01, turns: 2 },
    });
    const saved = store.getRun("run_1");
    expect(saved?.status).toBe("completed");
    expect(saved?.usage?.totalTokens).toBe(30);
    store.close();
  });
});

describe("confirmations", () => {
  it("expires pending on restart", () => {
    const store = makeStore("cf");
    store.insertConversation(conversation());
    store.insertRun(run("run_1", "running"));
    store.insertConfirmation(confirmation("cf_1"));
    store.insertConfirmation(confirmation("cf_2", { status: "approved", decidedBy: "usr_a", decidedAt: 2000 }));
    expect(store.pendingConfirmations().map((c) => c.id)).toEqual(["cf_1"]);
    expect(store.expirePendingConfirmations(20_000)).toBe(1);
    expect(store.getConfirmation("cf_1")?.status).toBe("expired");
    expect(store.getConfirmation("cf_2")?.status).toBe("approved");
    store.close();
  });
});

describe("outbox", () => {
  it("keeps per-conversation order and claims one at a time", () => {
    const store = makeStore("outbox");
    store.insertConversation(conversation());
    store.insertOutbox(outbox("ob_1", 1000));
    store.insertOutbox(outbox("ob_2", 2000));
    const first = store.claimOutbox(5000);
    expect(first?.id).toBe("ob_1");
    expect(first?.status).toBe("sending");
    expect(first?.attempts).toBe(1);
    // 前一条未终态，后一条不可领取
    expect(store.claimOutbox(5000)).toBeNull();
    store.updateOutbox("ob_1", { status: "sent", externalMessageId: "om_1" });
    expect(store.claimOutbox(5000)?.id).toBe("ob_2");
    store.close();
  });

  it("recovers sending to unknown on restart", () => {
    const store = makeStore("outbox-recover");
    store.insertConversation(conversation());
    store.insertOutbox(outbox("ob_1", 1000));
    store.claimOutbox(5000);
    expect(store.recoverSending()).toBe(1);
    expect(store.getOutbox("ob_1")?.status).toBe("unknown");
    expect(store.outboxBacklog()).toBe(1);
    store.close();
  });

  it("respects nextRunAt backoff", () => {
    const store = makeStore("outbox-backoff");
    store.insertConversation(conversation());
    store.insertOutbox(outbox("ob_1", 1000, { nextRunAt: 10_000 }));
    expect(store.claimOutbox(5000)).toBeNull();
    expect(store.claimOutbox(10_000)?.id).toBe("ob_1");
    store.close();
  });
});

describe("im events", () => {
  it("dedups by eventId and records unauthorized for one-click allow", () => {
    const store = makeStore("im");
    const event = {
      eventId: "ev_1",
      chatId: "oc_x",
      operatorOpenId: "ou_x",
      chatType: "p2p" as const,
      authorized: false,
      snippet: "你好",
      receivedAt: 1000,
    };
    expect(store.insertImEvent(event)).toBe(true);
    expect(store.insertImEvent(event)).toBe(false);
    expect(store.recentUnauthorized()[0]?.chatId).toBe("oc_x");
    expect(store.recentUnauthorized()[0]?.chatType).toBe("p2p");
    store.close();
  });
});

describe("trace index", () => {
  it("upserts, searches by feishu event and prunes", () => {
    const store = makeStore("trace");
    store.upsertTraceIndex({
      runId: "run_1",
      conversationId: "cv_1",
      feishuEventId: "ev_1",
      status: "running",
      startedAt: 1000,
      endedAt: null,
      spanCount: 3,
    });
    store.upsertTraceIndex({
      runId: "run_1",
      conversationId: "cv_1",
      feishuEventId: null,
      status: "completed",
      startedAt: 1000,
      endedAt: 2000,
      spanCount: 10,
    });
    const found = store.searchTraces({ feishuEventId: "ev_1" });
    expect(found[0]?.status).toBe("completed");
    expect(found[0]?.spanCount).toBe(10);
    expect(found[0]?.feishuEventId).toBe("ev_1");
    expect(store.pruneTraceIndex(500)).toEqual([]);
    expect(store.pruneTraceIndex(3000)).toEqual(["run_1"]);
    store.close();
  });
});

describe("transactions and usage", () => {
  it("rolls back on error", () => {
    const store = makeStore("tx");
    expect(() =>
      store.transaction(() => {
        store.insertConversation(conversation());
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(store.getConversation("cv_1")).toBeNull();
    store.close();
  });

  it("aggregates usage per day", () => {
    const store = makeStore("usage");
    store.addUsage({
      day: "2026-12-01",
      conversationId: "cv_1",
      provider: "p",
      modelId: "m",
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.01,
    });
    store.addUsage({
      day: "2026-12-01",
      conversationId: "cv_1",
      provider: "p",
      modelId: "m",
      inputTokens: 7,
      outputTokens: 3,
      costUsd: 0.02,
    });
    const summary = store.usageSummary(7);
    expect(summary[0]?.inputTokens).toBe(17);
    expect(summary[0]?.costUsd).toBeCloseTo(0.03);
    store.close();
  });
});
