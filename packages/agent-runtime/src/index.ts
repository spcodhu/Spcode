/**
 * Agent Host —— pi 引擎宿主，运行在 Electron utilityProcess（纯 Node 环境）。
 *
 * 职责：
 * - 持有全局唯一的 ModelRuntime（凭证/模型目录）
 * - 管理多个 SessionController（每个 Spcode 会话对应一个 pi AgentSession）
 * - 把 pi 事件流原样转发给主进程（结构化克隆）
 * - 在 beforeToolCall 钩子里挂权限网关，等待主进程裁决
 *
 * 禁止 import "electron" —— Electron utilityProcess 与普通 Node IPC 共用同一宿主。
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { CredentialSynchronizationError, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import type {
  AdvancedSearchConfig,
  HostCommand,
  HostEvent,
  ModelCatalogSyncStatus,
  ModelInfo,
  ModelPriceRates,
  ModelPricingOverrides,
  ModelRef,
  PermissionMode,
  PermissionRequest,
  QuestionAnswers,
  QuestionRequest,
  SandboxSettings,
  SandboxStatusReport,
  SkillsSettings,
  SubagentMode,
  WebFetchConfig,
} from "@spcode/shared";
import {
  DEFAULT_COMPACTION_SETTINGS,
  DEFAULT_MAX_MODEL_TURNS,
  DEFAULT_SANDBOX_SETTINGS,
  DEFAULT_SKILLS_SETTINGS,
  DEFAULT_SUBAGENT_MODE,
  sanitizeModelPricing,
  supportsModelDiscovery,
  systemMessageRoleFromCompat,
} from "@spcode/shared";
import { getLocale, i18n, setLocale } from "@spcode/shared/i18n";
import { isImageGenReady } from "@spcode/shared/image-gen";
import { resolveSpcodeHome, writeJsonFileAtomic } from "@spcode/shared/node";
import type { SuperAgentPluginSnapshot } from "@spcode/shared/superagent-plugin";
import { exportSessionContext } from "./export-context.js";
import { HibernationManager } from "./hibernation.js";
import { getMcpManager } from "./mcp.js";
import { MemoryStore } from "./memory-store.js";
import { discoverModels as discoverProviderModels } from "./model-discovery.js";
import {
  addCustomModel,
  addCustomModels,
  addCustomProvider,
  createModelOverlayStore,
  customModelConfig,
  customProviderConfig,
  isRemovable,
  removeCustomModel,
  removeCustomProvider,
  sourceOfModel,
  syncManagedModelsJson,
  updateCustomProvider,
} from "./model-overlay.js";
import { configureNetworkProxy } from "./network-proxy.js";
import { createSpcodeSettingsManager } from "./pi-session-config.js";
import { createSuperAgentExtensionUi } from "./plugin-ui.js";
import { getSandboxService } from "./sandbox/manager.js";
import { SessionController } from "./session-controller.js";
import { getOrCreateOpenedController } from "./session-open.js";
import { createRuntimeTransport } from "./transport.js";
import { catalogPricing, priceUsageRecord } from "./usage-pricing.js";

// ---------------------------------------------------------------------------
// 通信基座
// ---------------------------------------------------------------------------

const transport = createRuntimeTransport();

function emit(event: HostEvent): void {
  transport.emit(event);
}

function respond(id: string, success: boolean, data?: unknown, error?: string): void {
  emit({ type: "response", id, success, data, error });
}

// ---------------------------------------------------------------------------
// 全局状态
// ---------------------------------------------------------------------------

const SPCODE_HOME = resolveSpcodeHome();
const AGENT_DIR = join(SPCODE_HOME, "agent");
const SUPERAGENT_PLUGIN_SNAPSHOT = readPluginSnapshot(process.env.SPCODE_SUPERAGENT_PLUGIN_SNAPSHOT);
const WORKER_ROLE: "plan" | "execute" | "respond" | null =
  process.env.SPCODE_WORKER_ROLE === "plan" ||
  process.env.SPCODE_WORKER_ROLE === "execute" ||
  process.env.SPCODE_WORKER_ROLE === "respond"
    ? process.env.SPCODE_WORKER_ROLE
    : null;

/**
 * 自定义模型层：设置页「添加模型」与 models.json 的合成功能（通用机制，不写死任何模型）。
 *
 * 用户在任意 provider 详情页填写 模型 ID / 显示名 / 上下文长度 / 推理 / 视觉 即可添加模型，
 * 条目继承该 provider 默认协议，因此同一机制适用于所有 provider 与后续新增模型。
 */
const modelOverlay = createModelOverlayStore(AGENT_DIR);

let modelRuntime: ModelRuntime | null = null;
let memoryStore: MemoryStore | null = null;
/** 模型目录自动同步开关（主进程设置页经 modelCatalog.setAutoSync 下发；宿主重启后由主进程重推） */
let modelCatalogAutoSync = WORKER_ROLE === null;
/** 每次任务运行的模型回合预算；所有活跃会话在下一次 finishTurn 读取最新值 */
let maxModelTurns = DEFAULT_MAX_MODEL_TURNS;
/** 最近一次模型目录联网刷新的状态（供 models.catalogSyncStatus 查询） */
const catalogSync: ModelCatalogSyncStatus = {
  lastSyncedAt: null,
  lastError: null,
  inProgress: false,
};
/** 用户按模型配置的单价；只应用于收到配置后新产生的 usage，不回算历史。 */
let modelPricing: ModelPricingOverrides = {};
/** 记忆蒸馏总开关（主进程设置页经 memory.setDistillEnabled 下发；宿主重启后由主进程重推） */
let distillEnabled = true;
/** 子代理偏好三档（主进程设置页经 subagent.setMode 下发；宿主重启后由主进程重推） */
let subagentMode: SubagentMode = DEFAULT_SUBAGENT_MODE;
/** 高级搜索配置（主进程设置页经 search.setAdvancedConfig 下发；宿主重启后由主进程重推） */
let advancedSearchConfig: AdvancedSearchConfig | null = null;
/** WebFetch 抓取后端配置（主进程设置页经 webfetch.setConfig 下发；宿主重启后由主进程重推） */
let webFetchConfig: WebFetchConfig | null = null;
/** 内置技能配置（主进程设置页经 skills.setConfig 下发；宿主重启后由主进程重推） */
let skillsSettings: SkillsSettings = DEFAULT_SKILLS_SETTINGS;
/** 沙盒设置（主进程设置页经 sandbox.setConfig 下发；未下发前用默认值） */
let sandboxSettings: SandboxSettings = DEFAULT_SANDBOX_SETTINGS;
/** 子任务预算上限（主进程经 task.setLimits 下发；只能收紧默认值） */
let taskLimits: Partial<import("@spcode/shared").TaskLimits> = {};
/** 权限策略版本：撤销/会话销毁时递增，使旧批准绑定与待决回复失效 */
let policyRevision = 0;
/**
 * 共享的 pi SettingsManager（纯内存）：压缩设置的唯一事实源是主进程 AppSettings，
 * 经 compaction.setConfig 下发后 applyOverrides 合并。引擎每次压缩判断都实时读它，
 * 故活跃会话也即时生效；不落盘，避免与 ~/.spcode/agent/settings.json 出现两个事实源。
 */
const piSettings = createSpcodeSettingsManager({
  compaction: { ...DEFAULT_COMPACTION_SETTINGS },
});
const sessions = new Map<string, SessionController>();
/** 会话创建时的原始 cwd（chat 为 ""），休眠墓碑据此推断恢复模式 */
const sessionCwd = new Map<string, string>();
/** 已休眠会话的墓碑：凭 sessionFile 可在任意 session.* 命令到达时自动唤醒 */
const hibernated = new Map<
  string,
  { sessionFile: string; cwd: string; planMode: boolean; permissionMode: PermissionMode }
>();
/** 等待主进程裁决的权限请求（带会话归属与超时兜底——评审 P1-1） */
const pendingPermissions = new Map<
  string,
  {
    sessionId: string;
    principalId: string;
    resolve: (approved: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
  }
>();
/** 等待用户回答的结构化提问（同上） */
const pendingQuestions = new Map<
  string,
  {
    sessionId: string;
    resolve: (answers: QuestionAnswers) => void;
    timer: ReturnType<typeof setTimeout>;
  }
>();

/** 权限 10 分钟无人裁决按拒绝收尾；提问 30 分钟无人回答按"用户未答"收尾（防工具调用永久挂死） */
const PERMISSION_TIMEOUT_MS = 10 * 60_000;
const QUESTION_TIMEOUT_MS = 30 * 60_000;

async function getRuntime(): Promise<ModelRuntime> {
  if (!modelRuntime) {
    // 先合成受管目录（含官方补丁），再交给引擎；此后增删自定义模型只需 rt.refresh() 重读
    syncManagedModelsJson(modelOverlay);
    modelRuntime = await ModelRuntime.create({
      authPath: join(AGENT_DIR, "auth.json"),
      modelsPath: modelOverlay.managedPath,
    });
    // 首次创建 runtime 后，若开关开启则后台静默联网刷新一次 pi 远程目录补丁。
    // 不传 force，让 pi 官方的 4 小时节流窗口自然生效；失败静默，不阻塞本次调用。
    if (modelCatalogAutoSync) void backgroundCatalogSync(modelRuntime);
  }
  return modelRuntime;
}

/**
 * 后台联网刷新 pi 远程目录补丁（withRemoteCatalog）。
 * 失败仅记录 lastError，不抛出、不打断任何现有流程。
 */
async function backgroundCatalogSync(rt: ModelRuntime): Promise<void> {
  if (catalogSync.inProgress) return;
  catalogSync.inProgress = true;
  catalogSync.lastError = null;
  try {
    await rt.refresh({ allowNetwork: true });
    catalogSync.lastSyncedAt = Date.now();
    refreshSessionModels();
  } catch (err) {
    catalogSync.lastError = err instanceof Error ? err.message : String(err);
  } finally {
    catalogSync.inProgress = false;
  }
}

/** 目录刷新后让活跃会话静默换用最新模型对象：设置页编辑 compat/baseUrl 等无需重开会话即生效。 */
function refreshSessionModels(): void {
  for (const ctl of sessions.values()) ctl.refreshModelFromRegistry();
}

/**
 * 持久化 API Key 到 auth.json。
 *
 * 主路径用 rt.login("api_key")：内部走 credentials.modify 落盘，
 * 并同步模型快照/可用性。prompt 回调直接喂 UI 已收集的密钥
 * （z.ai/Moonshot/DeepSeek/Qwen 等都是 envApiKeyAuth 单 prompt 实现）。
 *
 * 兜底：少数 provider 不支持交互式 api_key 登录（纯环境变量/IAM 型），
 * 直接合并写 auth.json + setRuntimeApiKey 让运行时立即生效。
 * 写入结构 { type: "api_key", key } 已核对 pi 的 ApiKeyCredential 类型定义
 * （pi-ai/dist/auth/types.d.ts），不是盲猜——评审 P2-5。
 */
async function persistApiKey(rt: ModelRuntime, provider: string, apiKey: string): Promise<void> {
  try {
    await rt.login(provider, "api_key", {
      prompt: async () => apiKey,
      notify: () => {},
    });
    return;
  } catch (err) {
    // 凭证已落盘、仅快照同步失败 → 视为成功
    if (err instanceof CredentialSynchronizationError) return;
  }
  mkdirSync(AGENT_DIR, { recursive: true });
  const file = join(AGENT_DIR, "auth.json");
  let data: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      data = JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
    } catch {
      data = {};
    }
  }
  data[provider] = { type: "api_key", key: apiKey };
  // 凭证文件 0600（评审 R3-C8/C12：与 pairing/push 同口径）
  writeJsonFileAtomic(file, data, { mode: 0o600 });
  await rt.setRuntimeApiKey(provider, apiKey).catch(() => {});
}

function getMemoryStore(): MemoryStore {
  if (!memoryStore) memoryStore = new MemoryStore(SPCODE_HOME);
  return memoryStore;
}

function readPluginSnapshot(raw: string | undefined): SuperAgentPluginSnapshot | undefined {
  if (!raw) return undefined;
  const parsed = JSON.parse(raw) as SuperAgentPluginSnapshot;
  if (!Number.isSafeInteger(parsed.revision) || !Array.isArray(parsed.packages)) {
    throw new Error("Super-agent 插件快照格式无效");
  }
  for (const record of parsed.packages) {
    if (!record.id || !record.version || !record.path || !record.digest || !Array.isArray(record.capabilities)) {
      throw new Error("Super-agent 插件包快照格式无效");
    }
  }
  return parsed;
}

function toModelInfo(m: {
  provider: string;
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: string[];
  cost?: ModelPriceRates;
}): ModelInfo {
  const pricing = catalogPricing(modelOverlay, m);
  return {
    provider: m.provider,
    modelId: m.id,
    displayName: m.name ?? m.id,
    contextWindow: m.contextWindow ?? 0,
    maxTokens: m.maxTokens ?? 0,
    // 具体档位由 session 创建后按模型 clamp；这里只标注是否支持思考
    thinkingLevels: m.reasoning ? ["minimal", "low", "medium", "high", "xhigh", "max"] : [],
    available: true,
    vision: m.input?.includes("image") ?? false,
    ...pricing,
  };
}

// ---------------------------------------------------------------------------
// 权限网关
// ---------------------------------------------------------------------------

function requestPermission(request: PermissionRequest): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      // 超时兜底：主进程掉线/无窗口可答时按拒绝放行，agent 循环收到"用户拒绝"后自然收尾
      if (pendingPermissions.delete(request.requestId)) resolve(false);
    }, PERMISSION_TIMEOUT_MS);
    pendingPermissions.set(request.requestId, {
      sessionId: request.sessionId,
      principalId: request.principalId ?? request.sessionId,
      resolve,
      timer,
    });
    emit({ type: "permission.request", request });
  });
}

function askQuestion(request: QuestionRequest): Promise<QuestionAnswers> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      // 空答案 = 用户未作答（工具侧渲染为 dismissed），比永久挂死更可恢复；
      // 同时广播 question.resolved 让 UI 撤卡（评审 R3-C11：此前卡片会永久残留）
      if (pendingQuestions.delete(request.requestId)) {
        clearTimeout(timer);
        resolve({});
        emit({ type: "question.resolved", requestId: request.requestId });
      }
    }, QUESTION_TIMEOUT_MS);
    pendingQuestions.set(request.requestId, { sessionId: request.sessionId, resolve, timer });
    emit({ type: "question.request", request });
  });
}

/** 子任务取消时只结清该执行主体的待决审批，不影响兄弟任务与主会话 */
function settlePendingForPrincipal(principalId: string): void {
  for (const [rid, p] of pendingPermissions) {
    if (p.principalId !== principalId) continue;
    pendingPermissions.delete(rid);
    clearTimeout(p.timer);
    p.resolve(false);
    emit({ type: "permission.resolved", requestId: rid, approved: false, by: "local" });
  }
}

/** 会话终结（dispose/abort）时结清其所有待决请求：权限按拒绝、提问按未答 */
function settlePendingForSession(sessionId: string): void {
  getSandboxService().clearSessionNetworkGrants(sessionId);
  for (const [rid, p] of pendingPermissions) {
    if (p.sessionId !== sessionId) continue;
    pendingPermissions.delete(rid);
    clearTimeout(p.timer);
    p.resolve(false);
  }
  for (const [rid, q] of pendingQuestions) {
    if (q.sessionId !== sessionId) continue;
    pendingQuestions.delete(rid);
    clearTimeout(q.timer);
    q.resolve({});
    emit({ type: "question.resolved", requestId: rid });
  }
}

// ---------------------------------------------------------------------------
// 非活动会话休眠
// ---------------------------------------------------------------------------

// 沙盒网络域名审批：同意后仅本次运行生效（永久放行需用户在设置页加白名单）。
// 代理是进程级单例，只能按当前在跑命令归因；全部候选都处于「总不询问」档时静默放行。
// 需要人工确认时只在候选唯一时发会话内权限卡，无法唯一归因则保守拒绝，绝不错挂会话。
getSandboxService().setModeResolver((sessionId) => sessions.get(sessionId)?.currentPermissionMode ?? null);
getSandboxService().setNetworkAskHandler((host, port, inflightSessionIds) => {
  const candidates = [...new Set(inflightSessionIds)].filter((id) => sessions.has(id));
  const sessionId = candidates.length === 1 ? candidates[0]! : null;
  // 权限卡已内嵌到会话：无法唯一归因时绝不挂到“当前打开”的会话上误导用户。
  if (!sessionId) {
    console.warn(
      `[sandbox] network approval denied: cannot attribute ${host}${typeof port === "number" ? `:${port}` : ""} to one session (${candidates.length} candidates)`,
    );
    return Promise.resolve(false);
  }
  return requestPermission({
    requestId: randomUUID(),
    sessionId,
    toolName: "network",
    args: {
      command: i18n.t("integration:sandbox.networkApproval", {
        address: `${host}${typeof port === "number" ? `:${port}` : ""}`,
      }),
      host,
      port,
    },
    risk: "outward",
    sandboxed: true,
  });
});

/** 休眠宽限期：切走后 30s 内切回不重建引擎实例（重读会话文件很贵） */
const HIBERNATE_GRACE_MS = 30_000;

/** 到期真正释放一个会话：留墓碑（供任意命令自动唤醒），结清待决，dispose 实例 */
async function sleepSession(sessionId: string): Promise<void> {
  const ctl = sessions.get(sessionId);
  if (!ctl) return;
  if (ctl.isRunning()) return; // 宽限期内又跑起来了，放弃本次休眠
  const info = ctl.info();
  if (info.sessionFile) {
    hibernated.set(sessionId, {
      sessionFile: info.sessionFile,
      cwd: sessionCwd.get(sessionId) ?? "",
      planMode: info.planMode,
      permissionMode: info.permissionMode,
    });
  }
  settlePendingForSession(sessionId);
  await ctl.dispose().catch(() => {});
  sessions.delete(sessionId);
  sessionCwd.delete(sessionId);
}

const hibernation = new HibernationManager({
  graceMs: HIBERNATE_GRACE_MS,
  canSleep: (sessionId) => {
    const ctl = sessions.get(sessionId);
    return !!ctl && !ctl.isRunning();
  },
  sleep: sleepSession,
});

/**
 * 取活跃控制器；已休眠的按墓碑自动唤醒（远程 prompt / 定时任务等链路无感）。
 * 返回 null = 会话从未创建且无休眠墓碑（调用方按不存在报错）。
 */
async function getOrRevive(sessionId: string): Promise<SessionController | null> {
  const existing = sessions.get(sessionId);
  if (existing) {
    hibernation.cancel(sessionId);
    return existing;
  }
  const tomb = hibernated.get(sessionId);
  if (!tomb) return null;
  hibernated.delete(sessionId);
  const ctl = await createController({
    sessionId,
    cwd: tomb.cwd,
    mode: tomb.cwd.trim() ? "project" : "chat",
    sessionFile: tomb.sessionFile,
    planMode: tomb.planMode,
    permissionMode: tomb.permissionMode,
  });
  sessions.set(sessionId, ctl);
  // 唤醒后回放历史：渲染进程只在本地为空时采用（session.history 处理器有 guard）
  emit({ type: "session.history", sessionId, messages: ctl.history(), contextUsage: ctl.contextUsage() });
  return ctl;
}

/** session.create / session.open / session.fork 公共逻辑 */
async function createController(params: {
  sessionId: string;
  cwd: string;
  mode?: "chat" | "project";
  model?: ModelRef;
  thinkingLevel?: string;
  sessionFile?: string;
  /** Fork 场景：forkFrom 复制出的现成 SessionManager（优先于 sessionFile） */
  sessionManager?: SessionManager;
  /** 恢复会话时的计划模式状态（来自注册表） */
  planMode?: boolean;
  /** 权限模式（来自注册表；缺省使用主进程下发的默认档） */
  permissionMode?: PermissionMode;
  noTitleAutomation?: boolean;
}): Promise<SessionController> {
  const rt = await getRuntime();
  sessionCwd.set(params.sessionId, params.cwd ?? "");
  return SessionController.create({
    sessionId: params.sessionId,
    cwd: params.cwd,
    agentDir: AGENT_DIR,
    modelRuntime: rt,
    memoryStore: getMemoryStore(),
    mode: params.mode,
    modelRef: params.model,
    thinkingLevel: params.thinkingLevel,
    sessionFile: params.sessionFile,
    sessionManager: params.sessionManager,
    planMode: params.planMode,
    permissionMode: params.permissionMode,
    noTitleAutomation: params.noTitleAutomation || WORKER_ROLE !== null,
    ...(SUPERAGENT_PLUGIN_SNAPSHOT
      ? {
          pluginSnapshot: SUPERAGENT_PLUGIN_SNAPSHOT,
          extensionUi: createSuperAgentExtensionUi({
            sessionId: params.sessionId,
            askQuestion,
            emit: (activity) => emit({ type: "plugin.activity", sessionId: params.sessionId, activity }),
          }),
          onPluginError: (error) => emit({ type: "plugin.diagnostic", sessionId: params.sessionId, error }),
        }
      : {}),
    ...(WORKER_ROLE
      ? {
          worker: {
            role: WORKER_ROLE,
            onReport: (report: import("@spcode/shared/superagent").WorkerWorkReport) =>
              emit({ type: "session.workReport", sessionId: params.sessionId, report }),
          },
        }
      : {}),
    getMaxModelTurns: () => maxModelTurns,
    getPolicyRevision: () => policyRevision,
    getTaskLimits: () => taskLimits,
    cancelPendingPermissions: settlePendingForPrincipal,
    emitRunGuard: (pause) => emit({ type: "session.runGuard", sessionId: params.sessionId, pause }),
    emitEvent: (event) => emit({ type: "session.event", sessionId: params.sessionId, event }),
    emitUsage: (usage) =>
      emit({
        type: "session.usage",
        sessionId: params.sessionId,
        usage: priceUsageRecord(usage, rt, modelOverlay, modelPricing),
      }),
    emitContext: (snapshot) => emit({ type: "session.context", sessionId: params.sessionId, snapshot }),
    emitTodo: (todos) => emit({ type: "session.todo", sessionId: params.sessionId, todos }),
    emitTask: (task) => emit({ type: "session.task", sessionId: params.sessionId, task }),
    emitPlanMode: (enabled) => emit({ type: "session.planmode", sessionId: params.sessionId, enabled }),
    emitPermissionMode: (mode) => emit({ type: "session.permissionmode", sessionId: params.sessionId, mode }),
    emitPlan: (path) => emit({ type: "session.plan", sessionId: params.sessionId, path }),
    onRename: (title) => emit({ type: "session.renamed", sessionId: params.sessionId, title }),
    requestPermission,
    askQuestion,
    isDistillEnabled: () => WORKER_ROLE === null && distillEnabled,
    getSubagentMode: () => (WORKER_ROLE === null ? subagentMode : "off"),
    getAdvancedSearchConfig: () => advancedSearchConfig,
    getWebFetchConfig: () => webFetchConfig,
    getImageGenConfig: () => (WORKER_ROLE === null ? skillsSettings.imageGen : null),
    getSandboxSettings: () => sandboxSettings,
    getMcpTools: () => (WORKER_ROLE === null ? getMcpManager().tools() : []),
    piSettings,
  });
}

// ---------------------------------------------------------------------------
// 命令分发
// ---------------------------------------------------------------------------

async function handleCommand(cmd: HostCommand): Promise<void> {
  if (cmd.type === "locale.set") {
    setLocale(cmd.payload.locale);
    return;
  }
  // 无 id 的命令（permission.reply / shutdown）直接处理
  if (cmd.type === "permission.reply") {
    const p = pendingPermissions.get(cmd.payload.requestId);
    if (p) {
      pendingPermissions.delete(cmd.payload.requestId);
      clearTimeout(p.timer);
      p.resolve(cmd.payload.approved);
    }
    return;
  }
  if (cmd.type === "permission.revoke") {
    // 撤销免审批：递增策略版本使旧批准绑定失效，并结清受影响会话的待决请求。
    // 不回滚已发生的副作用；后续调用按当前模式重新裁决。
    policyRevision = Math.max(policyRevision + 1, cmd.payload.revision);
    if (cmd.payload.sessionId) settlePendingForSession(cmd.payload.sessionId);
    else {
      for (const rid of [...pendingPermissions.keys()]) {
        const p = pendingPermissions.get(rid);
        if (!p) continue;
        pendingPermissions.delete(rid);
        clearTimeout(p.timer);
        p.resolve(false);
      }
    }
    return;
  }
  if (cmd.type === "task.setLimits") {
    taskLimits = cmd.payload.limits;
    return;
  }
  if (cmd.type === "question.reply") {
    const q = pendingQuestions.get(cmd.payload.requestId);
    if (q) {
      pendingQuestions.delete(cmd.payload.requestId);
      clearTimeout(q.timer);
      q.resolve(cmd.payload.answers);
      emit({ type: "question.resolved", requestId: cmd.payload.requestId });
    }
    return;
  }
  if (cmd.type === "shutdown") {
    hibernation.disposeAll();
    await getMcpManager()
      .disposeAll()
      .catch(() => {});
    for (const s of sessions.values()) await s.dispose().catch(() => {});
    process.exit(0);
  }
  if (cmd.type === "memory.setDistillEnabled") {
    distillEnabled = cmd.payload.enabled;
    return;
  }
  if (cmd.type === "subagent.setMode") {
    subagentMode = cmd.payload.mode;
    // 活跃会话热更新工具集；休眠会话唤醒时经 getter 读到最新值
    for (const ctl of sessions.values()) ctl.setSubagentMode(subagentMode);
    return;
  }
  if (cmd.type === "search.setAdvancedConfig") {
    advancedSearchConfig = cmd.payload.config;
    return;
  }
  if (cmd.type === "proxy.setConfig") {
    configureNetworkProxy(cmd.payload.config);
    // 已初始化的沙盒同步上游代理；Bash spawnHook 每次执行实时读取代理环境。
    getSandboxService().configure(sandboxSettings);
    return;
  }
  if (cmd.type === "webfetch.setConfig") {
    webFetchConfig = cmd.payload.config;
    return;
  }
  if (cmd.type === "skills.setConfig") {
    skillsSettings = cmd.payload.skills;
    // 生图技能热插拔：活跃会话的工具集即时增删；休眠会话唤醒时经 getter 读到最新值
    const ready = isImageGenReady(skillsSettings.imageGen);
    for (const ctl of sessions.values()) ctl.setImageGenReady(ready);
    return;
  }
  if (cmd.type === "sandbox.setConfig") {
    sandboxSettings = cmd.payload.config;
    const sandbox = getSandboxService();
    sandbox.configure(sandboxSettings);
    const state = await sandbox.ensureReady();
    // 活跃会话的权限菜单也跟随最新状态；执行器本身在每次调用时还会重读，事件只负责 UI 同步。
    for (const sessionId of sessions.keys()) {
      emit({
        type: "session.sandbox",
        sessionId,
        sandbox: state.state === "unavailable" ? { state: state.state, reason: state.reason } : { state: state.state },
      });
    }
    return;
  }
  if (cmd.type === "mcp.setServers") {
    // 新服务器连接是异步的，失败的服务器静默跳过（记日志）；对已创建会话不生效
    void getMcpManager()
      .syncServers(cmd.payload.servers)
      .catch((err) => console.warn("[mcp] sync failed", err));
    return;
  }
  if (cmd.type === "compaction.setConfig") {
    // applyOverrides 深合并进合并视图；引擎每轮压缩判断都实时调 getCompactionSettings，
    // 活跃会话下一次判断即用新值（无需重建会话）
    piSettings.applyOverrides({ compaction: cmd.payload.config });
    return;
  }

  if (cmd.type === "pricing.setConfig") {
    modelPricing = sanitizeModelPricing(cmd.payload.config);
    return;
  }

  if (cmd.type === "modelCatalog.setAutoSync") {
    modelCatalogAutoSync = cmd.payload.enabled;
    return;
  }

  if (cmd.type === "runGuard.setConfig") {
    maxModelTurns =
      Number.isSafeInteger(cmd.payload.maxTurns) && cmd.payload.maxTurns > 0
        ? cmd.payload.maxTurns
        : DEFAULT_MAX_MODEL_TURNS;
    return;
  }

  const { id } = cmd;
  try {
    switch (cmd.type) {
      case "models.list": {
        const rt = await getRuntime();
        const available = await rt.getAvailable();
        respond(
          id,
          true,
          available.map((m) => toModelInfo(m)),
        );
        break;
      }
      case "sandbox.status": {
        // 设置页可观测性：内核边界到底生效没有、不可用的原因是什么。
        // 必须先把主进程下发的设置灌进服务：SandboxService 在首次会话创建时才 configure，
        // 没有会话时它的 settings 为 null，status() 会误报 disabled（开关明明开着）。
        const sandbox = getSandboxService();
        sandbox.configure(sandboxSettings);
        const state = await sandbox.ensureReady();
        const snapshot = sandbox.settingsSnapshot();
        respond(id, true, {
          state: state.state,
          reason: state.state === "unavailable" ? state.reason : undefined,
          platform: process.platform,
          enabled: snapshot.enabled,
          allowUnsandboxedCommands: snapshot.allowUnsandboxedCommands,
        } satisfies SandboxStatusReport);
        break;
      }
      case "models.catalog": {
        // 全量模型目录（含未配置密钥的厂商），模型设置页用；source/removable 区分来源与可删性
        const rt = await getRuntime();
        const catalog = rt.getProviders().map((p) => {
          const custom = customProviderConfig(modelOverlay, p.id);
          return {
            provider: p.id,
            name: custom?.name ?? p.name ?? p.id,
            configured: rt.hasConfiguredAuth(p.id),
            custom: !!custom,
            baseUrl: custom?.baseUrl,
            api: custom?.api,
            models: rt.getModels(p.id).map((m) => {
              const rawCustom = customModelConfig(modelOverlay, m.provider, m.id);
              const roleCompat = rawCustom
                ? rawCustom.compat
                : (m.compat as { supportsDeveloperRole?: unknown } | undefined);
              return {
                provider: m.provider,
                modelId: m.id,
                displayName: m.name ?? m.id,
                reasoning: !!m.reasoning,
                contextWindow: m.contextWindow ?? 0,
                maxTokens: m.maxTokens ?? 0,
                vision: m.input?.includes("image") ?? false,
                api: m.api,
                systemMessageRole: systemMessageRoleFromCompat(roleCompat),
                ...catalogPricing(modelOverlay, m),
                source: sourceOfModel(modelOverlay, m.provider, m.id),
                removable: isRemovable(modelOverlay, m.provider, m.id),
              };
            }),
          };
        });
        respond(id, true, catalog);
        break;
      }
      case "models.refreshCatalog": {
        // 模型页「刷新模型目录」按钮：用户显式触发，绕开 4 小时节流立即联网刷新
        const rt = await getRuntime();
        catalogSync.inProgress = true;
        catalogSync.lastError = null;
        try {
          await rt.refresh({ allowNetwork: true, force: true });
          catalogSync.lastSyncedAt = Date.now();
          refreshSessionModels();
        } catch (err) {
          catalogSync.lastError = err instanceof Error ? err.message : String(err);
        } finally {
          catalogSync.inProgress = false;
        }
        respond(id, true);
        break;
      }
      case "models.catalogSyncStatus": {
        respond(id, true, { ...catalogSync });
        break;
      }
      case "models.discoverModels": {
        const rt = await getRuntime();
        const provider = cmd.payload.provider;
        const custom = customProviderConfig(modelOverlay, provider);
        if (!custom) throw new Error("models.providerNotEditable");
        if (!supportsModelDiscovery(custom.api)) throw new Error("models.discoveryUnsupported");
        const resolution = await rt.getAuth(provider);
        if (!resolution) throw new Error("models.discoveryAuthRequired");
        const result = await discoverProviderModels({
          provider,
          api: custom.api,
          baseUrl: resolution.auth.baseUrl ?? custom.baseUrl,
          apiKey: resolution.auth.apiKey,
          headers: resolution.auth.headers,
        });
        respond(id, true, result);
        break;
      }
      case "models.addModel": {
        const rt = await getRuntime();
        addCustomModel(modelOverlay, cmd.payload);
        // refresh() 内部重读受管 models.json 并 rebuildProviders —— 新模型即时进目录，无需重建 runtime
        await rt.refresh({ allowNetwork: false });
        refreshSessionModels();
        respond(id, true);
        break;
      }
      case "models.importModels": {
        const rt = await getRuntime();
        const result = addCustomModels(modelOverlay, cmd.payload.provider, cmd.payload.models);
        if (result.added.length > 0) await rt.refresh({ allowNetwork: false });
        respond(id, true, result);
        break;
      }
      case "models.removeModel": {
        const rt = await getRuntime();
        removeCustomModel(modelOverlay, cmd.payload.provider, cmd.payload.modelId);
        await rt.refresh({ allowNetwork: false });
        respond(id, true);
        break;
      }
      case "models.addProvider": {
        const rt = await getRuntime();
        const provider = cmd.payload.provider.trim();
        if (rt.getProvider(provider)) throw new Error("models.providerExists");
        addCustomProvider(modelOverlay, cmd.payload);
        await rt.refresh({ allowNetwork: false });
        if (cmd.payload.apiKey?.trim()) await persistApiKey(rt, provider, cmd.payload.apiKey.trim());
        respond(id, true);
        break;
      }
      case "models.updateProvider": {
        const rt = await getRuntime();
        updateCustomProvider(modelOverlay, cmd.payload);
        await rt.refresh({ allowNetwork: false });
        refreshSessionModels();
        if (cmd.payload.apiKey?.trim()) {
          await persistApiKey(rt, cmd.payload.provider.trim(), cmd.payload.apiKey.trim());
        }
        respond(id, true);
        break;
      }
      case "models.removeProvider": {
        const rt = await getRuntime();
        const provider = cmd.payload.provider;
        const custom = customProviderConfig(modelOverlay, provider);
        // 内置 / 手写供应商删除的是本地凭证与“已配置”状态；设置页创建的供应商连目录条目一起删除。
        if (!custom && !rt.getProvider(provider)) throw new Error("models.providerNotFound");
        try {
          await rt.logout(provider);
        } catch (err) {
          if (!(err instanceof CredentialSynchronizationError)) throw err;
        }
        if (custom) removeCustomProvider(modelOverlay, provider);
        await rt.refresh({ allowNetwork: false });
        respond(id, true);
        break;
      }
      case "auth.setApiKey": {
        const rt = await getRuntime();
        await persistApiKey(rt, cmd.payload.provider, cmd.payload.apiKey);
        await rt.refresh({ allowNetwork: false }).catch(() => {});
        respond(id, true);
        break;
      }
      case "auth.listProviders": {
        const rt = await getRuntime();
        respond(
          id,
          true,
          rt.getProviders().map((p) => ({ id: p.id, name: p.name ?? p.id })),
        );
        break;
      }
      case "session.create": {
        // 同 sessionId 重复 create：先结清并释放旧 controller，避免 AgentSession 泄漏（评审 P2-5）
        hibernation.cancel(cmd.payload.sessionId);
        hibernated.delete(cmd.payload.sessionId);
        const existing = sessions.get(cmd.payload.sessionId);
        if (existing) {
          settlePendingForSession(cmd.payload.sessionId);
          await existing.dispose().catch(() => {});
          sessions.delete(cmd.payload.sessionId);
        }
        const ctl = await createController({
          sessionId: cmd.payload.sessionId,
          cwd: cmd.payload.cwd,
          mode: cmd.payload.mode,
          model: cmd.payload.model,
          thinkingLevel: cmd.payload.thinkingLevel,
          noTitleAutomation: cmd.payload.noTitleAutomation,
          permissionMode: cmd.payload.permissionMode,
        });
        sessions.set(cmd.payload.sessionId, ctl);
        respond(id, true, ctl.info());
        break;
      }
      case "session.open": {
        // 活跃实例原样复用：桌面/手机打开视图不得中断正在运行的任务。
        hibernation.cancel(cmd.payload.sessionId);
        hibernated.delete(cmd.payload.sessionId);
        const { controller: ctl } = await getOrCreateOpenedController(sessions, cmd.payload.sessionId, () =>
          createController({
            sessionId: cmd.payload.sessionId,
            cwd: cmd.payload.cwd,
            // 恢复会话按 cwd 推断模式（聊天会话 cwd 为空）
            mode: cmd.payload.cwd?.trim() ? "project" : "chat",
            sessionFile: cmd.payload.sessionFile,
            planMode: cmd.payload.planMode,
            permissionMode: cmd.payload.permissionMode,
          }),
        );
        // 先回响应，再推历史（渲染进程按序处理）
        respond(id, true, ctl.info());
        emit({
          type: "session.history",
          sessionId: cmd.payload.sessionId,
          messages: ctl.history(),
          contextUsage: ctl.contextUsage(),
        });
        break;
      }
      case "session.fork": {
        // 复制源会话的完整上下文（整棵会话树）到新会话文件，两会话从此独立演进
        const { sourceSessionId, newSessionId } = cmd.payload;
        // 源会话正在运行：拒绝（复制到半截流式状态语义混乱；渲染层菜单已禁用，这里兜底）
        const srcCtl = sessions.get(sourceSessionId);
        if (srcCtl?.isRunning()) throw new Error(i18n.t("integration:session.forkRunning"));
        const sourceFile = cmd.payload.sourceSessionFile;
        if (!sourceFile || !existsSync(sourceFile) || statSync(sourceFile).size === 0) {
          throw new Error(i18n.t("integration:session.forkEmpty"));
        }
        // 同 newSessionId 重复 fork：先结清并释放旧实例，避免 AgentSession 泄漏（同 create/open）
        hibernation.cancel(newSessionId);
        hibernated.delete(newSessionId);
        const existingFork = sessions.get(newSessionId);
        if (existingFork) {
          settlePendingForSession(newSessionId);
          await existingFork.dispose().catch(() => {});
          sessions.delete(newSessionId);
        }
        // sessionDir 必须显式传源文件所在目录：forkFrom 内部 getDefaultSessionDir 不带
        // agentDir，不传会落到 pi 默认目录（~/.pi/agent/sessions/）而不是 ~/.spcode/...
        const forkCwd = cmd.payload.cwd?.trim() ? cmd.payload.cwd : join(AGENT_DIR, "..", "scratch");
        const forkedManager = SessionManager.forkFrom(sourceFile, forkCwd, dirname(sourceFile), {
          id: newSessionId,
          parentSession: sourceFile,
        });
        const ctl = await createController({
          sessionId: newSessionId,
          cwd: cmd.payload.cwd ?? "",
          mode: cmd.payload.mode,
          model: cmd.payload.model,
          thinkingLevel: cmd.payload.thinkingLevel,
          sessionManager: forkedManager,
          planMode: cmd.payload.planMode,
          permissionMode: cmd.payload.permissionMode,
        });
        sessions.set(newSessionId, ctl);
        respond(id, true, ctl.info());
        // Fork 出的会话自带完整历史（渲染进程按序处理：先响应后历史）
        emit({
          type: "session.history",
          sessionId: newSessionId,
          messages: ctl.history(),
          contextUsage: ctl.contextUsage(),
        });
        break;
      }
      case "session.hibernate": {
        // 渲染进程切换会话后请求休眠：进入宽限期计时；运行中/不存在则拒睡
        const scheduled = hibernation.request(cmd.payload.sessionId);
        respond(id, true, { scheduled, already: hibernated.has(cmd.payload.sessionId) });
        break;
      }
      case "session.activate": {
        // 幂等唤醒：已有活跃实例直接回 info；已休眠清墓碑按 sessionFile 恢复
        hibernation.cancel(cmd.payload.sessionId);
        const existing = sessions.get(cmd.payload.sessionId);
        if (existing) {
          respond(id, true, existing.info());
          break;
        }
        hibernated.delete(cmd.payload.sessionId);
        const ctl = await createController({
          sessionId: cmd.payload.sessionId,
          cwd: cmd.payload.cwd,
          mode: cmd.payload.cwd?.trim() ? "project" : "chat",
          sessionFile: cmd.payload.sessionFile,
          planMode: cmd.payload.planMode,
          permissionMode: cmd.payload.permissionMode,
        });
        sessions.set(cmd.payload.sessionId, ctl);
        respond(id, true, ctl.info());
        // 历史回放：渲染进程只在本地消息为空时采用（重复激活不会刷掉现有消息）
        emit({
          type: "session.history",
          sessionId: cmd.payload.sessionId,
          messages: ctl.history(),
          contextUsage: ctl.contextUsage(),
        });
        break;
      }
      case "session.history": {
        // 活跃/休眠实例复用统一恢复路径；桌面重启后的冷会话则由注册表 sessionFile 恢复。
        let ctl = await getOrRevive(cmd.payload.sessionId);
        if (!ctl && cmd.payload.sessionFile) {
          ctl = await createController({
            sessionId: cmd.payload.sessionId,
            cwd: cmd.payload.cwd,
            mode: cmd.payload.cwd.trim() ? "project" : "chat",
            sessionFile: cmd.payload.sessionFile,
            planMode: cmd.payload.planMode,
            permissionMode: cmd.payload.permissionMode,
          });
          sessions.set(cmd.payload.sessionId, ctl);
        }
        if (!ctl) throw new Error(i18n.t("integration:session.missing", { id: cmd.payload.sessionId }));
        respond(id, true, { messages: ctl.history() });
        break;
      }
      case "memory.read": {
        respond(id, true, getMemoryStore().readAll());
        break;
      }
      case "session.exportContext": {
        // 纯文件读导出（不唤醒/不创建 AgentSession）：运行中/休眠会话都可导出，
        // append-only 会话文件读到的是导出时刻快照
        const sessionFile = cmd.payload.sessionFile;
        if (!sessionFile) throw new Error(i18n.t("integration:export.empty"));
        respond(
          id,
          true,
          exportSessionContext({
            sessionFile,
            cwd: cmd.payload.cwd ?? "",
            title: cmd.payload.title ?? cmd.payload.sessionId,
            spcodeHome: SPCODE_HOME,
          }),
        );
        break;
      }
      case "theme.generate": {
        const rt = await getRuntime();
        const available = await rt.getAvailable();
        // 优先用调用方指定的模型（设置页默认模型）；指定模型当前不可用时退回列表首个
        const want = cmd.payload.model;
        const model =
          (want && available.find((m) => m.provider === want.provider && m.id === want.modelId)) || available[0];
        if (!model) throw new Error(i18n.t("integration:theme.noModel"));
        const base = cmd.payload.base === "dark" ? "dark" : "light";
        const systemPrompt = [
          `You are a desktop application theme designer. Generate a ${base} theme JSON from the user's description.`,
          "Output only JSON, without Markdown fences, using this exact structure:",
          `{"name":"Theme name","base":"${base}","colors":{"bgRoot":"#...","bgSidebar":"#...","bgMain":"#...","bgElevated":"#...","bgHover":"#...","bgActive":"#...","border":"#...","textPrimary":"#...","textSecondary":"#...","textTertiary":"#...","accent":"#...","danger":"#...","warning":"#...","success":"#..."}}`,
          "Use clearly separated background layers, body text contrast of at least 4.5:1, one primary accent color, and low saturation for comfortable reading.",
          `Write the theme name in ${getLocale() === "zh-CN" ? "Simplified Chinese" : "English"}. Keep all JSON keys and the base value unchanged.`,
        ].join("\n");
        const result = await rt.completeSimple(model, {
          systemPrompt,
          messages: [{ role: "user", content: cmd.payload.description, timestamp: Date.now() }],
        });
        const text = result.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("");
        const jsonMatch = /\{[\s\S]*\}/.exec(text);
        if (!jsonMatch) throw new Error(i18n.t("integration:theme.invalidJson"));
        let theme: unknown;
        try {
          theme = JSON.parse(jsonMatch[0]);
        } catch {
          throw new Error(i18n.t("integration:theme.invalidJson"));
        }
        respond(id, true, theme);
        break;
      }
      case "assistant.compose": {
        // 一次性短文本生成（IM 机器人回执等）：不建会话，不挂工具，单轮 completeSimple
        const rt = await getRuntime();
        const available = await rt.getAvailable();
        const want = cmd.payload.model;
        const model =
          (want && available.find((m) => m.provider === want.provider && m.id === want.modelId)) || available[0];
        if (!model) throw new Error("没有可用模型，请先在管理端配置模型供应商");
        const result = await rt.completeSimple(model, {
          systemPrompt:
            "你是 IM 群里的研发助理机器人。根据指令生成一句简短、自然、口语化的中文回复。" +
            "只输出回复正文：一两句话，不要引号、不要 Markdown、不要提及内部 ID/术语。",
          messages: [{ role: "user", content: cmd.payload.instruction, timestamp: Date.now() }],
        });
        const text = result.content
          .filter((block): block is { type: "text"; text: string } => block.type === "text")
          .map((block) => block.text)
          .join("")
          .trim();
        if (!text) throw new Error("模型未返回文本");
        respond(id, true, { text: text.slice(0, 300) });
        break;
      }
      case "session.prompt": {
        const ctl = await getOrRevive(cmd.payload.sessionId);
        if (!ctl) throw new Error(i18n.t("integration:session.missing", { id: cmd.payload.sessionId }));
        // prompt 是长任务：立即响应"已接受"，结果通过事件流推送
        void ctl.prompt(cmd.payload.text, cmd.payload.images).catch((err) => {
          emit({
            type: "host.error",
            message: i18n.t("integration:host.promptFailed", { error: String(err?.message ?? err) }),
          });
        });
        respond(id, true, { accepted: true });
        break;
      }
      case "session.continue": {
        const ctl = await getOrRevive(cmd.payload.sessionId);
        if (!ctl) throw new Error(i18n.t("integration:session.missing", { id: cmd.payload.sessionId }));
        // 与 prompt 一样只确认接纳；运行进度与结束仍由事件流推送
        void ctl.continueAfterGuard().catch((err) => {
          emit({
            type: "host.error",
            message: i18n.t("integration:host.promptFailed", { error: String(err?.message ?? err) }),
          });
        });
        respond(id, true, { accepted: true });
        break;
      }
      case "session.abort": {
        // 已休眠的会话没有可中止的运行：取消待决休眠并按成功收尾（幂等）
        hibernation.cancel(cmd.payload.sessionId);
        const ctl = sessions.get(cmd.payload.sessionId);
        if (ctl) {
          // abort 后工具调用链被掐断，挂起的权限/提问按拒绝/未答结清
          settlePendingForSession(cmd.payload.sessionId);
          await ctl.abort();
        }
        respond(id, true);
        break;
      }
      case "session.compact": {
        // 手动压缩：唤醒休眠会话（压缩结果随即写回会话文件）；引擎内部会先 abort 当前运行，
        // 过程与结果走 compaction_start/end 事件同步给渲染层
        const ctl = await getOrRevive(cmd.payload.sessionId);
        if (!ctl) throw new Error(i18n.t("integration:session.missing", { id: cmd.payload.sessionId }));
        const result = await ctl.compact(cmd.payload.customInstructions);
        respond(id, true, result);
        break;
      }
      case "session.setModel": {
        const ctl = await getOrRevive(cmd.payload.sessionId);
        if (!ctl) throw new Error(i18n.t("integration:session.missing", { id: cmd.payload.sessionId }));
        await ctl.setModel(cmd.payload.model);
        const context = ctl.contextUsage();
        if (context) emit({ type: "session.context", sessionId: cmd.payload.sessionId, snapshot: context });
        respond(id, true, ctl.info());
        break;
      }
      case "session.setThinkingLevel": {
        const ctl = await getOrRevive(cmd.payload.sessionId);
        if (!ctl) throw new Error(i18n.t("integration:session.missing", { id: cmd.payload.sessionId }));
        ctl.setThinkingLevel(cmd.payload.level);
        respond(id, true, ctl.info());
        break;
      }
      case "session.setPlanMode": {
        const ctl = await getOrRevive(cmd.payload.sessionId);
        if (!ctl) throw new Error(i18n.t("integration:session.missing", { id: cmd.payload.sessionId }));
        await ctl.setPlanMode(cmd.payload.enabled);
        respond(id, true, ctl.info());
        break;
      }
      case "session.setPermissionMode": {
        const ctl = await getOrRevive(cmd.payload.sessionId);
        if (!ctl) throw new Error(i18n.t("integration:session.missing", { id: cmd.payload.sessionId }));
        await ctl.setPermissionMode(cmd.payload.mode);
        respond(id, true, ctl.info());
        break;
      }
      case "session.dispose": {
        // 先结清该会话的待决权限/提问，再拆 controller——否则 beforeToolCall 永远悬停（评审 P1-1）
        hibernation.cancel(cmd.payload.sessionId);
        hibernated.delete(cmd.payload.sessionId);
        sessionCwd.delete(cmd.payload.sessionId);
        settlePendingForSession(cmd.payload.sessionId);
        const ctl = sessions.get(cmd.payload.sessionId);
        if (ctl) {
          await ctl.dispose();
          sessions.delete(cmd.payload.sessionId);
        }
        respond(id, true);
        break;
      }
      default: {
        const neverCmd: never = cmd;
        respond(id, false, undefined, i18n.t("integration:host.unknownCommand", { command: JSON.stringify(neverCmd) }));
      }
    }
  } catch (err) {
    respond(id, false, undefined, err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

transport.onCommand((command) => {
  void handleCommand(command).catch((err) => {
    emit({ type: "host.error", message: err instanceof Error ? err.message : String(err) });
  });
});

// 保持 SessionManager 引用，防止被 GC（pi 依赖它做持久化）
void SessionManager;

emit({ type: "ready" });
