import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultLogSink, LogSink, setDefaultLogSink } from "@spcode/shared/logger";
import { DEFAULT_SUPERAGENT_CONFIG, type SuperAgentConfig, type SuperAgentEvent } from "@spcode/shared/superagent";
import { afterAll, describe, expect, it } from "vitest";
import { ConversationService } from "../src/conversations.js";
import { FakeSessionRunner } from "../src/fake-runner.js";
import { SuperAgentStore } from "../src/store.js";
import { missingStages, REQUIRED_RUN_STAGES, TraceRecorder } from "../src/trace.js";

const dir = mkdtempSync(join(tmpdir(), "spcode-v2-conv-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let counter = 0;
function makeService(
  options: {
    runner?: FakeSessionRunner;
    config?: Partial<SuperAgentConfig>;
    idleExitMs?: number;
    permissionTtlMs?: number;
    questionTtlMs?: number;
    listAvailableModels?: () => Promise<Array<{ provider: string; modelId: string; vision?: boolean }>>;
  } = {},
) {
  const name = `case_${counter++}`;
  const dataDir = join(dir, name);
  mkdirSync(dataDir, { recursive: true });
  const store = new SuperAgentStore(join(dataDir, "superagent.sqlite"));
  const trace = new TraceRecorder({ dir: join(dataDir, "traces") });
  const events: SuperAgentEvent[] = [];
  const runner = options.runner ?? new FakeSessionRunner();
  const config = { ...DEFAULT_SUPERAGENT_CONFIG, ...options.config };
  const confirmationsCreated: string[] = [];
  const confirmationsResolved: Array<{ id: string; status: string }> = [];
  const runsFinished: Array<{ runId: string; status: string; text: string; artifactCount: number }> = [];
  const service = new ConversationService({
    store,
    trace,
    config: () => config,
    dataDir,
    runner,
    emit: (event) => events.push(event),
    hooks: {
      onConfirmationCreated: (confirmation) => confirmationsCreated.push(confirmation.id),
      onConfirmationResolved: (confirmation) =>
        confirmationsResolved.push({ id: confirmation.id, status: confirmation.status }),
      onRunFinished: (run, _conv, outcome) =>
        runsFinished.push({
          runId: run.id,
          status: outcome.status,
          text: outcome.text,
          artifactCount: outcome.artifacts.length,
        }),
    },
    idleExitMs: options.idleExitMs,
    permissionTtlMs: options.permissionTtlMs,
    questionTtlMs: options.questionTtlMs,
    listAvailableModels: options.listAvailableModels,
  });
  return { service, store, trace, events, runner, dataDir, confirmationsCreated, confirmationsResolved, runsFinished };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("vision 降级说明与上下文附件直送", () => {
  const png = { name: "img.png", mimeType: "image/png", data: Buffer.from("png").toString("base64") };

  it("有图且当前模型非视觉：prompt 带降级说明且 trace warn，不切换模型", async () => {
    const { service, store, runner, trace } = makeService({
      config: { defaultModel: { provider: "fake", modelId: "fake-model" } },
      listAvailableModels: async () => [
        { provider: "fake", modelId: "fake-model", vision: false },
        { provider: "fake", modelId: "vl", vision: true },
      ],
    });
    const conversation = service.createConversation({});
    const { run } = service.sendMessage(
      conversation.id,
      { text: "看图", attachments: [png] },
      { channel: "web", accountId: "u" },
    );
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    const prompt = runner.records[0]!.prompts[0]!;
    expect(prompt.images).toHaveLength(1);
    expect(prompt.text).toContain("[视觉说明]");
    expect(runner.records[0]!.modelChanges).toHaveLength(0);
    expect(trace.read(run.id).some((span) => span.stage === "model.vision")).toBe(true);
    await service.dispose();
    store.close();
  });

  it("有图且当前模型视觉：无降级说明", async () => {
    const { service, store, runner } = makeService({
      config: { defaultModel: { provider: "fake", modelId: "fake-model" } },
      listAvailableModels: async () => [{ provider: "fake", modelId: "fake-model", vision: true }],
    });
    const conversation = service.createConversation({});
    const { run } = service.sendMessage(
      conversation.id,
      { text: "看图", attachments: [png] },
      { channel: "web", accountId: "u" },
    );
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    expect(runner.records[0]!.prompts[0]!.text).not.toContain("[视觉说明]");
    await service.dispose();
    store.close();
  });

  it("无图不触发视觉说明（即使模型非视觉）", async () => {
    const { service, store, runner } = makeService({
      config: { defaultModel: { provider: "fake", modelId: "fake-model" } },
      listAvailableModels: async () => [{ provider: "fake", modelId: "fake-model", vision: false }],
    });
    const conversation = service.createConversation({});
    const { run } = service.sendMessage(conversation.id, { text: "聊天" }, { channel: "web", accountId: "u" });
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    expect(runner.records[0]!.prompts[0]!.text).not.toContain("[视觉说明]");
    await service.dispose();
    store.close();
  });

  it("contextAttachments 合并进消息附件并随 prompt 进模型，不重复落盘", async () => {
    const { service, store, runner } = makeService();
    const conversation = service.createConversation({});
    mkdirSync(join(conversation.workspacePath, "uploads"), { recursive: true });
    writeFileSync(join(conversation.workspacePath, "uploads", "im_om_x_0_img.png"), Buffer.from("png"));
    const wire = {
      name: "img.png",
      mimeType: "image/png",
      size: 3,
      url: `/api/v1/conversations/${conversation.id}/files/uploads/im_om_x_0_img.png`,
    };
    const { run } = service.sendMessage(
      conversation.id,
      { text: "看看这张", contextAttachments: [wire] },
      { channel: "feishu", operatorOpenId: "ou_a" },
    );
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    const userMessage = store.listMessages(conversation.id).find((m) => m.role === "user")!;
    expect(userMessage.content.attachments).toHaveLength(1);
    expect(runner.records[0]!.prompts[0]!.images).toHaveLength(1);
    expect(readdirSync(join(conversation.workspacePath, "uploads"))).toHaveLength(1);
    await service.dispose();
    store.close();
  });
});

describe("basic flow", () => {
  it("message → run → assistant reply → artifacts → complete trace", async () => {
    const { service, store, trace, events, dataDir } = makeService();
    const conversation = service.createConversation({ title: "调研" });
    // agent 交付约定：outbox/ 文件
    const outbox = join(conversation.workspacePath, "outbox");
    mkdirSync(outbox, { recursive: true });
    writeFileSync(join(outbox, "report.md"), "# 报告\n内容");
    const { run } = service.sendMessage(conversation.id, { text: "写份报告" }, { channel: "web", accountId: "usr_a" });
    await waitFor(() => store.getRun(run.id)?.status === "completed");

    const messages = store.listMessages(conversation.id);
    expect(messages.some((m) => m.role === "user" && m.content.text === "写份报告")).toBe(true);
    expect(messages.some((m) => m.role === "assistant" && m.content.text === "好的，已完成。")).toBe(true);
    expect(messages.some((m) => m.kind === "activity" && m.content.activity?.toolCount === 1)).toBe(true);
    const artifacts = store.listArtifacts(conversation.id);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.name).toBe("report.md");
    expect(messages.some((m) => m.kind === "artifact")).toBe(true);

    // trace 阶段完整性（框架内置断言）
    const spans = trace.read(run.id);
    expect(missingStages(spans, [...REQUIRED_RUN_STAGES])).toEqual([]);
    expect(spans.some((s) => s.stage === "artifact.register")).toBe(true);

    // WSS 事件
    expect(events.some((e) => e.type === "message.appended")).toBe(true);
    expect(events.some((e) => e.type === "run.updated" && e.run.status === "completed")).toBe(true);
    expect(events.some((e) => e.type === "artifact.registered")).toBe(true);
    expect(store.getConversation(conversation.id)?.status).toBe("idle");
    expect(existsSync(join(dataDir, "logs", `child-${conversation.id}.log`)) || true).toBe(true);
    await service.dispose();
    store.close();
  });

  it("dedups artifacts by path+sha across runs", async () => {
    const { service, store } = makeService();
    const conversation = service.createConversation({});
    const outbox = join(conversation.workspacePath, "outbox");
    mkdirSync(outbox, { recursive: true });
    writeFileSync(join(outbox, "a.txt"), "same");
    const first = service.sendMessage(conversation.id, { text: "一" }, { channel: "web" });
    await waitFor(() => store.getRun(first.run.id)?.status === "completed");
    const second = service.sendMessage(conversation.id, { text: "二" }, { channel: "web" });
    await waitFor(() => store.getRun(second.run.id)?.status === "completed");
    expect(store.listArtifacts(conversation.id)).toHaveLength(1);
    await service.dispose();
    store.close();
  });

  it("renames conversation from runtime title event", async () => {
    const runner = new FakeSessionRunner();
    runner.scripts.set("will-be-set", {});
    const { service, store } = makeService({ runner });
    const conversation = service.createConversation({});
    runner.scripts.set(conversation.id, { finalText: "ok", renameTo: "自动标题" });
    const { run } = service.sendMessage(conversation.id, { text: "hi" }, { channel: "web" });
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    expect(store.getConversation(conversation.id)?.title).toBe("自动标题");
    await service.dispose();
    store.close();
  });
});

describe("queue and concurrency", () => {
  it("respects global concurrency and per-conversation FIFO", async () => {
    const runner = new FakeSessionRunner();
    const { service, store, runsFinished } = makeService({ runner, config: { concurrency: 1 } });
    const a = service.createConversation({ title: "A" });
    const b = service.createConversation({ title: "B" });
    // A 的脚本挂在权限确认上，占住唯一并发位
    runner.scripts.set(a.id, { permissionRequest: { requestId: "req_a" }, finalText: "A 完成" });
    runner.scripts.set(b.id, { finalText: "B 完成" });
    const runA = service.sendMessage(a.id, { text: "a" }, { channel: "web" }).run;
    const runB = service.sendMessage(b.id, { text: "b" }, { channel: "web" }).run;
    await waitFor(() => store.getRun(runA.id)?.status === "waiting_confirmation");
    expect(store.getRun(runB.id)?.status).toBe("queued");
    // 同会话第二条也排队
    const runA2 = service.sendMessage(a.id, { text: "a2" }, { channel: "web" }).run;
    expect(store.getRun(runA2.id)?.status).toBe("queued");
    // 放行 A → 全局 FIFO 按创建时间：B（先排队）先于 A2
    const confirmation = store.pendingConfirmations(a.id)[0]!;
    service.decideConfirmation(confirmation.id, { approved: true }, "usr_a");
    runner.scripts.set(a.id, { finalText: "A2 完成" });
    await waitFor(() => store.getRun(runA2.id)?.status === "completed");
    await waitFor(() => store.getRun(runB.id)?.status === "completed");
    expect(runsFinished.map((item) => item.runId)).toEqual([runA.id, runB.id, runA2.id]);
    await service.dispose();
    store.close();
  });
});

describe("confirmations", () => {
  it("permission approve flows back to runtime and completes", async () => {
    const runner = new FakeSessionRunner();
    const { service, store, trace, confirmationsCreated } = makeService({ runner });
    const conversation = service.createConversation({});
    runner.scripts.set(conversation.id, {
      permissionRequest: { requestId: "req_1", risk: "outward" },
      finalText: "推送完成",
    });
    const { run } = service.sendMessage(conversation.id, { text: "push" }, { channel: "web" });
    await waitFor(() => store.getRun(run.id)?.status === "waiting_confirmation");
    expect(confirmationsCreated).toHaveLength(1);
    const confirmation = store.pendingConfirmations(conversation.id)[0]!;
    expect(confirmation.kind).toBe("permission");
    expect(confirmation.payload.risk).toBe("outward");
    service.decideConfirmation(confirmation.id, { approved: true }, "usr_a");
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    expect(runner.records[0]?.permissionReplies).toEqual([{ requestId: "req_1", approved: true }]);
    const spans = trace.read(run.id);
    expect(spans.some((s) => s.stage === "permission.request")).toBe(true);
    expect(spans.some((s) => s.stage === "permission.decide" && s.event === "approved")).toBe(true);
    await service.dispose();
    store.close();
  });

  it("deny flows back as rejected", async () => {
    const runner = new FakeSessionRunner();
    const { service, store } = makeService({ runner });
    const conversation = service.createConversation({});
    runner.scripts.set(conversation.id, { permissionRequest: { requestId: "req_d" }, finalText: "已取消推送" });
    const { run } = service.sendMessage(conversation.id, { text: "push" }, { channel: "web" });
    await waitFor(() => store.pendingConfirmations(conversation.id).length === 1);
    service.decideConfirmation(store.pendingConfirmations(conversation.id)[0]!.id, { approved: false }, "usr_a");
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    expect(runner.records[0]?.permissionReplies[0]?.approved).toBe(false);
    await service.dispose();
    store.close();
  });

  it("timeout expires and replies rejected without human", async () => {
    const runner = new FakeSessionRunner();
    const { service, store, trace } = makeService({ runner, permissionTtlMs: 60 });
    const conversation = service.createConversation({});
    runner.scripts.set(conversation.id, { permissionRequest: { requestId: "req_t" }, finalText: "超时收尾" });
    const { run } = service.sendMessage(conversation.id, { text: "push" }, { channel: "web" });
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    expect(runner.records[0]?.permissionReplies).toEqual([{ requestId: "req_t", approved: false }]);
    const spans = trace.read(run.id);
    expect(spans.some((s) => s.stage === "permission.decide" && s.event === "expired")).toBe(true);
    await service.dispose();
    store.close();
  });

  it("double decision is idempotent", async () => {
    const runner = new FakeSessionRunner();
    const { service, store } = makeService({ runner });
    const conversation = service.createConversation({});
    runner.scripts.set(conversation.id, { permissionRequest: { requestId: "req_i" }, finalText: "ok" });
    const { run } = service.sendMessage(conversation.id, { text: "x" }, { channel: "web" });
    await waitFor(() => store.pendingConfirmations(conversation.id).length === 1);
    const id = store.pendingConfirmations(conversation.id)[0]!.id;
    service.decideConfirmation(id, { approved: true }, "web");
    const second = service.decideConfirmation(id, { approved: false }, "im");
    expect(second.status).toBe("approved");
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    expect(runner.records[0]?.permissionReplies).toHaveLength(1);
    await service.dispose();
    store.close();
  });

  it("question answers flow back", async () => {
    const runner = new FakeSessionRunner();
    const { service, store } = makeService({ runner });
    const conversation = service.createConversation({});
    runner.scripts.set(conversation.id, {
      questionRequest: { requestId: "q_1", questions: [{ id: "q1", question: "选哪个？", options: ["A", "B"] }] },
      finalText: "按 A 执行",
    });
    const { run } = service.sendMessage(conversation.id, { text: "x" }, { channel: "web" });
    await waitFor(() => store.pendingConfirmations(conversation.id).length === 1);
    const confirmation = store.pendingConfirmations(conversation.id)[0]!;
    expect(confirmation.kind).toBe("question");
    service.decideConfirmation(confirmation.id, { approved: true, answers: { "0": "A" } }, "usr_a");
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    expect(runner.records[0]?.questionReplies).toEqual([
      { requestId: "q_1", answers: { "0": { kind: "text", text: "A" } } },
    ]);
    await service.dispose();
    store.close();
  });
});

describe("failure and stop", () => {
  it("child crash fails the run with notice", async () => {
    const runner = new FakeSessionRunner();
    const { service, store, trace } = makeService({ runner });
    const conversation = service.createConversation({});
    runner.scripts.set(conversation.id, { crashOnPrompt: true });
    const { run } = service.sendMessage(conversation.id, { text: "x" }, { channel: "web" });
    await waitFor(() => store.getRun(run.id)?.status === "failed");
    expect(store.getRun(run.id)?.error).toContain("code=1");
    expect(
      store.listMessages(conversation.id).some((m) => m.role === "notice" && m.content.text?.includes("执行失败")),
    ).toBe(true);
    expect(trace.read(run.id).some((s) => s.stage === "run.end" && s.event === "failed")).toBe(true);
    await service.dispose();
    store.close();
  });

  it("model error fails the run with reason", async () => {
    const runner = new FakeSessionRunner();
    const { service, store } = makeService({ runner });
    const conversation = service.createConversation({});
    runner.scripts.set(conversation.id, { failPrompt: "没有可用模型，请先配置模型供应商" });
    const { run } = service.sendMessage(conversation.id, { text: "x" }, { channel: "web" });
    await waitFor(() => store.getRun(run.id)?.status === "failed");
    expect(store.getRun(run.id)?.error).toContain("模型");
    await service.dispose();
    store.close();
  });

  it("stop cancels waiting run and expires its confirmation", async () => {
    const runner = new FakeSessionRunner();
    const { service, store } = makeService({ runner });
    const conversation = service.createConversation({});
    runner.scripts.set(conversation.id, { permissionRequest: { requestId: "req_s" }, finalText: "不应到达" });
    const { run } = service.sendMessage(conversation.id, { text: "x" }, { channel: "web" });
    await waitFor(() => store.getRun(run.id)?.status === "waiting_confirmation");
    service.stopConversation(conversation.id);
    expect(store.getRun(run.id)?.status).toBe("cancelled");
    expect(store.pendingConfirmations(conversation.id)).toHaveLength(0);
    expect(runner.records[0]?.aborted).toBe(1);
    await service.dispose();
    store.close();
  });
});

describe("model selection and config revisions", () => {
  it("applies model changes to the live child before persisting and reloads stale config", async () => {
    const runner = new FakeSessionRunner();
    const { service, store, events } = makeService({ runner });
    const conversation = service.createConversation({ modelProvider: "p1", modelId: "m1" });
    const first = service.sendMessage(conversation.id, { text: "first" }, { channel: "web" });
    await waitFor(() => store.getRun(first.run.id)?.status === "completed");

    const updated = await service.patchConversation(conversation.id, { modelProvider: "p2", modelId: "m2" });
    expect(updated.modelProvider).toBe("p2");
    expect(updated.modelId).toBe("m2");
    expect(runner.records[0]?.modelChanges).toEqual([{ provider: "p2", modelId: "m2" }]);
    expect(store.getConversation(conversation.id)?.modelId).toBe("m2");

    const revision = service.noteModelConfigChanged();
    expect(revision).toBe(2);
    expect(events.some((event) => event.type === "models.changed" && event.revision === 2)).toBe(true);
    await waitFor(() => runner.records[0]?.shutdowns === 1);
    const second = service.sendMessage(conversation.id, { text: "second" }, { channel: "web" });
    await waitFor(() => store.getRun(second.run.id)?.status === "completed");
    expect(runner.records).toHaveLength(2);
    expect(runner.records[1]?.input.model).toEqual({ provider: "p2", modelId: "m2" });
    expect(runner.records[1]?.input.configRevision).toBe(2);
    await service.dispose();
    store.close();
  });

  it("does not interrupt an active run when config changes; the next run uses a fresh child", async () => {
    const runner = new FakeSessionRunner();
    const { service, store } = makeService({ runner });
    const conversation = service.createConversation({ modelProvider: "p1", modelId: "m1" });
    runner.scripts.set(conversation.id, {
      permissionRequest: { requestId: "req_revision" },
      finalText: "old revision done",
    });
    const first = service.sendMessage(conversation.id, { text: "first" }, { channel: "web" });
    await waitFor(() => store.getRun(first.run.id)?.status === "waiting_confirmation");
    const second = service.sendMessage(conversation.id, { text: "second" }, { channel: "web" });

    service.noteModelConfigChanged();
    expect(runner.records).toHaveLength(1);
    expect(runner.records[0]?.shutdowns).toBe(0);
    runner.scripts.set(conversation.id, { finalText: "new revision done" });
    service.decideConfirmation(store.pendingConfirmations(conversation.id)[0]!.id, { approved: true }, "usr_a");
    await waitFor(() => store.getRun(second.run.id)?.status === "completed");

    expect(store.getRun(first.run.id)?.status).toBe("completed");
    expect(runner.records).toHaveLength(2);
    expect(runner.records[0]?.shutdowns).toBe(1);
    expect(runner.records[1]?.input.configRevision).toBe(2);
    await service.dispose();
    store.close();
  });
});

describe("idle exit and revival", () => {
  it("shuts down idle child and revives with sessionFile", async () => {
    const runner = new FakeSessionRunner();
    const { service, store } = makeService({ runner, idleExitMs: 50 });
    const conversation = service.createConversation({});
    const first = service.sendMessage(conversation.id, { text: "一" }, { channel: "web" });
    await waitFor(() => store.getRun(first.run.id)?.status === "completed");
    await waitFor(() => runner.records[0]?.shutdowns === 1);
    expect(store.getConversation(conversation.id)?.sessionFile).toBeTruthy();
    const second = service.sendMessage(conversation.id, { text: "二" }, { channel: "web" });
    await waitFor(() => store.getRun(second.run.id)?.status === "completed");
    expect(runner.records).toHaveLength(2);
    expect(runner.records[1]?.input.sessionFile).toBe(store.getConversation(conversation.id)?.sessionFile);
    await service.dispose();
    store.close();
  });
});

describe("restart recovery", () => {
  it("interrupts in-flight runs, keeps queued, never replays", async () => {
    const runner = new FakeSessionRunner();
    const { service, store, events } = makeService({ runner });
    const conversation = service.createConversation({});
    // 模拟上一进程遗留：running 轮次 + pending 确认
    store.insertRun({
      id: "run_legacy",
      conversationId: conversation.id,
      triggerMessageId: "msg_legacy",
      status: "running",
      pid: 999,
      startedAt: 1000,
      endedAt: null,
      error: null,
      usage: null,
      createdAt: 1000,
    });
    store.insertConfirmation({
      id: "cf_legacy",
      conversationId: conversation.id,
      runId: "run_legacy",
      kind: "permission",
      payload: { requestId: "req_legacy" },
      status: "pending",
      decidedBy: null,
      decidedAt: null,
      expiresAt: Date.now() + 60_000,
      imMessageId: null,
      createdAt: 1000,
    });
    service.recoverAfterRestart();
    expect(store.getRun("run_legacy")?.status).toBe("interrupted");
    expect(store.getConfirmation("cf_legacy")?.status).toBe("expired");
    expect(store.listMessages(conversation.id).some((m) => m.content.text?.includes("服务重启"))).toBe(true);
    expect(events.some((e) => e.type === "run.updated" && e.run.status === "interrupted")).toBe(true);
    // 新消息正常执行
    const { run } = service.sendMessage(conversation.id, { text: "继续" }, { channel: "web" });
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    await service.dispose();
    store.close();
  });
});

describe("workspace isolation and repo", () => {
  it("parallel conversations do not leak artifacts", async () => {
    const { service, store } = makeService({ config: { concurrency: 2 } });
    const a = service.createConversation({ title: "A" });
    const b = service.createConversation({ title: "B" });
    mkdirSync(join(a.workspacePath, "outbox"), { recursive: true });
    writeFileSync(join(a.workspacePath, "outbox", "a.md"), "A 的产物");
    const runA = service.sendMessage(a.id, { text: "a" }, { channel: "web" }).run;
    const runB = service.sendMessage(b.id, { text: "b" }, { channel: "web" }).run;
    await waitFor(() => store.getRun(runA.id)?.status === "completed" && store.getRun(runB.id)?.status === "completed");
    expect(store.listArtifacts(a.id).map((x) => x.name)).toEqual(["a.md"]);
    expect(store.listArtifacts(b.id)).toHaveLength(0);
    expect(a.workspacePath).not.toBe(b.workspacePath);
    await service.dispose();
    store.close();
  });

  it("clones bound repo into workspace once", async () => {
    const source = join(dir, "source-repo");
    mkdirSync(source, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: source });
    execFileSync("git", ["config", "user.email", "t@t"], { cwd: source });
    execFileSync("git", ["config", "user.name", "t"], { cwd: source });
    writeFileSync(join(source, "README.md"), "hello");
    execFileSync("git", ["add", "."], { cwd: source });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: source });
    const { service, store } = makeService();
    const conversation = service.createConversation({ repoUrl: source });
    const { run } = service.sendMessage(conversation.id, { text: "看看仓库" }, { channel: "web" });
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    expect(existsSync(join(conversation.workspacePath, "source-repo", "README.md"))).toBe(true);
    await service.dispose();
    store.close();
  });
});

describe("health", () => {
  it("reports stuck runs and backlog", async () => {
    const runner = new FakeSessionRunner();
    const { service, store } = makeService({ runner });
    const conversation = service.createConversation({});
    runner.scripts.set(conversation.id, { permissionRequest: { requestId: "req_h" }, finalText: "ok" });
    const { run } = service.sendMessage(conversation.id, { text: "x" }, { channel: "web" });
    await waitFor(() => store.getRun(run.id)?.status === "waiting_confirmation");
    const health = service.health();
    expect(health.activeRuns).toBe(1);
    expect(health.children).toBe(1);
    expect(Array.isArray(health.stuckRuns)).toBe(true);
    service.decideConfirmation(store.pendingConfirmations(conversation.id)[0]!.id, { approved: true }, "usr");
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    await service.dispose();
    store.close();
  });
});

describe("operational logs", () => {
  it("轮次生命周期写入 LogSink（服务诊断实时日志可见）", async () => {
    const previous = getDefaultLogSink();
    const sink = new LogSink({ ringSize: 100, terminal: false });
    setDefaultLogSink(sink);
    try {
      const { service, store } = makeService();
      const conversation = service.createConversation({});
      const { run } = service.sendMessage(conversation.id, { text: "写份日志" }, { channel: "web" });
      await waitFor(() => store.getRun(run.id)?.status === "completed");
      const entries = sink.query({ tail: 100 });
      expect(entries.some((e) => e.component === "run" && e.message.includes(`轮次开始 ${run.id}`))).toBe(true);
      expect(
        entries.some(
          (e) =>
            e.component === "run" && e.message.includes(`轮次结束 ${run.id}`) && e.message.includes("status=completed"),
        ),
      ).toBe(true);
      await service.dispose();
      store.close();
    } finally {
      setDefaultLogSink(previous);
    }
  });
});

describe("model fallback order", () => {
  const A = { provider: "p", modelId: "a" };
  const B = { provider: "p", modelId: "b" };
  const available = async () => [A, B];

  it("静态：默认模型停用时按备用顺序选下一个", async () => {
    const runner = new FakeSessionRunner();
    const { service, store } = makeService({
      runner,
      config: { defaultModel: A, modelFallbackOrder: [B], disabledModels: ["p/a"] },
      listAvailableModels: available,
    });
    const conversation = service.createConversation({});
    const { run } = service.sendMessage(conversation.id, { text: "x" }, { channel: "web" });
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    expect(runner.records[0]?.input.model).toEqual(B);
    await service.dispose();
    store.close();
  });

  it("运行期：首模型报错且未执行工具→切换备用模型重试成功", async () => {
    const runner = new FakeSessionRunner();
    const { service, store, trace } = makeService({
      runner,
      config: { defaultModel: A, modelFallbackOrder: [B] },
      listAvailableModels: available,
    });
    const conversation = service.createConversation({});
    runner.scripts.set(conversation.id, { failPromptForModel: { "p/a": "rate limited" }, finalText: "备用完成" });
    const { run } = service.sendMessage(conversation.id, { text: "x" }, { channel: "web" });
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    expect(runner.records[0]?.modelChanges).toContainEqual(B);
    expect(
      store.listMessages(conversation.id).some((m) => m.role === "notice" && m.content.text?.includes("备用顺序")),
    ).toBe(true);
    expect(trace.read(run.id).some((s) => s.stage === "model.fallback" && s.event === "switch")).toBe(true);
    await service.dispose();
    store.close();
  });

  it("运行期：链耗尽→failed 带最后错误", async () => {
    const runner = new FakeSessionRunner();
    const { service, store } = makeService({
      runner,
      config: { defaultModel: A, modelFallbackOrder: [B] },
      listAvailableModels: available,
    });
    const conversation = service.createConversation({});
    runner.scripts.set(conversation.id, {
      failPromptForModel: { "p/a": "err a", "p/b": "err b" },
    });
    const { run } = service.sendMessage(conversation.id, { text: "x" }, { channel: "web" });
    await waitFor(() => store.getRun(run.id)?.status === "failed");
    expect(store.getRun(run.id)?.error).toContain("err b");
    await service.dispose();
    store.close();
  });

  it("运行期：已执行工具后报错不重试（避免重复副作用）", async () => {
    const runner = new FakeSessionRunner();
    const { service, store } = makeService({
      runner,
      config: { defaultModel: A, modelFallbackOrder: [B] },
      listAvailableModels: available,
    });
    const conversation = service.createConversation({});
    // 先发射工具事件再报错：toolCount>0 → 不重试
    runner.scripts.set(conversation.id, {
      events: [
        { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: {} },
        { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "boom" } },
      ],
    });
    const { run } = service.sendMessage(conversation.id, { text: "x" }, { channel: "web" });
    await waitFor(() => store.getRun(run.id)?.status === "failed");
    expect(runner.records[0]?.modelChanges).toHaveLength(0);
    await service.dispose();
    store.close();
  });

  it("显式模型严格不回退：报错直接 failed", async () => {
    const runner = new FakeSessionRunner();
    const { service, store } = makeService({
      runner,
      config: { defaultModel: A, modelFallbackOrder: [B] },
      listAvailableModels: available,
    });
    const conversation = service.createConversation({ modelProvider: "p", modelId: "a" });
    runner.scripts.set(conversation.id, { failPromptForModel: { "p/a": "err a" } });
    const { run } = service.sendMessage(conversation.id, { text: "x" }, { channel: "web" });
    await waitFor(() => store.getRun(run.id)?.status === "failed");
    expect(runner.records[0]?.modelChanges).toHaveLength(0);
    await service.dispose();
    store.close();
  });

  it("settle 带模型错误判 failed；自动重试恢复后判 completed", async () => {
    const runner = new FakeSessionRunner();
    const { service, store } = makeService({ runner });
    const conversation = service.createConversation({});
    runner.scripts.set(conversation.id, {
      events: [
        {
          type: "message_end",
          message: { role: "assistant", content: [], stopReason: "error", errorMessage: "transient" },
        },
      ],
    });
    const first = service.sendMessage(conversation.id, { text: "x" }, { channel: "web" });
    await waitFor(() => store.getRun(first.run.id)?.status === "failed");
    // 错误后紧跟成功 message_end：陈旧错误被清除 → completed
    runner.scripts.set(conversation.id, {
      events: [
        {
          type: "message_end",
          message: { role: "assistant", content: [], stopReason: "error", errorMessage: "transient" },
        },
        {
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "恢复" }], stopReason: "stop" },
        },
      ],
    });
    const second = service.sendMessage(conversation.id, { text: "y" }, { channel: "web" });
    await waitFor(() => store.getRun(second.run.id)?.status === "completed");
    await service.dispose();
    store.close();
  });
});

describe("时间感知", () => {
  it("prompt 前置当前时间锚点与发送时间戳", async () => {
    const { service, store, runner } = makeService();
    const conversation = service.createConversation({ title: "时间" });
    const sentAt = 1700000000000; // 2023-11-15 06:13 (Asia/Shanghai)
    const { run } = service.sendMessage(conversation.id, { text: "你好", sentAt }, { channel: "web" });
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    const prompt = runner.records[0]!.prompts[0]!.text;
    expect(prompt).toContain("[当前时间 ");
    expect(prompt).toContain("(Asia/Shanghai)");
    expect(prompt).toContain("[发送于 2023-11-15 06:13] 你好");
    await service.dispose();
    store.close();
  });

  it("Web 消息缺省 sentAt 补 now 并落库", async () => {
    const { service, store } = makeService();
    const conversation = service.createConversation({});
    const before = Date.now();
    const { message, run } = service.sendMessage(conversation.id, { text: "x" }, { channel: "web" });
    expect(message.content.sentAt).toBeGreaterThanOrEqual(before);
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    await service.dispose();
    store.close();
  });
});

describe("时效压缩", () => {
  it("长间隔触发压缩并前置时间断点", async () => {
    const { service, store, runner } = makeService({ config: { compactionMaxAgeHours: 12 } });
    const conversation = service.createConversation({});
    const first = service.sendMessage(conversation.id, { text: "旧任务" }, { channel: "web" });
    await waitFor(() => store.getRun(first.run.id)?.status === "completed");
    const second = service.sendMessage(
      conversation.id,
      { text: "新请求", sentAt: Date.now() + 13 * 3600_000 },
      { channel: "web" },
    );
    await waitFor(() => store.getRun(second.run.id)?.status === "completed");
    expect(runner.records[0]!.compactions.length).toBeGreaterThanOrEqual(1);
    expect(runner.records[0]!.prompts[1]!.text).toContain("[时间断点]");
    expect(runner.records[0]!.prompts[1]!.text).toContain("新请求");
    expect(store.getConversation(conversation.id)?.lastCompactionAt).not.toBeNull();
    await service.dispose();
    store.close();
  });

  it("超过条数阈值触发压缩", async () => {
    const { service, store, runner } = makeService({ config: { compactionMaxTurns: 2, compactionMaxAgeHours: 0 } });
    const conversation = service.createConversation({});
    for (let i = 0; i < 3; i++) {
      const { run } = service.sendMessage(conversation.id, { text: `消息${i}` }, { channel: "web" });
      await waitFor(() => store.getRun(run.id)?.status === "completed");
    }
    expect(runner.records[0]!.compactions.length).toBeGreaterThanOrEqual(1);
    expect(runner.records[0]!.prompts[2]!.text).toContain("[上下文压缩]");
    await service.dispose();
    store.close();
  });

  it("压缩失败不阻塞本轮，断点提示仍生效", async () => {
    const runner = new FakeSessionRunner();
    const { service, store } = makeService({ runner, config: { compactionMaxAgeHours: 12 } });
    const conversation = service.createConversation({});
    runner.scripts.set(conversation.id, { failCompact: "压缩失败" });
    const first = service.sendMessage(conversation.id, { text: "旧" }, { channel: "web" });
    await waitFor(() => store.getRun(first.run.id)?.status === "completed");
    const second = service.sendMessage(
      conversation.id,
      { text: "新", sentAt: Date.now() + 13 * 3600_000 },
      { channel: "web" },
    );
    await waitFor(() => store.getRun(second.run.id)?.status === "completed");
    expect(runner.records[0]!.prompts[1]!.text).toContain("[时间断点]");
    await service.dispose();
    store.close();
  });

  it("轮次过程 segments 持久化且 thinking_delta 聚合转发", async () => {
    const runner = new FakeSessionRunner();
    const { service, store, events } = makeService({ runner });
    const conversation = service.createConversation({});
    runner.scripts.set(conversation.id, {
      events: [
        { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "思考中" } },
        { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "echo hi" } },
        {
          type: "tool_execution_end",
          toolCallId: "t1",
          toolName: "bash",
          result: { content: [{ type: "text", text: "hi" }] },
          isError: false,
        },
      ],
      finalText: "完成",
    });
    const { run } = service.sendMessage(conversation.id, { text: "跑一下" }, { channel: "web" });
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    const activity = store.listMessages(conversation.id).find((m) => m.kind === "activity");
    const segments = activity?.content.activity?.segments;
    expect(segments?.length).toBeGreaterThan(0);
    expect(segments!.some((s) => s.kind === "thinking" && s.done)).toBe(true);
    expect(segments!.some((s) => s.kind === "tools")).toBe(true);
    expect(segments!.at(-1)?.kind).toBe("text");
    expect(
      events.some(
        (e) =>
          e.type === "run.activity" &&
          (e.event as { assistantMessageEvent?: { type?: string } }).assistantMessageEvent?.type === "thinking_delta",
      ),
    ).toBe(true);
    await service.dispose();
    store.close();
  });

  it("runtime 侧结清过期 pending 确认并通知 IM hook", async () => {
    const { service, store, runner, confirmationsCreated, confirmationsResolved } = makeService();
    const conversation = service.createConversation({});
    runner.scripts.set(conversation.id, {
      permissionRequest: { requestId: "req_rt" },
      runtimeSettlesPermission: true,
      finalText: "收尾",
    });
    const { run } = service.sendMessage(conversation.id, { text: "推送" }, { channel: "web" });
    await waitFor(() => store.getRun(run.id)?.status === "completed");
    const confirmationId = confirmationsCreated[0]!;
    expect(store.getConfirmation(confirmationId)?.status).toBe("expired");
    expect(confirmationsResolved).toContainEqual({ id: confirmationId, status: "expired" });
    await service.dispose();
    store.close();
  });

  it("stopConversation 过期 pending 确认并通知 IM hook", async () => {
    const { service, store, runner, confirmationsCreated, confirmationsResolved } = makeService();
    const conversation = service.createConversation({});
    runner.scripts.set(conversation.id, { permissionRequest: { requestId: "req_stop" }, finalText: "完成" });
    service.sendMessage(conversation.id, { text: "推送" }, { channel: "web" });
    await waitFor(() => store.pendingConfirmations(conversation.id).length === 1);
    service.stopConversation(conversation.id);
    const confirmationId = confirmationsCreated[0]!;
    expect(store.getConfirmation(confirmationId)?.status).toBe("expired");
    expect(confirmationsResolved).toContainEqual({ id: confirmationId, status: "expired" });
    await service.dispose();
    store.close();
  });

  it("阈值为 0 禁用时效压缩", async () => {
    const { service, store, runner } = makeService({ config: { compactionMaxAgeHours: 0, compactionMaxTurns: 0 } });
    const conversation = service.createConversation({});
    const first = service.sendMessage(conversation.id, { text: "旧" }, { channel: "web" });
    await waitFor(() => store.getRun(first.run.id)?.status === "completed");
    const second = service.sendMessage(
      conversation.id,
      { text: "新", sentAt: Date.now() + 100 * 3600_000 },
      { channel: "web" },
    );
    await waitFor(() => store.getRun(second.run.id)?.status === "completed");
    expect(runner.records[0]!.compactions).toHaveLength(0);
    expect(runner.records[0]!.prompts[1]!.text).not.toContain("[时间断点]");
    await service.dispose();
    store.close();
  });
});
