/**
 * Spcode Harness 共享协议与类型。
 *
 * 通信拓扑：
 *   Renderer <—IPC(contextBridge)—> Main <—结构化克隆消息—> AgentHost(utilityProcess)
 *
 * 本文件只放纯类型与常量，禁止引入任何运行时依赖。
 */

// ---------------------------------------------------------------------------
// 模型
// ---------------------------------------------------------------------------

export interface ModelRef {
  provider: string;
  modelId: string;
}

export interface ModelInfo {
  provider: string;
  modelId: string;
  displayName: string;
  contextWindow: number;
  maxTokens: number;
  /** 支持思考档位，如 ["off","low","medium","high"];空数组表示不支持思考 */
  thinkingLevels: string[];
  /** 是否已有可用凭证 */
  available: boolean;
  /** 目录默认单价（USD / 1M tokens），仅作展示与新记录默认计价 */
  cost: ModelPriceRates;
  /** false = 自定义模型无法确定默认价，不能把 0 当成真实免费 */
  priceKnown: boolean;
}

/** 设置页「添加模型」表单载荷（models.addModel 命令） */
export interface AddCustomModelInput {
  provider: string;
  modelId: string;
  displayName?: string;
  contextWindow: number;
  /** 缺省沿用既有 131072；在线导入可显式使用预览中的保守默认值 */
  maxTokens?: number;
  reasoning: boolean;
  vision: boolean;
  /** 模型级系统消息角色；缺省表示保持已有配置，新模型等同 auto */
  systemMessageRole?: import("./models-overlay.js").SystemMessageRole;
}

/** 设置页新增 / 编辑自定义供应商；apiKey 只写入 auth.json，不进入模型目录文件。 */
export interface CustomProviderInput {
  /** 稳定标识，创建后不可修改 */
  provider: string;
  name: string;
  baseUrl: string;
  api: string;
  /** 新增时可选；编辑时空值表示保持现有凭证不变 */
  apiKey?: string;
}

/** 模型目录条目（models.catalog 响应元素） */
export interface CatalogModel {
  provider: string;
  modelId: string;
  displayName: string;
  reasoning: boolean;
  /** 编辑自定义模型时回填表单 */
  contextWindow: number;
  maxTokens?: number;
  vision: boolean;
  /** 实际请求协议与模型级系统消息角色显式配置 */
  api?: string;
  systemMessageRole?: import("./models-overlay.js").SystemMessageRole;
  /** 目录默认单价与定价可信状态 */
  cost: ModelPriceRates;
  priceKnown: boolean;
  /** pi 内置 / 官方补丁 / 用户自定义（手写 models.json 与 UI 添加都算） */
  source: import("./models-overlay.js").ModelSource;
  /** 仅 UI 添加（models.custom.json）的模型可经 UI 编辑 / 删除 */
  removable: boolean;
}

export interface CatalogProvider {
  provider: string;
  name: string;
  configured: boolean;
  /** 是否由设置页创建；仅这类供应商可编辑，删除时会同时移除目录条目 */
  custom: boolean;
  /** 自定义供应商的可编辑配置，不返回 apiKey */
  baseUrl?: string;
  api?: string;
  models: CatalogModel[];
}

/** 模型目录联网刷新状态（models.catalogSyncStatus 响应） */
/** 自定义供应商在线发现返回的安全元数据；不包含凭证或原始响应头。 */
export interface DiscoveredModel {
  id: string;
  displayName?: string;
  status?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  vision?: boolean;
}

export interface ModelDiscoveryResult {
  provider: string;
  models: DiscoveredModel[];
  warnings?: string[];
  truncated?: boolean;
}

export interface ModelImportResult {
  added: string[];
  skipped: string[];
}

export interface ModelCatalogSyncStatus {
  /** 最近一次成功联网检查的时间戳（ms）；null = 从未成功检查过 */
  lastSyncedAt: number | null;
  /** 最近一次联网检查失败的错误信息；null = 无失败 */
  lastError: string | null;
  /** 当前是否有刷新正在进行 */
  inProgress: boolean;
}

export * from "./image-hints.js";
export * from "./models-overlay.js";
export * from "./run-guard.js";

// ---------------------------------------------------------------------------
// 会话
// ---------------------------------------------------------------------------

export type SessionMode = "chat" | "project";

/** 图片附件（base64 内联，随 prompt 传给引擎；对应 pi 的 ImageContent） */
export interface ImageAttachment {
  name: string;
  mimeType: string;
  data: string;
}

/** 桌面原生图片菜单的操作结果；取消与失败（IPC reject）明确区分。 */
export type ImageContextMenuResult =
  | { type: "cancelled" }
  | { type: "copied" }
  | { type: "saved" | "opened"; path: string };

/** 第三屏文件菜单的目标：计划文件在 plans 目录，普通文件走会话工作区守卫。 */
export interface WorkspaceFileMenuInput {
  path: string;
  kind: "plan" | "file";
  /** 普通文件必填：主进程按注册表确定 cwd，渲染层不能自己指定目录 */
  sessionId?: string;
}

/** 桌面原生文件菜单的操作结果；取消与失败（IPC reject）明确区分。 */
export type WorkspaceFileMenuResult = { type: "cancelled" } | { type: "opened" | "copied" | "revealed"; path: string };

/**
 * 文件选择结果（IPC pickFiles，Markdown 输入模式「添加文件」用）：
 * - text：文本类文件（扩展名白名单+二进制唿探，≤200KB），渲染层发送时拼进消息文本
 * - image：图片，转 ImageAttachment 走图片附件通道
 * - rejected：二进制/超大/读取失败，渲染层提示并跳过
 */
export type PickedFile =
  | { kind: "text"; name: string; size: number; text: string }
  | { kind: "image"; name: string; mimeType: string; data: string }
  | { kind: "rejected"; name: string; size: number; reason: string };

/**
 * 输入框草稿（按会话持久化， ~/.spcode/composer-drafts.json）。
 * key：正式会话 = sessionId；未落盘的新会话 = "draft:<mode>:<cwd>" 稳定 key
 * （draft 会话对象被清理/重建后仍命中，点加号自动带出）。
 */
export interface ComposerDraft {
  text: string;
  attachments: ImageAttachment[];
  /** 文件附件（MD 模式；含文本内容，发送时拼进消息文本） */
  files: { name: string; size: number; text: string }[];
  /** 输入模式：纯文本 / Markdown */
  inputMode: "plain" | "markdown";
  updatedAt: number;
}

export interface SessionMeta {
  id: string;
  mode: SessionMode;
  /** 项目模式下的工作目录；聊天模式为临时目录 */
  cwd: string;
  title: string;
  titleKind?: "default" | "custom";
  model: ModelRef | null;
  thinkingLevel: string;
  createdAt: number;
  updatedAt: number;
}

/** 输入框下方项目上下文：非 Git 目录返回 null；branches 仅包含本地分支。 */
export interface ProjectGitInfo {
  /** 当前本地分支名；detached=true 时为 HEAD 的短提交号 */
  currentBranch: string;
  branches: string[];
  detached: boolean;
}

/**
 * 会话注册表条目（~/.spcode/sessions.json 的行项）：主进程持久化、渲染层/远程端镜像使用。
 * 评审 R3-C12：原在 main/session-registry.ts 定义、store.ts 手工镜像一份，现唯一事实源在这里。
 */
export interface SessionRegistryEntry extends SessionMeta {
  /** pi 会话文件路径（用于恢复），创建后回填 */
  sessionFile: string | null;
  /** 最近一次 TodoWrite 的全量清单（恢复会话时还原进度） */
  todos?: TodoItem[];
  /** 计划模式状态（恢复会话时随 session.open 传给宿主） */
  planMode?: boolean;
  /** 权限模式（按会话生效；缺省/new 会话取 settings.permissionMode） */
  permissionMode?: import("./permission.js").PermissionMode;
  /** WritePlan 落盘的 PLAN.md 路径（~/.spcode/plans/<id>.md），删会话时一并清理 */
  planFile?: string | null;
  /** Fork 来源会话 id（分叉会话才有；UI tooltip 标注用） */
  forkedFrom?: string;
}

/** 宿主 SessionController.info() 的返回类型（session.create/open/fork/setModel 等命令的响应） */
export interface SessionInfo {
  sessionId: string;
  sessionFile: string | null;
  planMode: boolean;
  /** 宿主当前是否仍在执行该会话；打开运行中会话时桌面据此初始化运行态 */
  running: boolean;
  /** 当前会话的权限模式（三档：总是询问/必要时询问/总不询问） */
  permissionMode: import("./permission.js").PermissionMode;
  /** 沙盒状态：active=内核边界生效；disabled=用户关闭；unavailable=平台/依赖不满足 */
  sandbox: { state: "active" | "disabled" | "unavailable"; reason?: string };
  model: ModelRef | null;
  thinkingLevel: string;
  supportedThinkingLevels: string[];
}

// ---------------------------------------------------------------------------
// Token 用量与模型计价（与 pi 的 usage / cost 结构对齐）
// ---------------------------------------------------------------------------

/** 四类 token 的单价，统一为 USD / 1M tokens。 */
export interface ModelPriceRates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type ModelPricingOverrides = Record<string, ModelPriceRates>;

/** 设置文件中的单价表清洗：非法条目整项丢弃，显式四项全 0 是合法的免费配置。 */
export function sanitizeModelPricing(input: unknown): ModelPricingOverrides {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const out: ModelPricingOverrides = {};
  for (const [rawKey, rawRates] of Object.entries(input)) {
    const key = rawKey.trim();
    if (!key || key.includes("\0") || key.length > 512 || !rawRates || typeof rawRates !== "object") continue;
    const value = rawRates as Partial<Record<keyof ModelPriceRates, unknown>>;
    const rates = Object.fromEntries(
      (["input", "output", "cacheRead", "cacheWrite"] as const).map((field) => [field, value[field]]),
    ) as Record<keyof ModelPriceRates, unknown>;
    if (Object.values(rates).some((n) => typeof n !== "number" || !Number.isFinite(n) || n < 0)) continue;
    out[key] = rates as ModelPriceRates;
  }
  return out;
}

export function hasNonzeroPrice(rates: ModelPriceRates | null | undefined): boolean {
  return !!rates && rates.input + rates.output + rates.cacheRead + rates.cacheWrite > 0;
}

export interface UsageSample {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costInput: number;
  costOutput: number;
  costCacheRead: number;
  costCacheWrite: number;
  costTotal: number;
}

export interface UsageRecord extends UsageSample {
  sessionId: string;
  model: ModelRef;
  timestamp: number;
  /** 新记录的成本来源；旧 JSONL 无此字段时按历史已知成本处理。 */
  costBasis?: "engine" | "custom" | "unpriced";
  /** 会话内真实模型调用来源，便于审计辅助消耗。 */
  source?: "conversation" | "compaction" | "distill" | "title";
}

export interface UsageAggregate extends UsageSample {
  count: number;
  /** 有 token 消耗但无法定价的记录数；>0 时总成本不完整。 */
  unpricedCount?: number;
}

/** 主进程账本返回的权威会话快照；revision 用于拒绝异步竞态中的旧快照。 */
export interface SessionUsageSnapshot {
  usage: UsageAggregate;
  revision: number;
}

/** pi AgentSession.getContextUsage() 的 UI 投影；与计费 usage 完全分离。 */
export interface ContextUsageSnapshot {
  /** null = 引擎暂时没有可信值（如恢复一个刚压缩、尚无新请求的会话），不等于 0 */
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
  /** true = 来自 compaction_end.estimatedTokensAfter 或投影估算 */
  estimated?: boolean;
  /** 本地分项估算；与 provider 总量来源分离，不强行凑平 */
  details?: import("./context.js").ContextDetails;
}

/** 按四类 token 与单价计算一条 usage 的成本（不改 token 原始值）。 */
export function priceUsageSample<T extends UsageSample>(sample: T, rates: ModelPriceRates): T {
  const costInput = (rates.input * sample.input) / 1_000_000;
  const costOutput = (rates.output * sample.output) / 1_000_000;
  const costCacheRead = (rates.cacheRead * sample.cacheRead) / 1_000_000;
  const costCacheWrite = (rates.cacheWrite * sample.cacheWrite) / 1_000_000;
  return {
    ...sample,
    costInput,
    costOutput,
    costCacheRead,
    costCacheWrite,
    costTotal: costInput + costOutput + costCacheRead + costCacheWrite,
  };
}

/** 新 usage 的产生时定价：用户覆盖 > 引擎非零目录价 > 已知零价 / 未定价。 */
export function resolveUsageRecordPricing(
  record: UsageRecord,
  options: { override?: ModelPriceRates; defaultRates?: ModelPriceRates; defaultKnown: boolean },
): UsageRecord {
  if (options.override) return { ...priceUsageSample(record, options.override), costBasis: "custom" };
  if (record.costTotal === 0 && hasNonzeroPrice(options.defaultRates)) {
    return { ...priceUsageSample(record, options.defaultRates!), costBasis: "engine" };
  }
  if (record.costTotal > 0 || options.defaultKnown) return { ...record, costBasis: "engine" };
  return { ...record, costBasis: "unpriced" };
}

// ---------------------------------------------------------------------------
// 权限
// ---------------------------------------------------------------------------

import type { PermissionMode, PermissionRequest, ProjectPermissionRule } from "./permission.js";
import { DEFAULT_PERMISSION_MODE } from "./permission.js";

export type { ContextDetails, ContextMeasure, ContextPart } from "./context.js";
/**
 * 权限裁决矩阵下沉到 permission.ts（纯函数，宿主与主进程共用）：
 * 模式只管"问不问"，沙盒只管"拦不拦"，逃生舱是三档共用的唯一人工确认点。
 */
export type {
  DecidePermissionInput,
  PermissionGrantSelector,
  PermissionMode,
  PermissionReplyResult,
  PermissionRequest,
  PermissionScope,
  PermissionVerdict,
  ProjectPermissionRule,
  ToolRisk,
} from "./permission.js";
export {
  BYPASS_DISABLED_REASON,
  DEFAULT_PERMISSION_MODE,
  decidePermissionMatrix,
  deriveProjectPermissionRule,
  deriveProjectPermissionRules,
  matchesPermissionSelector,
  matchesProjectPermissionRule,
  matchesProjectPermissionRules,
  normalizePermissionMode,
  normalizeProjectCwd,
  PERMISSION_MODES,
  permissionModeLabel,
  permissionScopes,
} from "./permission.js";
export type {
  TaskActivity,
  TaskActivityStatus,
  TaskActivityUsage,
  TaskArtifact,
  TaskBudgetRequest,
  TaskInput,
  TaskLimits,
  TaskResult,
  TaskRole,
  TaskStatus,
  TaskToolEvidence,
  TaskUsage,
} from "./task-runtime.js";
export {
  DEFAULT_TASK_LIMITS,
  normalizeTaskActivity,
  normalizeTaskLimits,
  TASK_ACTIVITY_SUMMARY_MAX_CHARS,
  TASK_SUMMARY_MAX_TOKENS,
} from "./task-runtime.js";

// ---------------------------------------------------------------------------
// 结构化提问（AskUserQuestion 工具走这条通道）
// ---------------------------------------------------------------------------

import type { QuestionAnswers, QuestionRequest } from "./questions.js";

export type { QuestionAnswer, QuestionAnswers, QuestionItem, QuestionOption, QuestionRequest } from "./questions.js";
export {
  buildQuestionAnswers,
  dismissQuestionAnswers,
  formatQuestionAnswer,
  formatQuestionAnswers,
  validateQuestionAnswers,
} from "./questions.js";

// ---------------------------------------------------------------------------
// 待办（TodoWrite 工具状态）
// ---------------------------------------------------------------------------

export interface TodoItem {
  content: string;
  activeForm?: string;
  status: "pending" | "in_progress" | "completed";
}

/** 会话注册表/远程快照共用的 Todo 清洗：非法项剔除，存量坏数据不影响会话加载。 */
export function sanitizeTodoItems(input: unknown): TodoItem[] {
  if (!Array.isArray(input)) return [];
  return input.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const value = item as { content?: unknown; activeForm?: unknown; status?: unknown };
    if (typeof value.content !== "string" || !value.content.trim()) return [];
    if (value.status !== "pending" && value.status !== "in_progress" && value.status !== "completed") return [];
    return [
      {
        content: value.content,
        ...(typeof value.activeForm === "string" && value.activeForm.trim() ? { activeForm: value.activeForm } : {}),
        status: value.status,
      },
    ];
  });
}

// ---------------------------------------------------------------------------
// Agent Host 协议（Main ↔ utilityProcess）
// ---------------------------------------------------------------------------

export type HostCommand =
  | { type: "locale.set"; payload: { locale: import("./i18n/types.js").Locale } }
  | {
      id: string;
      type: "session.create";
      payload: {
        sessionId: string;
        mode: SessionMode;
        cwd: string;
        model?: ModelRef;
        thinkingLevel?: string /** 定时任务等场景：关闭标题自动化（标题由调用方指定） */;
        noTitleAutomation?: boolean;
        /** 权限模式；缺省取主进程设置里的新会话默认值 */
        permissionMode?: import("./permission.js").PermissionMode;
      };
    }
  | {
      id: string;
      type: "session.open";
      payload: {
        sessionId: string;
        sessionFile: string;
        cwd: string /** 注册表里的计划模式状态（主进程注入，用于恢复计划态） */;
        planMode?: boolean;
        /** 注册表里的权限模式（主进程注入，用于恢复档位） */
        permissionMode?: import("./permission.js").PermissionMode;
      };
    }
  | {
      id: string;
      /** Fork 会话：复制源会话的完整上下文到新会话（新 id），两会话从此独立演进 */
      type: "session.fork";
      payload: {
        sourceSessionId: string;
        newSessionId: string;
        /** 新会话标题（缺省由主进程生成「<源标题> · 分叉」） */
        title?: string;
        /** 缺省继承源会话 */
        model?: ModelRef;
        thinkingLevel?: string;
        planMode?: boolean;
        /** 缺省继承源会话的权限模式 */
        permissionMode?: import("./permission.js").PermissionMode;
        /** 以下字段由主进程从注册表补全，渲染层不传 */
        sourceSessionFile?: string;
        cwd?: string;
        mode?: SessionMode;
      };
    }
  | { id: string; type: "session.prompt"; payload: { sessionId: string; text: string; images?: ImageAttachment[] } }
  /** 用户在运行保护错误卡上明确选择继续；通过 AgentSession 开启新的受保护运行 */
  | { id: string; type: "session.continue"; payload: { sessionId: string } }
  | {
      id: string;
      /** 导出会话上下文（handoff）：落盘 transcript.md + session.jsonl + handoff.md，返回接力提示词 */
      type: "session.exportContext";
      payload: {
        sessionId: string;
        /** 以下字段由主进程从注册表补全，渲染层不传 */
        sessionFile?: string;
        cwd?: string;
        title?: string;
      };
    }
  | { id: string; type: "session.setPlanMode"; payload: { sessionId: string; enabled: boolean } }
  /** 切换当前会话的权限模式（三档；运行中切换立即生效） */
  | {
      id: string;
      type: "session.setPermissionMode";
      payload: { sessionId: string; mode: import("./permission.js").PermissionMode };
    }
  | { id: string; type: "session.abort"; payload: { sessionId: string } }
  | {
      id: string;
      /** 手动压缩上下文（引擎会先 abort 当前运行；压缩过程走 compaction_start/end 事件） */
      type: "session.compact";
      payload: { sessionId: string };
    }
  | { id: string; type: "session.setModel"; payload: { sessionId: string; model: ModelRef } }
  | { id: string; type: "session.setThinkingLevel"; payload: { sessionId: string; level: string } }
  | { id: string; type: "session.dispose"; payload: { sessionId: string } }
  | {
      id: string;
      /** 非活动会话宿主侧休眠：宽限期后释放 AgentSession；运行中的会话会被拒绝 */
      type: "session.hibernate";
      payload: { sessionId: string };
    }
  | {
      id: string;
      /** 唤醒（幂等）：宿主已有实例直接返回 info，否则按 sessionFile 恢复并回放历史 */
      type: "session.activate";
      payload: {
        sessionId: string;
        sessionFile: string;
        cwd: string;
        planMode?: boolean;
        permissionMode?: import("./permission.js").PermissionMode;
      };
    }
  | {
      id: string;
      /** 手机远程历史：读取活跃实例，或按墓碑/sessionFile 恢复后返回权威消息 */
      type: "session.history";
      payload: {
        sessionId: string;
        sessionFile?: string;
        cwd: string;
        planMode?: boolean;
        permissionMode?: import("./permission.js").PermissionMode;
      };
    }
  | { id: string; type: "models.list" }
  | { id: string; type: "models.catalog" }
  /** 模型页「刷新模型目录」按钮：强制联网刷新所有已配置供应商的 pi 远程目录补丁 */
  | { id: string; type: "models.refreshCatalog" }
  /** 用户显式获取自定义供应商的在线模型列表；只读，不写配置 */
  | { id: string; type: "models.discoverModels"; payload: { provider: string } }
  /** 批量导入已选模型；已有 ID 跳过，单次原子写入 */
  | { id: string; type: "models.importModels"; payload: { provider: string; models: AddCustomModelInput[] } }
  /** 查询最近一次模型目录联网刷新的状态（时间/错误/进行中） */
  | { id: string; type: "models.catalogSyncStatus" }
  /** 设置页「自动检查模型目录更新」开关下发（主进程 → 宿主） */
  | { type: "modelCatalog.setAutoSync"; payload: { enabled: boolean } }
  /** 设置页「添加模型」：追加到 models.custom.json（同 id 覆盖），仅 UI 自定义模型可删 */
  | { id: string; type: "models.addModel"; payload: AddCustomModelInput }
  /** 仅允许删除 models.custom.json 里声明的自定义模型；内置/官方补丁模型返回错误 */
  | { id: string; type: "models.removeModel"; payload: { provider: string; modelId: string } }
  /** 新增 / 编辑完整自定义供应商；ID 创建后固定，密钥单独走 auth.json */
  | { id: string; type: "models.addProvider"; payload: CustomProviderInput }
  | { id: string; type: "models.updateProvider"; payload: CustomProviderInput }
  /** 自定义供应商删除目录与本地凭证；内置 / 手写供应商仅删除本地凭证，移出已配置分组 */
  | { id: string; type: "models.removeProvider"; payload: { provider: string } }
  | { id: string; type: "memory.read" }
  /**
   * 沙盒运行状态查询（设置页可观测性）：返回内核边界是否真的生效、不可用的原因。
   * 会惰性触发 SandboxManager 初始化（首次约 1–2s），调用方需带超时。
   */
  | { id: string; type: "sandbox.status" }
  /** AI 生成主题：可选指定模型与明暗基底（默认跟随当前主题） */
  | { id: string; type: "theme.generate"; payload: { description: string; model?: ModelRef; base?: "light" | "dark" } }
  | { type: "memory.setDistillEnabled"; payload: { enabled: boolean } }
  /** 子代理偏好三档下发（设置页变更后推送；宿主就绪时重推）；活跃会话下一回合热更新工具集 */
  | { type: "subagent.setMode"; payload: { mode: SubagentMode } }
  /** 网络代理配置下发；主进程与宿主分别配置各自 Node 网络栈，活跃会话的新请求即时生效 */
  | { type: "proxy.setConfig"; payload: { config: import("./proxy.js").NetworkProxySettings } }
  /** 高级搜索配置下发（设置页变更后推送；宿主就绪时重推） */
  | { type: "search.setAdvancedConfig"; payload: { config: AdvancedSearchConfig | null } }
  /** WebFetch 抓取后端配置下发（设置页变更后推送；宿主就绪时重推）。工具逐次调用实时读取，活跃会话即时生效 */
  | { type: "webfetch.setConfig"; payload: { config: WebFetchConfig | null } }
  /** 内置技能配置下发（设置页变更后推送；宿主就绪时重推）。配置完整的技能热进活跃工具集 */
  | { type: "skills.setConfig"; payload: { skills: SkillsSettings } }
  /** 沙盒设置下发（设置页变更后推送；宿主就绪时重推）。活跃会话的下一条命令即时生效 */
  | { type: "sandbox.setConfig"; payload: { config: SandboxSettings } }
  /** MCP 服务器配置下发（设置页变更后推送；宿主就绪时重推）。对已创建会话不生效，新会话生效 */
  | { type: "mcp.setServers"; payload: { servers: Record<string, McpServerConfig> } }
  /**
   * 压缩设置下发（设置页变更后推送；宿主就绪时重推）。
   * 与沙盒执行器相同：每次调用都读取最新配置，活跃会话即时生效。
   */
  | { type: "compaction.setConfig"; payload: { config: CompactionSettings } }
  /** 模型单价覆盖下发；只影响下发后新产生的 usage，不回算历史账本 */
  | { type: "pricing.setConfig"; payload: { config: ModelPricingOverrides } }
  | { id: string; type: "auth.setApiKey"; payload: { provider: string; apiKey: string } }
  | { id: string; type: "auth.listProviders" }
  /** 每次任务运行的模型回合上限；主进程变更后实时下发 */
  | { type: "runGuard.setConfig"; payload: { maxTurns: number } }
  | { type: "permission.reply"; payload: { requestId: string; approved: boolean } }
  /** 撤销免审批：递增策略版本、结清待决请求；不回滚已发生的副作用 */
  | { type: "permission.revoke"; payload: { sessionId?: string; revision: number } }
  /** 子任务预算上限下发；只能收紧默认值，不能解除有限上限 */
  | { type: "task.setLimits"; payload: { limits: Partial<import("./task-runtime.js").TaskLimits> } }
  | { type: "question.reply"; payload: { requestId: string; answers: QuestionAnswers } }
  | { type: "shutdown" };

export type HostEvent =
  | { type: "ready" }
  | { type: "locale.changed"; locale: import("./i18n/types.js").Locale }
  | { type: "response"; id: string; success: boolean; data?: unknown; error?: string }
  | { type: "session.event"; sessionId: string; event: unknown }
  | {
      type: "session.history";
      sessionId: string;
      messages: unknown[];
      /** 恢复会话时的上下文环初始值（投影中最后一条有效 assistant usage；压缩点之前的已作废为 null） */
      lastUsage?: UsageRecord | null;
      /** 恢复会话时的引擎上下文快照；与 lastUsage 计费记录无关 */
      contextUsage?: ContextUsageSnapshot | null;
    }
  | { type: "session.usage"; sessionId: string; usage: UsageRecord }
  /** 主进程账本落盘后的权威会话聚合；渲染层据此恢复历史并避免本地重复累计 */
  | { type: "session.usage.summary"; sessionId: string; snapshot: SessionUsageSnapshot }
  /** 引擎权威上下文占用；只由主会话投影驱动，辅助模型调用永不影响 */
  | { type: "session.context"; sessionId: string; snapshot: ContextUsageSnapshot }
  /** 沙盒设置变化后的当前状态；renderer 更新活跃会话的权限菜单警示 */
  | {
      type: "session.sandbox";
      sessionId: string;
      sandbox: SessionInfo["sandbox"];
    }
  | { type: "session.todo"; sessionId: string; todos: TodoItem[] }
  /** 子任务活动快照（宿主 Task 运行期间按 taskId 覆盖式下发；仅桌面消费，远程端安全忽略） */
  | { type: "session.task"; sessionId: string; task: import("./task-runtime.js").TaskActivity }
  /** 运行保护暂停；渲染层在随后的 agent_settled 落持久错误卡 */
  | { type: "session.runGuard"; sessionId: string; pause: import("./run-guard.js").RunGuardPause }
  /** AI 通过 RenameSession 工具主动起的会话标题 */
  | { type: "session.renamed"; sessionId: string; title: string }
  /** 手机端切换已有会话模型后，主进程广播权威模型与思考档位，双端同步 */
  | {
      type: "session.model";
      sessionId: string;
      model: ModelRef | null;
      thinkingLevel: string;
      supportedThinkingLevels: string[];
    }
  /** 用户点击系统通知：渲染层定位到对应会话（不弹全局审批框） */
  | { type: "session.focus"; sessionId: string }
  /** 计划模式开关变化（用户在 Composer 切换 / ExitPlanMode 批准后关闭） */
  | { type: "session.planmode"; sessionId: string; enabled: boolean }
  /** 权限模式变化（主进程据此持久化到注册表，重开会话据此恢复档位） */
  | {
      type: "session.permissionmode";
      sessionId: string;
      mode: import("./permission.js").PermissionMode;
    }
  /** WritePlan 工具落盘了计划文件（主进程回填 planFile 用） */
  | { type: "session.plan"; sessionId: string; path: string }
  | { type: "permission.request"; request: PermissionRequest }
  /**
   * 权限请求已在任一端裁决（远程控制 M3 双端撤卡）：另一端据此关闭同 requestId 的批准卡。
   * by = 裁决来源端（"local" 桌面 / "remote" 远程设备）；由主进程在 replyPermission 成功后广播
   */
  | { type: "permission.resolved"; requestId: string; approved: boolean; by: "local" | "remote" }
  | { type: "question.request"; request: QuestionRequest }
  /** 提问已被结清（回答/超时/会话终结）：渲染层与主进程据此撤下提问卡（评审 R3-C11） */
  | { type: "question.resolved"; requestId: string }
  /** 会话错误定时重试列表变化（全量小快照，避免双端对账） */
  | { type: "runRetry.changed"; retries: ScheduledRunRetry[] }
  /** 会话注册表发生变化（如定时任务新建会话）：渲染进程应重新拉取列表 */
  | { type: "sessions.changed" }
  /** 定时任务触发：已为其创建会话并注入 prompt */
  | { type: "schedule.fired"; taskId: string; name: string; sessionId: string }
  /** fatal=true 表示宿主进程已退出（渲染层据此置 hostReady=false）；普通错误（如 prompt 失败）不影响就绪态 */
  | { type: "host.error"; message: string; fatal?: boolean };

// ---------------------------------------------------------------------------
// 会话上下文导出（handoff）
// ---------------------------------------------------------------------------

/** session.exportContext 的返回：导出目录与三件套路径 + 可直接复制到剪贴板的接力提示词 */
export interface ExportContextResult {
  /** 导出目录（~/.spcode/exports/<slug>-<ts>/） */
  dir: string;
  /** 人类可读对话记录（Markdown） */
  transcriptPath: string;
  /** pi 原始会话文件整份复制（含所有分支/compaction/usage） */
  jsonlPath: string;
  /** 接力提示词落盘路径（与 promptText 同内容，剪贴板失败时的兜底） */
  promptPath: string;
  /** 接力提示词全文（渲染层复制到剪贴板） */
  promptText: string;
  stats: { messages: number; chars: number };
}

// ---------------------------------------------------------------------------
// 会话搜索
// ---------------------------------------------------------------------------

export interface SessionSearchHit {
  role: "user" | "assistant";
  timestamp: number;
  /** 命中处前后各约 40 字的上下文摘要 */
  snippet: string;
}

/** 一条搜索命中（会话级）：标题命中或正文命中；渲染进程按 id 关联本地注册表条目 */
export interface SessionSearchResultItem {
  id: string;
  titleMatch: boolean;
  hits: SessionSearchHit[];
}

// ---------------------------------------------------------------------------
// 定时任务
// ---------------------------------------------------------------------------

/** 厂商配额查询结果（QuotaService → 渲染层配额页/Composer 圆环；评审 R3-C12 下沉） */
export interface QuotaLimit {
  /** 行标签：每日额度 / 每周额度 / 余额… */
  label: string;
  /** 已用百分比 0-100；null 表示无进度（如余额文本行） */
  usedPercent: number | null;
  /** 右侧主文本（如 "45%" / "¥32.50"） */
  text: string | null;
  /** 重置时间或补充说明（如 "21:21" / "10月22日"） */
  resetText: string | null;
}

export interface QuotaInfo {
  provider: string;
  label: string;
  configured: boolean;
  plan: string | null;
  limits: QuotaLimit[];
  updatedAt: number;
  error?: string;
}

/** 用量账本按日聚合行（usage-ledger summarize 的返回元素） */
export interface DailyUsage {
  date: string;
  total: UsageAggregate;
  byModel: Record<string, UsageAggregate>;
}

// ---------------------------------------------------------------------------
// 定时任务
// ---------------------------------------------------------------------------

/** 错误卡预定的会话重试；到点重新发送原指令，模型层仍走正常自动重试。 */
export interface ScheduledRunRetry {
  id: string;
  sessionId: string;
  text: string;
  images?: ImageAttachment[];
  runAt: number;
  createdAt: number;
  /** 仅宿主派发失败时计数；最多补派 3 次，会话忙时顺延不计数 */
  dispatchAttempts?: number;
}

export type ScheduledRunRetryInput = Pick<ScheduledRunRetry, "sessionId" | "text" | "images" | "runAt">;

export type ScheduleFrequency = "once" | "hourly" | "daily" | "weekday" | "weekly";

/** 定时任务默认无人值守运行；用户可在任务表单改成总是/必要时询问。 */
export const DEFAULT_SCHEDULE_PERMISSION_MODE: PermissionMode = "never";

/** 触发目标：新建聊天/项目会话，或复用指定已有会话 */
export type ScheduleTarget =
  | { kind: "chat" }
  | { kind: "project"; cwd: string }
  | { kind: "session"; sessionId: string };

export interface ScheduleTask {
  id: string;
  name: string;
  prompt: string;
  /** 每次触发随指令发送的图片；旧任务缺省为无附件 */
  images?: ImageAttachment[];
  /** 触发时应用的权限模式；旧任务缺省也按无人值守的 never 执行 */
  permissionMode?: PermissionMode;
  /** 缺省/null = 触发时跟随 PC 默认模型；旧任务无此字段保持原行为 */
  model?: ModelRef | null;
  target: ScheduleTarget;
  frequency: ScheduleFrequency;
  /** 0-23（once 不用） */
  hour: number;
  /** 0-59 */
  minute: number;
  /** 0-6，0=周日（weekly 用） */
  weekday?: number;
  /** once 专用：触发时间戳（毫秒） */
  runAt?: number;
  enabled: boolean;
  lastRunAt?: number;
  lastStatus?: "ok" | "error";
  lastError?: string;
  createdAt: number;
}

/** 新建/编辑定时任务的输入（id/运行状态由系统维护） */
export type ScheduleTaskInput = Omit<ScheduleTask, "id" | "createdAt" | "lastRunAt" | "lastStatus" | "lastError">;

/**
 * 下一次实际触发时间（本地时间）。已到点但尚未被 tick 占位时返回 now，
 * 表示“即将补跑”；停用、已完成的一次性任务返回 null。
 */
export function nextScheduleRunAt(task: ScheduleTask, nowMs = Date.now()): number | null {
  if (!task.enabled) return null;
  const now = new Date(nowMs);
  const last = task.lastRunAt ?? 0;

  if (task.frequency === "once") {
    if (!task.runAt || !Number.isFinite(task.runAt) || last >= task.runAt) return null;
    return task.runAt > nowMs ? task.runAt : nowMs;
  }

  if (task.frequency === "hourly") {
    const slot = new Date(now);
    slot.setMinutes(task.minute, 0, 0);
    slot.setMilliseconds(0);
    if (nowMs >= slot.getTime() && last < slot.getTime()) return nowMs;
    if (slot.getTime() > nowMs) return slot.getTime();
    slot.setHours(slot.getHours() + 1);
    return slot.getTime();
  }

  for (let offset = 0; offset <= 7; offset++) {
    const slot = new Date(now);
    slot.setDate(now.getDate() + offset);
    slot.setHours(task.hour, task.minute, 0, 0);
    const day = slot.getDay();
    if (task.frequency === "weekday" && (day === 0 || day === 6)) continue;
    if (task.frequency === "weekly" && day !== (task.weekday ?? 1)) continue;
    if (slot.getTime() > nowMs) return slot.getTime();
    if (offset === 0 && last < slot.getTime()) return nowMs;
  }
  return null;
}

/** 列表用相对时间：例如“下次执行：3 小时后”；精确时间由 UI 的 title/次级文本补充。 */
export function describeNextScheduleRun(task: ScheduleTask, nowMs = Date.now()): string | null {
  const next = nextScheduleRunAt(task, nowMs);
  if (next === null) return null;
  const diff = Math.max(0, next - nowMs);
  const relative = new Intl.RelativeTimeFormat(getLocale(), { numeric: "always" });
  let time: string;
  if (diff < 60_000) time = i18n.t("common:schedule.imminent");
  else if (diff < 3_600_000) time = relative.format(Math.max(1, Math.round(diff / 60_000)), "minute");
  else if (diff < 86_400_000) time = relative.format(Math.round(diff / 3_600_000), "hour");
  else if (diff < 7 * 86_400_000) time = relative.format(Math.round(diff / 86_400_000), "day");
  else {
    time = new Intl.DateTimeFormat(getLocale(), {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(next);
  }
  return i18n.t("common:schedule.nextRun", { time });
}

/** 人性化周期描述（UI 与通知同口径——评审 P2-5：收敛原 scheduler/SchedulePage 双实现） */
export function describeSchedule(task: ScheduleTask): string {
  const hm = `${String(task.hour).padStart(2, "0")}:${String(task.minute).padStart(2, "0")}`;
  switch (task.frequency) {
    case "once":
      return task.runAt
        ? i18n.t("common:schedule.onceAt", {
            time: new Intl.DateTimeFormat(getLocale(), {
              month: "numeric",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            }).format(new Date(task.runAt)),
          })
        : i18n.t("common:schedule.once");
    case "hourly":
      return i18n.t("common:schedule.hourly", { minute: task.minute });
    case "daily":
      return i18n.t("common:schedule.daily", { time: hm });
    case "weekday":
      return i18n.t("common:schedule.weekday", { time: hm });
    case "weekly": {
      const weekday = task.weekday ?? 1;
      const weekdayNames = [
        "common:schedule.weekdays.0",
        "common:schedule.weekdays.1",
        "common:schedule.weekdays.2",
        "common:schedule.weekdays.3",
        "common:schedule.weekdays.4",
        "common:schedule.weekdays.5",
        "common:schedule.weekdays.6",
      ] as const;
      return i18n.t("common:schedule.weekly", { weekday: i18n.t(weekdayNames[weekday] ?? weekdayNames[1]), time: hm });
    }
  }
}

/** 兜底标题清洗：压平换行/多余空白，截断到 30 字（Finch 同款思路：首条用户消息推导） */
export function cleanSessionTitle(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 30);
}

/** 取路径最后一段（跨平台：同时认 / 与 \——渲染进程没有 node:path，统一从这里拿） */
export function baseName(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

/** 工作区可预览位图扩展名→MIME（主进程 readWorkspaceImage 校验真实签名；SVG 等不在此列，走文本预览） */
export const IMAGE_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
};

/** 按扩展名判断路径是否为可进灯箱的位图（大小写不敏感；渲染层据此把图片点击路由到全屏预览） */
export function imageMimeOfPath(p: string): string | undefined {
  const name = baseName(p);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return undefined;
  return IMAGE_MIME_BY_EXTENSION[name.slice(dot).toLowerCase()];
}

/** 分布式 Omit：调用侧构造命令时省略 id（由通道层补发） */
export type HostCommandInput = HostCommand extends infer C
  ? C extends { id: string }
    ? Omit<C, "id"> & { id?: string }
    : never
  : never;

// ---------------------------------------------------------------------------
// Renderer ↔ Main IPC 通道名
// ---------------------------------------------------------------------------

export interface WindowChromeState {
  platform: string;
  fullScreen: boolean;
}

export type WindowCloseAction = "quit" | "minimize" | "cancel";

/** 操作系统登录项的真实状态；不以本地 JSON 代替 OS 状态。 */
export interface AutoLaunchStatus {
  supported: boolean;
  openAtLogin: boolean;
  macStatus?: "not-registered" | "enabled" | "requires-approval" | "not-found";
  /** Windows 注册项存在，但被任务管理器/系统设置停用 */
  windowsDeactivated?: boolean;
  reason?: "unsupported-platform" | "not-packaged";
  error?: string;
}

/** 从主进程（菜单栏/通知等原生入口）请求渲染层打开的设置页 */
export type SettingsNavigationTarget = "usage";

export const IPC = {
  /** renderer -> main (invoke)，payload 为 HostCommand（id 由 main 补发也可） */
  hostCommand: "spcode:host-command",
  /** main -> renderer，payload 为 HostEvent */
  hostEvent: "spcode:host-event",
  /** renderer -> main：权限确认回复 */
  permissionReply: "spcode:permission-reply",
  permissionRevoke: "spcode:permission-revoke",
  /** renderer -> main：结构化提问回复 */
  questionReply: "spcode:question-reply",
  /** renderer -> main (invoke)：会话注册表列表/删除 */
  listSessions: "spcode:list-sessions",
  removeSession: "spcode:remove-session",
  /** renderer -> main (invoke)：用量聚合查询（days 可选）/ 厂商配额查询 */
  usageSummary: "spcode:usage-summary",
  /** main -> renderer (invoke)：指定会话的权威用量快照 */
  usageSession: "spcode:usage-session",
  usageAggregate: "spcode:usage-aggregate",
  quotaQuery: "spcode:quota-query",
  /** renderer -> main (invoke)：沙盒运行状态（是否真的启用内核边界/不可用原因） */
  sandboxStatus: "spcode:sandbox-status",
  /** renderer -> main (invoke)：字体与主题文件操作 */
  pickFontFile: "spcode:pick-font-file",
  getFontData: "spcode:get-font-data",
  pickThemeFile: "spcode:pick-theme-file",
  /** renderer -> main (invoke)：选择项目文件夹 / 图片附件 / 任意文件（MD 输入模式） */
  pickDirectory: "spcode:pick-directory",
  pickImages: "spcode:pick-images",
  imageContextMenu: "spcode:image-context-menu",
  pickFiles: "spcode:pick-files",
  /** renderer -> main (invoke)：读取 plans 目录直接子级的 PLAN.md */
  planRead: "spcode:plan-read",
  /** renderer -> main (invoke)：右侧工作区面板预览——只读会话 cwd 内的文本文件，凭证/过大/二进制均拒 */
  workspaceFileRead: "spcode:workspace-file-read",
  /** renderer -> main (invoke)：第三屏文件右键菜单——默认应用打开 / 复制路径 / 在文件管理器中显示 */
  workspaceFileMenu: "spcode:workspace-file-menu",
  /** renderer -> main (invoke)：Markdown 内本地位图预览，按所属文档目录解析并复用工作区路径守卫 */
  workspaceImageRead: "spcode:workspace-image-read",
  /** renderer -> main (invoke)：输入框草稿全量读/写（渲染层防抖保存） */
  getComposerDrafts: "spcode:get-composer-drafts",
  setComposerDrafts: "spcode:set-composer-drafts",
  /** renderer -> main (invoke)：在 Finder/资源管理器中显示路径 */
  revealPath: "spcode:reveal-path",
  /** renderer -> main (invoke)：读取/写入应用设置 */
  getSettings: "spcode:get-settings",
  setSettings: "spcode:set-settings",
  /** Windows/macOS 开机启动：读取与设置系统登录项 */
  autoLaunchStatus: "spcode:auto-launch-status",
  autoLaunchSetEnabled: "spcode:auto-launch-set-enabled",
  /** 应用版本号（设置页更新通道开关展示默认值用） */
  getAppVersion: "spcode:get-app-version",
  /** renderer -> main (invoke)：高级搜索配置测试连接（发真实请求验证） */
  searchTest: "spcode:search-test",
  /** renderer -> main (invoke)：WebFetch 抓取后端测试连接（发真实请求验证） */
  webFetchTest: "spcode:webfetch-test",
  /** renderer -> main (invoke)：生图技能「测试生成」（发真实请求生成一张测试图） */
  imageGenTest: "spcode:image-gen-test",
  /** renderer -> main (invoke)：会话标题+正文全文搜索 */
  searchSessions: "spcode:search-sessions",
  /** renderer -> main (invoke)：输入框下方项目 Git 状态与本地分支切换 */
  projectGitInfo: "spcode:project-git-info",
  projectGitSwitch: "spcode:project-git-switch",
  /** renderer -> main (invoke)：会话 git 改动查看/还原（评审 R3-F2） */
  sessionGitState: "spcode:session-git-state",
  sessionGitDiff: "spcode:session-git-diff",
  sessionGitRevert: "spcode:session-git-revert",
  /** renderer -> main (invoke)：远程控制状态/开关/配对/解绑 */
  remoteStatus: "spcode:remote-status",
  remoteSetEnabled: "spcode:remote-set-enabled",
  remoteRegeneratePairing: "spcode:remote-regenerate-pairing",
  remoteUnpairDevice: "spcode:remote-unpair-device",
  remoteRelayTest: "spcode:remote-relay-test",
  /** renderer -> main (invoke)：飞书通道解绑授权用户（open_id） */
  remoteFeishuUnbind: "spcode:remote-feishu-unbind",
  /** renderer -> main (invoke)：定时任务 CRUD 与立即试运行 */
  scheduleList: "spcode:schedule-list",
  scheduleCreate: "spcode:schedule-create",
  scheduleUpdate: "spcode:schedule-update",
  scheduleDelete: "spcode:schedule-delete",
  scheduleRunNow: "spcode:schedule-run-now",
  /** 会话错误卡：预定/取消定时重试 */
  runRetryList: "spcode:run-retry-list",
  runRetrySchedule: "spcode:run-retry-schedule",
  runRetryCancel: "spcode:run-retry-cancel",
  /** main -> renderer：原生窗口平台与全屏状态（macOS 红绿灯 inset 自适应） */
  windowChromeGet: "spcode:window-chrome-get",
  windowChromeChanged: "spcode:window-chrome-changed",
  /** main <- renderer：共享 Modal 遮罩显隐，用于同步 Windows 原生窗口按钮配色 */
  windowModalOverlaySet: "spcode:window-modal-overlay-set",
  /** Windows 用户点窗口叉号：主进程请求确认，渲染层返回退出/最小化/取消 */
  windowCloseRequested: "spcode:window-close-requested",
  windowCloseResolve: "spcode:window-close-resolve",
  /** main -> renderer：打开设置并定位到指定页（如菜单栏「查看用量」） */
  openSettings: "spcode:open-settings",
  /** main -> renderer：更新状态机变化推送（UpdateState） */
  updateState: "spcode:update-state",
  /** renderer -> main (invoke)：更新状态查询 / 手动检查 / 手动下载 / 重启安装 / 忽略版本 */
  updateGetState: "spcode:update-get-state",
  updateCheck: "spcode:update-check",
  updateDownload: "spcode:update-download",
  updateInstall: "spcode:update-install",
  updateIgnore: "spcode:update-ignore",
} as const;

// ---------------------------------------------------------------------------
// 自动更新（Finch 式：不自动下载，状态机推送渲染进程，用户主导下载与重启）
// ---------------------------------------------------------------------------

/**
 * 更新状态机（主进程持有，变化时推送渲染进程）：
 * idle → available（发现新版本，附发布说明）→ downloading（进度）→ downloaded（待重启）
 * 任何阶段出错进 error（渲染进程可据此前重试下载）；忽略版本/无更新回 idle。
 * 关于页手动检查额外经过 checking（检查中）与 up-to-date（已是最新）；
 * error.source 区分检查失败（check，关于页内联展示）与下载/安装失败（download，侧栏按钮）。
 */
export type UpdateState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "up-to-date"; version: string }
  | { status: "available"; version: string; releaseNotes: string }
  | { status: "downloading"; version: string; percent: number }
  | { status: "downloaded"; version: string }
  | { status: "error"; message: string; source?: "check" | "download" };

/** electron-updater 的 releaseNotes 有三种形态（字符串/数组/空），统一归一为展示用纯文本 */
export function normalizeReleaseNotes(
  notes: string | { version?: string; note?: string | null }[] | null | undefined,
): string {
  if (!notes) return "";
  if (typeof notes === "string") return notes.trim();
  return notes
    .map((n) => n.note?.trim() ?? "")
    .filter(Boolean)
    .join("\n\n");
}

/** MCP 服务器配置（评审 R3-F3，MVP：stdio 传输） */
export interface McpServerConfig {
  /** 可执行文件（如 npx / uvx / 绝对路径） */
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** 缺省启用；false = 停用但保留配置 */
  enabled?: boolean;
}

// ---------------------------------------------------------------------------
// 应用设置（主进程持久化）
// ---------------------------------------------------------------------------

/** 高级搜索协议预设：tavily / 博查 bocha / deepseek / custom（custom 用 responseSample 推断响应映射） */
export type AdvancedSearchProtocol = "tavily" | "bocha" | "deepseek" | "custom";

export interface AdvancedSearchConfig {
  protocol: AdvancedSearchProtocol;
  /** 完整端点 URL（预设切换时 UI 自动填默认值） */
  baseUrl: string;
  apiKey: string;
  /** custom 专用：用户粘贴的响应示例 JSON，保存时推断结果数组路径与字段映射 */
  responseSample?: string;
  /** custom 专用：从 responseSample 推断出的映射（结果数组点路径 + 字段名），推断失败为空 */
  mapping?: AdvancedSearchMapping | null;
}

export interface AdvancedSearchMapping {
  /** 结果数组的点路径，如 "data.webPages.value"；空字符串表示响应顶层即数组 */
  resultsPath: string;
  titleField: string;
  urlField: string;
  /** 摘要字段可为空（示例里没有可识别的摘要字段时） */
  snippetField: string;
}

/** 生图协议：千问AI平台同步生图 / 用户自定义同步 HTTP JSON 协议 */
export type ImageGenProtocol = "qwen" | "custom";

/** 千问密钥计费方式：按量付费（sk-ws-/早期 sk-）或 Token Plan（sk-sp-），各自对应专属端点 */
export type QwenImageGenBilling = "payg" | "token-plan";

/** 图像生成技能配置（技能页维护，独立 apiKey；协议适配在 @spcode/shared/image-gen） */
export interface ImageGenConfig {
  protocol: ImageGenProtocol;
  /** 完整的同步生图端点 URL；千问内置协议由 billing 决定官方端点 */
  baseUrl: string;
  /** qwen 专用：按量付费 / Token Plan；缺省按量付费，旧配置按已有端点推断 */
  billing?: QwenImageGenBilling;
  /** 通过 Authorization: Bearer 发送；自定义 Body 内也可使用 {{apiKey}} */
  apiKey: string;
  /** 模型 ID 由用户填写，不写死；自定义 Body 通过 {{model}} 引用 */
  model: string;
  /** custom 专用：完整 JSON Body 模板，支持 {{prompt}} / {{model}} / {{size}} 等占位符 */
  requestBody?: string;
  /** custom 专用：图片在响应 JSON 中的路径，如 data[0].b64_json、images[*].url */
  responsePath?: string;
}

/**
 * 内置技能设置（设置页「技能」tab）：每个技能独立配置与密钥，互不影响对话模型。
 * null = 未配置/停用（对应工具不进活跃工具集）。后续新增内置技能在此扩展字段。
 */
export interface SkillsSettings {
  imageGen: ImageGenConfig | null;
}

export const DEFAULT_SKILLS_SETTINGS: SkillsSettings = {
  imageGen: null,
};

/**
 * WebFetch 抓取后端配置。缺省（null）走内置直连抓取（SSRF 防护 + Turndown 转 Markdown）；
 * 配置后 WebFetch 工具改调对应抓取 API（目标页面由服务商服务端抓取）。
 */
export interface WebFetchConfig {
  /** 目前仅 deepseek（POST {url} → {title, content} Markdown）；预留联合类型扩展位 */
  provider: "deepseek";
  /** 完整端点 URL（设置页选预设时自动填默认值） */
  baseUrl: string;
  apiKey: string;
}

import type { RemoteSettings } from "./remote.js";

export type { Locale } from "./i18n/types.js";

import { getLocale, i18n } from "./i18n/index.js";
import { DEFAULT_NETWORK_PROXY_SETTINGS } from "./proxy.js";
import { DEFAULT_MAX_MODEL_TURNS } from "./run-guard.js";

/**
 * 子代理（Task）偏好三档：
 * - prefer：鼓励委派（出厂默认，保持既有行为）；
 * - direct：倾向直接实现，仅大规模只读探索或用户明确要求时才委派；
 * - off：摘除 Task 工具，子代理零额外开销。
 */
export type SubagentMode = "prefer" | "direct" | "off";

export const DEFAULT_SUBAGENT_MODE: SubagentMode = "prefer";

/** 枚举归一化：非法值返回 null（调用方回落默认，fail-safe） */
export function normalizeSubagentMode(value: unknown): SubagentMode | null {
  return value === "prefer" || value === "direct" || value === "off" ? value : null;
}

export interface AppSettings {
  locale: import("./i18n/types.js").Locale;
  /** 默认模型 */
  defaultModel: ModelRef | null;
  defaultThinkingLevel: string;
  /** 子代理（Task）偏好三档；活跃会话热生效（工具集与引导下一模型回合更新） */
  subagentMode: SubagentMode;
  /** 新会话默认权限模式（三档）；单会话可在输入框左下角覆盖 */
  permissionMode: PermissionMode;
  /** UI 主题 id，spcode-light 为内置默认 */
  themeId: string;
  /** 旧版默认暗色一次性迁移标记；当前为 1 */
  themeMigrationVersion?: number;
  /** 自定义主题 JSON（AI 生成或手工编写） */
  customTheme: CustomTheme | null;
  uiFontFamily: string;
  monoFontFamily: string;
  /** 自动更新开关（需要已配置更新源） */
  autoUpdate: boolean;
  /** 桌面通知：权限/提问/长任务完成且窗口未聚焦时发系统通知（评审 R3-F4） */
  desktopNotifications: boolean;
  /** 接收测试版更新；undefined = 跟随当前版本形态（beta 版收 beta，稳定版只收稳定） */
  betaUpdates?: boolean;
  /** 在更新弹窗里点了「忽略此版本」的版本号；该版本不再提示，更高版本仍会提示 */
  ignoredUpdateVersion?: string;
  /** 自动记忆蒸馏：每轮对话结束后自动整理长期记忆（会消耗少量 token，可关） */
  memoryDistill: boolean;
  /** 自动检查模型目录更新：启动后静默联网刷新一次 pi 远程目录补丁（失败静默，可关） */
  modelCatalogAutoSync: boolean;
  /** 每次任务运行允许的模型回合上限；用户继续后开启新预算 */
  maxModelTurns: number;
  /** 模型行悬浮时显示配额卡片 */
  quickQuota: boolean;
  /** 模型单价覆盖（provider/modelId → USD/1M token 四项费率），只影响新产生的用量 */
  modelPricing: ModelPricingOverrides;
  /** 停用的供应商与单个模型（模型页开关） */
  disabledProviders: string[];
  disabledModels: string[];
  /** 导入的字体文件名（存于 ~/.spcode/fonts/，family 名为展示名） */
  uiFontFile: string;
  monoFontFile: string;
  /** 高级搜索（配置了才对会话生效；未配置时只用内置 Bing WebSearch） */
  advancedSearch: AdvancedSearchConfig | null;
  /** 桌面端统一出站代理（AI、搜索、网页抓取、更新与远程通道） */
  proxy: import("./proxy.js").NetworkProxySettings;
  /** WebFetch 抓取后端（null = 内置直连抓取；工具逐次调用实时读取，改配置对活跃会话即时生效） */
  webFetch: WebFetchConfig | null;
  /** 内置技能（生图等）：配置完整才进活跃工具集，改配置对活跃会话热生效 */
  skills: SkillsSettings;
  /** 远程控制（手机 PWA）：局域网 HTTP+WS 服务开关/端口（null = 随机端口）与 relay 地址 */
  remote: RemoteSettings;
  /** 命令沙盒：bash 命令在 OS 级边界内执行（macOS Seatbelt / Linux bubblewrap） */
  sandbox: SandboxSettings;
  /** 上下文压缩：阈值/保留窗口/开关（下发 pi 引擎，活跃会话实时生效） */
  compaction: CompactionSettings;
  /** MCP 服务器（stdio）：设置页维护，新会话生效；工具经权限网关裁决 */
  mcpServers: Record<string, McpServerConfig>;
  /**
   * 免审批规则（权限卡「总允许」沉淀，Finch 式）：命令前缀列表，仅匹配 bash/powershell。
   * 命中且 risk 为 write/outward 时免弹窗；danger 级永远不免。主进程裁决时读取。
   */
  permissionRules: string[];
  /** 项目级免审批规则：key 为 normalizeProjectCwd(cwd)，只对该项目的所有会话生效。 */
  projectPermissionRules: Record<string, ProjectPermissionRule[]>;
}

/**
 * 命令沙盒设置。语义对齐 @anthropic-ai/sandbox-runtime 的配置模型：
 * 文件系统写是 allow-only（只有 cwd/临时目录/缓存与 extraAllowWrite 可写），
 * 网络是 allow-only（只有 allowedDomains 放行）。
 */
export interface SandboxSettings {
  /** 总开关；关掉则回退到纯审批网关（每条写类命令都弹窗） */
  enabled: boolean;
  /**
   * 逃生舱（对齐 Claude Code allowUnsandboxedCommands，默认开）：命令与沙盒根本冲突
   * （GUI/Electron 应用、钥匙串、Mach 服务等）时，模型可用 dangerouslyDisableSandbox=true
   * 申请无沙盒重试——必经权限弹窗。关闭 = 严格模式，逃生舱参数直接被网关拒绝。
   */
  allowUnsandboxedCommands: boolean;
  /**
   * 沙盒外命令白名单（命令前缀匹配，如 "git push"、"pnpm test:e2e"）：命中的命令
   * 不经沙盒直接执行，走普通权限流（模式仍决定是否弹窗）。「总允许」逃生舱请求时会自动写入。
   */
  excludedCommands: string[];
  network: {
    /** 放行的域名（支持 *.example.com 与 example.com:443 端口语法） */
    allowedDomains: string[];
    /** 显式拒绝的域名（优先于 allowedDomains） */
    deniedDomains: string[];
    /** 允许沙盒内命令监听本地端口（dev server、 vite/playwright 等需要），默认开 */
    allowLocalBinding: boolean;
  };
  filesystem: {
    /** 额外允许写入的绝对路径（开发缓存之外的特殊需求） */
    extraAllowWrite: string[];
    /** 额外禁止读取的路径（在默认敏感清单之上追加） */
    extraDenyRead: string[];
    /** 额外禁止写入的路径（只对工作目录等可写区域内有意义） */
    extraDenyWrite: string[];
  };
}

/** 默认网络白名单：覆盖 JS/Python/Rust/Go/JVM 包管理与 GitHub */
export const DEFAULT_SANDBOX_ALLOWED_DOMAINS: string[] = [
  "github.com",
  "*.github.com",
  "*.githubusercontent.com",
  "registry.npmjs.org",
  "*.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "*.pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "*.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "repo.maven.apache.org",
  "plugins.gradle.org",
  "services.gradle.org",
];

export const DEFAULT_SANDBOX_SETTINGS: SandboxSettings = {
  enabled: true,
  allowUnsandboxedCommands: true,
  excludedCommands: [],
  network: {
    allowedDomains: DEFAULT_SANDBOX_ALLOWED_DOMAINS,
    deniedDomains: [],
    allowLocalBinding: true,
  },
  filesystem: {
    extraAllowWrite: [],
    extraDenyRead: [],
    extraDenyWrite: [],
  },
};

/**
 * 沙盒运行状态快照（设置页展示用）。
 * state=active 才是「内核边界真的生效」；disabled = 用户关了总开关；
 * unavailable = 平台/依赖/初始化失败——reason 就是用户在 UI 上看到的解释。
 */
export interface SandboxStatusReport {
  state: "active" | "disabled" | "unavailable";
  reason?: string;
  /** 当前平台（darwin = Seatbelt；linux = bubblewrap；win32 = 暂不支持） */
  platform: string;
  /** 设置页当前开关快照（可能与 state 不一致，正好用来解释“为何没生效”） */
  enabled: boolean;
  allowUnsandboxedCommands: boolean;
}

export interface CustomTheme {
  name: string;
  /** 明暗基底。注意：代码块 shiki 高亮主题钉死在 MessageItem.tsx 的 SHIKI_THEME（当前 github-dark），
   *  支持浅色基底时需联动切换那里的高亮方案（评审 N3） */
  base: "dark" | "light";
  colors: Record<string, string>;
}

// ---------------------------------------------------------------------------
// 上下文压缩设置
// ---------------------------------------------------------------------------

/**
 * 上下文压缩设置（透传给 pi 引擎的 compaction 子系统）。
 * 触发语义：估算上下文用量 > 模型窗口 - reserveTokens 时自动压缩；
 * 压缩时从最新往前保留 keepRecentTokens 原文，更早的折叠成 LLM 摘要。
 */
export interface CompactionSettings {
  /** 自动压缩开关；关闭不影响手动压缩（输入框旁上下文环悬浮卡里发起） */
  enabled: boolean;
  /** 触发预留：剩余窗口不足此值时开始压缩（同时是模型输出的保底空间） */
  reserveTokens: number;
  /** 压缩时保留最近原文的 token 量（引擎默认 20000；出厂放宽到 40000 减少「上一轮改动被折叠」） */
  keepRecentTokens: number;
}

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
  enabled: true,
  reserveTokens: 16384,
  keepRecentTokens: 40000,
};

/**
 * 压缩设置归一化：非法字段回落出厂默认。
 * 必须在上游拦住——pi 引擎读到非法 compaction 值会在 agent 循环里直接 throw。
 */
export function sanitizeCompactionSettings(input: unknown): CompactionSettings {
  const src = input && typeof input === "object" && !Array.isArray(input) ? (input as Partial<CompactionSettings>) : {};
  const num = (v: unknown, dflt: number): number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : dflt;
  return {
    enabled: typeof src.enabled === "boolean" ? src.enabled : DEFAULT_COMPACTION_SETTINGS.enabled,
    reserveTokens: num(src.reserveTokens, DEFAULT_COMPACTION_SETTINGS.reserveTokens),
    keepRecentTokens: num(src.keepRecentTokens, DEFAULT_COMPACTION_SETTINGS.keepRecentTokens),
  };
}

export const DEFAULT_SETTINGS: AppSettings = {
  locale: "zh-CN",
  defaultModel: null,
  defaultThinkingLevel: "medium",
  subagentMode: DEFAULT_SUBAGENT_MODE,
  permissionMode: DEFAULT_PERMISSION_MODE,
  themeId: "spcode-light",
  themeMigrationVersion: 1,
  customTheme: null,
  uiFontFamily: "",
  monoFontFamily: "",
  autoUpdate: true,
  desktopNotifications: true,
  memoryDistill: true,
  modelCatalogAutoSync: true,
  maxModelTurns: DEFAULT_MAX_MODEL_TURNS,
  quickQuota: true,
  modelPricing: {},
  disabledProviders: [],
  disabledModels: [],
  uiFontFile: "",
  monoFontFile: "",
  advancedSearch: null,
  webFetch: null,
  skills: DEFAULT_SKILLS_SETTINGS,
  proxy: DEFAULT_NETWORK_PROXY_SETTINGS,
  sandbox: DEFAULT_SANDBOX_SETTINGS,
  compaction: DEFAULT_COMPACTION_SETTINGS,
  mcpServers: {},
  permissionRules: [],
  projectPermissionRules: {},
  remote: {
    enabled: false,
    port: null,
    relayMode: "official",
    relayUrl: null,
    relayAccessKey: null,
    deviceGrantTtlDays: 7,
    tailscale: false,
    pushEnabled: false,
    feishu: { enabled: false, appId: "", appSecret: "" },
  },
};

/** Spcode 全局数据目录（记忆、设置、用量、会话索引都放在这里） */
export const SPCODE_HOME_DIRNAME = ".spcode";

/** 密钥字段回传渲染层时的掩码（写回同值 = 未修改，主进程还原真值；评审 R3-C8） */
export const SECRET_MASK = "••••••••";

/**
 * 更新通道裁决（electron-updater 的 allowPrerelease 取值）：
 * 显式设置优先；未设置时跟随当前版本形态——当前是 beta 版就收 beta 更新，
 * 当前是稳定版就只收稳定版（与 electron-updater 内置默认一致）。
 */
export function resolveAllowPrerelease(pref: boolean | undefined | null, currentVersion: string): boolean {
  if (typeof pref === "boolean") return pref;
  // 去掉 v 前缀与构建元数据（+sha 等），核心版本号后带 -xxx 即预发布
  const core = currentVersion.replace(/^v/i, "").split("+")[0] ?? "";
  return /^\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/.test(core);
}

// ---------------------------------------------------------------------------
// 远程控制协议（type-only 再导出：本包在运行时以 TS 源码被 Node 直接加载，
// 运行时的跨文件相对导入会因 ./x.js → x.ts 解析失败，故只允许 type-only 重导出）
// ---------------------------------------------------------------------------

export type * from "./remote.js";
export type * from "./remote-history.js";
