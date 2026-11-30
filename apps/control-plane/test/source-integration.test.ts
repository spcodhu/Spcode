import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeishuApiError, type FeishuInboundMessage } from "../src/integrations/feishu/api.js";
import { FakeFeishu } from "../src/integrations/feishu/fake-api.js";
import { FeishuGateway } from "../src/integrations/feishu/gateway.js";
import { InjectedOutboxFault, OutboxDispatcher } from "../src/integrations/feishu/outbox.js";
import { ControlPlane } from "../src/server.js";
import { type IssueSnapshot, SourceStore } from "../src/source-store.js";
import { DigestService, FakeGitHub } from "../src/sources/github.js";
import { SqliteSuperAgentStore } from "../src/store-sqlite.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function issue(updatedAt = new Date().toISOString()): IssueSnapshot {
  return {
    id: "1001",
    number: 42,
    title: "修复登录",
    body: "登录失败",
    author: "octocat",
    labels: ["bug"],
    url: "https://github.com/owner/repo/issues/42",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt,
    contentHash: "hash-v1",
  };
}

function fixture(dispatcherOptions: { timeoutMs?: number; afterSend?: () => void } = {}) {
  const home = mkdtempSync(join(tmpdir(), "spcode-source-test-"));
  const base = new SqliteSuperAgentStore(join(home, "control.sqlite"));
  const publish = vi.fn();
  const store = new SourceStore(base.db, base, publish);
  const api = new FakeFeishu();
  const approvePlan = vi.fn();
  const gateway = new FeishuGateway(
    store,
    api,
    () => ({
      enabled: true,
      allowedChats: ["chat-1"],
      authorizedOperators: ["user-1"],
      defaultRepo: "owner/repo",
      botOpenId: "bot-1",
    }),
    approvePlan,
  );
  const dispatcher = new OutboxDispatcher(store, api, dispatcherOptions);
  cleanups.push(() => {
    base.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, base, store, api, gateway, dispatcher, publish, approvePlan };
}

function groupMessage(eventId = "event-1"): FeishuInboundMessage {
  return {
    eventId,
    messageId: `message-${eventId}`,
    chatId: "chat-1",
    chatType: "group",
    operatorOpenId: "user-1",
    text: "@_user_1 owner/repo 请修复这个问题",
    mentions: [{ openId: "bot-1", name: "Spcode", key: "@_user_1" }],
    fromBot: false,
  };
}

describe("GitHub Digest → 飞书卡 → Trigger", () => {
  it("批准前无 WorkItem，卡片鉴权且重复点击幂等", async () => {
    const { base, store, api, gateway, dispatcher } = fixture();
    const github = new FakeGitHub([issue()]);
    const digest = new DigestService(store, github);
    await digest.run({ repo: "owner/repo", chatId: "chat-1", mode: "manual", requestId: "manual-1" });
    expect(base.snapshot().workItems).toHaveLength(0);
    await dispatcher.dispatchOne();
    const sent = api.messages.find((message) => message.kind === "card")!;
    const card = sent.content as { elements: Array<{ actions?: Array<{ value: Record<string, unknown> }> }> };
    const value = card.elements.flatMap((element) => element.actions ?? [])[0]!.value;
    const action = {
      eventId: "card-event-1",
      operatorOpenId: "user-1",
      chatId: "chat-1",
      messageId: sent.messageId,
      value,
    };
    expect((await gateway.handleCard({ ...action, operatorOpenId: "attacker" })).created).toBe(false);
    const first = await gateway.handleCard(action);
    const second = await gateway.handleCard(action);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.workItemId).toBe(first.workItemId);
    expect(base.snapshot().workItems).toHaveLength(1);
    expect(store.listOutbox().filter((item) => item.kind === "workitem.accepted")).toHaveLength(1);
  });

  it("同内容不重复，实质更新可再次进入摘要", async () => {
    const { store } = fixture();
    const github = new FakeGitHub([issue("2026-01-02T00:00:00Z")]);
    let now = Date.parse("2026-01-02T01:00:00Z");
    const digest = new DigestService(store, github, () => now);
    expect(
      (await digest.run({ repo: "owner/repo", chatId: "chat-1", mode: "manual", requestId: "one" })).itemCount,
    ).toBe(1);
    expect(
      (await digest.run({ repo: "owner/repo", chatId: "chat-1", mode: "manual", requestId: "two" })).itemCount,
    ).toBe(0);
    now = Date.parse("2026-01-02T02:00:00Z");
    github.issues = [
      { ...github.issues[0]!, body: "新的复现步骤", contentHash: "hash-v2", updatedAt: "2026-01-02T02:00:00Z" },
    ];
    expect(
      (await digest.run({ repo: "owner/repo", chatId: "chat-1", mode: "manual", requestId: "three" })).itemCount,
    ).toBe(1);
    expect(store.listDigests()).toHaveLength(3);
  });
});

describe("飞书授权群 @ Gate", () => {
  it("只接受授权群/人、真实 @、非 bot；重复 event 只建一个 WorkItem", async () => {
    const { base, store, gateway, dispatcher, api } = fixture();
    const message = groupMessage();
    const first = await gateway.handleMessage(message);
    const second = await gateway.handleMessage(message);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.workItemId).toBe(first.workItemId);
    expect(base.snapshot().workItems).toHaveLength(1);
    expect(store.listOutbox().filter((item) => item.kind === "group.accepted")).toHaveLength(1);
    for (const invalid of [
      { ...message, eventId: "e2", chatId: "other" },
      { ...message, eventId: "e3", operatorOpenId: "other" },
      { ...message, eventId: "e4", mentions: [] },
      { ...message, eventId: "e5", fromBot: true },
    ]) {
      expect((await gateway.handleMessage(invalid)).created).toBe(false);
    }
    expect(base.snapshot().workItems).toHaveLength(1);
    await dispatcher.dispatchOne();
    expect(api.messages.filter((item) => item.kind === "reply")).toHaveLength(1);
  });
  it("同群旧时间戳消息按乱序丢弃，不重复触发", async () => {
    const { base, gateway } = fixture();
    const message = { ...groupMessage("ordered-1"), createTime: 2000 };
    expect((await gateway.handleMessage(message)).created).toBe(true);
    expect((await gateway.handleMessage({ ...groupMessage("ordered-2"), createTime: 1000 })).created).toBe(false);
    expect((await gateway.handleMessage({ ...groupMessage("ordered-3"), createTime: 3000 })).created).toBe(true);
    expect(base.snapshot().workItems).toHaveLength(2);
  });
});

describe("飞书 Gate 免审批通道", () => {
  it("问候直接回复，不创建 WorkItem 或审批", async () => {
    const { base, gateway, api, store } = fixture();
    const result = await gateway.handleMessage({ ...groupMessage("hello"), text: "@_user_1 你好" });
    expect(result).toMatchObject({ created: false, intent: "GREETING" });
    expect(base.snapshot().workItems).toHaveLength(0);
    expect(store.listOutbox()).toHaveLength(0);
    expect(api.messages).toHaveLength(1);
    expect(String(api.messages[0]!.content)).toContain("可以直接提问");
  });

  it("简单问题和只读调研直接进入 QUEUED，代码任务仍先计划审批", async () => {
    const { base, gateway } = fixture();
    const question = await gateway.handleMessage({
      ...groupMessage("question"),
      text: "@_user_1 owner/repo 什么是 Worker Node？",
    });
    const research = await gateway.handleMessage({
      ...groupMessage("research"),
      text: "@_user_1 owner/repo 请只读调研 Worker 调度链",
    });
    const task = await gateway.handleMessage(groupMessage("task"));
    expect(question).toMatchObject({ created: true, intent: "QUESTION" });
    expect(research).toMatchObject({ created: true, intent: "RESEARCH" });
    expect(task).toMatchObject({ created: true, intent: "TASK" });
    const items = base.snapshot().workItems;
    expect(items.find((item) => item.id === question.workItemId)).toMatchObject({
      kind: "QUESTION",
      status: "QUEUED",
      currentPlanId: null,
    });
    expect(items.find((item) => item.id === research.workItemId)).toMatchObject({
      kind: "RESEARCH",
      status: "QUEUED",
    });
    expect(items.find((item) => item.id === task.workItemId)).toMatchObject({ kind: "TASK", status: "PLANNING" });
    expect(base.snapshot().plans).toHaveLength(0);
  });
});

describe("飞书可配置性与 headless 回执", () => {
  it("授权配置为空时明确回执，并在日志显示 chatId/operatorOpenId", async () => {
    const { base, store, api, approvePlan } = fixture();
    const gateway = new FeishuGateway(
      store,
      api,
      () => ({
        enabled: true,
        allowedChats: [],
        authorizedOperators: [],
        defaultRepo: "owner/repo",
        botOpenId: "bot-1",
      }),
      approvePlan,
    );
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await gateway.handleMessage(groupMessage("unconfigured"));
      expect(log).toHaveBeenCalledWith(expect.stringContaining("chatId=chat-1"));
      expect(log).toHaveBeenCalledWith(expect.stringContaining("operatorOpenId=user-1"));
    } finally {
      log.mockRestore();
    }
    expect(base.snapshot().workItems).toHaveLength(0);
    expect(api.messages).toHaveLength(1);
    expect(api.messages[0]).toMatchObject({ kind: "reply", target: "message-unconfigured" });
    expect(String(api.messages[0]!.content)).toContain("尚未配置授权群或授权操作人");
  });

  it("Bot Open ID 不匹配时也记录群消息入站，避免 Gate 前无日志", async () => {
    const { gateway } = fixture();
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const result = await gateway.handleMessage({
        ...groupMessage("mention-mismatch"),
        mentions: [{ openId: "other-bot", name: "其他机器人", key: "@_user_9" }],
      });
      expect(result.created).toBe(false);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("群消息入站"));
      expect(log).toHaveBeenCalledWith(expect.stringContaining("mentionIds=other-bot"));
    } finally {
      log.mockRestore();
    }
  });

  it("Gate 日志暴露五个判定值和最终创建结果", async () => {
    const { gateway } = fixture();
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      expect((await gateway.handleMessage(groupMessage("gate-observed"))).created).toBe(true);
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(
          "Gate 判定 enabled=true mentionedBot=true chatAllowed=true operatorAllowed=true fromBot=false",
        ),
      );
      expect(log).toHaveBeenCalledWith(expect.stringContaining("Gate 通过"));
      expect(log).toHaveBeenCalledWith(expect.stringContaining("created=true"));
    } finally {
      log.mockRestore();
    }
  });

  it("桌面未连接时 headless 私聊返回能力说明", async () => {
    const home = mkdtempSync(join(tmpdir(), "spcode-headless-private-"));
    writeFileSync(join(home, "index.html"), "<title>Spcode</title>");
    const api = new FakeFeishu();
    const plane = new ControlPlane({
      baseDir: home,
      workbenchDir: home,
      port: 0,
      superAgentEnabled: true,
      localWorkerEnabled: false,
      feishuApi: api,
      watchdogEnabled: false,
      digestSchedulerEnabled: false,
    });
    cleanups.push(async () => {
      await plane.close().catch(() => {});
      rmSync(home, { recursive: true, force: true });
    });
    await plane.start();
    await api.emitMessage({
      eventId: "private-1",
      messageId: "message-private-1",
      chatId: "chat-private",
      chatType: "p2p",
      operatorOpenId: "user-1",
      text: "你好",
      mentions: [],
      fromBot: false,
    });
    expect(api.messages).toHaveLength(1);
    expect(api.messages[0]).toMatchObject({ kind: "reply", target: "message-private-1" });
    expect(String(api.messages[0]!.content)).toContain("headless");
  });
});

describe("超管私聊审批与管理端动态", () => {
  async function drain(dispatcher: OutboxDispatcher): Promise<void> {
    for (let count = 0; count < 20 && (await dispatcher.dispatchOne()); count++) {
      // Fake Provider 同步成功，持续 drain 到两端 Outbox 都结清。
    }
  }

  it("超管在私聊批准后，群卡与私聊卡都显示开始执行", async () => {
    const home = mkdtempSync(join(tmpdir(), "spcode-admin-approve-"));
    const base = new SqliteSuperAgentStore(join(home, "control.sqlite"));
    const store = new SourceStore(
      base.db,
      base,
      () => {},
      () => ({
        chatId: "admin-chat",
        operatorOpenId: "admin-user",
      }),
    );
    const api = new FakeFeishu();
    const gateway = new FeishuGateway(
      store,
      api,
      () => ({
        enabled: true,
        allowedChats: ["chat-1"],
        authorizedOperators: ["user-1"],
        defaultRepo: "owner/repo",
        botOpenId: "bot-1",
        adminChatId: "admin-chat",
        adminOperatorOpenId: "admin-user",
      }),
      (input) => {
        base.execute({ type: "plan.approve", ...input }, `feishu:${input.actorId}`);
        store.projectNotifications();
      },
      undefined,
      undefined,
      (input) => {
        base.execute({ type: "plan.reject", ...input }, `feishu:${input.actorId}`);
        store.projectNotifications();
      },
    );
    cleanups.push(() => {
      base.close();
      rmSync(home, { recursive: true, force: true });
    });
    const { workItemId } = base.createSourceWorkItem({
      source: "feishu-group",
      externalEventId: "admin-approve-event",
      triggerExternalId: "admin-approve-event",
      actorId: "user-1",
      containerId: "chat-1",
      payloadHash: "hash-admin-approve",
      payload: {},
      repo: "owner/repo",
      title: "超管批准验收",
      request: "批准这个代码计划",
    });
    base.execute(
      {
        type: "plan.submit",
        workItemId,
        content: "# 计划\n\n执行修复",
        baseSha: "a8ad263",
        verification: ["pnpm test"],
        changeScope: ["src/**"],
      },
      "local-device",
    );
    store.projectNotifications();
    const dispatcher = new OutboxDispatcher(store, api);
    await drain(dispatcher);
    const privateCard = api.messages.find((message) => message.kind === "privateCard")!;
    expect(privateCard.target).toBe("admin-user");
    const card = privateCard.content as { elements: Array<{ actions?: Array<{ value: Record<string, unknown> }> }> };
    const approve = card.elements.flatMap((element) => element.actions ?? [])[0]!.value;
    expect(approve.action).toBe("plan.approve");
    expect(
      (
        await gateway.handleCard({
          eventId: "attacker-admin",
          operatorOpenId: "admin-user",
          chatId: "wrong-chat",
          messageId: privateCard.messageId,
          value: approve,
        })
      ).created,
    ).toBe(false);
    expect(base.snapshot().workItems[0]!.status).toBe("AWAITING_PLAN_APPROVAL");
    expect(
      await gateway.handleCard({
        eventId: "admin-approve-action",
        operatorOpenId: "admin-user",
        chatId: "admin-chat",
        messageId: privateCard.messageId,
        value: approve,
      }),
    ).toMatchObject({ workItemId, created: true });
    expect(base.snapshot().workItems[0]!.status).toBe("QUEUED");
    await drain(dispatcher);
    const updates = api.messages.filter((message) => message.kind === "update");
    expect(updates).toHaveLength(2);
    expect(updates.every((message) => String(JSON.stringify(message.content)).includes("已开始执行"))).toBe(true);
  });

  it("超管拒绝后任务终止，群聊同步拒绝状态，管理动作也发卡片", async () => {
    const home = mkdtempSync(join(tmpdir(), "spcode-admin-reject-"));
    const base = new SqliteSuperAgentStore(join(home, "control.sqlite"));
    const store = new SourceStore(
      base.db,
      base,
      () => {},
      () => ({
        chatId: "admin-chat",
        operatorOpenId: "admin-user",
      }),
    );
    const api = new FakeFeishu();
    const gateway = new FeishuGateway(
      store,
      api,
      () => ({
        enabled: true,
        allowedChats: ["chat-1"],
        authorizedOperators: ["user-1"],
        defaultRepo: "owner/repo",
        botOpenId: "bot-1",
        adminChatId: "admin-chat",
        adminOperatorOpenId: "admin-user",
      }),
      () => {},
      undefined,
      undefined,
      (input) => {
        base.execute({ type: "plan.reject", ...input }, `feishu:${input.actorId}`);
        store.projectNotifications();
      },
    );
    cleanups.push(() => {
      base.close();
      rmSync(home, { recursive: true, force: true });
    });
    const { workItemId } = base.createSourceWorkItem({
      source: "feishu-group",
      externalEventId: "admin-reject-event",
      triggerExternalId: "admin-reject-event",
      actorId: "user-1",
      containerId: "chat-1",
      payloadHash: "hash-admin-reject",
      payload: {},
      repo: "owner/repo",
      title: "超管拒绝验收",
      request: "拒绝这个代码计划",
    });
    base.execute(
      {
        type: "plan.submit",
        workItemId,
        content: "# 计划\n\n不应执行",
        baseSha: "a8ad263",
        verification: ["pnpm test"],
        changeScope: ["src/**"],
      },
      "local-device",
    );
    store.projectNotifications();
    const dispatcher = new OutboxDispatcher(store, api);
    await drain(dispatcher);
    const privateCard = api.messages.find((message) => message.kind === "privateCard")!;
    const card = privateCard.content as { elements: Array<{ actions?: Array<{ value: Record<string, unknown> }> }> };
    const reject = card.elements.flatMap((element) => element.actions ?? [])[1]!.value;
    expect(reject.action).toBe("plan.reject");
    await gateway.handleCard({
      eventId: "admin-reject-action",
      operatorOpenId: "admin-user",
      chatId: "admin-chat",
      messageId: privateCard.messageId,
      value: reject,
    });
    expect(base.snapshot().workItems[0]).toMatchObject({ status: "CANCELLED", desiredState: "STOPPED" });
    expect(base.snapshot().plans[0]!.status).toBe("REJECTED");
    expect(Number(base.db.prepare("SELECT COUNT(*) AS n FROM runs").get()!.n)).toBe(0);
    await drain(dispatcher);
    const updates = api.messages.filter((message) => message.kind === "update");
    expect(updates).toHaveLength(2);
    expect(updates.every((message) => String(JSON.stringify(message.content)).includes("不会执行"))).toBe(true);

    store.notifyAdmin("worker.restart_requested", { nodeId: "wn_test" });
    await drain(dispatcher);
    const management = api.messages.filter((message) => message.kind === "privateCard").at(-1)!;
    expect(String(JSON.stringify(management.content))).toContain("worker.restart_requested");
  });
});

describe("Outbox 重试与 UNKNOWN 对账", () => {
  it("429 可退避重试，成功后才 SENT", async () => {
    const { store, api, dispatcher } = fixture();
    store.insertOutbox({ conversationId: "chat-1", kind: "workitem.accepted", payload: { workItemId: "wi_1" } });
    api.error = new FeishuApiError("rate limited", { retryable: true });
    await dispatcher.dispatchOne();
    const id = store.listOutbox()[0]!.id;
    expect(store.outbox(id)?.status).toBe("RETRY");
    api.error = null;
    store.db.prepare("UPDATE outbox SET next_run_at = 0 WHERE id = ?").run(id);
    await dispatcher.dispatchOne();
    expect(store.outbox(id)?.status).toBe("SENT");
    expect(api.messages).toHaveLength(1);
  });

  it("超时进入 UNKNOWN，不自动重发", async () => {
    const { store, api, dispatcher } = fixture({ timeoutMs: 20 });
    store.insertOutbox({ conversationId: "chat-1", kind: "workitem.accepted", payload: { workItemId: "wi_1" } });
    api.hang = true;
    await dispatcher.dispatchOne();
    expect(store.listOutbox()[0]?.status).toBe("UNKNOWN");
    api.hang = false;
    expect(await dispatcher.dispatchOne()).toBe(false);
    expect(api.messages).toHaveLength(0);
  });

  it("发送后/回执前崩溃，恢复为 UNKNOWN 而非再次发送", async () => {
    const { store, api, dispatcher } = fixture({
      afterSend: () => {
        throw new InjectedOutboxFault("crash");
      },
    });
    store.insertOutbox({ conversationId: "chat-1", kind: "workitem.accepted", payload: { workItemId: "wi_1" } });
    await expect(dispatcher.dispatchOne()).rejects.toThrow("crash");
    expect(store.listOutbox()[0]?.status).toBe("SENDING");
    store.recoverSending();
    expect(store.listOutbox()[0]?.status).toBe("UNKNOWN");
    expect(await dispatcher.dispatchOne()).toBe(false);
    expect(api.messages).toHaveLength(1);
  });
});
