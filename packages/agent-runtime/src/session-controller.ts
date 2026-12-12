/**
 * SessionController —— 包装一个 pi AgentSession。
 *
 * 每个 Spcode 会话一个实例：负责 prompt/steer/abort/模型与思考档位切换，
 * 把 pi 事件原样上抛，并在 beforeToolCall 里接权限网关。
 * 自研工具（WebSearch/WebFetch/TodoWrite/AskUserQuestion/Task）在这里注册。
 * Token 用量在 message_end 事件里提取，单独走 usage 通道上抛。
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  AgentSessionEvent,
  ExtensionError,
  ExtensionUIContext,
  ModelRuntime,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createAgentSession, SessionManager, type SettingsManager } from "@earendil-works/pi-coding-agent";
import type {
  AdvancedSearchConfig,
  ContextUsageSnapshot,
  ImageGenConfig,
  ModelRef,
  PermissionMode,
  PermissionRequest,
  QuestionAnswers,
  QuestionRequest,
  SandboxSettings,
  SessionInfo,
  SessionMode,
  TodoItem,
  ToolRisk,
  UsageRecord,
  WebFetchConfig,
} from "@spcode/shared";
import {
  DEFAULT_PERMISSION_MODE,
  DEFAULT_SUBAGENT_MODE,
  parseRunGuardCustomDetails,
  RUN_GUARD_CUSTOM_TYPE,
  type RunGuardPause,
  type SubagentMode,
} from "@spcode/shared";
import { isAdvancedSearchReady } from "@spcode/shared/advanced-search";
import { getLocale } from "@spcode/shared/i18n";
import { isImageGenReady } from "@spcode/shared/image-gen";
import { resolveSpcodeHome } from "@spcode/shared/node";
import type { SuperAgentPluginSnapshot } from "@spcode/shared/superagent-plugin";
import { estimateContextBreakdown, installContextBudgetObserver } from "./context-budget.js";
import { createContextEvidence } from "./context-evidence.js";
import { installSessionContextPolicy } from "./context-policy.js";
import { MemoryDistiller } from "./distill.js";
import { buildLanguagePolicy, installLanguagePolicy } from "./language-policy.js";
import type { MemoryStore } from "./memory-store.js";
import { maybeMicrocompact } from "./microcompact.js";
import { createPermissionResourceLoader } from "./permission-extension.js";
import { PERMISSION_MODE_CUSTOM_TYPE, permissionModeNote } from "./permission-mode.js";
import { createSpcodeSettingsManager } from "./pi-session-config.js";
import {
  NORMAL_MODE_TOOLS,
  PLAN_MODE_CUSTOM_TYPE,
  PLAN_MODE_OFF_MESSAGE,
  PLAN_MODE_ON_MESSAGE,
  PLAN_MODE_TOOLS,
} from "./plan-mode.js";
import { createSuperAgentPluginGuard } from "./plugin-contract.js";
import { RunGuard } from "./run-guard.js";
import { createSandboxedBashTool } from "./sandbox/bash-tool.js";
import { createGuardedFsTools, type FsGuardPolicy } from "./sandbox/fs-guard.js";
import { getSandboxService } from "./sandbox/manager.js";
import { createManagedPowerShellTool } from "./sandbox/powershell-tool.js";
import { installSubagentPolicy } from "./subagent-policy.js";
import { TaskRuntime } from "./task-runtime.js";
import { createSessionToolEnvironment } from "./tool-environment.js";
import { createAdvancedSearchTool } from "./tools/advanced-search.js";
import { createAskUserQuestionTool } from "./tools/ask-user.js";
import { createImageGenTool } from "./tools/image-gen.js";
import { createRenameSessionTool } from "./tools/rename.js";
import { createReportWorkTool } from "./tools/report-work.js";
import { createTaskTool, taskDescriptionFor } from "./tools/task.js";
import { createTodoWriteTool } from "./tools/todowrite.js";
import { createWebFetchTool } from "./tools/webfetch.js";
import { createWebSearchTool } from "./tools/websearch.js";
import { createWritePlanTool } from "./tools/write-plan.js";
import { workerToolViolation } from "./worker-policy.js";
import { resolveWorkspaceWriterKey, workspaceWriterManager } from "./workspace-writer.js";

/** 工具风险分级：只读工具自动放行，写类/Shell 要确认（renamesession 无副作用，只读；writeplan/exitplanmode 只写应用自身目录/只改模式状态，只读） */
export const READONLY_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "websearch",
  "webfetch",
  "advancedsearch",
  "glob",
  "todowrite",
  "askuserquestion",
  "renamesession",
  "readevidence",
  "writeplan",
  "reportwork",
  "exitplanmode",
]);
const DANGER_TOOL_NAMES = new Set(["bash", "powershell"]);

/**
 * 对外动作特征（命中即 outward）：把影响推出本机的操作。
 * 即使沙盒可用也永远弹窗——沙盒管得住文件和网络，管不住「推出去」的语义后果
 * （SOUL 约定：对外动作先问）。注意 git push --force 已被 danger 表捕获，
 * 这里兜普通 push；danger 判定优先于 outward。
 */
const OUTWARD_CMD_PATTERNS: RegExp[] = [
  /\bgit\s+push\b/i,
  // npm publish 已被 danger 表捕获（优先级更高），这里兜 pnpm/yarn/bun
  /\b(pnpm|yarn|bun)\s+publish\b/i,
  // 词首不能是 . 或 /：排除 ~/.ssh、./ssh-keygen 这类路径误伤
  /(?<![\w./])(ssh|scp|sftp|rsync)\s/i,
  /\bgh\s+(release\s+create|pr\s+create|pr\s+merge|issue\s+create|repo\s+create)\b/i,
  /\bcurl\b[^|]*\s(-X\s*(POST|PUT|DELETE|PATCH)|--data|-d\s)/i,
  /\b(npx\s+)?vercel\s+(deploy|--prod)|\bnetlify\s+deploy\b/i,
];

function isOutwardCommand(cmd: string): boolean {
  return OUTWARD_CMD_PATTERNS.some((p) => p.test(cmd));
}

/** Bash 命令危险特征（命中即 danger，act 模式下也要确认） */
const DANGEROUS_CMD_PATTERNS: RegExp[] = [
  /\brm\s+(-[a-z]*\s+)*-[a-z]*[rf][a-z]*\b/i, // rm -rf / rm -fr / rm -r / rm -f
  /\brmdir\b/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*f/i,
  /\bgit\s+push\b[^|]*--force\b/i,
  /\b(chmod|chown)\s+(-[a-z]*\s+)*-[a-z]*r/i, // chmod -R / chown -R
  /\bsudo\b/i,
  /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z|fi)?sh\b/i, // curl … | sh
  /\bkill\s+-9\b/i,
  /\blaunchctl\b/i,
  /\bbrew\s+uninstall\b/i,
  /\bnpm\s+(uninstall|publish)\b/i,
  /\bdd\s+.*of=\/dev\//i,
  /:\(\)\s*\{.*\};\s*:/, // fork bomb
  // 解释器内联执行（评审 P0-3）：denylist 天然可绕，至少把 -e/-c 直执钉成 danger
  /\b(node|deno|bun|python3?|ruby|perl|php)\s+(-[\w.]*\s+)*-(e|eval|c)\b/i,
  // 进程/定时器级操作
  /\b(pkill|killall|crontab)\b/i,
  // 强删分支（-d 仅删已合并、可留 write；-D 强删归 danger）
  /\bgit\s+branch\s+-[a-z]*D/i,
  // 写/删敏感配置目录（评审 P0-3）：~/.spcode 被写 = 记忆投毒，~/.ssh 等同理
  /(?:\b(?:rm|mv|cp|dd|tee|chmod|chown|ln|truncate)\b|>>?|\s--?o(?:utput)?\s)[^|;&]*~?\/\.(?:spcode|ssh|aws|gnupg|config)\b/i,
];

function isDangerousCommand(cmd: string): boolean {
  return DANGEROUS_CMD_PATTERNS.some((p) => p.test(cmd));
}

export function classifyToolRisk(toolName: string, args: unknown): ToolRisk {
  const name = toolName.toLowerCase();
  if (DANGER_TOOL_NAMES.has(name)) {
    const cmd = extractCommand(args);
    if (cmd && isDangerousCommand(cmd)) return "danger";
    if (cmd && isOutwardCommand(cmd)) return "outward";
    return "write";
  }
  if (READONLY_TOOLS.has(name)) return "readonly";
  return "write";
}

const RISK_SEVERITY: Record<ToolRisk, number> = { readonly: 0, write: 1, outward: 2, danger: 3 };

/** 合并当前模型随 Bash 调用给出的风险自评：只允许上调，不允许绕过本地规则。 */
export function applyModelRiskHint(localRisk: ToolRisk, args: unknown): ToolRisk {
  if (!args || typeof args !== "object" || !("risk" in args)) return localRisk;
  const hint = (args as { risk?: unknown }).risk;
  if (hint !== "write" && hint !== "outward" && hint !== "danger") return localRisk;
  return RISK_SEVERITY[hint] > RISK_SEVERITY[localRisk] ? hint : localRisk;
}

export function extractCommand(args: unknown): string | null {
  if (args && typeof args === "object" && "command" in args) {
    const c = (args as { command?: unknown }).command;
    return typeof c === "string" ? c : null;
  }
  return null;
}

/**
 * 判断本轮结束后引擎是否还会发起下一次模型请求（评审 R4 P1-1）。
 *
 * 不能只看 stopReason=toolUse：截断的 length 回合仍可能带工具调用并继续，
 * steering/follow-up 队列也会在 finishTurn 之后被引擎 drain；只看 stopReason
 * 会让 maxModelTurns 在这些隐式续跑路径上失效。
 */
export function shouldContinueRunGuard(
  stopReason: string | undefined,
  hasToolCalls: boolean,
  extensionContinue: boolean,
  hasQueuedMessages: boolean,
): boolean {
  return (
    stopReason === "toolUse" || (stopReason === "length" && hasToolCalls) || extensionContinue || hasQueuedMessages
  );
}

export interface SessionControllerOptions {
  sessionId: string;
  cwd: string;
  agentDir: string;
  modelRuntime: ModelRuntime;
  memoryStore: MemoryStore;
  mode?: SessionMode;
  modelRef?: ModelRef;
  thinkingLevel?: string;
  /** 打开已存在的 pi 会话文件（会话恢复） */
  sessionFile?: string;
  /** 直接传入现成的 pi SessionManager（Fork 场景：forkFrom 复制出的新会话树） */
  sessionManager?: SessionManager;
  /** 恢复会话时带上计划模式状态（来自会话注册表），true 则创建后直接进入计划态 */
  planMode?: boolean;
  /** 权限模式（三档）；缺省「总是询问」——主进程按会话注册表/设置默认值传入 */
  permissionMode?: PermissionMode;
  /** SuperAgent 独立 Worker：关闭桌面自动化并开放结构化完成报告。 */
  worker?: {
    role: import("@spcode/shared/superagent").WorkerRole;
    onReport: (report: import("@spcode/shared/superagent").WorkerWorkReport) => void;
  };
  emitEvent: (event: AgentSessionEvent) => void;
  emitUsage: (usage: UsageRecord) => void;
  emitContext?: (snapshot: ContextUsageSnapshot) => void;
  emitTodo: (todos: TodoItem[]) => void;
  /** 子任务活动快照（宿主 Task 运行期下发；渲染层右侧面板与聊天行实时状态） */
  emitTask?: (activity: import("@spcode/shared").TaskActivity) => void;
  /** 计划模式开关变化（主进程回填注册表、渲染进程更新 UI） */
  emitPlanMode: (enabled: boolean) => void;
  /** 权限模式变化（主进程回填注册表、渲染进程更新 UI） */
  emitPermissionMode?: (mode: PermissionMode) => void;
  /** WritePlan 落盘了计划文件（主进程回填 planFile） */
  emitPlan: (path: string) => void;
  /** 模型通过 RenameSession 工具起的标题（空函数 = 忽略） */
  onRename?: (title: string) => void;
  /** 定时任务等场景：关闭标题自动化（不注入标题约定、不跑兜底生成），标题由调用方指定 */
  noTitleAutomation?: boolean;
  /** 记忆蒸馏总开关（主进程设置页下发，实时读取） */
  isDistillEnabled?: () => boolean;
  /** 子代理偏好三档（主进程设置页下发，实时读取；off 摘除 Task，direct 注入偏好引导） */
  getSubagentMode?: () => SubagentMode;
  /** 高级搜索配置（主进程设置页下发，实时读取；配置完整才注册 AdvancedSearch 工具） */
  getAdvancedSearchConfig?: () => AdvancedSearchConfig | null;
  /** 生图技能配置（主进程设置页下发，实时读取；配置完整才进活跃工具集，变更热插拔） */
  getImageGenConfig?: () => ImageGenConfig | null;
  /** WebFetch 抓取后端配置（主进程设置页下发；工具逐次调用实时读取，活跃会话即时生效） */
  getWebFetchConfig?: () => WebFetchConfig | null;
  /** 沙盒设置（主进程设置页下发，实时读取；enabled 且平台可用时 bash 走 OS 级沙盒） */
  getSandboxSettings?: () => SandboxSettings;
  /** Super-agent 管理员批准的不可变插件快照；缺省保持桌面端原生资源发现 */
  pluginSnapshot?: SuperAgentPluginSnapshot;
  /** Web/IM 扩展提问桥；缺省时插件处于无 UI 模式 */
  extensionUi?: ExtensionUIContext;
  onPluginError?: (error: ExtensionError) => void;
  /** MCP 工具表快照（评审 R3-F3；会话创建时取，mcp__server__tool 经权限网关） */
  getMcpTools?: () => ToolDefinition[];
  /**
   * 共享 pi SettingsManager（压缩设置载体）：引擎每轮压缩判断实时读取，
   * 主进程下发新配置后活跃会话即时生效。缺省时 pi 自建（读 ~/.spcode/agent/settings.json）。
   */
  piSettings?: SettingsManager;
  /** 每次任务运行的模型回合上限；getter 让活跃会话读取最新设置 */
  getMaxModelTurns?: () => number;
  /** 权限策略版本；撤销/模式变化后递增，使旧批准绑定失效 */
  getPolicyRevision?: () => number;
  /** 子任务预算上限（只能收紧默认值） */
  getTaskLimits?: () => Partial<import("@spcode/shared").TaskLimits>;
  /** 按执行主体结清真实待决审批（子任务取消时用） */
  cancelPendingPermissions?: (principalId: string) => void;
  /** 运行保护暂停事件（先于 agent_settled） */
  emitRunGuard?: (pause: RunGuardPause) => void;
  requestPermission: (req: PermissionRequest) => Promise<boolean>;
  askQuestion: (req: QuestionRequest) => Promise<QuestionAnswers>;
}

export class SessionController {
  private running = false;
  private workerRole: import("@spcode/shared/superagent").WorkerRole | null = null;
  private distiller: MemoryDistiller | null = null;
  /** 每次用户 prompt 一棵子任务树；steering/续跑不重置 */
  taskRuntime!: TaskRuntime;
  /** Task 工具定义引用：setSubagentMode 热更新描述（引擎声明快照与活跃对象就地同步） */
  private taskTool?: ToolDefinition;
  /** 兜底标题只尝试一次（首轮 agent_settled 后） */
  private fallbackTitleTried = false;
  /** 首条用户消息原文（兜底标题的语料） */
  private firstUserText: string | null = null;
  /** 计划模式状态（权限扩展实时读取；持久化在主进程注册表） */
  private planMode = false;
  /** 与 planMode 同步的 ref：权限扩展在 controller 构造前就要拿到 getter */
  planModeRef!: { current: boolean };
  /**
   * 权限模式（三档）的唯一事实源：用 ref 对象而非普通字段，因为 Task 子代理工具
   * 在 controller 构造完成前就要拿到 getter——子代理与主会话共用同一档位。
   */

  private constructor(
    readonly sessionId: string,
    readonly sessionFile: string | null,
    private readonly session: AgentSession,
    private readonly runtime: ModelRuntime,
    private normalModeTools: string[],
    private readonly emitEvent: (e: AgentSessionEvent) => void,
    private readonly emitPlanMode: (enabled: boolean) => void,
    private readonly permissionModeRef: { current: PermissionMode },
    private readonly emitPermissionMode: (mode: PermissionMode) => void,
    private readonly titleCtx: {
      onRename?: (title: string) => void;
      /** 模型调用 RenameSession 后由工具回调置位（共享探针，创建时序早于 controller） */
      renamedByAgent: { fired: boolean };
      /** false = 定时任务等场景，完全关闭标题自动化 */
      enabled: boolean;
      /** 恢复的会话不跑兜底（尊重已有标题） */
      isResumed: boolean;
    },
    private readonly emitUsageCb: (usage: UsageRecord) => void,
    private readonly runGuard: RunGuard,
  ) {}

  static async create(opts: SessionControllerOptions): Promise<SessionController> {
    // 聊天模式不传 cwd 时用全局 scratch 目录
    const cwd = opts.cwd?.trim() ? opts.cwd : join(opts.agentDir, "..", "scratch");
    mkdirSync(cwd, { recursive: true });
    const toolEnvironment = createSessionToolEnvironment();
    const settingsManager = opts.piSettings ?? createSpcodeSettingsManager();
    settingsManager.setCacheWarmingMode("off");

    const model = opts.modelRef ? opts.modelRuntime.getModel(opts.modelRef.provider, opts.modelRef.modelId) : undefined;

    // 记忆注入：分层记忆块拼进系统提示尾部
    const isProject = opts.mode === "project";
    const memoryBlock = opts.worker ? "" : opts.memoryStore.buildInjection(isProject ? cwd : null, isProject);
    // 行为约定：引导模型在理解第一轮意图后用 RenameSession 起标题（agent 命名 + harness 兜底生成双保险）
    const titleBlock =
      "Session title convention: If the session has no descriptive title yet (only the default new-chat title), call RenameSession once after understanding the user's first request. Use the current UI language, not the input language, unless the user explicitly requests another language for the title. Keep it short (at most 30 Chinese characters or 60 English characters). Call only once; do not rename it afterwards.";
    // 文件链接约定：正文提到用户可能需要查看的本地文件时，给桌面端一个可直接预览的入口。
    // 只约束工作区内文件，实际读取仍由主进程按 cwd/realpath/凭据目录校验。
    const fileLinkBlock =
      "Local file links: When your response refers to a file you created, modified, or want the user to inspect, format it as [filename](file:<absolute-path>) so the desktop can preview it in the right-hand workspace panel. Only link files inside the session working directory; do not use file: links for web URLs.";
    const workerBlock = opts.worker
      ? `[SuperAgent Worker ${opts.worker.role} role]
You are executing inside an isolated worktree under an approved control-plane workflow. Do not run any Git write command, do not modify branches/refs/index, and do not push. Task, MCP, automatic memory, and title automation are unavailable. ${
          opts.worker.role === "execute"
            ? "Implement only the approved plan, run its verification commands, then call ReportWork exactly once with structured test evidence and a suggested local commit message. Never claim success from prose alone."
            : opts.worker.role === "respond"
              ? "Answer the question or perform read-only research. Never modify files, Git state, or external systems. Call ReportWork exactly once with status=ready, the complete answer in summary, tests=[], and no commitMessage."
              : "Perform read-only research and finish with WritePlan. Include explicit baseSha, change scope, verification commands, commit/publish/effect intent, and risks in the plan."
        }`
      : "";
    // RenameSession 触发探针：模型主动改名后置位，兜底生成器据此让位
    const renameProbe = { fired: false };
    // 权限模式唯一事实源（Task 工具与网关都拿这个 ref；controller 构造前就需可读）
    const permissionModeRef: { current: PermissionMode } = { current: opts.permissionMode ?? DEFAULT_PERMISSION_MODE };
    const planModeRef: { current: boolean } = { current: opts.planMode === true };
    const taskRuntime = new TaskRuntime({
      getTaskLimits: opts.getTaskLimits,
      emitUsage: (usage) => opts.emitUsage(usage),
    });

    // 沙盒：下发设置并惰性初始化；执行器与权限网关会在后续每次调用时重读状态
    const sandbox = getSandboxService();
    if (opts.getSandboxSettings) sandbox.configure(opts.getSandboxSettings());
    await sandbox.ensureReady();

    // 文件工具路径守卫（评审 R3-C3）：pi 内置 fs 工具不在 OS 沙盒内，这里是它们的边界。
    // 实时读设置（extraDenyRead/extraAllowWrite 热生效）；硬 deny 与沙盒 denyRead 同源。
    const getFsPolicy = (): FsGuardPolicy => {
      const sb = opts.getSandboxSettings?.();
      return {
        cwd,
        spcodeHome: resolveSpcodeHome(),
        extraDenyRead: sb?.filesystem.extraDenyRead ?? [],
        extraAllowWrite: sb?.filesystem.extraAllowWrite ?? [],
      };
    };

    // 工作区写入串行：主会话与写子任务共用同一 FIFO 租约（真实 Git worktree 根）
    const writerKey = await resolveWorkspaceWriterKey(cwd, cwd).catch(() => cwd);
    const writerOwner = { principalId: opts.sessionId };
    const withWriterLease = (tool: ToolDefinition): ToolDefinition => ({
      ...tool,
      execute: (id, args, signal, onUpdate, ctx) =>
        workspaceWriterManager.withLease(writerKey, writerOwner, signal, () =>
          tool.execute(id, args, signal, onUpdate, ctx),
        ),
    });

    // 证据服务：登记执行时来源，折叠后可按引用回读原文，绝不重跑操作
    let sessionHolder: AgentSession | undefined;
    const evidence = createContextEvidence({
      getSessionManager: () => {
        if (!sessionHolder) throw new Error("Session is not initialized yet");
        return sessionHolder.sessionManager;
      },
      getFsPolicy,
      sessionId: opts.sessionId,
    });

    // 强制末尾权限扩展：普通调用与 ctx.executeTool 嵌套调用共用 tool_call 事件链，
    // 保留上游扩展 veto；不再直接覆盖 agent.beforeToolCall。
    const resourceLoader = createPermissionResourceLoader(
      {
        cwd,
        agentDir: opts.agentDir,
        settingsManager,
        appendSystemPrompt: [
          fileLinkBlock,
          ...(opts.noTitleAutomation ? [] : [titleBlock]),
          ...(workerBlock ? [workerBlock] : []),
          ...(memoryBlock ? [memoryBlock] : []),
        ],
        ...(opts.pluginSnapshot
          ? {
              noExtensions: true,
              noSkills: true,
              noPromptTemplates: true,
              noThemes: true,
              additionalExtensionPaths: opts.pluginSnapshot.packages.map((record) => record.path),
              extensionsOverride: createSuperAgentPluginGuard(opts.pluginSnapshot),
            }
          : {}),
      },
      {
        sessionId: opts.sessionId,
        isPlanMode: () => planModeRef.current,
        getPermissionMode: () => permissionModeRef.current,
        getFsPolicy,
        getSandboxSettings: opts.getSandboxSettings,
        getSandboxState: () => sandbox.ensureReady(),
        requestPermission: opts.requestPermission,
        getPolicyRevision: opts.getPolicyRevision,
        validateToolCall: opts.worker
          ? (name, args) => {
              const reason = workerToolViolation(name, args);
              return reason ? { block: true as const, reason } : undefined;
            }
          : undefined,
      },
    );
    await resourceLoader.reload();
    if (opts.pluginSnapshot) {
      const loaded = resourceLoader.getExtensions();
      for (const path of loaded.errors) {
        opts.onPluginError?.({ extensionPath: path.path, event: "load", error: path.error });
      }
      if (loaded.errors.length) {
        const detail = loaded.errors.map((error) => `${error.path}: ${error.error}`).join("\n");
        throw new Error(`插件快照加载失败：\n${detail}`);
      }
    }

    const mcpTools = opts.getMcpTools?.() ?? [];
    const baseTools =
      (opts.getSubagentMode?.() ?? DEFAULT_SUBAGENT_MODE) === "off"
        ? NORMAL_MODE_TOOLS.filter((name) => name !== "Task")
        : NORMAL_MODE_TOOLS;
    // 生图技能：配置完整才进活跃工具集（工具始终注册，skills.setConfig 热插拔）
    const imageGenReady = isImageGenReady(opts.getImageGenConfig?.());
    const normalModeTools = [
      ...new Set([
        ...baseTools.filter((name) => !opts.worker || !["Task", "RenameSession", "GenerateImage"].includes(name)),
        ...(imageGenReady && !opts.worker ? ["GenerateImage"] : []),
        ...(opts.worker?.role === "execute" || opts.worker?.role === "respond" ? ["ReportWork"] : []),
        ...mcpTools.map((tool) => tool.name),
      ]),
    ];

    const guardedFsTools = createGuardedFsTools(cwd, getFsPolicy, toolEnvironment.path).map((tool) =>
      evidence.wrapTool(tool),
    );
    const taskTool = createTaskTool({
      cwd,
      agentDir: opts.agentDir,
      sessionId: opts.sessionId,
      modelRuntime: opts.modelRuntime,
      model: model as Model<never> | undefined,
      // 子代理 spawn 时实时读主会话模型：refreshModelFromRegistry/setModel 后新子代理即用新快照（R6 P1-1）
      getModel: () => session.model as Model<never> | undefined,
      thinkingLevel: opts.thinkingLevel ?? "medium",
      depth: 0,
      getSandboxSettings: opts.getSandboxSettings,
      getPermissionMode: () => permissionModeRef.current,
      getSubagentMode: opts.getSubagentMode,
      requestPermission: opts.requestPermission,
      toolEnvironment,
      getTaskTree: () => taskRuntime.currentTree,
      getTaskLimits: opts.getTaskLimits,
      emitUsage: (usage) => opts.emitUsage(usage),
      emitTask: (activity) => opts.emitTask?.(activity),
      authorizedRoot: cwd,
      writerManager: workspaceWriterManager,
      getPolicyRevision: opts.getPolicyRevision,
      cancelPendingPermissions: opts.cancelPendingPermissions,
      createEvidenceTool: (refs) => evidence.readTool(refs),
      publishEvidence: (taskId, entries) => evidence.publishTask(taskId, entries),
    });
    const { session, extensionsResult } = await createAgentSession({
      cwd,
      agentDir: opts.agentDir,
      modelRuntime: opts.modelRuntime,
      model: model as Model<never> | undefined,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      thinkingLevel: opts.thinkingLevel as any,
      resourceLoader,
      settingsManager,
      sessionManager: opts.sessionManager ?? (opts.sessionFile ? SessionManager.open(opts.sessionFile) : undefined),
      excludeTools: process.platform === "win32" ? [] : ["powershell"],
      customTools: [
        // 所有会话统一注册动态 Bash：每条命令实时选择沙盒/本地路径，会话环境始终一致
        withWriterLease(
          createSandboxedBashTool(cwd, {
            allowBypass: true,
            sessionId: opts.sessionId,
            environment: toolEnvironment,
            getSettings: opts.getSandboxSettings,
          }),
        ),
        ...(process.platform === "win32"
          ? [withWriterLease(createManagedPowerShellTool(cwd, { environment: toolEnvironment }))]
          : []),
        // 六个路径守卫版 FS 工具：同名覆盖 pi 内置（进程内 fs 不受 OS 沙盒约束）；
        // 写类工具进入工作区写入租约，读类保持并行
        ...guardedFsTools.map((tool) => (["edit", "write"].includes(tool.name) ? withWriterLease(tool) : tool)),
        // MCP 工具（R3-F3）：配置下发后新会话生效；副作用未知，按写类进入租约与审批
        ...mcpTools.map(withWriterLease),
        evidence.readTool(),
        createWebSearchTool(),
        // 高级搜索：仅当用户在设置页配置了完整可用的搜索 API 才注册，
        // 没配置时工具列表里根本没有它（模型无从误调）。配置变更对己创建会话不生效，新会话生效。
        ...(isAdvancedSearchReady(opts.getAdvancedSearchConfig?.())
          ? [createAdvancedSearchTool(() => opts.getAdvancedSearchConfig?.() ?? null)]
          : []),
        createWebFetchTool(() => opts.getWebFetchConfig?.() ?? null),
        // 生图：始终注册，是否活跃由 normalModeTools 门控（未配置时模型看不到它）
        createImageGenTool({ cwd, getConfig: () => opts.getImageGenConfig?.() ?? null }),
        createTodoWriteTool(opts.emitTodo),
        ...(opts.worker?.role === "execute" || opts.worker?.role === "respond"
          ? [createReportWorkTool(opts.worker.onReport)]
          : []),
        createAskUserQuestionTool(opts.sessionId, opts.askQuestion),
        createWritePlanTool({
          plansDir: join(opts.agentDir, "..", "plans"),
          sessionId: opts.sessionId,
          onSaved: opts.emitPlan,
        }),
        createRenameSessionTool((title) => {
          renameProbe.fired = true;
          opts.onRename?.(title);
        }),
        taskTool,
      ],
    });
    sessionHolder = session;
    if (opts.pluginSnapshot) {
      await session.bindExtensions({
        mode: "rpc",
        ...(opts.extensionUi ? { uiContext: opts.extensionUi } : {}),
        ...(opts.onPluginError ? { onError: opts.onPluginError } : {}),
      });
      if (extensionsResult.errors.length) throw new Error("插件绑定失败");
    }
    installLanguagePolicy(session.agent);
    installSubagentPolicy(session.agent, () => opts.getSubagentMode?.() ?? DEFAULT_SUBAGENT_MODE);
    installSessionContextPolicy(session.agent, () => ({
      permissionMode: permissionModeRef.current,
      planMode: planModeRef.current,
      evidenceCatalog: evidence.catalog(12),
    }));
    // 预算观察必须最后安装：统计最终请求投影，而非中间变换
    installContextBudgetObserver(session.agent);

    const ctl = new SessionController(
      opts.sessionId,
      session.sessionFile ?? null,
      session,
      opts.modelRuntime,
      normalModeTools,
      opts.emitEvent,
      opts.emitPlanMode,
      permissionModeRef,
      opts.emitPermissionMode ?? (() => {}),
      {
        onRename: opts.onRename,
        renamedByAgent: renameProbe,
        enabled: !opts.noTitleAutomation,
        isResumed: !!opts.sessionFile,
      },
      opts.emitUsage,
      new RunGuard(opts.getMaxModelTurns, {
        appendContext: async (content, details) => {
          await session.sendCustomMessage(
            { customType: RUN_GUARD_CUSTOM_TYPE, content, display: false, details },
            { triggerTurn: false },
          );
        },
        emitPause: (pause) => opts.emitRunGuard?.(pause),
      }),
    );
    ctl.taskRuntime = taskRuntime;
    ctl.workerRole = opts.worker?.role ?? null;
    ctl.taskTool = taskTool;
    ctl.planModeRef = planModeRef;

    // 保留 AgentSession 已安装的扩展 finishTurn，再叠加安全裁决；暂停优先于扩展续跑。
    const previousFinishTurn = session.agent.finishTurn;
    session.agent.finishTurn = async (turn, signal) => {
      const previous = (await previousFinishTurn?.(turn, signal)) ?? undefined;
      if (previous?.action === "end") return previous;
      const decision = await ctl.runGuard.finishTurn(
        turn,
        shouldContinueRunGuard(
          turn.message.stopReason,
          turn.message.content.some((block) => block.type === "toolCall"),
          previous?.action === "continue",
          session.agent.hasQueuedMessages(),
        ),
      );
      // 暂停时若 steering/follow-up 仍排队，AgentSession 会在本轮 end 后再次 continue。
      // 先清空队列，保证安全暂停不会再发出一次模型请求（评审 R4 P1-1）。
      // 被清空的插话是用户刚发的内容，引擎不会落盘——必须回传渲染层退回输入框，
      // 否则用户以为模型已看到，实际消息被静默吞掉（评审 R5 P1-1）。
      if (decision?.action === "end" && ctl.runGuard.lastPause) {
        const dropped = session.clearQueue();
        const texts = [...dropped.steering, ...dropped.followUp]
          .map((text) => text.trim())
          .filter((text) => text.length > 0);
        if (texts.length > 0) opts.emitRunGuard?.({ ...ctl.runGuard.lastPause, droppedSteering: texts });
      }
      return decision ?? previous;
    };

    // 初始工具集：正常态摘除 WritePlan；恢复的计划态会话重注一次落盘即结束约定。
    const initialPlanMode = opts.planMode === true;
    ctl.planMode = initialPlanMode;
    planModeRef.current = initialPlanMode;
    session.setActiveToolsByName(
      initialPlanMode
        ? opts.worker?.role === "respond"
          ? [...PLAN_MODE_TOOLS.filter((name) => !["RenameSession", "WritePlan"].includes(name)), "ReportWork"]
          : PLAN_MODE_TOOLS.filter((name) => !opts.worker || name !== "RenameSession")
        : ctl.normalModeTools,
    );
    if (initialPlanMode) {
      await session.sendCustomMessage({
        customType: PLAN_MODE_CUSTOM_TYPE,
        content:
          opts.worker?.role === "respond"
            ? "Read-only response mode: research and answer without modifications. Finish by calling ReportWork with the complete answer in summary; do not call WritePlan."
            : PLAN_MODE_ON_MESSAGE,
        display: false,
      });
    }
    // 非默认档位（必要时询问/总不询问）恢复或新建时，重注一次模式说明：
    // 上次注入的消息可能已被压缩/截断，模型需要知道现在问不问
    if (permissionModeRef.current !== DEFAULT_PERMISSION_MODE) {
      await session.sendCustomMessage({
        customType: PERMISSION_MODE_CUSTOM_TYPE,
        content: permissionModeNote(permissionModeRef.current),
        display: false,
      });
    }

    // 事件转发 + usage 提取 + running 状态跟踪 + 蒸馏调度
    const distiller = new MemoryDistiller(opts.memoryStore, {
      cwd,
      isProject,
      agentDir: opts.agentDir,
      modelRuntime: opts.modelRuntime,
      isEnabled: opts.isDistillEnabled,
      emitUsage: (usage) => opts.emitUsage(usage), // 蒸馏消耗计账（R3-C15）
      sessionId: opts.sessionId,
    });
    ctl.distiller = distiller;
    session.subscribe((event) => {
      if (event.type === "agent_start") ctl.running = true;
      if (event.type === "agent_settled") {
        ctl.running = false;
        // 渐进式压缩第一层：接近触发线时折叠旧工具结果为可回读证据引用，
        // 让引擎的全量 LLM 摘要压缩更晚（甚至不再）触发
        maybeMicrocompact(session, settingsManager, {
          referenceEntry: (entryId) => evidence.referenceEntry(entryId),
          protectedEntryIds: evidence.protectedEntryIds(),
        });
        distiller.schedule(session);
        ctl.maybeGenerateFallbackTitle();
      }
      opts.emitEvent(event);
      // 压缩摘要是一次真实模型调用：计入会话账本，但不参与上下文环（后者由独立快照驱动）
      if (event.type === "compaction_end" && event.result?.usage) {
        ctl.emitUsageRecord(event.result.usage, "compaction");
      }
      const usage = extractUsage(event, opts.sessionId, ctl.currentModelRef());
      if (usage) opts.emitUsage(usage);
      if (event.type === "message_end" || event.type === "compaction_end" || event.type === "agent_settled") {
        const snapshot = ctl.contextUsage(
          event.type === "compaction_end" ? event.result?.estimatedTokensAfter : undefined,
        );
        if (snapshot) opts.emitContext?.(snapshot);
      }
    });

    // 权限网关经强制末尾扩展注入（permission-extension.ts）：普通与嵌套调用共用
    // tool_call 事件链，保留上游扩展 veto；不再覆盖 agent.beforeToolCall。
    return ctl;
  }

  info(): SessionInfo {
    const model = this.session.model;
    const sandbox = getSandboxService().status();
    return {
      sessionId: this.sessionId,
      sessionFile: this.sessionFile,
      planMode: this.planMode,
      running: this.isRunning(),
      permissionMode: this.permissionModeRef.current,
      sandbox:
        sandbox.state === "unavailable" ? { state: sandbox.state, reason: sandbox.reason } : { state: sandbox.state },
      model: model ? { provider: model.provider, modelId: model.id } : null,
      thinkingLevel: this.session.thinkingLevel,
      supportedThinkingLevels: model ? getSupportedThinkingLevels(model as Model<never>) : [],
    };
  }

  /**
   * 开关计划模式：切换工具集 + 注入状态消息（模型可见、UI 不显示）+ 上抛事件。
   * 运行中切换也安全：工具集对下一个模型请求生效，beforeToolCall 门禁实时读取状态。
   */
  /** 子代理偏好热更新：重算正常态工具集并刷新活跃工具（计划态只更新存储列表，退出计划态自然带上） */
  setSubagentMode(mode: SubagentMode): void {
    const mcpNames = this.normalModeTools.filter((name) => !NORMAL_MODE_TOOLS.includes(name));
    const base = mode === "off" ? NORMAL_MODE_TOOLS.filter((name) => name !== "Task") : NORMAL_MODE_TOOLS;
    this.normalModeTools = [...new Set([...base, ...mcpNames])];
    if (!this.planMode) this.session.setActiveToolsByName(this.normalModeTools);
    // 工具描述随档位热切换：引擎把 description 快照在注册时，活跃声明对象与注册表共享引用，
    // 就地更新即对下一请求生效（off→prefer 重新激活后同样是这批对象）。
    const description = taskDescriptionFor(mode);
    if (this.taskTool && this.taskTool.description !== description) this.taskTool.description = description;
    for (const tool of this.session.agent.state.tools) {
      if (tool.name === "Task" && tool.description !== description) tool.description = description;
    }
  }

  /** 生图技能热插拔：配置变完整/被清空时，活跃会话的工具集即时增删 GenerateImage */
  setImageGenReady(ready: boolean): void {
    const has = this.normalModeTools.includes("GenerateImage");
    if (ready === has) return;
    this.normalModeTools = ready
      ? [...this.normalModeTools, "GenerateImage"]
      : this.normalModeTools.filter((name) => name !== "GenerateImage");
    if (!this.planMode) this.session.setActiveToolsByName(this.normalModeTools);
  }

  async setPlanMode(enabled: boolean): Promise<void> {
    await this.applyPlanMode(enabled);
  }

  /** 切换计划工具集并注入状态说明；执行只能由用户在阅读面板显式发起。 */
  private async applyPlanMode(enabled: boolean): Promise<void> {
    if (this.planMode === enabled) return;
    this.planMode = enabled;
    this.planModeRef.current = enabled;
    this.session.setActiveToolsByName(
      enabled
        ? this.workerRole === "respond"
          ? [...PLAN_MODE_TOOLS.filter((name) => !["RenameSession", "WritePlan"].includes(name)), "ReportWork"]
          : PLAN_MODE_TOOLS
        : this.normalModeTools,
    );
    await this.session.sendCustomMessage({
      customType: PLAN_MODE_CUSTOM_TYPE,
      content:
        this.workerRole === "respond" && enabled
          ? "Read-only response mode: research and answer without modifications. Finish by calling ReportWork with the complete answer in summary; do not call WritePlan."
          : enabled
            ? PLAN_MODE_ON_MESSAGE
            : PLAN_MODE_OFF_MESSAGE,
      display: false,
    });
    this.emitPlanMode(enabled);
  }

  /**
   * 切当前会话的权隖模式（三档，运行中切换立即生效）：更新 ref + 注入模型可见说明 + 上抬事件。
   * 模式只影响"问不问"，不改变沙盒边界与计划模式门禁。
   */
  async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (this.permissionModeRef.current === mode) return;
    this.permissionModeRef.current = mode;
    this.emitPermissionMode(mode);
    await this.session.sendCustomMessage({
      customType: PERMISSION_MODE_CUSTOM_TYPE,
      content: permissionModeNote(mode),
      display: false,
    });
  }

  /** 恢复会话时给渲染进程回放历史消息 */
  history(): unknown[] {
    return [...this.session.messages];
  }

  /**
   * 引擎权威上下文占用。压缩完成时用引擎给出的投影估算立即刷新，
   * tokens=null 保持“未知”语义，绝不回落到压缩前 usage 或辅助 worker。
   */
  contextUsage(estimatedTokensAfter?: number): ContextUsageSnapshot | null {
    const current = this.session.getContextUsage();
    const contextWindow = current?.contextWindow ?? this.session.model?.contextWindow ?? 0;
    let details: ContextUsageSnapshot["details"];
    try {
      details = estimateContextBreakdown(this.session, this.session.settingsManager);
    } catch {
      details = undefined; // 分项估算失败不影响权威总量
    }
    if (estimatedTokensAfter !== undefined && contextWindow > 0) {
      return {
        tokens: estimatedTokensAfter,
        contextWindow,
        percent: (estimatedTokensAfter / contextWindow) * 100,
        estimated: true,
        details,
      };
    }
    return current ? { ...current, details } : null;
  }

  /** 是否正在运行（含引擎流式中）：宿主休眠/安全释放的前置检查 */
  isRunning(): boolean {
    return this.running || this.session.isStreaming;
  }

  /** 当前会话的权限模式（沙盒网络询问的会话归因用） */
  get currentPermissionMode(): PermissionMode {
    return this.permissionModeRef.current;
  }

  private currentModelRef(): ModelRef | null {
    const m = this.session.model;
    return m ? { provider: m.provider, modelId: m.id } : null;
  }

  /** 正在运行时发送 = steering 插话；空闲时 = 正常 prompt；图片附件随消息传给引擎 */
  async prompt(text: string, images?: { name: string; mimeType: string; data: string }[]): Promise<void> {
    if (this.firstUserText === null && text.trim()) this.firstUserText = text.trim();
    const imageContents = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    if (this.running || this.session.isStreaming) {
      this.runGuard.resetRepeatChain();
      await this.session.steer(text, imageContents);
      return;
    }
    this.runGuard.reset();
    // 每次新的用户 prompt 开启一棵新的子任务预算树；steering/续跑不重置
    this.taskRuntime.startMainPrompt();
    await this.session.prompt(text, imageContents?.length ? { images: imageContents } : undefined);
  }

  /** 用户在保护错误卡上明确继续：追加可审计指令并走 AgentSession 完整运行生命周期。 */
  async continueAfterGuard(): Promise<void> {
    if (this.isRunning()) throw new Error("Cannot continue a running session");
    const pause = this.runGuard.lastPause ?? this.persistedGuardPause();
    if (!pause) throw new Error("No paused run to continue");
    this.runGuard.reset();
    await this.session.sendCustomMessage(
      {
        customType: RUN_GUARD_CUSTOM_TYPE,
        content:
          "The user explicitly chose to continue after a harness safety pause. " +
          "Reassess the latest tool result and completed work; do not resume a repeated call or spend unnecessary turns.",
        display: false,
        details: { kind: "continue", pause },
      },
      { triggerTurn: true },
    );
  }

  private persistedGuardPause(): RunGuardPause | null {
    for (let i = this.session.messages.length - 1; i >= 0; i--) {
      const message = this.session.messages[i];
      if (message?.role !== "custom" || message.customType !== RUN_GUARD_CUSTOM_TYPE) continue;
      const details = parseRunGuardCustomDetails(message.details);
      if (details?.kind === "pause") return details.pause;
    }
    return null;
  }

  /**
   * 兜底标题：首轮跑完模型仍没调 RenameSession 时，harness 用当前会话模型
   * 做一次 completeSimple 小调用生成精炼标题，走与 AI 改名相同的 onRename 通道。
   * 只尝试一次；失败静默（侧栏保留首条消息截断的即时兜底）。
   */
  private maybeGenerateFallbackTitle(): void {
    const t = this.titleCtx;
    if (!t.enabled || t.isResumed || t.renamedByAgent.fired || this.fallbackTitleTried || !this.firstUserText) return;
    const model = this.session.model;
    if (!model) return;
    this.fallbackTitleTried = true;
    void generateFallbackTitle(this.runtime, model as Model<never>, this.firstUserText)
      .then((result) => {
        // 计账（评审 R3-C15）：兜底标题是一次真实模型调用，计入用量账本
        if (result?.usage) this.emitUsageRecord(result.usage);
        // 小调用期间模型可能刚好主动改名了，主动命名优先
        if (result?.title && !t.renamedByAgent.fired) t.onRename?.(result.title);
      })
      .catch(() => {});
  }

  /** 兜底标题等辅助调用的 usage 上抛（与会话用量同通道，归属本会话） */
  private emitUsageRecord(
    u: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
    },
    source: "compaction" | "title" = "title",
  ): void {
    const model = this.currentModelRef();
    if (!model) return;
    this.emitUsageCb({
      sessionId: this.sessionId,
      model,
      timestamp: Date.now(),
      input: u.input ?? 0,
      output: u.output ?? 0,
      cacheRead: u.cacheRead ?? 0,
      cacheWrite: u.cacheWrite ?? 0,
      costInput: u.cost?.input ?? 0,
      costOutput: u.cost?.output ?? 0,
      costCacheRead: u.cost?.cacheRead ?? 0,
      costCacheWrite: u.cost?.cacheWrite ?? 0,
      costTotal: u.cost?.total ?? 0,
      source,
    });
  }

  async abort(): Promise<void> {
    this.taskRuntime.cancel();
    await this.session.abort();
  }

  /**
   * 手动压缩上下文。引擎行为：先 abort 当前运行（不重试被中断的回合），
   * 然后生成摘要并写 compaction entry；过程与结果走 compaction_start/end 事件。
   * 摘要/保留窗口参数由共享 SettingsManager 的当前值决定（设置页实时可调）。
   */
  async compact(customInstructions?: string): Promise<{ tokensBefore: number; estimatedTokensAfter?: number }> {
    const result = await this.session.compact(customInstructions);
    return { tokensBefore: result.tokensBefore, estimatedTokensAfter: result.estimatedTokensAfter };
  }

  async setModel(ref: ModelRef): Promise<void> {
    const model = this.runtime.getModel(ref.provider, ref.modelId);
    if (!model) throw new Error(`Model not found: ${ref.provider}/${ref.modelId}`);
    await this.session.setModel(model as Model<never>);
  }

  /**
   * 目录刷新后静默换用最新模型对象（设置页编辑 compat/baseUrl 等对活跃会话即时生效）。
   * 不走 setModel：避免向会话树追加 model_change 记录、触发切换事件与鉴权检查。
   */
  refreshModelFromRegistry(): void {
    const current = this.session.model;
    if (!current) return;
    const fresh = this.runtime.getModel(current.provider, current.id);
    if (!fresh || fresh === current) return;
    this.session.agent.state.model = fresh;
  }

  setThinkingLevel(level: string): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this.session.setThinkingLevel(level as any);
  }

  async dispose(): Promise<void> {
    this.distiller?.cancel();
    this.taskRuntime.dispose();
    await this.session.dispose();
  }
}

// ---------------------------------------------------------------------------
// 兜底标题生成
// ---------------------------------------------------------------------------

/**
 * 用指定模型为首条用户消息生成精炼标题；空结果返回 null（异常上抛，调用方静默）。
 * 导出供单测。
 */
export async function generateFallbackTitle(
  runtime: ModelRuntime,
  model: Model<never>,
  userText: string,
): Promise<{
  title: string | null;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
  };
}> {
  const locale = getLocale();
  const prompt = [
    "Create a concise session title for the following request, for display in the sidebar.",
    "Use the current UI language, not the input language, unless the user explicitly requests another title language.",
    "Aim for at most 15 Chinese characters or 8 English words (60 characters). Summarize the intent, rather than copying the request.",
    "Output only the title: no quotation marks, trailing punctuation, or explanation.",
    "",
    "User request:",
    userText.slice(0, 600),
  ].join("\n");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = await runtime.completeSimple(model as any, {
    systemPrompt: buildLanguagePolicy(locale),
    messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
  });
  const raw = result.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("");
  // 清洗：压平空白 → 剥引号/结尾标点 → 截断兜底
  const title = raw
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[\s"'「『《〈（(【[]+|[\s"'」』》〉）)】\]。．.!！?？:：;；,，、…·~—-]+$/g, "")
    .slice(0, locale === "en" ? 60 : 20)
    .trim();
  return { title: title || null, usage: result.usage };
}

// ---------------------------------------------------------------------------
// usage 提取
// ---------------------------------------------------------------------------

interface UsageLike {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

/** 从 message_end 事件提取用量记录（导出供单测） */
export function extractUsage(event: AgentSessionEvent, sessionId: string, model: ModelRef | null): UsageRecord | null {
  if (event.type !== "message_end" || !model) return null;
  const msg = event.message as { role?: string; usage?: unknown; timestamp?: number };
  if (msg.role !== "assistant" || !msg.usage || typeof msg.usage !== "object") return null;
  // 对引擎结构零信任（评审 P1-3）：缺字段按 0 兜底，绝不在事件订阅链上抛异常
  const u = msg.usage as Partial<UsageLike>;
  const cost = (u.cost ?? {}) as Partial<UsageLike["cost"]>;
  return {
    sessionId,
    model,
    // 用消息产生时刻而非事件处理时刻，跨轮统计不漂移
    timestamp: typeof msg.timestamp === "number" ? msg.timestamp : Date.now(),
    input: u.input ?? 0,
    output: u.output ?? 0,
    cacheRead: u.cacheRead ?? 0,
    cacheWrite: u.cacheWrite ?? 0,
    costInput: cost.input ?? 0,
    costOutput: cost.output ?? 0,
    costCacheRead: cost.cacheRead ?? 0,
    costCacheWrite: cost.cacheWrite ?? 0,
    costTotal: cost.total ?? 0,
    source: "conversation",
  };
}

export type { SessionMode };
