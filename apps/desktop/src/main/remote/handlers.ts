/**
 * RemoteCommand 分发：手机端命令 → bridge / scheduler / registry 调用。
 *
 * 所有依赖走结构接口（RemoteBridge / RemoteScheduler / RegistryLike），
 * 不 import agent-bridge.ts（它依赖 electron，单测环境不可用）；
 * withId 本地实现，等价于 AgentBridge.withId。
 */

import { randomUUID } from "node:crypto";
import {
  type AppSettings,
  baseName,
  cleanSessionTitle,
  filterEnabledModels,
  type HostCommand,
  type HostEvent,
  isModelEnabled,
  type ModelInfo,
  normalizePermissionMode,
  type PermissionRequest,
  type RemoteCommand,
  type ScheduleTask,
  type ScheduleTaskInput,
  type SessionInfo,
  type SessionMode,
} from "@spcode/shared";
import { i18n } from "@spcode/shared/i18n";
import { readSessionPlan } from "../plan-file.js";
import {
  backfillSessionFile,
  isDefaultTitle,
  type RegistryLike,
  rememberProjectPermissionRules,
  removeSession,
  renameSession,
} from "../session-helpers.js";

export interface RemoteBridge {
  call<T = unknown>(cmd: Extract<HostCommand, { id: string }>): Promise<T>;
  /** by 标记裁决来源（默认 "local"）；远程端调用传 "remote"，用于双端撤卡的 permission.resolved 事件 */
  replyPermission(
    requestId: string,
    approved: boolean,
    by?: "local" | "remote",
    scope?: import("@spcode/shared").PermissionScope,
  ): boolean;
  replyQuestion(requestId: string, answers: import("@spcode/shared").QuestionAnswers): void;
  /** 「总允许」落规则前读取真实待决请求（AgentBridge 同名方法）；测试桩可省略 */
  getPendingPermission?(requestId: string): PermissionRequest | null;
  /** 主进程本地事件广播（session.renamed / sessions.changed）；测试桩可省略 */
  emitLocal?(event: HostEvent): void;
}

export interface RemoteScheduler {
  list(): ScheduleTask[];
  create(input: ScheduleTaskInput): ScheduleTask;
  update(id: string, patch: Partial<ScheduleTaskInput>): ScheduleTask | null;
  remove(id: string): void;
  runNow(id: string): Promise<string>;
}

export interface RemoteSettingsReader {
  get(): AppSettings;
  /** 「总允许」沉淀项目规则时写设置（SettingsStore.set）；测试桩可省略，省略时退化为单次批准 */
  set?(patch: Partial<AppSettings>): unknown;
}

export interface RemoteHandlerDeps {
  bridge: RemoteBridge;
  scheduler: RemoteScheduler;
  registry: RegistryLike;
  settings: RemoteSettingsReader;
}

/** 与 AgentBridge.withId 等价的本地实现（避免 import electron 依赖链） */
export function withId<T extends Omit<Extract<HostCommand, { id: string }>, "id">>(cmd: T): T & { id: string } {
  return { ...cmd, id: randomUUID() };
}

export async function handleRemoteCommand(cmd: RemoteCommand, deps: RemoteHandlerDeps): Promise<unknown> {
  switch (cmd.type) {
    case "session.list":
      return { sessions: deps.registry.list() };
    case "models.list": {
      const settings = deps.settings.get();
      const models = await deps.bridge.call<ModelInfo[]>(withId({ type: "models.list" }));
      return {
        models: filterEnabledModels(models ?? [], settings.disabledProviders, settings.disabledModels),
        // 远程端与桌面端同口径：停用的默认模型不能继续被新会话使用。
        defaultModel: isModelEnabled(settings.defaultModel, settings.disabledProviders, settings.disabledModels)
          ? settings.defaultModel
          : null,
      };
    }
    case "session.history": {
      const entry = deps.registry.get(cmd.sessionId);
      if (!entry) throw new Error(i18n.t("integration:session.missing", { id: cmd.sessionId }));
      return deps.bridge.call(
        withId({
          type: "session.history",
          payload: {
            sessionId: entry.id,
            sessionFile: entry.sessionFile ?? undefined,
            cwd: entry.cwd,
            planMode: entry.planMode,
            permissionMode: entry.permissionMode,
          },
        }),
      );
    }
    case "session.create":
      return createSession(cmd, deps);
    case "session.prompt": {
      // 与渲染进程 IPC 链路同款兜底：标题还是出厂默认时，用首条用户消息推导
      const entry = deps.registry.get(cmd.sessionId);
      if (entry && isDefaultTitle(entry.title, entry.cwd, entry.titleKind)) {
        const title = cleanSessionTitle(cmd.text);
        if (title) deps.registry.patch(entry.id, { title, titleKind: "custom" });
      }
      await deps.bridge.call(withId({ type: "session.prompt", payload: { sessionId: cmd.sessionId, text: cmd.text } }));
      return { ok: true };
    }
    case "session.abort":
      await deps.bridge.call(withId({ type: "session.abort", payload: { sessionId: cmd.sessionId } }));
      return { ok: true };
    case "session.setModel": {
      const entry = deps.registry.get(cmd.sessionId);
      if (!entry) throw new Error(i18n.t("integration:session.missing", { id: cmd.sessionId }));
      const info = await deps.bridge.call<SessionInfo>(
        withId({ type: "session.setModel", payload: { sessionId: cmd.sessionId, model: cmd.model } }),
      );
      const model = info.model ?? cmd.model;
      deps.registry.patch(cmd.sessionId, { model, thinkingLevel: info.thinkingLevel });
      deps.bridge.emitLocal?.({
        type: "session.model",
        sessionId: cmd.sessionId,
        model,
        thinkingLevel: info.thinkingLevel,
        supportedThinkingLevels: info.supportedThinkingLevels ?? [],
      });
      return info;
    }
    case "session.setThinkingLevel": {
      const entry = deps.registry.get(cmd.sessionId);
      if (!entry) throw new Error(i18n.t("integration:session.missing", { id: cmd.sessionId }));
      const info = await deps.bridge.call<SessionInfo>(
        withId({ type: "session.setThinkingLevel", payload: { sessionId: cmd.sessionId, level: cmd.level } }),
      );
      const model = info.model ?? entry.model ?? null;
      deps.registry.patch(cmd.sessionId, { model, thinkingLevel: info.thinkingLevel });
      deps.bridge.emitLocal?.({
        type: "session.model",
        sessionId: cmd.sessionId,
        model,
        thinkingLevel: info.thinkingLevel,
        supportedThinkingLevels: info.supportedThinkingLevels ?? [],
      });
      return info;
    }
    case "session.setPermissionMode": {
      const entry = deps.registry.get(cmd.sessionId);
      if (!entry) throw new Error(i18n.t("integration:session.missing", { id: cmd.sessionId }));
      const mode = normalizePermissionMode(cmd.mode);
      if (!mode) throw new Error(i18n.t("integration:remote.invalidPermissionMode", { mode: String(cmd.mode) }));
      const info = await deps.bridge.call<SessionInfo>(
        withId({ type: "session.setPermissionMode", payload: { sessionId: cmd.sessionId, mode } }),
      );
      // 宿主会发 session.permissionmode（主进程持久化 + 聚合器透传各端）；
      // 这里再写一次注册表保证档位不依赖事件链（档位未变时宿主不发事件）。
      deps.registry.patch(cmd.sessionId, { permissionMode: mode });
      return info;
    }
    case "session.setPlanMode": {
      const entry = deps.registry.get(cmd.sessionId);
      if (!entry) throw new Error(i18n.t("integration:session.missing", { id: cmd.sessionId }));
      const info = await deps.bridge.call<SessionInfo>(
        withId({ type: "session.setPlanMode", payload: { sessionId: cmd.sessionId, enabled: cmd.enabled } }),
      );
      // 宿主会发 session.planmode（主进程持久化 + 聚合器透传各端）；这里再写一次
      // 注册表兜底，与 setPermissionMode 同口径（模式未变时宿主不发事件）。
      deps.registry.patch(cmd.sessionId, { planMode: cmd.enabled });
      return info;
    }
    case "session.plan": {
      // 计划文件读取走 plan-file 守卫（只允许 plans 目录直接子级 Markdown）；未落盘返回 null
      const entry = deps.registry.get(cmd.sessionId);
      if (!entry) throw new Error(i18n.t("integration:session.missing", { id: cmd.sessionId }));
      if (!entry.planFile) return null;
      return { path: entry.planFile, text: readSessionPlan(entry.planFile) };
    }
    case "session.subscribe":
      // M1：所有 RemoteEvent 本就广播给全部已配对设备，订阅无需登记
      return { ok: true };
    case "permission.reply": {
      // 显式 scope 协议；旧缓存客户端的 rememberProject 不再沉淀持久规则（仅单次）
      const scope = cmd.scope ?? "once";
      const settingsSet = deps.settings.set?.bind(deps.settings);
      if (cmd.approved && scope === "project" && settingsSet) {
        rememberProjectPermissionRules(
          { get: () => deps.settings.get(), set: settingsSet },
          deps.bridge.getPendingPermission?.(cmd.requestId) ?? null,
        );
      }
      // by="remote"：AgentBridge 据此广播 permission.resolved，桌面端批准卡同步撤销（M3 双端撤卡）
      deps.bridge.replyPermission(cmd.requestId, cmd.approved, "remote", scope);
      return { ok: true };
    }
    case "question.reply":
      deps.bridge.replyQuestion(cmd.requestId, cmd.answers);
      return { ok: true };
    case "schedule.list":
      return { tasks: deps.scheduler.list() };
    case "schedule.create":
      return { task: deps.scheduler.create(cmd.input) };
    case "schedule.update": {
      const task = deps.scheduler.update(cmd.id, cmd.patch);
      if (!task) throw new Error(i18n.t("integration:schedule.missing", { id: cmd.id }));
      return { task };
    }
    case "schedule.remove":
      deps.scheduler.remove(cmd.id);
      return { ok: true };
    case "schedule.runNow":
      return { sessionId: await deps.scheduler.runNow(cmd.id) };
    case "session.rename": {
      // 与桌面端同一套注册表逻辑；session.renamed 事件同步渲染进程与各远程端
      const ok = renameSession({ registry: deps.registry, events: deps.bridge }, cmd.sessionId, cmd.title);
      if (!ok) throw new Error(i18n.t("integration:session.invalidTitle", { id: cmd.sessionId }));
      return { ok: true };
    }
    case "session.remove":
      // 与 IPC removeSession 同一套清理：注册表 + 计划文件 + 宿主实例 + sessions.changed 广播
      await removeSession({ registry: deps.registry, bridge: deps.bridge, events: deps.bridge }, cmd.sessionId);
      return { ok: true };
    default:
      throw new Error(i18n.t("integration:remote.unknownCommand", { command: (cmd as { type: string }).type }));
  }
}

/**
 * 远程创建会话；带非空 prompt 时再注入首条消息（兼容旧客户端）：
 * registry.upsert → session.create → backfill → 可选 session.prompt。
 */
async function createSession(
  cmd: Extract<RemoteCommand, { type: "session.create" }>,
  deps: RemoteHandlerDeps,
): Promise<{ sessionId: string }> {
  const sessionId = randomUUID();
  const mode: SessionMode = cmd.mode;
  const cwd = cmd.mode === "project" ? (cmd.cwd ?? "") : "";
  const settings = deps.settings.get();
  const requestedModel = cmd.model ?? settings.defaultModel;
  const model = isModelEnabled(requestedModel, settings.disabledProviders, settings.disabledModels)
    ? requestedModel
    : null;
  const thinkingLevel = settings.defaultThinkingLevel;
  // 手机端新建会话固定传 never（减少远程交互）；旧客户端缺省/非法值回落桌面设置默认档
  const permissionMode = normalizePermissionMode(cmd.permissionMode) ?? settings.permissionMode;
  const now = Date.now();
  deps.registry.upsert({
    id: sessionId,
    mode,
    cwd,
    title: mode === "chat" ? i18n.t("common:newChat") : baseName(cwd) || i18n.t("common:newProject"),
    titleKind: "default",
    model,
    thinkingLevel,
    permissionMode,
    sessionFile: null,
    createdAt: now,
    updatedAt: now,
  });
  const createCmd = withId({
    type: "session.create",
    payload: { sessionId, mode, cwd, model: model ?? undefined, thinkingLevel, permissionMode },
  });
  const info = await deps.bridge.call(createCmd);
  backfillSessionFile(createCmd, info, deps.registry);
  // 首条 prompt 标题兜底（与 IPC 链路 session.prompt 行为对齐）
  const entry = deps.registry.get(sessionId);
  const prompt = cmd.prompt?.trim() ?? "";
  if (entry && isDefaultTitle(entry.title, entry.cwd, entry.titleKind)) {
    const title = cleanSessionTitle(prompt);
    if (title) deps.registry.patch(sessionId, { title, titleKind: "custom" });
  }
  // 注册表写入不产生事件：把新会话同步给发起设备及其他已配对设备
  deps.bridge.emitLocal?.({ type: "sessions.changed" });
  // 新建流程允许先进入空会话；空 prompt 绝不能注入引擎。
  if (prompt) {
    await deps.bridge.call(withId({ type: "session.prompt", payload: { sessionId, text: cmd.prompt! } }));
  }
  return { sessionId };
}
