/**
 * RemoteCommand 分发单测：用 mock bridge/scheduler/registry 验证调用契约，
 * 重点是 session.create 链路顺序（upsert → create → backfill → 标题兜底 → prompt）。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AppSettings,
  DEFAULT_SETTINGS,
  type HostCommand,
  type HostEvent,
  type PermissionRequest,
  type ScheduleTask,
  type ScheduleTaskInput,
} from "@spcode/shared";
import { afterEach, describe, expect, it } from "vitest";
import { handleRemoteCommand, type RemoteHandlerDeps } from "../src/main/remote/handlers.js";
import type { RegistryLike } from "../src/main/session-helpers.js";
import type { SessionRegistryEntry } from "../src/main/session-registry.js";

function makeRegistry(): RegistryLike & { entries: Map<string, SessionRegistryEntry> } {
  const entries = new Map<string, SessionRegistryEntry>();
  return {
    entries,
    list: () => [...entries.values()],
    get: (id) => entries.get(id),
    upsert: (entry) => void entries.set(entry.id, entry),
    patch: (id, patch) => {
      const cur = entries.get(id);
      if (cur) entries.set(id, { ...cur, ...patch, id, updatedAt: Date.now() });
    },
    remove: (id) => void entries.delete(id),
  };
}

function makeDeps() {
  const bridgeCalls: HostCommand[] = [];
  const permissionReplies: { requestId: string; approved: boolean; by?: "local" | "remote" }[] = [];
  const questionReplies: { requestId: string; answers: Record<string, string> }[] = [];
  const localEvents: HostEvent[] = [];
  const schedulerCalls: string[] = [];
  const pendingPermissions = new Map<string, PermissionRequest>();
  const settingsWrites: Partial<AppSettings>[] = [];
  let settingsState: AppSettings = {
    ...DEFAULT_SETTINGS,
    defaultModel: { provider: "openai", modelId: "gpt-x" },
    defaultThinkingLevel: "medium",
  };
  const registry = makeRegistry();
  const task: ScheduleTask = {
    id: "t1",
    name: "晨报",
    prompt: "早报",
    target: { kind: "chat" },
    frequency: "daily",
    hour: 9,
    minute: 0,
    enabled: true,
    createdAt: 0,
  };
  const deps: RemoteHandlerDeps = {
    bridge: {
      async call(cmd: HostCommand & { id: string }) {
        bridgeCalls.push(cmd);
        if (cmd.type === "session.create") {
          return {
            sessionId: cmd.payload.sessionId,
            sessionFile: `/tmp/${cmd.payload.sessionId}.jsonl`,
            model: { provider: "anthropic", modelId: "claude" },
            thinkingLevel: "high",
          };
        }
        if (cmd.type === "models.list") {
          const model = (provider: string, modelId: string) => ({
            provider,
            modelId,
            displayName: modelId,
            contextWindow: 1000,
            maxTokens: 100,
            thinkingLevels: [],
            available: true,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            priceKnown: false,
          });
          return [model("p", "on"), model("p", "off"), model("blocked", "on")];
        }
        if (cmd.type === "session.setModel") {
          return {
            model: cmd.payload.model,
            thinkingLevel: "low",
            supportedThinkingLevels: ["low", "medium"],
          };
        }
        if (cmd.type === "session.setThinkingLevel") {
          return {
            model: { provider: "p", modelId: "on" },
            thinkingLevel: cmd.payload.level,
            supportedThinkingLevels: ["low", "medium", "high"],
          };
        }
        if (cmd.type === "session.setPermissionMode") {
          return { sessionId: cmd.payload.sessionId, permissionMode: cmd.payload.mode };
        }
        if (cmd.type === "session.setPlanMode") {
          return { sessionId: cmd.payload.sessionId, planMode: cmd.payload.enabled };
        }
        return { ok: true };
      },
      replyPermission: (requestId, approved, by, scope) => permissionReplies.push({ requestId, approved, by, scope }),
      replyQuestion: (requestId, answers) => questionReplies.push({ requestId, answers }),
      getPendingPermission: (requestId) => pendingPermissions.get(requestId) ?? null,
      emitLocal: (event: HostEvent) => void localEvents.push(event),
    },
    scheduler: {
      list: () => {
        schedulerCalls.push("list");
        return [task];
      },
      create: (input: ScheduleTaskInput) => {
        schedulerCalls.push("create");
        return { ...input, id: "t2", createdAt: 1 };
      },
      update: (id: string, patch: Partial<ScheduleTaskInput>) => {
        schedulerCalls.push(`update:${id}`);
        return id === "t1" ? { ...task, ...patch } : null;
      },
      remove: (id: string) => schedulerCalls.push(`remove:${id}`),
      runNow: async (id: string) => {
        schedulerCalls.push(`runNow:${id}`);
        return "sess-run";
      },
    },
    registry,
    settings: {
      get: () => settingsState,
      set: (patch) => {
        settingsWrites.push(patch);
        settingsState = { ...settingsState, ...patch };
        return settingsState;
      },
    },
  };
  return {
    deps,
    bridgeCalls,
    permissionReplies,
    questionReplies,
    schedulerCalls,
    registry,
    task,
    localEvents,
    pendingPermissions,
    settingsWrites,
  };
}

describe("session.create 链路", () => {
  it("顺序：registry.upsert → session.create → backfill → 标题兜底 → session.prompt", async () => {
    const { deps, bridgeCalls, registry } = makeDeps();
    const result = (await handleRemoteCommand(
      { type: "session.create", mode: "chat", prompt: "帮我写一个脚本" },
      deps,
    )) as { sessionId: string };
    expect(result.sessionId).toBeTruthy();

    // bridge 调用顺序：先 create 后 prompt，sessionId 一致
    expect(bridgeCalls.map((c) => c.type)).toEqual(["session.create", "session.prompt"]);
    const [createCmd, promptCmd] = bridgeCalls as [
      Extract<HostCommand, { type: "session.create" }>,
      Extract<HostCommand, { type: "session.prompt" }>,
    ];
    expect(createCmd.payload.sessionId).toBe(result.sessionId);
    expect(promptCmd.payload).toEqual({ sessionId: result.sessionId, text: "帮我写一个脚本" });
    // model 取设置默认值（命令未指定时）
    expect(createCmd.payload.model).toEqual({ provider: "openai", modelId: "gpt-x" });

    // backfill：sessionFile / model / thinkingLevel 用宿主返回覆盖
    const entry = registry.entries.get(result.sessionId)!;
    expect(entry.sessionFile).toBe(`/tmp/${result.sessionId}.jsonl`);
    expect(entry.model).toEqual({ provider: "anthropic", modelId: "claude" });
    expect(entry.thinkingLevel).toBe("high");
    // 标题兜底：出厂默认 → 首条 prompt 推导
    expect(entry.title).toBe("帮我写一个脚本");
  });

  it("停用的默认模型不会进入远程新会话", async () => {
    const { deps, bridgeCalls } = makeDeps();
    deps.settings.get = () => ({
      ...DEFAULT_SETTINGS,
      defaultModel: { provider: "p", modelId: "off" },
      disabledModels: ["p/off"],
    });
    await handleRemoteCommand({ type: "session.create", mode: "chat" }, deps);
    const createCmd = bridgeCalls.find((call) => call.type === "session.create") as Extract<
      HostCommand,
      { type: "session.create" }
    >;
    expect(createCmd.payload.model).toBeUndefined();
  });

  it("project 模式：cwd 传递，标题兜底为目录名", async () => {
    const { deps, bridgeCalls, registry } = makeDeps();
    const result = (await handleRemoteCommand(
      { type: "session.create", mode: "project", cwd: "/code/my-app", prompt: "看下这个仓库" },
      deps,
    )) as { sessionId: string };
    const createCmd = bridgeCalls[0] as Extract<HostCommand, { type: "session.create" }>;
    expect(createCmd.payload).toMatchObject({ mode: "project", cwd: "/code/my-app" });
    expect(registry.entries.get(result.sessionId)?.title).toBe("看下这个仓库");
  });

  it("无 prompt 只创建空会话，不向引擎发送空消息", async () => {
    const { deps, bridgeCalls, registry, localEvents } = makeDeps();
    const result = (await handleRemoteCommand(
      { type: "session.create", mode: "project", cwd: "/code/my-app" },
      deps,
    )) as { sessionId: string };
    expect(bridgeCalls.map((command) => command.type)).toEqual(["session.create"]);
    expect(registry.entries.get(result.sessionId)?.title).toBe("my-app");
    expect(localEvents).toEqual([{ type: "sessions.changed" }]);
  });

  it("空白 prompt 与缺省一样不触发 session.prompt", async () => {
    const { deps, bridgeCalls } = makeDeps();
    await handleRemoteCommand({ type: "session.create", mode: "chat", prompt: "  \n " }, deps);
    expect(bridgeCalls.map((command) => command.type)).toEqual(["session.create"]);
  });
});

describe("session.history / prompt / abort / subscribe", () => {
  it("history：从注册表补齐恢复信息并调用宿主只读历史命令", async () => {
    const { deps, bridgeCalls } = makeDeps();
    deps.registry.entries.set("s-history", {
      id: "s-history",
      mode: "project",
      cwd: "/code/demo",
      title: "历史会话",
      model: null,
      thinkingLevel: "medium",
      sessionFile: "/tmp/history.jsonl",
      planMode: true,
      permissionMode: "auto",
      createdAt: 0,
      updatedAt: 0,
    });
    await handleRemoteCommand({ type: "session.history", sessionId: "s-history" }, deps);
    expect(bridgeCalls[0]).toMatchObject({
      type: "session.history",
      payload: {
        sessionId: "s-history",
        sessionFile: "/tmp/history.jsonl",
        cwd: "/code/demo",
        planMode: true,
        permissionMode: "auto",
      },
    });
  });

  it("prompt：直调 bridge.call；出厂默认标题时用首条消息兜底", async () => {
    const { deps, bridgeCalls, registry } = makeDeps();
    registry.entries.set("s1", {
      id: "s1",
      mode: "chat",
      cwd: "",
      title: "新聊天",
      model: null,
      thinkingLevel: "medium",
      sessionFile: null,
      createdAt: 0,
      updatedAt: 0,
    });
    const r = await handleRemoteCommand({ type: "session.prompt", sessionId: "s1", text: "查一下天气" }, deps);
    expect(r).toEqual({ ok: true });
    expect(bridgeCalls[0]).toMatchObject({ type: "session.prompt", payload: { sessionId: "s1", text: "查一下天气" } });
    expect(registry.entries.get("s1")?.title).toBe("查一下天气");
  });

  it("abort：直调 bridge.call", async () => {
    const { deps, bridgeCalls } = makeDeps();
    await handleRemoteCommand({ type: "session.abort", sessionId: "s1" }, deps);
    expect(bridgeCalls[0]).toMatchObject({ type: "session.abort", payload: { sessionId: "s1" } });
  });

  it("subscribe：M1 全量广播，返回 ok", async () => {
    const { deps } = makeDeps();
    expect(await handleRemoteCommand({ type: "session.subscribe", sessionId: "s1" }, deps)).toEqual({ ok: true });
  });

  it("session.list：返回注册表内容", async () => {
    const d = makeDeps();
    const r = (await handleRemoteCommand({ type: "session.list" }, d.deps)) as { sessions: unknown[] };
    expect(r.sessions).toEqual([]);
  });

  it("models.list：只返回 PC 已配置且未停用的模型，并带默认模型", async () => {
    const d = makeDeps();
    d.deps.settings.get = () => ({
      ...DEFAULT_SETTINGS,
      defaultModel: { provider: "p", modelId: "on" },
      disabledProviders: ["blocked"],
      disabledModels: ["p/off"],
    });
    const result = (await handleRemoteCommand({ type: "models.list" }, d.deps)) as {
      models: { provider: string; modelId: string }[];
      defaultModel: unknown;
    };
    expect(result.models.map((model) => `${model.provider}/${model.modelId}`)).toEqual(["p/on"]);
    expect(result.defaultModel).toEqual({ provider: "p", modelId: "on" });
  });

  it("停用的默认模型在远程目录响应中归一为 null", async () => {
    const d = makeDeps();
    d.deps.settings.get = () => ({
      ...DEFAULT_SETTINGS,
      defaultModel: { provider: "p", modelId: "off" },
      disabledModels: ["p/off"],
    });
    const result = (await handleRemoteCommand({ type: "models.list" }, d.deps)) as { defaultModel: unknown };
    expect(result.defaultModel).toBeNull();
  });
});

describe("permission / question 回复", () => {
  it('permission.reply → bridge.replyPermission（by="remote"，双端撤卡来源标记）', async () => {
    const { deps, permissionReplies } = makeDeps();
    await handleRemoteCommand({ type: "permission.reply", requestId: "r1", approved: true }, deps);
    expect(permissionReplies).toEqual([{ requestId: "r1", approved: true, by: "remote", scope: "once" }]);
  });

  it("question.reply → bridge.replyQuestion", async () => {
    const { deps, questionReplies } = makeDeps();
    await handleRemoteCommand({ type: "question.reply", requestId: "q1", answers: { a: "b" } }, deps);
    expect(questionReplies).toEqual([{ requestId: "q1", answers: { a: "b" } }]);
  });
});

describe("permission.reply 总允许（项目规则沉淀）", () => {
  it("scope=project：按真实待决请求沉淀前缀规则后再批准", async () => {
    const { deps, pendingPermissions, settingsWrites, permissionReplies } = makeDeps();
    pendingPermissions.set("r1", {
      requestId: "r1",
      sessionId: "s1",
      toolName: "bash",
      args: { command: "pnpm test --run" },
      risk: "write",
      cwd: "/code/demo",
    });
    await handleRemoteCommand({ type: "permission.reply", requestId: "r1", approved: true, scope: "project" }, deps);
    expect(settingsWrites).toEqual([
      { projectPermissionRules: { "/code/demo": [{ command: "pnpm test", match: "prefix" }] } },
    ]);
    expect(permissionReplies).toEqual([{ requestId: "r1", approved: true, by: "remote", scope: "project" }]);
  });

  it("旧客户端 rememberProject 不再沉淀持久规则，仅单次批准", async () => {
    const { deps, pendingPermissions, settingsWrites, permissionReplies } = makeDeps();
    pendingPermissions.set("r1", {
      requestId: "r1",
      sessionId: "s1",
      toolName: "bash",
      args: { command: "pnpm test --run" },
      risk: "write",
      cwd: "/code/demo",
    });
    await handleRemoteCommand(
      { type: "permission.reply", requestId: "r1", approved: true, rememberProject: true },
      deps,
    );
    expect(settingsWrites).toEqual([]);
    expect(permissionReplies).toEqual([{ requestId: "r1", approved: true, by: "remote", scope: "once" }]);
  });

  it("danger/bypass/无待决请求：即使请求 project 也不沉淀规则", async () => {
    const { deps, pendingPermissions, settingsWrites } = makeDeps();
    pendingPermissions.set("r2", {
      requestId: "r2",
      sessionId: "s1",
      toolName: "bash",
      args: { command: "rm -rf build" },
      risk: "danger",
      cwd: "/code/demo",
    });
    await handleRemoteCommand({ type: "permission.reply", requestId: "r2", approved: true, scope: "project" }, deps);
    // 危险操作不推导任何持久规则
    expect(settingsWrites).toEqual([]);

    settingsWrites.length = 0;
    pendingPermissions.set("r3", {
      requestId: "r3",
      sessionId: "s1",
      toolName: "bash",
      args: { command: "ls" },
      risk: "write",
      cwd: "/code/demo",
      bypass: true,
    });
    await handleRemoteCommand({ type: "permission.reply", requestId: "r3", approved: true, scope: "project" }, deps);
    await handleRemoteCommand({ type: "permission.reply", requestId: "ghost", approved: true, scope: "project" }, deps);
    expect(settingsWrites).toEqual([]);
  });

  it("拒绝时即使带 rememberProject 也不沉淀规则", async () => {
    const { deps, pendingPermissions, settingsWrites, permissionReplies } = makeDeps();
    pendingPermissions.set("r4", {
      requestId: "r4",
      sessionId: "s1",
      toolName: "bash",
      args: { command: "pnpm test" },
      risk: "write",
      cwd: "/code/demo",
    });
    await handleRemoteCommand({ type: "permission.reply", requestId: "r4", approved: false, scope: "project" }, deps);
    expect(settingsWrites).toEqual([]);
    expect(permissionReplies).toEqual([{ requestId: "r4", approved: false, by: "remote", scope: "project" }]);
  });
});

describe("schedule.* 分发", () => {
  it("list / create / update / remove / runNow", async () => {
    const { deps, schedulerCalls, task } = makeDeps();
    const input: ScheduleTaskInput = {
      name: "新任务",
      prompt: "p",
      target: { kind: "chat" },
      frequency: "daily",
      hour: 8,
      minute: 30,
      enabled: true,
    };
    const created = (await handleRemoteCommand({ type: "schedule.create", input }, deps)) as { task: ScheduleTask };
    expect(created.task.id).toBe("t2");
    const listed = (await handleRemoteCommand({ type: "schedule.list" }, deps)) as { tasks: ScheduleTask[] };
    expect(listed.tasks).toEqual([task]);
    const updated = (await handleRemoteCommand(
      { type: "schedule.update", id: "t1", patch: { enabled: false } },
      deps,
    )) as {
      task: ScheduleTask;
    };
    expect(updated.task.enabled).toBe(false);
    await handleRemoteCommand({ type: "schedule.remove", id: "t1" }, deps);
    const run = (await handleRemoteCommand({ type: "schedule.runNow", id: "t1" }, deps)) as { sessionId: string };
    expect(run.sessionId).toBe("sess-run");
    expect(schedulerCalls).toEqual(["create", "list", "update:t1", "remove:t1", "runNow:t1"]);
  });

  it("schedule.update 不存在 → 抛错（由 RemoteServer 转为 ok:false 响应）", async () => {
    const { deps } = makeDeps();
    await expect(handleRemoteCommand({ type: "schedule.update", id: "nope", patch: {} }, deps)).rejects.toThrow(
      "任务不存在",
    );
  });
});

// ---------------------------------------------------------------------------
// session.rename / session.remove：与 IPC 链路共用 session-helpers 的契约
// ---------------------------------------------------------------------------

function seedEntry(registry: ReturnType<typeof makeRegistry>, id: string, title = "旧标题") {
  registry.entries.set(id, {
    id,
    mode: "chat",
    cwd: "",
    title,
    model: null,
    thinkingLevel: "medium",
    sessionFile: null,
    createdAt: 0,
    updatedAt: 0,
  });
}

describe("session.setModel", () => {
  it("切换已有会话模型，回写注册表并广播双端同步事件", async () => {
    const { deps, registry, bridgeCalls, localEvents } = makeDeps();
    seedEntry(registry, "s1");
    await handleRemoteCommand(
      { type: "session.setModel", sessionId: "s1", model: { provider: "p", modelId: "new" } },
      deps,
    );
    expect(bridgeCalls[0]).toMatchObject({
      type: "session.setModel",
      payload: { sessionId: "s1", model: { provider: "p", modelId: "new" } },
    });
    expect(registry.entries.get("s1")).toMatchObject({
      model: { provider: "p", modelId: "new" },
      thinkingLevel: "low",
    });
    expect(localEvents).toEqual([
      {
        type: "session.model",
        sessionId: "s1",
        model: { provider: "p", modelId: "new" },
        thinkingLevel: "low",
        supportedThinkingLevels: ["low", "medium"],
      },
    ]);
  });

  it("会话不存在时拒绝切换", async () => {
    const { deps } = makeDeps();
    await expect(
      handleRemoteCommand(
        { type: "session.setModel", sessionId: "missing", model: { provider: "p", modelId: "new" } },
        deps,
      ),
    ).rejects.toThrow("会话不存在");
  });
});

describe("session.setThinkingLevel", () => {
  it("切换思考强度，回写注册表并广播权威模型状态", async () => {
    const { deps, registry, bridgeCalls, localEvents } = makeDeps();
    seedEntry(registry, "s1");
    const info = await handleRemoteCommand({ type: "session.setThinkingLevel", sessionId: "s1", level: "high" }, deps);
    expect(info).toMatchObject({ thinkingLevel: "high" });
    expect(bridgeCalls[0]).toMatchObject({
      type: "session.setThinkingLevel",
      payload: { sessionId: "s1", level: "high" },
    });
    expect(registry.entries.get("s1")).toMatchObject({
      model: { provider: "p", modelId: "on" },
      thinkingLevel: "high",
    });
    expect(localEvents).toEqual([
      {
        type: "session.model",
        sessionId: "s1",
        model: { provider: "p", modelId: "on" },
        thinkingLevel: "high",
        supportedThinkingLevels: ["low", "medium", "high"],
      },
    ]);
  });
});

describe("session.create 权限模式", () => {
  it("手机端显式 never：宿主载荷与注册表都记录档位", async () => {
    const { deps, bridgeCalls, registry } = makeDeps();
    const result = (await handleRemoteCommand(
      { type: "session.create", mode: "chat", permissionMode: "never" },
      deps,
    )) as { sessionId: string };
    const createCmd = bridgeCalls[0] as Extract<HostCommand, { type: "session.create" }>;
    expect(createCmd.payload.permissionMode).toBe("never");
    expect(registry.entries.get(result.sessionId)?.permissionMode).toBe("never");
  });

  it("旧客户端缺省 / 非法值回落桌面设置默认档", async () => {
    const { deps, bridgeCalls } = makeDeps();
    deps.settings.get = () => ({ ...DEFAULT_SETTINGS, permissionMode: "auto" });
    await handleRemoteCommand({ type: "session.create", mode: "chat" }, deps);
    await handleRemoteCommand({ type: "session.create", mode: "chat", permissionMode: "bogus" as never }, deps);
    const creates = bridgeCalls.filter((call) => call.type === "session.create") as Extract<
      HostCommand,
      { type: "session.create" }
    >[];
    expect(creates.map((call) => call.payload.permissionMode)).toEqual(["auto", "auto"]);
  });
});

describe("session.setPermissionMode", () => {
  it("调宿主切换并回写注册表；广播由宿主 session.permissionmode 事件负责", async () => {
    const { deps, registry, bridgeCalls, localEvents } = makeDeps();
    seedEntry(registry, "s1");
    const info = await handleRemoteCommand({ type: "session.setPermissionMode", sessionId: "s1", mode: "never" }, deps);
    expect(info).toMatchObject({ permissionMode: "never" });
    expect(bridgeCalls[0]).toMatchObject({
      type: "session.setPermissionMode",
      payload: { sessionId: "s1", mode: "never" },
    });
    expect(registry.entries.get("s1")?.permissionMode).toBe("never");
    expect(localEvents).toEqual([]);
  });

  it("旧值 act 归一为 auto", async () => {
    const { deps, registry, bridgeCalls } = makeDeps();
    seedEntry(registry, "s1");
    await handleRemoteCommand({ type: "session.setPermissionMode", sessionId: "s1", mode: "act" as never }, deps);
    expect(bridgeCalls[0]).toMatchObject({ payload: { mode: "auto" } });
    expect(registry.entries.get("s1")?.permissionMode).toBe("auto");
  });

  it("会话不存在 / 非法档位拒绝切换", async () => {
    const { deps, registry } = makeDeps();
    await expect(
      handleRemoteCommand({ type: "session.setPermissionMode", sessionId: "missing", mode: "ask" }, deps),
    ).rejects.toThrow("会话不存在");
    seedEntry(registry, "s1");
    await expect(
      handleRemoteCommand({ type: "session.setPermissionMode", sessionId: "s1", mode: "bogus" as never }, deps),
    ).rejects.toThrow("无效的权限模式");
  });
});

describe("session.setPlanMode", () => {
  it("调宿主切换并回写注册表；广播由宿主 session.planmode 事件负责", async () => {
    const { deps, registry, bridgeCalls, localEvents } = makeDeps();
    seedEntry(registry, "s1");
    const info = await handleRemoteCommand({ type: "session.setPlanMode", sessionId: "s1", enabled: true }, deps);
    expect(info).toMatchObject({ planMode: true });
    expect(bridgeCalls[0]).toMatchObject({
      type: "session.setPlanMode",
      payload: { sessionId: "s1", enabled: true },
    });
    expect(registry.entries.get("s1")?.planMode).toBe(true);
    expect(localEvents).toEqual([]);
  });

  it("会话不存在拒绝切换", async () => {
    const { deps } = makeDeps();
    await expect(
      handleRemoteCommand({ type: "session.setPlanMode", sessionId: "missing", enabled: true }, deps),
    ).rejects.toThrow("会话不存在");
  });
});

describe("session.plan", () => {
  let home = "";
  afterEach(() => {
    if (home) rmSync(home, { recursive: true, force: true });
    home = "";
    delete process.env.SPCODE_HOME;
  });

  it("读取注册表 planFile 内容；未落盘返回 null；越界路径拒绝", async () => {
    home = mkdtempSync(join(tmpdir(), "spcode-remote-plan-"));
    process.env.SPCODE_HOME = home;
    mkdirSync(join(home, "plans"), { recursive: true });
    const planPath = join(home, "plans", "s1.md");
    writeFileSync(planPath, "# 实施计划\n\n第一步");

    const { deps, registry } = makeDeps();
    seedEntry(registry, "s1");
    registry.entries.get("s1")!.planFile = planPath;
    await expect(handleRemoteCommand({ type: "session.plan", sessionId: "s1" }, deps)).resolves.toEqual({
      path: planPath,
      text: "# 实施计划\n\n第一步",
    });

    // 未落盘：返回 null（移动端显示「计划尚未生成」）
    registry.entries.get("s1")!.planFile = null;
    await expect(handleRemoteCommand({ type: "session.plan", sessionId: "s1" }, deps)).resolves.toBeNull();

    // 越界路径：plan-file 守卫拒绝（plans 目录直接子级 Markdown 之外一律非法）
    registry.entries.get("s1")!.planFile = join(home, "plans", "..", "secret.md");
    await expect(handleRemoteCommand({ type: "session.plan", sessionId: "s1" }, deps)).rejects.toThrow(
      "Invalid plan file path",
    );
  });

  it("会话不存在报错", async () => {
    const { deps } = makeDeps();
    await expect(handleRemoteCommand({ type: "session.plan", sessionId: "missing" }, deps)).rejects.toThrow(
      "会话不存在",
    );
  });
});

describe("session.rename", () => {
  it("写注册表标题并广播 session.renamed（渲染进程与远程端借此同步）", async () => {
    const { deps, registry, localEvents } = makeDeps();
    seedEntry(registry, "s1");
    const r = await handleRemoteCommand({ type: "session.rename", sessionId: "s1", title: "  新标题  " }, deps);
    expect(r).toEqual({ ok: true });
    expect(registry.entries.get("s1")?.title).toBe("新标题"); // 归一化：去首尾空白
    expect(localEvents).toEqual([{ type: "session.renamed", sessionId: "s1", title: "新标题" }]);
  });

  it("会话不存在 / 空标题 → 抛错（由 RemoteServer 转为 ok:false 响应）", async () => {
    const { deps, registry, localEvents } = makeDeps();
    await expect(handleRemoteCommand({ type: "session.rename", sessionId: "nope", title: "x" }, deps)).rejects.toThrow(
      "会话不存在",
    );
    seedEntry(registry, "s1");
    await expect(
      handleRemoteCommand({ type: "session.rename", sessionId: "s1", title: "   " }, deps),
    ).rejects.toThrow();
    expect(localEvents).toEqual([]);
  });
});

describe("session.remove", () => {
  let home = "";
  afterEach(() => {
    if (home) rmSync(home, { recursive: true, force: true });
    home = "";
    delete process.env.SPCODE_HOME;
  });

  it("注册表移除 + 计划文件清理 + 宿主 dispose + sessions.changed 广播（与 IPC removeSession 同一套）", async () => {
    home = mkdtempSync(join(tmpdir(), "spcode-remote-rm-"));
    process.env.SPCODE_HOME = home;
    mkdirSync(join(home, "plans"), { recursive: true });
    writeFileSync(join(home, "plans", "s1.md"), "# plan");

    const { deps, registry, bridgeCalls, localEvents } = makeDeps();
    seedEntry(registry, "s1");
    const r = await handleRemoteCommand({ type: "session.remove", sessionId: "s1" }, deps);
    expect(r).toEqual({ ok: true });
    expect(registry.entries.has("s1")).toBe(false);
    expect(existsSync(join(home, "plans", "s1.md"))).toBe(false);
    expect(bridgeCalls).toEqual([{ id: "dispose-s1", type: "session.dispose", payload: { sessionId: "s1" } }]);
    expect(localEvents).toEqual([{ type: "sessions.changed" }]);
  });

  it("幂等：会话不存在时仍做清理并不抛错", async () => {
    home = mkdtempSync(join(tmpdir(), "spcode-remote-rm-"));
    process.env.SPCODE_HOME = home;
    const { deps, bridgeCalls, localEvents } = makeDeps();
    await expect(handleRemoteCommand({ type: "session.remove", sessionId: "ghost" }, deps)).resolves.toEqual({
      ok: true,
    });
    expect(bridgeCalls[0]).toMatchObject({ type: "session.dispose", payload: { sessionId: "ghost" } });
    expect(localEvents).toEqual([{ type: "sessions.changed" }]);
  });
});
