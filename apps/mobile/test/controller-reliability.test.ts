/** 移动控制器：冷启动补拉、快照对账、回复失败与客户端代次。 */
import type { QuestionRequest, RemoteCommand, SessionMeta } from "@spcode/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteClientCallbacks } from "../src/lib/client";
import type { PairingRecord } from "../src/lib/db";
import {
  attachPairedRecord,
  boot,
  createSession,
  ensureSessionOutput,
  getSessionPlan,
  loadOlderSessionOutput,
  refreshModels,
  replyPermission,
  replyQuestion,
  retrySessionOutput,
  setSessionModel,
  setSessionPermissionMode,
  setSessionPlanMode,
  setSessionThinkingLevel,
  unpair,
  updateRelayConfiguration,
} from "../src/state/controller";
import { useAppStore } from "../src/state/store";

const mocks = vi.hoisted(() => ({
  callbacks: [] as RemoteClientCallbacks[],
  command: vi.fn<(cmd: RemoteCommand) => Promise<unknown>>(),
  loadPairing: vi.fn<() => Promise<PairingRecord | null>>(),
  savePairing: vi.fn<(record: PairingRecord) => Promise<void>>(),
}));

vi.mock("../src/lib/db", () => ({
  loadPairing: mocks.loadPairing,
  savePairing: mocks.savePairing,
  clearPairing: vi.fn(async () => {}),
}));
vi.mock("../src/lib/client", () => ({
  RemoteClient: class {
    command = mocks.command;
    constructor(_record: PairingRecord, cb: RemoteClientCallbacks) {
      mocks.callbacks.push(cb);
    }
    start() {}
    stop() {}
  },
}));

const record: PairingRecord = {
  version: 2,
  desktopPk: "desktop",
  deviceId: "device",
  hosts: ["http://localhost"],
  deviceName: "test",
  keyPair: { publicKey: "public", secretKey: "secret" },
  pairedAt: 1,
};
const session: SessionMeta = {
  id: "s1",
  mode: "chat",
  cwd: "",
  title: "现有会话",
  model: null,
  thinkingLevel: "medium",
  sessionFile: null,
  createdAt: 1,
  updatedAt: 2,
};
const question: QuestionRequest = { requestId: "q-new", sessionId: "s1", questions: [{ question: "问题" }] };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function callback(index = -1): RemoteClientCallbacks {
  return mocks.callbacks.at(index)!;
}

function outputCalls(): RemoteCommand[] {
  return mocks.command.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd.type === "session.output.since");
}

beforeEach(() => {
  useAppStore.getState().reset();
  mocks.callbacks.length = 0;
  mocks.command.mockReset();
  mocks.savePairing.mockReset();
  mocks.loadPairing.mockReset().mockResolvedValue(record);
  mocks.command.mockImplementation(async (cmd) => {
    if (cmd.type === "session.list") return { sessions: [session] };
    if (cmd.type === "schedule.list") return { tasks: [] };
    if (cmd.type === "session.history") return { chunks: [], olderBefore: null, outputSeq: -1 };
    if (cmd.type === "session.output.since") return { count: 0 };
    return { ok: true };
  });
});

afterEach(async () => {
  await unpair();
});

describe("冷启动与路由输出补拉", () => {
  it("已有 sessionId 在 ready 时以 afterSeq=-1 补拉，加载成功才标记 loaded", async () => {
    const pending = deferred<{ count: number }>();
    mocks.command.mockImplementation(async (cmd) => {
      if (cmd.type === "session.output.since") return pending.promise;
      if (cmd.type === "session.history") return { chunks: [], olderBefore: null, outputSeq: -1 };
      if (cmd.type === "session.list") return { sessions: [session] };
      if (cmd.type === "schedule.list") return { tasks: [] };
      return { ok: true };
    });
    useAppStore.getState().setSessions([session]);
    useAppStore.getState().setRoute({ name: "session", id: session.id });
    await boot();
    callback().onState("ready");

    await vi.waitFor(() => expect(outputCalls()).toHaveLength(1));
    expect(outputCalls()).toEqual([{ type: "session.output.since", sessionId: "s1", afterSeq: -1 }]);
    expect(useAppStore.getState().outputSync.s1?.status).toBe("loading");
    pending.resolve({ count: 0 });
    await vi.waitFor(() => expect(useAppStore.getState().outputSync.s1?.status).toBe("loaded"));

    await ensureSessionOutput("s1");
    useAppStore.getState().setRoute({ name: "sessions" });
    useAppStore.getState().setRoute({ name: "session", id: "s1" });
    await ensureSessionOutput("s1");
    expect(outputCalls()).toHaveLength(1);
  });

  it("首次加载历史高水位后再补拉，重连不重复历史，向前翻页保持顺序", async () => {
    mocks.command.mockImplementation(async (cmd) => {
      if (cmd.type === "session.list") return { sessions: [session] };
      if (cmd.type === "schedule.list") return { tasks: [] };
      if (cmd.type === "session.history") {
        if (cmd.before === 10) {
          return { chunks: [{ kind: "user", chunk: "更早问题" }], olderBefore: null, outputSeq: 4 };
        }
        return { chunks: [{ kind: "text", chunk: "历史回答" }], olderBefore: 10, outputSeq: 4 };
      }
      if (cmd.type === "session.output.since") return { count: 0 };
      return { ok: true };
    });
    useAppStore.getState().setSessions([session]);
    attachPairedRecord(record);
    useAppStore.getState().setRoute({ name: "session", id: "s1" });
    callback().onState("ready");
    await vi.waitFor(() => expect(useAppStore.getState().outputSync.s1?.status).toBe("loaded"));

    expect(outputCalls()).toEqual([{ type: "session.output.since", sessionId: "s1", afterSeq: 4 }]);
    expect(mocks.command.mock.calls.filter(([cmd]) => cmd.type === "session.history")).toHaveLength(1);
    callback().onState("reconnecting");
    callback().onState("ready");
    await vi.waitFor(() => expect(outputCalls()).toHaveLength(2));
    expect(outputCalls()[1]).toEqual({ type: "session.output.since", sessionId: "s1", afterSeq: 4 });
    expect(mocks.command.mock.calls.filter(([cmd]) => cmd.type === "session.history")).toHaveLength(1);

    await loadOlderSessionOutput("s1");
    expect(useAppStore.getState().outputs.s1?.map((c) => [c.kind, c.chunk])).toEqual([
      ["user", "更早问题"],
      ["text", "历史回答"],
    ]);
    expect(useAppStore.getState().historyCursors.s1).toBeNull();
  });

  it("失败保留错误且不随路由重进自动重发，显式重试才发起第二请求", async () => {
    mocks.command.mockImplementation(async (cmd) => {
      if (cmd.type === "session.history") return { chunks: [], olderBefore: null, outputSeq: -1 };
      if (cmd.type === "session.output.since") {
        if (outputCalls().length === 1) throw new Error("backfill failed");
        return { count: 0 };
      }
      if (cmd.type === "session.list") return { sessions: [session] };
      if (cmd.type === "schedule.list") return { tasks: [] };
      return { ok: true };
    });
    useAppStore.getState().setSessions([session]);
    attachPairedRecord(record);
    useAppStore.getState().setRoute({ name: "session", id: "s1" });
    callback().onState("ready");
    await vi.waitFor(() => expect(useAppStore.getState().outputSync.s1?.status).toBe("error"));
    expect(useAppStore.getState().outputSync.s1).toMatchObject({ error: new Error("backfill failed") });

    await ensureSessionOutput("s1");
    expect(outputCalls()).toHaveLength(1);
    await retrySessionOutput("s1");
    expect(outputCalls()).toHaveLength(2);
    expect(useAppStore.getState().outputSync.s1?.status).toBe("loaded");
  });

  it("同一 sessionId 的在途请求跨路由切换复用，不重复发送", async () => {
    const pending = deferred<{ count: number }>();
    mocks.command.mockImplementation(async (cmd) => {
      if (cmd.type === "session.output.since") return pending.promise;
      if (cmd.type === "session.history") return { chunks: [], olderBefore: null, outputSeq: -1 };
      if (cmd.type === "session.list") return { sessions: [session] };
      if (cmd.type === "schedule.list") return { tasks: [] };
      return { ok: true };
    });
    useAppStore.getState().setSessions([session]);
    attachPairedRecord(record);
    useAppStore.getState().setRoute({ name: "session", id: "s1" });
    callback().onState("ready");
    const first = ensureSessionOutput("s1");
    useAppStore.getState().setRoute({ name: "sessions" });
    useAppStore.getState().setRoute({ name: "session", id: "s1" });
    const second = ensureSessionOutput("s1");
    expect(second).toBe(first);
    await vi.waitFor(() => expect(outputCalls()).toHaveLength(1));
    expect(outputCalls()).toHaveLength(1);
    pending.resolve({ count: 0 });
    await Promise.all([first, second]);
  });
});

describe("权威快照与回复可靠性", () => {
  it("快照替换状态/权限/提问，并退出被远端删除的详情路由", () => {
    const s = useAppStore.getState();
    s.setSessions([session, { ...session, id: "gone", title: "被删除" }]);
    s.patchSession("s1", { status: "running" });
    s.patchSession("gone", { status: "waiting_permission" });
    s.pushPermission({ requestId: "p-old", sessionId: "gone", toolName: "bash", args: {}, risk: "write" });
    s.pushQuestion({ requestId: "q-old", sessionId: "gone", questions: [] });
    attachPairedRecord(record);
    s.setRoute({ name: "session", id: "gone" });

    callback().onEvent({
      type: "session.snapshot",
      sessions: [{ ...session, status: "idle" }],
      pendingPermissions: [{ requestId: "p-new", sessionId: "s1", toolName: "read", args: {}, risk: "readonly" }],
      pendingQuestions: [question],
    });
    const next = useAppStore.getState();
    expect(next.sessions.s1?.status).toBe("idle");
    expect(next.sessions.gone).toBeUndefined();
    expect(next.permissions.map((request) => request.requestId)).toEqual(["p-new"]);
    expect(next.questions.map((request) => request.requestId)).toEqual(["q-new"]);
    expect(next.route).toEqual({ name: "sessions" });
  });

  it("权限/提问等待响应，失败保留卡片和答案，手动重试成功后才撤卡", async () => {
    const permissionPending = deferred<{ ok: boolean }>();
    const questionPending = deferred<{ ok: boolean }>();
    mocks.command.mockImplementation((cmd) => {
      if (cmd.type === "permission.reply") return permissionPending.promise;
      if (cmd.type === "question.reply") return questionPending.promise;
      return Promise.resolve({ ok: true });
    });
    const s = useAppStore.getState();
    s.setSessions([session]);
    s.pushPermission({ requestId: "p1", sessionId: "s1", toolName: "bash", args: {}, risk: "write" });
    s.pushQuestion(question);
    s.setQuestionDraft(question.requestId, { answers: {}, freeText: { "0": "保留答案" } });
    attachPairedRecord(record);

    const permissionReply = replyPermission("p1", true);
    const questionReply = replyQuestion(question.requestId, { "0": { kind: "text", text: "保留答案" } });
    expect(useAppStore.getState().permissions).toHaveLength(1);
    expect(useAppStore.getState().questions).toHaveLength(1);
    permissionPending.reject(new Error("permission timeout"));
    questionPending.reject(new Error("question timeout"));
    await expect(permissionReply).rejects.toThrow("permission timeout");
    await expect(questionReply).rejects.toThrow("question timeout");
    expect(useAppStore.getState().permissions).toHaveLength(1);
    expect(useAppStore.getState().questions).toHaveLength(1);
    expect(useAppStore.getState().questionDrafts[question.requestId]?.freeText["0"]).toBe("保留答案");
    expect(mocks.command.mock.calls.filter(([cmd]) => cmd.type === "permission.reply")).toHaveLength(1);
    expect(mocks.command.mock.calls.filter(([cmd]) => cmd.type === "question.reply")).toHaveLength(1);

    mocks.command.mockImplementation(async () => ({ ok: true }));
    await replyPermission("p1", true);
    await replyQuestion(question.requestId, { "0": { kind: "text", text: "保留答案" } });
    expect(useAppStore.getState().permissions).toHaveLength(0);
    expect(useAppStore.getState().questions).toHaveLength(0);
    expect(useAppStore.getState().questionDrafts[question.requestId]).toBeUndefined();
  });

  it("旧客户端 stop 后的迟到 ready/快照不会覆盖新客户端状态", () => {
    attachPairedRecord(record);
    const old = callback();
    old.onState("ready");
    attachPairedRecord({ ...record, deviceId: "new-device" });
    const current = callback();
    expect(useAppStore.getState().connState).toBe("connecting");

    old.onState("ready");
    old.onEvent({
      type: "session.snapshot",
      sessions: [{ ...session, id: "stale", status: "running" }],
      pendingPermissions: [],
      pendingQuestions: [],
    });
    expect(useAppStore.getState().connState).toBe("connecting");
    expect(useAppStore.getState().sessions.stale).toBeUndefined();
    current.onEvent({
      type: "session.snapshot",
      sessions: [{ ...session, status: "idle" }],
      pendingPermissions: [],
      pendingQuestions: [],
    });
    expect(useAppStore.getState().sessions.s1?.status).toBe("idle");
  });
});

describe("模型目录与已有会话切换", () => {
  it("models.list 写入 store，setSessionModel 更新当前会话", async () => {
    attachPairedRecord(record);
    useAppStore.getState().setSessions([session]);
    const model = {
      provider: "p",
      modelId: "new",
      displayName: "New Model",
      contextWindow: 1000,
      maxTokens: 100,
      thinkingLevels: [],
      available: true,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      priceKnown: false,
    };
    mocks.command.mockImplementation(async (cmd) => {
      if (cmd.type === "models.list") return { models: [model], defaultModel: model };
      if (cmd.type === "session.setModel") {
        return { model: cmd.model, thinkingLevel: "low", supportedThinkingLevels: ["low"] };
      }
      if (cmd.type === "session.setThinkingLevel") {
        return {
          model: { provider: "p", modelId: "new" },
          thinkingLevel: cmd.level,
          supportedThinkingLevels: ["low", "high"],
        };
      }
      if (cmd.type === "session.list") return { sessions: [session] };
      if (cmd.type === "schedule.list") return { tasks: [] };
      return { ok: true };
    });
    await refreshModels();
    expect(useAppStore.getState().models).toEqual([model]);
    expect(useAppStore.getState().defaultModel).toEqual(model);

    await setSessionModel("s1", { provider: "p", modelId: "new" });
    expect(useAppStore.getState().sessions.s1).toMatchObject({
      model: { provider: "p", modelId: "new" },
      thinkingLevel: "low",
    });
    callback().onEvent({
      type: "session.model",
      sessionId: "s1",
      model: { provider: "p", modelId: "other" },
      thinkingLevel: "medium",
    });
    expect(useAppStore.getState().sessions.s1?.model).toEqual({ provider: "p", modelId: "other" });

    await setSessionThinkingLevel("s1", "high");
    expect(mocks.command).toHaveBeenCalledWith({ type: "session.setThinkingLevel", sessionId: "s1", level: "high" });
    expect(useAppStore.getState().sessions.s1).toMatchObject({
      model: { provider: "p", modelId: "new" },
      thinkingLevel: "high",
      supportedThinkingLevels: ["low", "high"],
    });
  });
});

describe("空会话创建", () => {
  it("缺省 prompt 不进入协议载荷；手机端新建固定总不询问，创建成功后直接进入会话", async () => {
    attachPairedRecord(record);
    mocks.command.mockImplementation(async (cmd) => {
      if (cmd.type === "session.create") return { sessionId: "empty-project" };
      if (cmd.type === "session.list") return { sessions: [] };
      if (cmd.type === "schedule.list") return { tasks: [] };
      return { ok: true };
    });
    await createSession({ mode: "project", cwd: "/code/demo" });
    const command = mocks.command.mock.calls.map(([cmd]) => cmd).find((cmd) => cmd.type === "session.create");
    expect(command).toEqual({
      type: "session.create",
      mode: "project",
      cwd: "/code/demo",
      permissionMode: "never",
    });
    expect(command).not.toHaveProperty("prompt");
    expect(useAppStore.getState().route).toEqual({ name: "session", id: "empty-project" });
  });
});

describe("权限模式与总允许", () => {
  it("setSessionPermissionMode 发送命令并按宿主响应更新会话档位", async () => {
    attachPairedRecord(record);
    useAppStore.getState().setSessions([session]);
    mocks.command.mockImplementation(async (cmd) => {
      if (cmd.type === "session.setPermissionMode") {
        return { sessionId: cmd.sessionId, permissionMode: cmd.mode };
      }
      return { ok: true };
    });
    await setSessionPermissionMode("s1", "auto");
    expect(mocks.command).toHaveBeenCalledWith({ type: "session.setPermissionMode", sessionId: "s1", mode: "auto" });
    expect(useAppStore.getState().sessions.s1?.permissionMode).toBe("auto");
  });

  it("session.permissionmode 事件同步桌面/其他设备的切换；快照携带档位", () => {
    attachPairedRecord(record);
    callback().onEvent({
      type: "session.snapshot",
      sessions: [{ ...session, status: "idle", permissionMode: "never" }],
      pendingPermissions: [],
      pendingQuestions: [],
    });
    expect(useAppStore.getState().sessions.s1?.permissionMode).toBe("never");
    callback().onEvent({ type: "session.permissionmode", sessionId: "s1", mode: "ask" });
    expect(useAppStore.getState().sessions.s1?.permissionMode).toBe("ask");
  });

  it("replyPermission 显式 scope；普通批准不带 scope（缺省 once）", async () => {
    attachPairedRecord(record);
    useAppStore.getState().setSessions([session]);
    useAppStore
      .getState()
      .pushPermission({ requestId: "p1", sessionId: "s1", toolName: "bash", args: {}, risk: "write" });
    mocks.command.mockResolvedValue({ ok: true });
    await replyPermission("p1", true, "project");
    expect(mocks.command).toHaveBeenCalledWith({
      type: "permission.reply",
      requestId: "p1",
      approved: true,
      scope: "project",
    });
    expect(useAppStore.getState().permissions).toHaveLength(0);

    useAppStore
      .getState()
      .pushPermission({ requestId: "p2", sessionId: "s1", toolName: "bash", args: {}, risk: "write" });
    await replyPermission("p2", true);
    expect(mocks.command).toHaveBeenCalledWith({ type: "permission.reply", requestId: "p2", approved: true });
  });
});

describe("计划模式与计划文件", () => {
  it("setSessionPlanMode 发送命令并按宿主响应更新计划状态", async () => {
    attachPairedRecord(record);
    useAppStore.getState().setSessions([session]);
    mocks.command.mockImplementation(async (cmd) => {
      if (cmd.type === "session.setPlanMode") {
        return { sessionId: cmd.sessionId, planMode: cmd.enabled };
      }
      return { ok: true };
    });
    await setSessionPlanMode("s1", true);
    expect(mocks.command).toHaveBeenCalledWith({ type: "session.setPlanMode", sessionId: "s1", enabled: true });
    expect(useAppStore.getState().sessions.s1?.planMode).toBe(true);
  });

  it("快照携带 planMode/planFile；planmode/plan 事件同步计划状态与查看入口", () => {
    attachPairedRecord(record);
    callback().onEvent({
      type: "session.snapshot",
      sessions: [{ ...session, status: "idle", planMode: true, planFile: "/home/u/.spcode/plans/s1.md" }],
      pendingPermissions: [],
      pendingQuestions: [],
    });
    expect(useAppStore.getState().sessions.s1?.planMode).toBe(true);
    expect(useAppStore.getState().sessions.s1?.planFile).toBe("/home/u/.spcode/plans/s1.md");
    callback().onEvent({ type: "session.planmode", sessionId: "s1", enabled: false });
    expect(useAppStore.getState().sessions.s1?.planMode).toBe(false);
    callback().onEvent({ type: "session.plan", sessionId: "s1", path: "/home/u/.spcode/plans/s2.md" });
    expect(useAppStore.getState().sessions.s1?.planFile).toBe("/home/u/.spcode/plans/s2.md");
  });

  it("getSessionPlan 按需拉取计划文件内容", async () => {
    attachPairedRecord(record);
    mocks.command.mockImplementation(async (cmd) => {
      if (cmd.type === "session.plan") return { path: "/home/u/.spcode/plans/s1.md", text: "# 计划" };
      return { ok: true };
    });
    await expect(getSessionPlan("s1")).resolves.toEqual({ path: "/home/u/.spcode/plans/s1.md", text: "# 计划" });
    expect(mocks.command).toHaveBeenCalledWith({ type: "session.plan", sessionId: "s1" });
  });
});

describe("relay 配置更新", () => {
  it("冷启动自动迁移旧官方 relay，并保留局域网地址与设备身份", async () => {
    const legacy = { ...record, version: 1 as const, hosts: ["http://localhost", "relay+wss://relay.spcode.dev"] };
    mocks.loadPairing.mockResolvedValueOnce(legacy);
    await boot();

    const migrated = { ...legacy, hosts: ["http://localhost", "relay+wss://spcod-relay.hlt.cab"] };
    expect(mocks.savePairing).toHaveBeenCalledWith(migrated);
    expect(useAppStore.getState().pairing).toEqual(migrated);
  });

  it("带访问密钥的旧域名记录按自托管配置保留", async () => {
    const custom = {
      ...record,
      version: 1 as const,
      hosts: ["relay+wss://relay.spcode.dev"],
      relayAccessKey: "secret",
    };
    mocks.loadPairing.mockResolvedValueOnce(custom);
    await boot();

    expect(mocks.savePairing).not.toHaveBeenCalled();
    expect(useAppStore.getState().pairing).toEqual(custom);
  });

  it("官方/自托管/局域网切换保留设备身份、路由与输出缓存", async () => {
    attachPairedRecord({ ...record, relayAccessKey: "old" });
    useAppStore.getState().setRoute({ name: "session", id: "s1" });
    useAppStore.getState().appendOutput("s1", "正文", "text", 0);
    await updateRelayConfiguration("official", "", "");
    expect(useAppStore.getState().pairing?.hosts).toContain("relay+wss://spcod-relay.hlt.cab");
    expect(useAppStore.getState().pairing?.relayAccessKey).toBeUndefined();

    await updateRelayConfiguration("custom", "wss://relay.example.com/", "new-secret");
    expect(useAppStore.getState().pairing?.hosts).toContain("relay+wss://relay.example.com");
    expect(useAppStore.getState().pairing?.relayAccessKey).toBe("new-secret");
    expect(useAppStore.getState().route).toEqual({ name: "session", id: "s1" });
    expect(useAppStore.getState().outputs.s1?.[0]?.chunk).toBe("正文");

    await updateRelayConfiguration("disabled", "", "");
    expect(useAppStore.getState().pairing?.hosts.some((host) => host.startsWith("relay+"))).toBe(false);
    expect(useAppStore.getState().pairing?.relayAccessKey).toBeUndefined();
    expect(mocks.savePairing).toHaveBeenCalledTimes(3);
  });
});
