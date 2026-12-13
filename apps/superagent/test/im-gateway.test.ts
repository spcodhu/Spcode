import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SuperAgentConfig } from "@spcode/shared/superagent";
import { afterAll, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/config.js";
import { ConfigCenter } from "../src/config-center.js";
import { ConversationService } from "../src/conversations.js";
import { FakeSessionRunner } from "../src/fake-runner.js";
import { ImGateway } from "../src/im-gateway.js";
import { FeishuApiError, type FeishuInboundMessage } from "../src/integrations/feishu/api.js";
import { FakeFeishu } from "../src/integrations/feishu/fake-api.js";
import { SuperAgentStore } from "../src/store.js";
import { TraceRecorder } from "../src/trace.js";

const dir = mkdtempSync(join(tmpdir(), "spcode-v2-im-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let counter = 0;

function groupMessage(overrides: Partial<FeishuInboundMessage> = {}): FeishuInboundMessage {
  return {
    eventId: `ev_${counter++}`,
    messageId: `om_in_${counter}`,
    chatId: "oc_ok",
    chatType: "group",
    operatorOpenId: "ou_alice",
    text: "@_user_1 帮我写份周报",
    mentions: [{ openId: "ou_bot", name: "bot", key: "@_user_1" }],
    fromBot: false,
    ...overrides,
  };
}

async function makeHarness(
  options: { config?: Partial<SuperAgentConfig>; secrets?: boolean; runner?: FakeSessionRunner } = {},
) {
  const name = `im_${counter++}`;
  const dataDir = join(dir, name);
  mkdirSync(dataDir, { recursive: true });
  const store = new SuperAgentStore(join(dataDir, "superagent.sqlite"));
  const trace = new TraceRecorder({ dir: join(dataDir, "traces") });
  const config = new ConfigStore(dataDir);
  config.set({
    allowedChats: ["oc_ok"],
    authorizedOperators: ["ou_alice"],
    publicUrl: "https://agent.test",
    ...options.config,
  });
  const configCenter = new ConfigCenter(store.db, dataDir, config);
  if (options.secrets !== false) {
    configCenter.updateSecrets(
      {
        SPCODE_FEISHU_APP_ID: { value: "cli_app" },
        SPCODE_FEISHU_APP_SECRET: { value: "app-secret" },
        SPCODE_FEISHU_BOT_OPEN_ID: { value: "ou_bot" },
      },
      "test",
    );
  }
  const runner = options.runner ?? new FakeSessionRunner();
  const fake = new FakeFeishu();
  let gateway: ImGateway;
  const service = new ConversationService({
    store,
    trace,
    config: () => config.get(),
    dataDir,
    runner,
    hooks: {
      onToolCallStarted: (run, conversation) => gateway?.sendTaskAccepted(run.id, conversation),
      onConfirmationCreated: (confirmation, conversation) => gateway?.sendConfirmationCard(confirmation, conversation),
      onConfirmationResolved: (confirmation, conversation) =>
        gateway?.updateConfirmationCard(confirmation, conversation),
      onRunFinished: (run, conversation, outcome) => gateway?.sendResult(run, conversation, outcome),
    },
  });
  gateway = new ImGateway({
    store,
    trace,
    service,
    config: () => config.get(),
    configCenter,
    apiFactory: async () => fake,
  });
  await gateway.start();
  // 加速投递轮询
  const dispatcher = (gateway as unknown as { dispatcher: { start: () => void } | null }).dispatcher;
  void dispatcher;
  return {
    store,
    trace,
    service,
    runner,
    fake,
    gateway,
    config,
    configCenter,
    dataDir,
    async waitFor(predicate: () => boolean, timeoutMs = 4000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error("waitFor timeout");
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    async cleanup() {
      await gateway.stop();
      await service.dispose();
      store.close();
    },
  };
}

/** 测试专用：缩短 unknown 对账宽限期（生产默认 30s）。 */
function setReconcileGrace(h: { gateway: ImGateway }, graceMs: number): void {
  const dispatcher = (h.gateway as unknown as { dispatcher: { options: { reconcileGraceMs?: number } } | null })
    .dispatcher;
  dispatcher!.options.reconcileGraceMs = graceMs;
}

describe("group flow", () => {
  it("authorized @ creates conversation, ack then result, full trace", async () => {
    const h = await makeHarness();
    const message = groupMessage();
    await h.fake.emitMessage(message);
    const conversation = h.store.getConversationBySourceKey("feishu_group", "oc_ok");
    expect(conversation).toBeTruthy();
    // 受理（reply）
    await h.waitFor(() => h.fake.messages.some((m) => m.kind === "reply"));
    const ack = h.fake.messages.find((m) => m.kind === "reply")!;
    expect(String(ack.content)).toContain("收到");
    expect(String(ack.content)).not.toContain("WorkItem");
    // 结果卡
    await h.waitFor(() => h.fake.messages.some((m) => m.kind === "replyCard"));
    const result = h.fake.messages.find((m) => m.kind === "replyCard")!;
    const content = JSON.stringify(result.content);
    expect(content).toContain("任务结果");
    expect(content).toContain("好的，已完成。");
    expect(content).toContain('"content":"完整过程与详情"');
    expect(content).toContain('"url":"https://agent.test/?conversation=');
    expect(content).not.toContain("完整过程与详情：https");
    // 群成员前缀进入 prompt
    expect(h.runner.records[0]?.prompts[0]?.text).toContain("[成员");
    // trace：im 前置 + eventId 检索
    const imSpans = h.trace.read(`im_${message.eventId}`);
    expect(imSpans.map((s) => s.stage)).toEqual(expect.arrayContaining(["im.inbound", "im.gate", "im.dedup"]));
    const indexed = h.store.searchTraces({ feishuEventId: message.eventId });
    expect(indexed).toHaveLength(1);
    const runSpans = h.trace.read(indexed[0]!.runId);
    expect(runSpans.some((s) => s.stage === "im.accept")).toBe(true);
    expect(runSpans.some((s) => s.stage === "outbox.enqueue")).toBe(true);
    expect(runSpans.some((s) => s.stage === "outbox.send" && s.event === "sent")).toBe(true);
    await h.cleanup();
  });

  it("simple chat sends one direct text reply without ack or result card", async () => {
    const runner = new FakeSessionRunner({
      finalText: "对方没有承认，不代表你的喜欢就是假的。",
      events: [],
    });
    const h = await makeHarness({ runner });
    await h.fake.emitMessage(groupMessage({ text: "@_user_1 只是想和你聊聊这段感情" }));
    await h.waitFor(() => h.store.listOutboxByStatus("sent").length === 1);

    expect(h.fake.messages).toHaveLength(1);
    const reply = h.fake.messages[0]!;
    expect(reply.kind).toBe("reply");
    expect(reply.content).toBe("对方没有承认，不代表你的喜欢就是假的。");
    expect(JSON.stringify(reply.content)).not.toContain("任务结果");
    expect(JSON.stringify(reply.content)).not.toContain("https://agent.test");
    expect(h.store.listOutboxByStatus("sent").map((record) => record.kind)).toEqual(["notice"]);
    await h.cleanup();
  });

  it("duplicate eventId is idempotent", async () => {
    const h = await makeHarness();
    const message = groupMessage();
    await h.fake.emitMessage(message);
    await h.fake.emitMessage(message);
    await h.waitFor(() => h.fake.messages.some((m) => m.kind === "replyCard"));
    expect(h.store.listConversations()).toHaveLength(1);
    expect(h.runner.records[0]?.prompts).toHaveLength(1);
    await h.cleanup();
  });

  it("unauthorized operator is recorded for one-click allow, no conversation", async () => {
    const h = await makeHarness();
    await h.fake.emitMessage(groupMessage({ operatorOpenId: "ou_bob" }));
    expect(h.store.listConversations()).toHaveLength(0);
    const unauthorized = h.store.recentUnauthorized();
    expect(unauthorized[0]?.operatorOpenId).toBe("ou_bob");
    expect(h.fake.messages).toHaveLength(0);
    await h.cleanup();
  });

  it("empty allowlist replies configuration hint", async () => {
    const h = await makeHarness({ config: { allowedChats: [], authorizedOperators: [] } });
    await h.fake.emitMessage(groupMessage());
    await h.waitFor(() => h.fake.messages.some((m) => m.kind === "reply"));
    expect(String(h.fake.messages[0]?.content)).toContain("尚未配置授权");
    await h.cleanup();
  });

  it("topic threads map to independent conversations", async () => {
    const h = await makeHarness();
    await h.fake.emitMessage(groupMessage({ threadId: "omt_a" }));
    await h.fake.emitMessage(groupMessage({ threadId: "omt_b" }));
    await h.waitFor(() => h.store.listConversations().length === 2);
    expect(h.store.getConversationBySourceKey("feishu_group", "oc_ok:omt_a")).toBeTruthy();
    expect(h.store.getConversationBySourceKey("feishu_group", "oc_ok:omt_b")).toBeTruthy();
    await h.cleanup();
  });
});

describe("private chat", () => {
  it("authorized p2p gets persistent conversation and result", async () => {
    const h = await makeHarness();
    await h.fake.emitMessage(
      groupMessage({ chatType: "p2p", chatId: "oc_p2p", text: "你好，帮我查个资料", mentions: [] }),
    );
    const conversation = h.store.getConversationBySourceKey("feishu_p2p", "ou_alice");
    expect(conversation).toBeTruthy();
    await h.waitFor(() => h.fake.messages.some((m) => m.kind === "replyCard"));
    // 第二条继续同一会话
    await h.fake.emitMessage(groupMessage({ chatType: "p2p", chatId: "oc_p2p", text: "再补充一点", mentions: [] }));
    await h.waitFor(() => h.runner.records[0]?.prompts.length === 2);
    expect(h.store.listConversations()).toHaveLength(1);
    await h.cleanup();
  });
});

describe("confirmation and question via IM", () => {
  it("confirmation card approve from IM completes run and updates card", async () => {
    const h = await makeHarness();
    const conversation = h.service.createConversation({}, { source: "feishu_group", sourceKey: "oc_ok" });
    h.runner.scripts.set(conversation.id, {
      permissionRequest: { requestId: "req_im", risk: "outward" },
      finalText: "推送完成",
    });
    await h.fake.emitMessage(groupMessage({ text: "@_user_1 推送代码" }));
    await h.waitFor(() => h.store.pendingConfirmations(conversation.id).length === 1);
    const confirmation = h.store.pendingConfirmations(conversation.id)[0]!;
    // 确认卡送达并回填 imMessageId
    await h.waitFor(() => h.store.getConfirmation(confirmation.id)?.imMessageId !== null);
    const cardMessage = h.fake.messages.find(
      (m) => m.kind === "replyCard" && JSON.stringify(m.content).includes("等待确认"),
    );
    expect(cardMessage).toBeTruthy();
    // 非授权人点击无效
    await h.fake.emitCard({
      eventId: "card_x",
      operatorOpenId: "ou_bob",
      chatId: "oc_ok",
      messageId: cardMessage!.messageId,
      value: { action: "confirmation.decide", confirmationId: confirmation.id, approved: "true" },
    });
    expect(h.store.getConfirmation(confirmation.id)?.status).toBe("pending");
    // 授权人同意
    await h.fake.emitCard({
      eventId: "card_ok",
      operatorOpenId: "ou_alice",
      chatId: "oc_ok",
      messageId: cardMessage!.messageId,
      value: { action: "confirmation.decide", confirmationId: confirmation.id, approved: "true" },
    });
    await h.waitFor(() => h.fake.messages.some((m) => m.kind === "update"));
    await h.waitFor(() => h.fake.messages.filter((m) => m.kind === "replyCard").length >= 2);
    expect(h.runner.records[0]?.permissionReplies).toEqual([{ requestId: "req_im", approved: true }]);
    await h.cleanup();
  });

  it("question answered by plain reply in thread", async () => {
    const h = await makeHarness();
    const conversation = h.service.createConversation({}, { source: "feishu_group", sourceKey: "oc_ok" });
    h.runner.scripts.set(conversation.id, {
      questionRequest: { requestId: "q_im", questions: [{ id: "0", question: "用哪个方案？", options: ["A", "B"] }] },
      finalText: "按方案执行完成",
    });
    await h.fake.emitMessage(groupMessage({ text: "@_user_1 帮我重构" }));
    await h.waitFor(() => h.store.pendingConfirmations(conversation.id).length === 1);
    const confirmation = h.store.pendingConfirmations(conversation.id)[0]!;
    expect(confirmation.kind).toBe("question");
    await h.waitFor(() => h.fake.messages.some((m) => JSON.stringify(m.content).includes("用哪个方案")));
    // 直接回复文本作为答案
    await h.fake.emitMessage(groupMessage({ text: "@_user_1 用 A 方案" }));
    await h.waitFor(() => h.runner.records[0]?.questionReplies.length === 1);
    expect(h.runner.records[0]?.questionReplies[0]?.answers).toEqual({ "0": { kind: "text", text: "用 A 方案" } });
    await h.waitFor(() => h.fake.messages.filter((m) => m.kind === "replyCard").length >= 2);
    await h.cleanup();
  });
});

describe("confirmation reliability", () => {
  it("确认卡发送超时：点击回填 imMessageId 并完成裁决与终态更新", async () => {
    const h = await makeHarness();
    const conversation = h.service.createConversation({}, { source: "feishu_group", sourceKey: "oc_ok" });
    h.runner.scripts.set(conversation.id, { permissionRequest: { requestId: "req_to" }, finalText: "推送完成" });
    await h.fake.emitMessage(groupMessage({ text: "@_user_1 推送代码" }));
    await h.waitFor(() => h.fake.messages.some((m) => m.kind === "reply"));
    h.fake.timeoutNextSend = true;
    await h.waitFor(() => h.store.pendingConfirmations(conversation.id).length === 1);
    const confirmation = h.store.pendingConfirmations(conversation.id)[0]!;
    await h.waitFor(() =>
      h.fake.messages.some((m) => m.kind === "replyCard" && JSON.stringify(m.content).includes("等待确认")),
    );
    // 卡已送达但响应丢失：imMessageId 未回填
    expect(h.store.getConfirmation(confirmation.id)?.imMessageId).toBeNull();
    const cardMessage = h.fake.messages.find(
      (m) => m.kind === "replyCard" && JSON.stringify(m.content).includes("等待确认"),
    )!;
    h.fake.history["oc_ok"] = [
      {
        messageId: cardMessage.messageId,
        chatId: "oc_ok",
        operatorOpenId: "ou_bot",
        fromBot: true,
        messageType: "interactive",
        text: "",
        rawContent: JSON.stringify(cardMessage.content),
        edited: false,
        mentions: [],
        createTime: Date.now(),
      },
    ];
    await h.fake.emitCard({
      eventId: "card_to",
      operatorOpenId: "ou_alice",
      chatId: "oc_ok",
      messageId: cardMessage.messageId,
      value: { action: "confirmation.decide", confirmationId: confirmation.id, approved: "true" },
    });
    await h.waitFor(() => h.store.getConfirmation(confirmation.id)?.status === "approved");
    expect(h.store.getConfirmation(confirmation.id)?.imMessageId).toBe(cardMessage.messageId);
    // unknown 对账命中 → 解堵 → 终态更新与结果卡顺次送达
    setReconcileGrace(h, 0);
    await h.waitFor(() => h.fake.messages.some((m) => m.kind === "update" && m.target === cardMessage.messageId));
    await h.waitFor(() =>
      h.fake.messages.some((m) => m.kind === "replyCard" && JSON.stringify(m.content).includes("推送完成")),
    );
    expect(h.runner.records[0]?.permissionReplies).toEqual([{ requestId: "req_to", approved: true }]);
    await h.waitFor(() => h.store.outboxBacklog() === 0);
    await h.cleanup();
  });

  it("终态更新超时：unknown 幂等重试补绿卡片", async () => {
    const h = await makeHarness();
    const conversation = h.service.createConversation({}, { source: "feishu_group", sourceKey: "oc_ok" });
    h.runner.scripts.set(conversation.id, { permissionRequest: { requestId: "req_upd" }, finalText: "推送完成" });
    await h.fake.emitMessage(groupMessage({ text: "@_user_1 推送代码" }));
    await h.waitFor(() => h.store.pendingConfirmations(conversation.id).length === 1);
    const confirmation = h.store.pendingConfirmations(conversation.id)[0]!;
    await h.waitFor(() => h.store.getConfirmation(confirmation.id)?.imMessageId !== null);
    const cardMessage = h.fake.messages.find(
      (m) => m.kind === "replyCard" && JSON.stringify(m.content).includes("等待确认"),
    )!;
    h.fake.timeoutNextSend = true;
    await h.fake.emitCard({
      eventId: "card_upd",
      operatorOpenId: "ou_alice",
      chatId: "oc_ok",
      messageId: cardMessage.messageId,
      value: { action: "confirmation.decide", confirmationId: confirmation.id, approved: "true" },
    });
    await h.waitFor(() => h.store.listOutboxByStatus("unknown").length === 1);
    setReconcileGrace(h, 0);
    await h.waitFor(() => h.store.listOutboxByStatus("unknown").length === 0);
    await h.waitFor(() =>
      h.fake.messages.some((m) => m.kind === "replyCard" && JSON.stringify(m.content).includes("推送完成")),
    );
    expect(
      h.fake.messages.filter((m) => m.kind === "update" && m.target === cardMessage.messageId).length,
    ).toBeGreaterThanOrEqual(2);
    await h.cleanup();
  });

  it("残留橙卡点击自愈：补发终态卡且不重复裁决", async () => {
    const h = await makeHarness();
    const conversation = h.service.createConversation({}, { source: "feishu_group", sourceKey: "oc_ok" });
    h.runner.scripts.set(conversation.id, { permissionRequest: { requestId: "req_stale" }, finalText: "推送完成" });
    await h.fake.emitMessage(groupMessage({ text: "@_user_1 推送代码" }));
    await h.waitFor(() => h.store.pendingConfirmations(conversation.id).length === 1);
    const confirmation = h.store.pendingConfirmations(conversation.id)[0]!;
    await h.waitFor(() => h.store.getConfirmation(confirmation.id)?.imMessageId !== null);
    const cardMessage = h.fake.messages.find(
      (m) => m.kind === "replyCard" && JSON.stringify(m.content).includes("等待确认"),
    )!;
    // 终态更新非重试错误 → failed，卡片残留橙态
    h.fake.error = new FeishuApiError("update not allowed", {});
    await h.fake.emitCard({
      eventId: "card_ok",
      operatorOpenId: "ou_alice",
      chatId: "oc_ok",
      messageId: cardMessage.messageId,
      value: { action: "confirmation.decide", confirmationId: confirmation.id, approved: "true" },
    });
    await h.waitFor(() => h.store.getConfirmation(confirmation.id)?.status === "approved");
    await h.waitFor(() => h.store.listOutboxByStatus("failed").length >= 1);
    h.fake.error = null;
    const repliesBefore = h.runner.records[0]?.permissionReplies.length ?? 0;
    await h.fake.emitCard({
      eventId: "card_stale",
      operatorOpenId: "ou_alice",
      chatId: "oc_ok",
      messageId: cardMessage.messageId,
      value: { action: "confirmation.decide", confirmationId: confirmation.id, approved: "true" },
    });
    await h.waitFor(() => h.fake.messages.some((m) => m.kind === "update" && m.target === cardMessage.messageId));
    expect(h.runner.records[0]?.permissionReplies.length).toBe(repliesBefore);
    await h.cleanup();
  });
});

describe("reliability", () => {
  it("restart recovers sending to unknown; reconcile only after grace", async () => {
    const h = await makeHarness();
    const conversation = h.service.createConversation({}, { source: "feishu_group", sourceKey: "oc_ok" });
    h.store.insertOutbox({
      id: "ob_legacy",
      conversationId: conversation.id,
      kind: "result",
      payload: { chatId: "oc_ok", text: "遗留" },
      status: "sending",
      attempts: 1,
      nextRunAt: 0,
      externalMessageId: null,
      lastError: null,
      createdAt: Date.now(),
    });
    await h.gateway.stop();
    await h.gateway.start();
    expect(h.store.getOutbox("ob_legacy")?.status).toBe("unknown");
    // 宽限期内不盲目重发
    await new Promise((r) => setTimeout(r, 100));
    expect(h.fake.messages.filter((m) => JSON.stringify(m.content).includes("遗留"))).toHaveLength(0);
    // 宽限后对账：历史为空 → bounded 重发，不再永久阻塞
    setReconcileGrace(h, 0);
    await h.waitFor(() => h.fake.messages.some((m) => JSON.stringify(m.content).includes("遗留")));
    expect(h.store.getOutbox("ob_legacy")?.status).toBe("sent");
    await h.cleanup();
  });

  it("artifacts in result become share links", async () => {
    const h = await makeHarness();
    const conversation = h.service.createConversation({}, { source: "feishu_group", sourceKey: "oc_ok" });
    mkdirSync(join(conversation.workspacePath, "outbox"), { recursive: true });
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(conversation.workspacePath, "outbox", "周报.md"), "# 周报");
    await h.fake.emitMessage(groupMessage());
    await h.waitFor(() => h.fake.messages.some((m) => m.kind === "replyCard"));
    const result = h.fake.messages.find((m) => m.kind === "replyCard")!;
    const content = JSON.stringify(result.content);
    expect(content).toContain("周报.md");
    expect(content).toContain("/api/v1/share/");
    await h.cleanup();
  });

  it("reconnects when the same secrets are restored after being cleared", async () => {
    const h = await makeHarness();
    expect(h.gateway.status().connected).toBe(true);
    h.configCenter.updateSecrets({ SPCODE_FEISHU_BOT_OPEN_ID: { clear: true } }, "test");
    h.gateway.reload();
    await h.waitFor(() => h.gateway.status().connected === false);
    h.configCenter.updateSecrets({ SPCODE_FEISHU_BOT_OPEN_ID: { value: "ou_bot" } }, "test");
    h.gateway.reload();
    await h.waitFor(() => h.gateway.status().connected === true);
    await expect(h.gateway.listChats()).resolves.toHaveLength(2);
    await h.cleanup();
  });

  it("unconfigured feishu stays disabled without crashing", async () => {
    const h = await makeHarness({ secrets: false });
    expect(h.gateway.status().enabled).toBe(false);
    expect(h.gateway.status().connected).toBe(false);
    await h.cleanup();
  });
});

describe("media messages", () => {
  const pngAttachment = { name: "img.png", mimeType: "image/png", data: Buffer.from("png-bytes").toString("base64") };

  it("纯图片消息不再被丢弃：建会话、prompt 带合成文本与图片、附件落 uploads", async () => {
    const h = await makeHarness();
    await h.fake.emitMessage(groupMessage({ text: "", messageType: "image", attachments: [pngAttachment] }));
    const conversation = h.store.getConversationBySourceKey("feishu_group", "oc_ok");
    expect(conversation).toBeTruthy();
    expect(conversation!.title).toContain("[图片]");
    await h.waitFor(() => h.runner.records[0]?.prompts.length === 1);
    const prompt = h.runner.records[0]!.prompts[0]!;
    expect(prompt.text).toContain("附件");
    expect(prompt.images?.[0]?.mimeType).toBe("image/png");
    const userMessage = h.store.listMessages(conversation!.id).find((m) => m.role === "user")!;
    expect(userMessage.content.attachments).toHaveLength(1);
    expect(readdirSync(join(conversation!.workspacePath, "uploads"))).toHaveLength(1);
    await h.cleanup();
  });

  it("图文混排：文字进 prompt、图片进 images、@ 占位被剥离", async () => {
    const h = await makeHarness();
    await h.fake.emitMessage(
      groupMessage({ text: "@_user_1 请分析这张图", messageType: "post", attachments: [pngAttachment] }),
    );
    await h.waitFor(() => h.runner.records[0]?.prompts.length === 1);
    const prompt = h.runner.records[0]!.prompts[0]!;
    expect(prompt.text).toContain("请分析这张图");
    expect(prompt.text).not.toContain("@_user_1");
    expect(prompt.images).toHaveLength(1);
    await h.cleanup();
  });

  it("文件附件以文本引用进入 prompt 且不落 images", async () => {
    const h = await makeHarness();
    await h.fake.emitMessage(
      groupMessage({
        text: "",
        messageType: "file",
        attachments: [{ name: "需求.pdf", mimeType: "application/pdf", data: Buffer.from("pdf").toString("base64") }],
      }),
    );
    await h.waitFor(() => h.runner.records[0]?.prompts.length === 1);
    const prompt = h.runner.records[0]!.prompts[0]!;
    expect(prompt.images).toBeUndefined();
    expect(prompt.text).toContain("需求.pdf");
    expect(prompt.text).toContain("uploads/");
    await h.cleanup();
  });

  it("不支持类型：已授权来源收到提示回复且不开轮次", async () => {
    const h = await makeHarness();
    await h.fake.emitMessage(groupMessage({ text: "", messageType: "sticker", unsupportedType: "sticker" }));
    await h.waitFor(() => h.fake.messages.some((m) => m.kind === "reply"));
    expect(String(h.fake.messages.find((m) => m.kind === "reply")!.content)).toContain("暂不支持");
    expect(h.store.listConversations()).toHaveLength(0);
    expect(h.runner.records[0]?.prompts ?? []).toHaveLength(0);
    await h.cleanup();
  });

  it("不支持类型：未授权来源静默落库不回复", async () => {
    const h = await makeHarness();
    await h.fake.emitMessage(
      groupMessage({ operatorOpenId: "ou_bob", text: "", messageType: "sticker", unsupportedType: "sticker" }),
    );
    expect(h.fake.messages).toHaveLength(0);
    const unauthorized = h.store.recentUnauthorized();
    expect(unauthorized[0]?.snippet).toContain("sticker");
    await h.cleanup();
  });

  it("待决提问时带附件的消息开新轮次而非被当作答案", async () => {
    const h = await makeHarness();
    const conversation = h.service.createConversation({}, { source: "feishu_group", sourceKey: "oc_ok" });
    h.runner.scripts.set(conversation.id, {
      questionRequest: { requestId: "q_media", questions: [{ id: "0", question: "选哪个？", options: ["A", "B"] }] },
      finalText: "完成",
    });
    await h.fake.emitMessage(groupMessage({ text: "@_user_1 帮我看看" }));
    await h.waitFor(() => h.store.pendingConfirmations(conversation.id).length === 1);
    const confirmation = h.store.pendingConfirmations(conversation.id)[0]!;
    // 带附件的消息不得作为提问答案：应排队为新轮次
    await h.fake.emitMessage(
      groupMessage({ text: "@_user_1 选 A，参考这张图", messageType: "image", attachments: [pngAttachment] }),
    );
    await h.waitFor(() => h.store.activeRuns(conversation.id).length === 2);
    expect(h.runner.records[0]!.questionReplies).toHaveLength(0);
    expect(h.runner.records[0]!.prompts).toHaveLength(1);
    // 裁决提问后，排队的附件轮次继续执行且图片随 prompt 传入
    h.service.decideConfirmation(confirmation.id, { approved: true, answers: { "0": "A" } }, "ou_alice");
    await h.waitFor(() => h.runner.records[0]!.prompts.length === 2);
    expect(h.runner.records[0]!.prompts[1]!.images).toHaveLength(1);
    await h.cleanup();
  });
});

describe("免@背景上下文", () => {
  it("开启后非@群消息累积为上下文，不触发轮次不回复", async () => {
    const h = await makeHarness({ config: { receiveAllGroupMessages: true } });
    await h.fake.emitMessage(groupMessage({ text: "大家聊聊部署方案", mentions: [] }));
    const context = h.store.listContextMessages("oc_ok");
    expect(context).toHaveLength(1);
    expect(context[0]?.text).toBe("大家聊聊部署方案");
    expect(context[0]?.mentionedBot).toBe(false);
    expect(h.store.listConversations()).toHaveLength(0);
    expect(h.fake.messages).toHaveLength(0);
    await h.cleanup();
  });

  it("未开启时非@消息不累积，按未授权落库", async () => {
    const h = await makeHarness();
    await h.fake.emitMessage(groupMessage({ text: "随便聊聊", mentions: [] }));
    expect(h.store.listContextMessages("oc_ok")).toHaveLength(0);
    expect(h.store.listConversations()).toHaveLength(0);
    expect(h.store.recentUnauthorized()[0]?.snippet).toContain("随便聊聊");
    await h.cleanup();
  });

  it("开启后@消息仍正常触发会话", async () => {
    const h = await makeHarness({ config: { receiveAllGroupMessages: true } });
    await h.fake.emitMessage(groupMessage());
    await h.waitFor(() => h.store.getConversationBySourceKey("feishu_group", "oc_ok") !== undefined);
    expect(h.store.getConversationBySourceKey("feishu_group", "oc_ok")).toBeTruthy();
    await h.cleanup();
  });

  it("非授权群与 bot 自身消息不累积", async () => {
    const h = await makeHarness({ config: { receiveAllGroupMessages: true } });
    await h.fake.emitMessage(groupMessage({ chatId: "oc_other", text: "别的群", mentions: [] }));
    await h.fake.emitMessage(groupMessage({ text: "bot 发言", mentions: [], fromBot: true }));
    expect(h.store.listContextMessages("oc_other")).toHaveLength(0);
    expect(h.store.listContextMessages("oc_ok")).toHaveLength(0);
    await h.cleanup();
  });
});

describe("历史回补与背景上下文", () => {
  function historyItem(messageId: string, overrides: Record<string, unknown> = {}) {
    const time = Date.now() - 3600_000;
    return {
      messageId,
      chatId: "oc_ok",
      operatorOpenId: "ou_bob",
      fromBot: false,
      messageType: "text",
      text: `历史消息 ${messageId}`,
      edited: false,
      createTime: time,
      updateTime: time,
      mentions: [],
      ...overrides,
    };
  }

  it("@触发回补历史并前置背景块", async () => {
    const h = await makeHarness();
    h.fake.history["oc_ok"] = [historyItem("om_h1"), historyItem("om_h2")];
    await h.fake.emitMessage(groupMessage());
    await h.waitFor(() => (h.runner.records[0]?.prompts.length ?? 0) >= 1);
    const prompt = h.runner.records[0]!.prompts[0]!.text;
    expect(prompt).toContain("[群聊近况]");
    expect(prompt).toContain("历史消息 om_h1");
    expect(prompt).toContain("历史消息 om_h2");
    await h.cleanup();
  });

  it("编辑后历史以最新内容入背景并标记已编辑", async () => {
    const h = await makeHarness();
    h.fake.history["oc_ok"] = [historyItem("om_e1", { text: "编辑后的最新内容", edited: true })];
    await h.fake.emitMessage(groupMessage());
    await h.waitFor(() => (h.runner.records[0]?.prompts.length ?? 0) >= 1);
    const prompt = h.runner.records[0]!.prompts[0]!.text;
    expect(prompt).toContain("编辑后的最新内容");
    expect(prompt).toContain("（已编辑）");
    await h.cleanup();
  });

  it("历史接口失败降级：仍触发轮次，无背景块", async () => {
    const h = await makeHarness();
    h.fake.listMessages = async () => {
      throw new FeishuApiError("缺少权限", { code: "SCOPE_MISSING" });
    };
    await h.fake.emitMessage(groupMessage());
    await h.waitFor(() => (h.runner.records[0]?.prompts.length ?? 0) >= 1);
    const prompt = h.runner.records[0]!.prompts[0]!.text;
    expect(prompt).not.toContain("[群聊近况]");
    expect(prompt).toContain("帮我写份周报");
    await h.cleanup();
  });
});

describe("群聊图片上下文落盘", () => {
  const pngAttachment = { name: "img.png", mimeType: "image/png", data: Buffer.from("png-bytes").toString("base64") };
  const imageResource = { key: "img_v3_x", type: "image" as const, kind: "image" as const };

  it("非@图片消息落盘并被上下文引用，随后@触发背景带真实路径", async () => {
    const h = await makeHarness({ config: { receiveAllGroupMessages: true } });
    await h.fake.emitMessage(
      groupMessage({
        text: "",
        messageType: "image",
        mentions: [],
        attachments: [pngAttachment],
        resources: [imageResource],
      }),
    );
    // 仅累积：不触发轮次、不回复
    expect(h.runner.records[0]?.prompts ?? []).toHaveLength(0);
    expect(h.fake.messages).toHaveLength(0);
    const conversation = h.store.getConversationBySourceKey("feishu_group", "oc_ok");
    expect(conversation).toBeTruthy();
    const uploads = readdirSync(join(conversation!.workspacePath, "uploads"));
    expect(uploads).toHaveLength(1);
    const context = h.store.listContextMessages("oc_ok");
    expect(context[0]?.text).toContain(`uploads/${uploads[0]}`);
    expect(context[0]?.attachments).toHaveLength(1);
    // @ 触发：背景块带真实路径，且上下文图片随轮次直送模型
    await h.fake.emitMessage(groupMessage({ text: "@_user_1 能看见图片上的内容不" }));
    await h.waitFor(() => (h.runner.records[0]?.prompts.length ?? 0) >= 1);
    const prompt = h.runner.records[0]!.prompts[0]!.text;
    expect(prompt).toContain("[群聊近况]");
    expect(prompt).toContain(`uploads/${uploads[0]}`);
    expect(h.runner.records[0]!.prompts[0]!.images).toHaveLength(1);
    await h.cleanup();
  });

  it("上下文图片直送上限：5 张只送最新 4 张", async () => {
    const h = await makeHarness({ config: { receiveAllGroupMessages: true } });
    for (let i = 0; i < 5; i++) {
      await h.fake.emitMessage(
        groupMessage({
          text: "",
          messageType: "image",
          mentions: [],
          attachments: [
            { name: `img${i}.png`, mimeType: "image/png", data: Buffer.from(`png${i}`).toString("base64") },
          ],
          resources: [{ key: `img_v3_${i}`, type: "image", kind: "image" }],
        }),
      );
    }
    await h.fake.emitMessage(groupMessage({ text: "@_user_1 看看这些图" }));
    await h.waitFor(() => (h.runner.records[0]?.prompts.length ?? 0) >= 1);
    expect(h.runner.records[0]!.prompts[0]!.images).toHaveLength(4);
    await h.cleanup();
  });

  it("免@未开启时回补下载图片落盘，重复触发不重复下载", async () => {
    const h = await makeHarness();
    const time = Date.now() - 3600_000;
    h.fake.history.oc_ok = [
      {
        messageId: "om_himg",
        chatId: "oc_ok",
        operatorOpenId: "ou_bob",
        fromBot: false,
        messageType: "image",
        text: "",
        resources: [imageResource],
        edited: false,
        createTime: time,
        updateTime: time,
        mentions: [],
      },
    ];
    h.fake.resourceDownloads["om_himg:img_v3_x"] = pngAttachment;
    await h.fake.emitMessage(groupMessage());
    await h.waitFor(() => (h.runner.records[0]?.prompts.length ?? 0) >= 1);
    const conversation = h.store.getConversationBySourceKey("feishu_group", "oc_ok")!;
    const uploads = readdirSync(join(conversation.workspacePath, "uploads"));
    expect(uploads).toHaveLength(1);
    expect(h.fake.downloadCalls).toEqual(["om_himg:img_v3_x"]);
    expect(h.store.listContextMessages("oc_ok").find((m) => m.messageId === "om_himg")?.attachments).toHaveLength(1);
    const prompt = h.runner.records[0]!.prompts[0]!.text;
    expect(prompt).toContain(`uploads/${uploads[0]}`);
    expect(h.runner.records[0]!.prompts[0]!.images).toHaveLength(1);
    // 第二次触发：文件已存在，跳过下载；上下文图片仍直送
    await h.fake.emitMessage(groupMessage({ text: "@_user_1 再看看" }));
    await h.waitFor(() => (h.runner.records[0]?.prompts.length ?? 0) >= 2);
    expect(h.fake.downloadCalls).toHaveLength(1);
    expect(h.runner.records[0]!.prompts[1]!.images).toHaveLength(1);
    await h.cleanup();
  });

  it("回补下载失败降级为占位，不阻塞触发", async () => {
    const h = await makeHarness();
    const time = Date.now() - 3600_000;
    h.fake.history.oc_ok = [
      {
        messageId: "om_himg2",
        chatId: "oc_ok",
        operatorOpenId: "ou_bob",
        fromBot: false,
        messageType: "image",
        text: "",
        resources: [imageResource],
        edited: false,
        createTime: time,
        updateTime: time,
        mentions: [],
      },
    ];
    await h.fake.emitMessage(groupMessage());
    await h.waitFor(() => (h.runner.records[0]?.prompts.length ?? 0) >= 1);
    const prompt = h.runner.records[0]!.prompts[0]!.text;
    expect(prompt).toContain("[图片]");
    expect(prompt).not.toContain("uploads/");
    await h.cleanup();
  });

  it("纯@消息触发轮次并回复，不再静默丢弃", async () => {
    const h = await makeHarness();
    await h.fake.emitMessage(groupMessage({ text: "@_user_1 " }));
    await h.waitFor(() => h.fake.messages.some((m) => m.kind === "reply"));
    expect(h.store.getConversationBySourceKey("feishu_group", "oc_ok")).toBeTruthy();
    await h.waitFor(() => (h.runner.records[0]?.prompts.length ?? 0) >= 1);
    expect(h.runner.records[0]!.prompts[0]!.text).toContain("用户 @ 了你");
    await h.cleanup();
  });

  it("待决提问时纯@不当答案，排队新轮次", async () => {
    const h = await makeHarness();
    const conversation = h.service.createConversation({}, { source: "feishu_group", sourceKey: "oc_ok" });
    h.runner.scripts.set(conversation.id, {
      questionRequest: { requestId: "q_at", questions: [{ id: "0", question: "选哪个？", options: ["A", "B"] }] },
      finalText: "完成",
    });
    await h.fake.emitMessage(groupMessage({ text: "@_user_1 帮我看看" }));
    await h.waitFor(() => h.store.pendingConfirmations(conversation.id).length === 1);
    await h.fake.emitMessage(groupMessage({ text: "@_user_1 " }));
    await h.waitFor(() => h.store.activeRuns(conversation.id).length === 2);
    expect(h.runner.records[0]!.questionReplies).toHaveLength(0);
    await h.cleanup();
  });
});
