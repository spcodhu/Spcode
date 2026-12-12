/**
 * 渲染进程全局状态（Zustand）。
 *
 * 数据流：preload.onEvent 推送 HostEvent → applyHostEvent 归并进 store。
 * pi 的事件流在这里被规整成 UI 直接消费的 ChatMessage/ToolCallState。
 *
 * 更新纪律：sessions map 里的 SessionState 与 messages 数组必须换引用
 * （浅拷贝后修改），否则 selector 订阅不触发重渲染。消息内容本身可变，
 * 列表组件不做 memo，直接读最新值。
 */

import type {
  AppSettings,
  ComposerDraft,
  ContextUsageSnapshot,
  ExportContextResult,
  HostEvent,
  ImageAttachment,
  ModelInfo,
  ModelRef,
  PermissionMode,
  PermissionRequest,
  QuestionRequest,
  RunGuardPause,
  ScheduledRunRetry,
  ScheduledRunRetryInput,
  SessionInfo,
  SessionMeta,
  SessionMode,
  SessionRegistryEntry,
  TaskActivity,
  TodoItem,
  UpdateState,
  UsageAggregate,
  UsageRecord,
} from "@spcode/shared";
import {
  baseName,
  cleanSessionTitle,
  imageMimeOfPath,
  isModelEnabled,
  normalizeTaskActivity,
  parseRunGuardCustomDetails,
  RUN_GUARD_CUSTOM_TYPE,
  stripImageProcessingHints,
} from "@spcode/shared";
import {
  getLocale,
  i18n,
  isDefaultSessionTitle,
  type LocalizedText,
  localizeDefaultTitle,
  renderMessage,
  setLocale,
} from "@spcode/shared/i18n";
import { classifyRunError, type RunErrorKind } from "@spcode/shared/run-error";
import { create } from "zustand";
import { formatCompact } from "./format";

// ---------------------------------------------------------------------------
// UI 消息模型
// ---------------------------------------------------------------------------

export interface ToolCallState {
  id: string;
  name: string;
  args: unknown;
  status: "running" | "done" | "error";
  output: string;
  presentation?: LocalizedText;
  /** edit/write 的 unified patch（pi details.patch，评审 R3-F1：消息流里渲染 diff） */
  patch?: string;
  /** GenerateImage 落盘的图片（pi details.images）：消息流里直接展示，重启回放不丢 */
  images?: GeneratedImageRef[];
}

/** 生图工具落盘图片的引用（路径在会话工作区守卫内，渲染层经 readWorkspaceImage 读位图） */
export interface GeneratedImageRef {
  path: string;
  mimeType: string;
}

/**
 * 消息内容按到达顺序组织成段（segment），渲染时严格单向追加、绝不重排：
 * - thinking：一段思考（done=false 表示正在流入）
 * - text：一段正文（阶段性总结或最终答复）
 * - tools：一段连续的工具调用（中途插入其它段则另起一段）
 */
export type Segment =
  | { kind: "thinking"; id: string; text: string; done: boolean }
  | { kind: "text"; id: string; text: string }
  | { kind: "tools"; id: string; calls: ToolCallState[] };

export interface ChatMessage {
  id: string;
  /** 消息产生时间（pi 原始 timestamp；实时消息取本地接收时间） */
  timestamp?: number;
  role: "user" | "assistant" | "notice";
  segments: Segment[];
  /** 用户消息携带的图片附件（base64 内联，用于气泡缩略图） */
  images?: ImageAttachment[];
  /** 用户消息携带的文件附件元信息（MD 输入模式；内容已拼进发送文本，这里仅存展示信息） */
  files?: { name: string; size: number }[];
  streaming: boolean;
  /** 桌面 Composer 的乐观消息：等待引擎 message_end(role=user) 对账，避免本地发送重复显示。 */
  optimistic?: boolean;
  /**
   * 通知类消息的负载（role === "notice" 时存在）。
   * compaction：一次上下文压缩的分隔线（tokensBefore→tokensAfter，summary 可展开）。
   * runError：运行被错误中断的错误卡（额度不足/鉴权失败/限流耗尽…，原始错误直接展示）。
   */
  notice?:
    | {
        kind: "compaction";
        tokensBefore?: number;
        tokensAfter?: number;
        summary?: string;
        /** 实时事件可区分手动/自动；历史恢复未持久化来源时为空 */
        trigger?: "auto" | "manual";
      }
    | {
        kind: "runError";
        errorKind: RunErrorKind;
        title: string;
        hint: string;
        /** 上游原始错误（英文，工程向；卡片里直接展示，不折叠） */
        raw?: string;
        /** >0 表示自动重试过 N 次仍失败 */
        attempt?: number;
        /** 运行保护暂停：错误卡提供从当前上下文继续的按钮 */
        guard?: RunGuardPause;
      };
}

/** 消息的全部正文文本（user 标题、测试断言用） */
export function messageText(m: ChatMessage): string {
  return m.segments
    .filter((s): s is Extract<Segment, { kind: "text" }> => s.kind === "text")
    .map((s) => s.text)
    .join("\n\n");
}

/**
 * 把一次运行（连续多条 assistant 消息）的段拍平成一条时间线：
 * 跨消息相邻的同类段合并（连续多轮思考并为一块、连续工具调用并为一批），
 * 不同类段之间保持到达顺序。渲染层只认这条时间线，保证输出单向无插叙。
 * 导出供单测使用。
 */
export function flattenSegments(messages: ChatMessage[]): Segment[] {
  const out: Segment[] = [];
  for (const m of messages) {
    for (const s of m.segments) {
      const last = out[out.length - 1];
      if (s.kind === "thinking" && last?.kind === "thinking") {
        last.text = last.text && s.text ? `${last.text}\n\n${s.text}` : last.text || s.text;
        last.done = last.done && s.done;
      } else if (s.kind === "tools" && last?.kind === "tools") {
        last.calls = [...last.calls, ...s.calls];
      } else if (s.kind === "text" && !s.text.trim()) {
      } else {
        out.push(s.kind === "tools" ? { ...s, calls: [...s.calls] } : { ...s });
      }
    }
  }
  return out;
}

/**
 * 渲染分组：一次任务运行 = 用户消息之后连续的 assistant 消息
 * （agentic 循环里每个模型回合一条）。运行时各回合的段会被
 * flattenSegments 拍平成一条单向时间线。
 * 导出供单测使用。
 */
export type RenderItem =
  | { kind: "user"; key: string; message: ChatMessage }
  | { kind: "notice"; key: string; message: ChatMessage }
  | { kind: "run"; key: string; messages: ChatMessage[] };

export function groupMessagesForRender(messages: ChatMessage[]): RenderItem[] {
  const items: RenderItem[] = [];
  let run: ChatMessage[] = [];
  const flush = () => {
    const first = run[0];
    if (first) items.push({ kind: "run", key: first.id, messages: [...run] });
    run = [];
  };
  for (const m of messages) {
    if (m.role === "assistant") {
      run.push(m);
    } else if (m.role === "notice") {
      // 通知（压缩分隔线等）独立成组：不打断“一次运行”的语义边界，但自身不属于任何运行
      flush();
      items.push({ kind: "notice", key: m.id, message: m });
    } else {
      flush();
      items.push({ kind: "user", key: m.id, message: m });
    }
  }
  flush();
  return items;
}

export interface SessionState {
  meta: SessionMeta;
  messages: ChatMessage[];
  running: boolean;
  usage: UsageAggregate;
  /** 账本快照版本与加载状态；历史会话打开时防止旧快照覆盖新事件 */
  usageRevision?: number;
  usageLoaded?: boolean;
  /** 最近一次请求的用量快照（旧字段，仅兼容测试/调试；不再驱动上下文环） */
  lastUsage: UsageRecord | null;
  /** pi 引擎权威上下文投影；辅助调用永不可写 */
  context?: ContextUsageSnapshot | null;
  /** 引擎正在压缩上下文（compaction_start/end 驱动；运行状态条据此显示「正在压缩」） */
  compacting?: boolean;
  supportedThinkingLevels: string[];
  todos: TodoItem[];
  /** 本轮用户 prompt 的子任务活动快照（session.task 事件按 taskId 覆盖式 upsert；新 prompt 清空） */
  tasks: TaskActivity[];
  /** 计划模式：模型只读调研并出计划，批准后才执行（持久化在主进程注册表） */
  planMode: boolean;
  /** 权限模式：三档（总是询问 / 必要时询问 / 总不询问），按会话生效（持久化在主进程注册表） */
  permissionMode: PermissionMode;
  /** pi 会话文件路径（宿主休眠后凭它唤醒；来自 create/open/activate 响应） */
  sessionFile?: string | null;
  /** 本次运行开始时间（agent_start 时记录，运行状态条耗时显示用；不持久化） */
  runStartedAt?: number;
  /** 沙盒状态（创建时确定；Composer 状态 chip 用） */
  sandbox?: { state: "active" | "disabled" | "unavailable"; reason?: string };
  /** 宿主侧是否有活跃 AgentSession；false = 已休眠，激活时需 session.activate 唤醒 */
  hostAwake?: boolean;
  /** 草稿会话：仅本地占位，不进注册表；首次发送消息时才真正创建（Finch 式懒创建） */
  draft?: boolean;
  /**
   * 本回合刚发生的模型错误（message_end 写入）。先不落错误卡：
   * 若随后 auto_retry 成功则清除；到 agent_settled 仍是错误才插入错误卡。
   */
  pendingError?: { message: string; at: number };
  /** 运行保护已暂停、等待 agent_settled 落卡的信息 */
  pendingGuard?: RunGuardPause;
  /** 引擎自动重试状态（auto_retry_start/end 驱动；运行状态条据此显示「Ns 后重试」） */
  retry?: { attempt: number; maxAttempts: number; delayMs: number; errorMessage: string };
  /** 上一次运行自动重试耗尽时的尝试次数（错误卡标注「重试 N 次后仍失败」） */
  retryFailed?: number;
}

/** 宿主 session.create/open/activate 响应（ctl.info() 的渲染进程侧镜像） */
/** 宿主 session.info() 响应（已下沉 shared；评审 R3-C12） */
type HostSessionInfo = SessionInfo;

/** 主进程注册表里的持久化会话条目（已下沉 shared 的 SessionRegistryEntry；别名保留渲染层习惯叫法） */
export type RegistrySession = SessionRegistryEntry;

/**
 * 右侧工作区面板（会话级）：收纳计划文件与模型在本会话读写过的文件预览，
 * 任务清单固定钉在面板顶部。dismissed 只影响是否显示，不清空已打开的文件，
 * 用户随时能通过顶栏按钮或再次点击链接唤回。
 */
export interface WorkspaceFileTab {
  /** 绝对路径，同一路径重复打开只聚焦/刷新内容，不产生重复标签 */
  path: string;
  label: string;
  kind: "plan" | "file";
  text: string;
}

export interface WorkspacePanelState {
  files: WorkspaceFileTab[];
  activePath: string | null;
  /** 用户通过右侧悬浮按钮显式打开过；即使暂无文件/任务也保持面板可见并展示空态。 */
  opened: boolean;
  /** 用户主动收起过面板；仅用户再次打开面板/文件时复位，发送新消息不复位。 */
  dismissed: boolean;
}

const EMPTY_WORKSPACE_PANEL: WorkspacePanelState = { files: [], activePath: null, opened: false, dismissed: false };

/** 最多同时缓存的已打开文件数（超出淠汰最早打开的那个，够用且不无限增长） */
const MAX_WORKSPACE_FILES = 8;

/** 函数式补丁在设置保存队列执行时读取最新状态，避免快速连续操作相互覆盖。 */
export type SettingsPatch = Partial<AppSettings> | ((current: AppSettings | null) => Partial<AppSettings>);

/** 面板是否应该显示：显式打开、有已打开文件、任务清单、子任务运行中或计划模式任一即可；收起状态优先。 */
export function workspacePanelVisible(
  session: Pick<SessionState, "todos" | "planMode" | "tasks"> | undefined,
  panel: WorkspacePanelState | undefined,
): boolean {
  if (!session || panel?.dismissed) return false;
  return (
    panel?.opened === true ||
    (panel?.files.length ?? 0) > 0 ||
    session.todos.length > 0 ||
    // 子任务运行中自动展开右侧面板（与 todo 同语义；用户显式关闭仍优先）
    session.tasks.some((task) => task.status === "queued" || task.status === "running") ||
    session.planMode === true
  );
}

interface StoreState {
  ready: boolean;
  hostReady: boolean;
  settings: AppSettings | null;
  models: ModelInfo[];
  sessions: Record<string, SessionState>;
  sessionOrder: string[];
  activeSessionId: string | null;
  registrySessions: RegistrySession[];
  /**
   * 输入框草稿（按会话保存，落盘 ~/.spcode/composer-drafts.json）。
   * key：正式会话 = sessionId；未落盘新会话 = draft:<mode>:<cwd> 稳定 key（composerDraftKeyOf）。
   */
  composerDrafts: Record<string, ComposerDraft>;
  pendingQuestions: QuestionRequest[];
  pendingPermissions: PermissionRequest[];
  /** 右侧工作区面板：按会话记录已打开文件、当前聚焦项与是否被用户收起 */
  workspacePanels: Record<string, WorkspacePanelState>;
  /** 工作区位图全屏灯箱（点击正文/工具/文件列表的图片入口，与生图画廊同效果）；null = 关闭 */
  workspaceImagePreview: ImageAttachment | null;
  lastError: string | null;
  /** 轻量通知（定时任务触发等）：自动消失，点击可跳到对应会话 */
  notice: { text: string; presentation?: LocalizedText; sessionId?: string; tone?: "success" } | null;
  /** 更新状态机（主进程推送；idle 时侧栏不显示更新按钮） */
  updateState: UpdateState;
  /** 主进程持久化的错误定时重试（每个会话最多一条） */
  runRetries: ScheduledRunRetry[];

  init(): Promise<void>;
  createSession(mode: SessionMode, cwd?: string): Promise<string>;
  /** Fork 会话：复制源会话完整上下文到新会话（弹窗选项可覆盖模型/思考档位/计划模式），返回新会话 id */
  forkSession(
    sourceId: string,
    opts: { title?: string; model?: ModelRef; thinkingLevel?: string; planMode?: boolean },
  ): Promise<string>;
  /** Fork 弹窗当前针对的源会话 id（null = 关闭） */
  forkDialogFor: string | null;
  /** 更新输入框草稿（合并 patch；内容全空且为纯文本模式时删 key，保持 map 干净） */
  setComposerDraft(key: string, patch: Partial<Omit<ComposerDraft, "updatedAt">>): void;
  /** 清除输入框草稿（发送成功/会话删除时调用） */
  clearComposerDraft(key: string): void;
  setForkDialogFor(id: string | null): void;
  /** 导出会话上下文（handoff）：落盘三件套并把接力提示词复制到剪贴板 */
  exportSessionContext(id: string): Promise<void>;
  /** 草稿会话落盘：首次发送消息时才真正创建并写入历史，返回正式 sessionId */
  materializeDraft(draftId: string): Promise<string>;
  openSession(entry: RegistrySession): Promise<void>;
  openSessionById(id: string): Promise<void>;
  deleteSession(id: string): Promise<void>;
  setActive(id: string): void;
  sendPrompt(text: string, images?: ImageAttachment[], files?: { name: string; size: number }[]): Promise<boolean>;
  abort(): Promise<void>;
  /** 用户明确继续被运行保护暂停的会话 */
  continueRun(sessionId: string): Promise<void>;
  /** 手动压缩当前会话上下文（结果与异常都以会话内 notice 呈现，不使用全局提示） */
  compactSession(): Promise<void>;
  setModel(ref: ModelRef): Promise<void>;
  setThinkingLevel(level: string): Promise<void>;
  setPlanMode(enabled: boolean): Promise<void>;
  /** 切换当前会话的权限模式（三档，立即生效并持久化到注册表） */
  setPermissionMode(mode: PermissionMode): Promise<void>;
  replyPermission(requestId: string, approved: boolean, scope?: import("@spcode/shared").PermissionScope): void;
  replyQuestion(requestId: string, answers: import("@spcode/shared").QuestionAnswers): void;
  /** 打开一个工作区文件（计划文件走 kind:"plan"；普通文件由主进程按当前会话确定 cwd/scratch） */
  openWorkspaceFile(input: { path: string; kind: "plan" | "file"; label?: string }): Promise<void>;
  /** 文件右键菜单：默认应用打开 / 复制路径 / 在文件管理器中显示（不弹菜单则静默结束） */
  showWorkspaceFileMenu(input: { path: string; kind: "plan" | "file" }): Promise<void>;
  /** 切换到已打开的某个文件标签 */
  focusWorkspaceFile(path: string): void;
  /** 保留已打开标签，但回到会话交付文件列表 */
  showWorkspaceLibrary(): void;
  /** 关闭单个文件标签（关掉的是当前聚焦项时，焦点移到相邻标签） */
  closeWorkspaceFile(path: string): void;
  /** 收起整个工作区面板（不影响已打开文件与任务清单数据） */
  dismissWorkspacePanel(): void;
  /** 按当前可见性取反：显示中则收起，隐藏中则唤回 */
  toggleWorkspacePanel(): void;
  /** 用户明确开始：先关闭计划模式，确认工具恢复后再发送执行指令 */
  startPlanExecution(): Promise<boolean>;
  applyHostEvent(event: HostEvent): void;
  refreshModels(): Promise<void>;
  /** 重新拉取会话注册表（定时任务新建会话 / sessions.changed 事件后调用） */
  refreshSessions(): Promise<void>;
  saveSettings(patch: SettingsPatch): Promise<void>;
  scheduleRunRetry(input: ScheduledRunRetryInput): Promise<ScheduledRunRetry>;
  cancelRunRetry(id: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// pi 事件规整
// ---------------------------------------------------------------------------

interface PiContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
  /** image 块字段（pi ImageContent：base64 内联） */
  data?: string;
  mimeType?: string;
}

/**
 * pi 消息的 content 块按数组顺序天然带时间序（思考/正文/工具调用交错），
 * 直接按序转段：相邻同类合并，工具调用相邻的并入同一批。
 * toolResults 用于历史回放时回填工具输出。
 */
function contentToSegments(
  content: unknown,
  toolResults?: Map<
    string,
    { text: string; isError: boolean; presentation?: LocalizedText; patch?: string; images?: GeneratedImageRef[] }
  >,
): Segment[] {
  if (!Array.isArray(content)) return [];
  const out: Segment[] = [];
  for (const b of content as PiContentBlock[]) {
    if (b.type === "thinking" && b.thinking) {
      const last = out[out.length - 1];
      if (last?.kind === "thinking") last.text += b.thinking;
      else out.push({ kind: "thinking", id: nextMsgId(), text: b.thinking, done: true });
    } else if (b.type === "text" && b.text) {
      const last = out[out.length - 1];
      if (last?.kind === "text") last.text += b.text;
      else out.push({ kind: "text", id: nextMsgId(), text: b.text });
    } else if (b.type === "toolCall" && b.id && b.name) {
      const res = toolResults?.get(b.id);
      const last = out[out.length - 1];
      const call: ToolCallState = {
        id: b.id,
        name: b.name,
        args: b.arguments,
        status: res ? (res.isError ? "error" : "done") : "running",
        output: res?.text ?? "",
        ...(res?.presentation ? { presentation: res.presentation } : {}),
        ...(res?.patch ? { patch: res.patch } : {}),
        ...(res?.images?.length ? { images: res.images } : {}),
      };
      if (last?.kind === "tools") last.calls.push(call);
      else out.push({ kind: "tools", id: nextMsgId(), calls: [call] });
    }
  }
  return out;
}

function extractPresentation(result: unknown): LocalizedText | undefined {
  const descriptor = (result as { details?: { presentation?: unknown } } | null)?.details?.presentation;
  if (!descriptor || typeof descriptor !== "object") return undefined;
  const { key, params } = descriptor as LocalizedText;
  if (typeof key !== "string" || !i18n.exists(key)) return undefined;
  if (
    params &&
    (typeof params !== "object" ||
      Array.isArray(params) ||
      Object.values(params).some((value) => typeof value !== "string" && typeof value !== "number"))
  )
    return undefined;
  return { key, ...(params ? { params } : {}) };
}

/** 从工具结果 details.images 提取生图落盘引用（逐项校验，非法项剔除） */
export function extractImages(result: unknown): GeneratedImageRef[] | undefined {
  const raw = (result as { details?: { images?: unknown } } | null)?.details?.images;
  if (!Array.isArray(raw)) return undefined;
  const images = raw.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const { path, mimeType } = item as { path?: unknown; mimeType?: unknown };
    if (typeof path !== "string" || !path.trim() || typeof mimeType !== "string" || !mimeType.startsWith("image/")) {
      return [];
    }
    return [{ path, mimeType }];
  });
  return images.length ? images : undefined;
}

function extractResultText(result: unknown): string {
  if (result == null) return "";
  if (typeof result === "string") return result;
  const content = (result as { content?: unknown }).content;
  if (Array.isArray(content)) {
    return (content as PiContentBlock[])
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text)
      .join("\n");
  }
  try {
    return JSON.stringify(result).slice(0, 2000);
  } catch {
    return String(result);
  }
}

const EMPTY_USAGE: UsageAggregate = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  costInput: 0,
  costOutput: 0,
  costCacheRead: 0,
  costCacheWrite: 0,
  costTotal: 0,
  count: 0,
  unpricedCount: 0,
};

let msgSeq = 0;
const nextMsgId = () => `m${++msgSeq}`;

/**
 * 压缩分隔线消息（compaction_end 实时插入 / 会话恢复时由 compactionSummary 回放）。
 * 让用户能回答「是不是压缩过」：线内注明前后 token 量，摘要可展开。
 */
function compactionDoneKey(trigger?: "auto" | "manual") {
  return trigger === "manual"
    ? "integration:compaction.manualDone"
    : trigger === "auto"
      ? "integration:compaction.autoDone"
      : "integration:compaction.done";
}

function makeCompactionNotice(
  tokensBefore?: number,
  tokensAfter?: number,
  summary?: string,
  trigger?: "auto" | "manual",
): ChatMessage {
  const range =
    tokensBefore !== undefined
      ? `${formatCompact(tokensBefore)}${tokensAfter !== undefined ? ` → ${formatCompact(tokensAfter)}` : ""}`
      : "";
  return {
    id: nextMsgId(),
    role: "notice",
    segments: [
      {
        kind: "text",
        id: nextMsgId(),
        text: i18n.t(compactionDoneKey(trigger), { range: range ? ` · ${range}` : "" }),
      },
    ],
    streaming: false,
    notice: { kind: "compaction", tokensBefore, tokensAfter, summary, trigger },
  };
}

function relocalizeNoticeMessage(message: ChatMessage): ChatMessage {
  if (message.notice?.kind === "runError") {
    const guard = message.notice.guard;
    const info = guard
      ? {
          title: i18n.t(`errors:run.${guard.reason}.title`),
          hint: i18n.t(`errors:run.${guard.reason}.hint`),
        }
      : classifyRunError(message.notice.raw);
    const text = message.notice.attempt
      ? i18n.t("integration:run.retryFailed", { title: info.title, count: message.notice.attempt })
      : info.title;
    return {
      ...message,
      segments: message.segments.map((segment) => (segment.kind === "text" ? { ...segment, text } : segment)),
      notice: {
        ...message.notice,
        title: info.title,
        hint: info.hint,
        raw: guard ? runGuardRaw(guard) : message.notice.raw,
      },
    };
  }
  if (message.notice?.kind === "compaction") {
    const { tokensBefore, tokensAfter } = message.notice;
    const range =
      tokensBefore !== undefined
        ? `${formatCompact(tokensBefore)}${tokensAfter !== undefined ? ` → ${formatCompact(tokensAfter)}` : ""}`
        : "";
    const text = i18n.t(compactionDoneKey(message.notice.trigger), { range: range ? ` · ${range}` : "" });
    return {
      ...message,
      segments: message.segments.map((segment) => (segment.kind === "text" ? { ...segment, text } : segment)),
    };
  }
  return message;
}

/** 引擎压缩错误消息（英文、工程向）→ 用户可读文案 */
function friendlyCompactionError(message: string): string {
  if (/Nothing to compact/i.test(message)) return i18n.t("integration:compaction.short");
  if (/Already compacted/i.test(message)) return i18n.t("integration:compaction.already");
  if (/cancelled/i.test(message)) return i18n.t("integration:compaction.cancelled");
  if (/No model selected/i.test(message)) return i18n.t("integration:compaction.noModel");
  return message;
}

/**
 * 运行被错误中断的错误卡（额度不足/鉴权失败/限流耗尽/上下文超长/网络）。
 * 与压缩通知同为 notice 角色，但渲染成危险色卡片而不是分隔线。
 */
export function makeRunErrorNotice(raw: string, attempt?: number): ChatMessage {
  const info = classifyRunError(raw);
  return {
    id: nextMsgId(),
    role: "notice",
    segments: [
      {
        kind: "text",
        id: nextMsgId(),
        text: attempt ? i18n.t("integration:run.retryFailed", { title: info.title, count: attempt }) : info.title,
      },
    ],
    streaming: false,
    notice: {
      kind: "runError",
      errorKind: info.kind,
      title: info.title,
      hint: info.hint,
      raw,
      ...(attempt && attempt > 0 ? { attempt } : {}),
    },
  };
}

/** 运行保护暂停也复用 runError 卡；guard 字段提供续跑与结构化历史回放。 */
function runGuardRaw(pause: RunGuardPause): string {
  return pause.reason === "maxTurns"
    ? i18n.t("errors:run.maxTurns.details", { turnCount: pause.turnCount, limit: pause.limit ?? 0 })
    : i18n.t("errors:run.repeatTool.details", {
        toolName: pause.toolName ?? "unknown",
        repeatCount: pause.repeatCount ?? 0,
        arguments: pause.argumentsPreview ?? "{}",
      });
}

export function makeRunGuardNotice(pause: RunGuardPause): ChatMessage {
  const kind = pause.reason;
  const title = i18n.t(`errors:run.${kind}.title`);
  const hint = i18n.t(`errors:run.${kind}.hint`);
  const raw = runGuardRaw(pause);
  return {
    id: nextMsgId(),
    role: "notice",
    segments: [{ kind: "text", id: nextMsgId(), text: title }],
    streaming: false,
    notice: { kind: "runError", errorKind: kind, title, hint, raw, guard: pause },
  };
}

/**
 * 宿主事件订阅句柄（模块级）。
 * StrictMode 下 App 的挂载 effect 会跑两次，init() 随之重入；
 * 订阅必须幂等，否则每个 HostEvent 被应用两遍（回复气泡重复、用量翻倍）。
 */
let unsubscribeHostEvents: (() => void) | null = null;
let settingsSaveQueue: Promise<void> = Promise.resolve();
let unsubscribeUpdateState: (() => void) | null = null;

/** 草稿持久化订阅幂等标记 + 防抖定时器（500ms 合并不停打字产生的连续写盘） */
let draftsPersistSubscribed = false;
let draftsPersistTimer: ReturnType<typeof setTimeout> | null = null;

/** materializeDraft 的 in-flight 锁（评审 R3-C11：双击/连回车不会把同一草稿物化成两个会话） */
const materializingDrafts = new Map<string, Promise<string>>();

function scheduleDraftsPersist(drafts: Record<string, ComposerDraft>): void {
  if (draftsPersistTimer) clearTimeout(draftsPersistTimer);
  draftsPersistTimer = setTimeout(() => {
    draftsPersistTimer = null;
    void window.spcode.setComposerDrafts(drafts).catch(() => {});
  }, 500);
}

/** 解除宿主事件订阅（App 卸载 / StrictMode 重挂载清理时调用） */
export function teardownHostEvents(): void {
  unsubscribeHostEvents?.();
  unsubscribeHostEvents = null;
  unsubscribeUpdateState?.();
  unsubscribeUpdateState = null;
}

/** 找到或创建当前正在流式输出的 assistant 消息 */
function ensureStreamingMessage(session: SessionState): ChatMessage {
  const last = session.messages[session.messages.length - 1];
  if (last && last.role === "assistant" && last.streaming) return last;
  const msg: ChatMessage = {
    id: nextMsgId(),
    role: "assistant",
    timestamp: Date.now(),
    segments: [],
    streaming: true,
  };
  session.messages.push(msg);
  return msg;
}

/**
 * 追加一段 delta 到当前流式消息：与上一段同类则续写，否则另起新段。
 * 这是"输出单向无插叙"的关键——段的顺序就是事件到达顺序。
 */
function appendDelta(session: SessionState, kind: "text" | "thinking", delta: string): void {
  const msg = ensureStreamingMessage(session);
  const last = msg.segments[msg.segments.length - 1];
  if (last?.kind === kind) {
    last.text += delta;
    if (last.kind === "thinking") last.done = false;
  } else {
    msg.segments.push(
      kind === "thinking"
        ? { kind: "thinking", id: nextMsgId(), text: delta, done: false }
        : { kind: "text", id: nextMsgId(), text: delta },
    );
  }
}

/** 消息是否完全没有内容（空占位判定） */
function isEmptyMessage(m: ChatMessage): boolean {
  return !m.segments.some(
    (s) =>
      ((s.kind === "text" || s.kind === "thinking") && s.text.trim()) || (s.kind === "tools" && s.calls.length > 0),
  );
}

/** 收尾悬挂的流式消息：空占位直接丢弃，已有内容则定格（运行结束/出错时调用） */
function settleStreamingTail(session: SessionState): void {
  // 从后往前找最后一条仍在流式的 assistant 消息定格——消息流尾部可能隔着
  // 压缩完成提示等 notice（自动压缩发生在回合结束后、agent_settled 前）
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const m = session.messages[i];
    if (m?.role !== "assistant") continue;
    if (!m.streaming) return;
    if (isEmptyMessage(m)) {
      session.messages.splice(i, 1);
    } else {
      for (const s of m.segments) if (s.kind === "thinking") s.done = true;
      m.streaming = false;
    }
    return;
  }
}

/**
 * 清掉尾部的空 assistant 占位。
 * 错误回合（stopReason=error）的 content 为空，message_end 会留下一条空白消息，
 * 渲染出来就是一块无内容的空隙，且它已不是 streaming，settleStreamingTail 管不了。
 */
function dropEmptyTail(session: SessionState): void {
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const m = session.messages[i];
    if (m?.role === "notice") continue;
    if (m?.role === "assistant" && !m.streaming && isEmptyMessage(m)) {
      session.messages.splice(i, 1);
      continue;
    }
    return;
  }
}

/** 把一条原始会话事件应用到会话状态上（导出供单测：纯状态变换，无副作用） */
export function applySessionEvent(session: SessionState, event: Record<string, unknown>): void {
  const type = event.type as string;
  switch (type) {
    case "message_update": {
      const ame = (event as { assistantMessageEvent?: { type: string; delta?: string } }).assistantMessageEvent;
      if (!ame) break;
      if (ame.type === "text_delta" && ame.delta) {
        appendDelta(session, "text", ame.delta);
      } else if (ame.type === "thinking_delta" && ame.delta) {
        appendDelta(session, "thinking", ame.delta);
      }
      break;
    }
    case "message_end": {
      const msg = event.message as {
        role?: string;
        content?: unknown;
        stopReason?: string;
        errorMessage?: string;
        timestamp?: number;
      };
      if (msg.role === "user") {
        // 新一轮 prompt：宿主空闲时才会 runGuard.reset + startMainPrompt 重开子任务树，面板同步清空上一轮快照；
        // 运行中插话（steering）宿主走 session.steer 不重开任务树，快照必须保留。
        // agent_start（引擎事件）晚于本轮 user 消息落盘，故此处 running=false 即新轮次。
        if (!session.running) session.tasks = [];
        const images = Array.isArray(msg.content)
          ? (msg.content as PiContentBlock[])
              .filter((block) => block.type === "image" && block.data)
              .map((block, index) => ({
                name: `image-${index + 1}`,
                mimeType: block.mimeType || "image/png",
                data: block.data!,
              }))
          : [];
        const rawText = Array.isArray(msg.content)
          ? (msg.content as PiContentBlock[])
              .filter((block) => block.type === "text" && block.text)
              .map((block) => block.text)
              .join("\n\n")
          : "";
        // 引擎会为大图追加坐标映射提示给模型；UI 只保留用户原文，模型上下文不受影响。
        const text = images.length > 0 ? stripImageProcessingHints(rawText) : rawText;
        const segments: Segment[] = text ? [{ kind: "text", id: nextMsgId(), text }] : [];
        let optimistic: ChatMessage | undefined;
        for (let i = session.messages.length - 1; i >= 0; i--) {
          const candidate = session.messages[i]!;
          if (candidate.role === "user" && candidate.optimistic && messageText(candidate) === text) {
            optimistic = candidate;
            break;
          }
        }
        if (optimistic) {
          // 保留本地附件和稳定的消息 id，只认领引擎权威时间戳并清除乐观标记。
          if (typeof msg.timestamp === "number") optimistic.timestamp = msg.timestamp;
          delete optimistic.optimistic;
        } else if (text || images.length > 0) {
          // 手机 / 飞书 / 定时任务等入口绕过 Composer，必须由引擎事件补齐 PC 历史。
          session.messages.push({
            id: nextMsgId(),
            role: "user",
            timestamp: msg.timestamp ?? Date.now(),
            segments,
            ...(images.length ? { images } : {}),
            streaming: false,
          });
        }
        break;
      }
      if (msg.role === "assistant") {
        const cur = ensureStreamingMessage(session);
        if (typeof msg.timestamp === "number") cur.timestamp = msg.timestamp;
        if (cur.segments.length === 0 && Array.isArray(msg.content)) {
          // 非流式提供商兜底：没有 delta 事件，从最终 content 按序重建段
          cur.segments = contentToSegments(msg.content);
        }
        for (const s of cur.segments) if (s.kind === "thinking") s.done = true;
        cur.streaming = false;
        // 错误回合（额度不足/鉴权失败/限流耗尽…）：先记账，到 agent_settled 才落错误卡。
        // 先落卡会在「自动重试后成功」时留下误导性的红卡。
        if (msg.stopReason === "error") {
          session.pendingError = {
            message: msg.errorMessage?.trim() || i18n.t("integration:run.noReason"),
            at: Date.now(),
          };
        } else if (msg.stopReason === "stop") {
          // 成功的回合清账：前面的错误已被重试救回
          session.pendingError = undefined;
        }
        // aborted：用户主动取消，既不留错误卡也不清上一次未能展示的错误（下个 settled 统一处理）
      }
      break;
    }
    case "auto_retry_start": {
      // 引擎在自动重试（2s → 4s → …）：状态条要可见，否则用户以为卡死/中断
      const e = event as { attempt?: number; maxAttempts?: number; delayMs?: number; errorMessage?: string };
      session.retry = {
        attempt: e.attempt ?? 1,
        maxAttempts: e.maxAttempts ?? 3,
        delayMs: e.delayMs ?? 0,
        errorMessage: e.errorMessage ?? "",
      };
      break;
    }
    case "auto_retry_end": {
      const e = event as { success?: boolean; finalError?: string; attempt?: number };
      const attempt = e.attempt ?? session.retry?.attempt;
      session.retry = undefined;
      if (e.success) {
        // 重试救回来了：清账，不留红卡
        session.pendingError = undefined;
        session.retryFailed = undefined;
      } else if (/cancel(?:l)?ed|abort/i.test(e.finalError ?? "")) {
        // 用户在重试退避中取消：不是模型错误，不打扰
        session.pendingError = undefined;
        session.retryFailed = undefined;
      } else if (e.finalError?.trim()) {
        session.pendingError = { message: e.finalError.trim(), at: Date.now() };
        session.retryFailed = attempt;
      }
      break;
    }
    case "tool_execution_start": {
      const cur = ensureStreamingMessage(session);
      const call: ToolCallState = {
        id: event.toolCallId as string,
        name: event.toolName as string,
        args: event.args,
        status: "running",
        output: "",
      };
      const last = cur.segments[cur.segments.length - 1];
      if (last?.kind === "tools") last.calls.push(call);
      else cur.segments.push({ kind: "tools", id: nextMsgId(), calls: [call] });
      break;
    }
    case "tool_execution_update": {
      const tc = findToolCall(session, event.toolCallId as string);
      if (tc) tc.output = extractResultText((event as { partialResult?: unknown }).partialResult);
      break;
    }
    case "tool_execution_end": {
      const tc = findToolCall(session, event.toolCallId as string);
      if (tc) {
        tc.status = (event.isError as boolean) ? "error" : "done";
        tc.output = extractResultText((event as { result?: unknown }).result);
        // 评审 R3-F1：edit/write 工具结果 details 里带 unified patch，存下来给 diff 渲染
        const details = ((event as { result?: unknown }).result as { details?: { patch?: unknown } } | undefined)
          ?.details;
        if (typeof details?.patch === "string" && details.patch) tc.patch = details.patch;
        const images = extractImages((event as { result?: unknown }).result);
        if (images) tc.images = images;
        const presentation = extractPresentation((event as { result?: unknown }).result);
        if (presentation) tc.presentation = presentation;
      }
      break;
    }
    case "agent_start":
      session.running = true;
      session.runStartedAt = Date.now();
      session.pendingError = undefined;
      session.pendingGuard = undefined;
      session.retry = undefined;
      session.retryFailed = undefined;
      break;
    case "compaction_start":
      // 引擎开始压缩（自动阈值/溢出/手动）：状态条显示「正在压缩上下文…」
      session.compacting = true;
      break;
    case "compaction_end": {
      session.compacting = false;
      const e = event as {
        result?: { tokensBefore?: number; estimatedTokensAfter?: number; summary?: string };
        reason?: "manual" | "threshold" | "overflow";
        aborted?: boolean;
        errorMessage?: string;
      };
      if (e.result) {
        session.messages.push(
          makeCompactionNotice(
            e.result.tokensBefore,
            e.result.estimatedTokensAfter,
            e.result.summary,
            e.reason === "manual" ? "manual" : "auto",
          ),
        );
      } else if (!e.aborted && e.errorMessage) {
        // 失败也要留痕（用户点了手动压缩却什么都没发生是最差的体验）；aborted = 用户主动取消，不打扰
        session.messages.push({
          id: nextMsgId(),
          role: "notice",
          segments: [
            {
              kind: "text",
              id: nextMsgId(),
              text: i18n.t("integration:compaction.failed", { error: friendlyCompactionError(e.errorMessage) }),
            },
          ],
          streaming: false,
        });
      }
      break;
    }
    case "agent_settled": {
      session.running = false;
      session.runStartedAt = undefined;
      session.retry = undefined;
      // 运行结束（含 abort）：空占位消息不再转圈，有内容的定格
      settleStreamingTail(session);
      dropEmptyTail(session);
      // 回合以错误收场（额度不足/鉴权失败/限流耗尽…）：落一张持久的错误卡。
      // 这是唯一提示通道——旧实现什么都不显示，任务“凭空中断”。
      const err = session.pendingError;
      const guard = session.pendingGuard;
      const attempts = session.retryFailed;
      session.pendingError = undefined;
      session.pendingGuard = undefined;
      session.retryFailed = undefined;
      if (guard) session.messages.push(makeRunGuardNotice(guard));
      else if (err) session.messages.push(makeRunErrorNotice(err.message, attempts));
      break;
    }
  }
}

function findToolCall(session: SessionState, id: string): ToolCallState | undefined {
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const m = session.messages[i];
    if (m?.role !== "assistant") continue;
    for (let j = m.segments.length - 1; j >= 0; j--) {
      const seg = m.segments[j];
      if (seg?.kind === "tools") {
        const tc = seg.calls.find((t) => t.id === id);
        if (tc) return tc;
      }
    }
    if (!m.streaming) break;
  }
  return undefined;
}

/** pi 持久化消息 → UI 消息（恢复会话时回放）。content 块有序，段按原顺序还原。导出供单测使用 */
export function historyToMessages(messages: unknown[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  /** toolCallId → 结果，用于回填工具卡片输出 */
  const toolResults = new Map<
    string,
    { text: string; isError: boolean; presentation?: LocalizedText; patch?: string; images?: GeneratedImageRef[] }
  >();
  for (const raw of messages) {
    const m = raw as {
      role?: string;
      content?: unknown;
      toolCallId?: string;
      isError?: boolean;
    };
    if (m.role === "toolResult" && m.toolCallId) {
      const details = (raw as { details?: { patch?: unknown } }).details;
      const images = extractImages(raw);
      toolResults.set(m.toolCallId, {
        text: extractResultText(m),
        isError: !!m.isError,
        presentation: extractPresentation(raw),
        ...(typeof details?.patch === "string" ? { patch: details.patch } : {}),
        ...(images ? { images } : {}),
      });
    }
  }
  for (const raw of messages) {
    const m = raw as {
      role?: string;
      content?: unknown;
      summary?: string;
      tokensBefore?: number;
      stopReason?: string;
      errorMessage?: string;
      timestamp?: number;
      customType?: string;
      details?: unknown;
    };
    if (m.role === "compactionSummary") {
      // 压缩检查点：回放为分隔线（压缩前的历史已折叠成摘要，可从线上展开查看）
      out.push(
        makeCompactionNotice(typeof m.tokensBefore === "number" ? m.tokensBefore : undefined, undefined, m.summary),
      );
    } else if (m.role === "user") {
      const blocks = Array.isArray(m.content) ? (m.content as PiContentBlock[]) : [];
      const rawText = blocks
        .filter((b) => b.type === "text" && b.text)
        .map((b) => b.text)
        .join("\n");
      // 图片附件块还原成 images（否则重新打开会话后历史里的图片会丢失）
      const images = blocks
        .filter((b) => b.type === "image" && b.data)
        .map((b, i) => ({
          name: `image-${i + 1}`,
          mimeType: b.mimeType || "image/png",
          data: b.data as string,
        }));
      const text = images.length > 0 ? stripImageProcessingHints(rawText) : rawText;
      if (text || images.length > 0) {
        out.push({
          id: nextMsgId(),
          role: "user",
          timestamp: typeof m.timestamp === "number" ? m.timestamp : undefined,
          segments: text ? [{ kind: "text", id: nextMsgId(), text }] : [],
          ...(images.length ? { images } : {}),
          streaming: false,
        });
      }
    } else if (m.role === "custom" && m.customType === RUN_GUARD_CUSTOM_TYPE) {
      const details = parseRunGuardCustomDetails(m.details);
      if (details?.kind === "pause") out.push(makeRunGuardNotice(details.pause));
    } else if (m.role === "assistant") {
      // 错误回合：content 可能为空（额度/鉴权类不可重试），但也可能已流出一部分正文——
      // 先回放已有的段，再追加错误卡；否则重启后「任务被中断」的痕迹会彻底消失（旧实现的坑）。
      const segments = contentToSegments(m.content, toolResults);
      if (segments.length > 0) {
        out.push({
          id: nextMsgId(),
          role: "assistant",
          timestamp: typeof m.timestamp === "number" ? m.timestamp : undefined,
          segments,
          streaming: false,
        });
      }
      if (m.stopReason === "error" && m.errorMessage?.trim()) {
        out.push(makeRunErrorNotice(m.errorMessage.trim()));
      }
    }
  }
  return out;
}

/** 浅拷贝 SessionState + messages 数组后再修改，保证引用变化触发渲染 */
function touchSession(s: StoreState, sessionId: string, mutate: (draft: SessionState) => void): StoreState {
  const old = s.sessions[sessionId];
  if (!old) return s;
  const draft: SessionState = { ...old, messages: [...old.messages], usage: { ...old.usage } };
  mutate(draft);
  return { ...s, sessions: { ...s.sessions, [sessionId]: draft } };
}

/** 切换/新建会话时丢弃其他空草稿（保留 keepId），返回 sessions/sessionOrder 局部更新 */
function pruneDrafts(s: StoreState, keepId: string | null): Pick<StoreState, "sessions" | "sessionOrder"> {
  const stale = Object.values(s.sessions).filter((x) => x.draft && x.meta.id !== keepId);
  if (stale.length === 0) return { sessions: s.sessions, sessionOrder: s.sessionOrder };
  const drop = new Set(stale.map((x) => x.meta.id));
  const sessions = Object.fromEntries(Object.entries(s.sessions).filter(([id]) => !drop.has(id)));
  return { sessions, sessionOrder: s.sessionOrder.filter((id) => !drop.has(id)) };
}

/** 草稿 key：draft 会话（点加号未提交）用 mode+cwd 稳定 key——会话对象被
 *  pruneDrafts 清理或重启 App 后，再次点加号仍命中同一份草稿（Finch 式体验） */
export function composerDraftKeyOf(session: SessionState | undefined, sessionId: string): string {
  if (session?.draft) return `draft:${session.meta.mode}:${session.meta.cwd}`;
  return sessionId;
}

/**
 * 安全暂停丢弃的插话退回输入框（评审 R5 P1-1）：引擎不会落盘这些原文，
 * 不退回就会「UI 有乐观气泡、历史里没有、模型也没看到」。
 */
function restoreDroppedDrafts(
  state: StoreState,
  sessionId: string,
  dropped: { text: string[]; attachments: ImageAttachment[]; fileNames: string[] },
): Record<string, ComposerDraft> {
  const key = composerDraftKeyOf(state.sessions[sessionId], sessionId);
  const prev = state.composerDrafts[key];
  // 文件附件的内容不在消息里（只存展示元信息）；若回填文本里已带 <file> 全文就不必再提醒
  const embedded = dropped.text.some((text) => text.includes("<file"));
  const fileNote =
    dropped.fileNames.length > 0 && !embedded
      ? i18n.t("chat:message.droppedFiles", { names: dropped.fileNames.join("、") })
      : "";
  const text = [prev?.text ?? "", ...dropped.text, fileNote].filter((part) => part.trim()).join("\n\n");
  return {
    ...state.composerDrafts,
    [key]: {
      text,
      attachments: [...(prev?.attachments ?? []), ...dropped.attachments],
      files: prev?.files ?? [],
      inputMode: prev?.inputMode ?? "plain",
      updatedAt: Date.now(),
    },
  };
}

/**
 * 回收未送达的乐观用户气泡，交回它们的原文与图片/文件附件。
 *
 * 判定依据：乐观气泡只会在引擎真发出去（`message_end` role=user）后被认领，
 * 因此安全暂停结束时还带 `optimistic` 的用户消息必然从未送达模型——
 * 包括纯图片插话（引擎队列只存文本，`clearQueue()` 回传里根本没有它们，评审 R5 P1-1）。
 */
function takeUndeliveredOptimistic(messages: ChatMessage[]): {
  messages: ChatMessage[];
  texts: string[];
  attachments: ImageAttachment[];
  fileNames: string[];
} {
  const texts: string[] = [];
  const attachments: ImageAttachment[] = [];
  const fileNames: string[] = [];
  let removed = false;
  const kept = messages.filter((message) => {
    if (message.role !== "user" || !message.optimistic) return true;
    removed = true;
    const text = messageText(message).trim();
    if (text) texts.push(text);
    if (message.images?.length) attachments.push(...message.images);
    if (message.files?.length) fileNames.push(...message.files.map((file) => file.name));
    return false;
  });
  if (!removed) return { messages, texts: [], attachments: [], fileNames: [] };
  return { messages: kept, texts, attachments, fileNames };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const useStore = create<StoreState>((set, get) => ({
  ready: false,
  hostReady: false,
  settings: null,
  models: [],
  sessions: {},
  sessionOrder: [],
  activeSessionId: null,
  registrySessions: [],
  composerDrafts: {},
  pendingQuestions: [],
  pendingPermissions: [],
  workspacePanels: {},
  workspaceImagePreview: null,
  lastError: null,
  notice: null,
  updateState: { status: "idle" },
  runRetries: [],
  forkDialogFor: null,

  setForkDialogFor(id) {
    set({ forkDialogFor: id });
  },

  setComposerDraft(key, patch) {
    set((s) => {
      const prev = s.composerDrafts[key];
      const next: ComposerDraft = {
        text: prev?.text ?? "",
        attachments: prev?.attachments ?? [],
        files: prev?.files ?? [],
        inputMode: prev?.inputMode ?? "plain",
        ...patch,
        updatedAt: Date.now(),
      };
      const empty =
        !next.text.trim() && next.attachments.length === 0 && next.files.length === 0 && next.inputMode === "plain";
      const drafts = { ...s.composerDrafts };
      if (empty) delete drafts[key];
      else drafts[key] = next;
      return { composerDrafts: drafts };
    });
  },

  clearComposerDraft(key) {
    set((s) => {
      if (!(key in s.composerDrafts)) return s;
      const drafts = { ...s.composerDrafts };
      delete drafts[key];
      return { composerDrafts: drafts };
    });
  },

  async init() {
    // 订阅放在任何 await 之前并保持幂等：两次 init 交错时也只会有一个监听器
    if (!unsubscribeHostEvents) {
      unsubscribeHostEvents = window.spcode.onEvent((event) => get().applyHostEvent(event));
      unsubscribeUpdateState = window.spcode.onUpdateState((s) => set({ updateState: s }));
    }
    // 启动时补拉一次更新状态：错过启动早期的推送也不丢
    void window.spcode
      .updateGetState()
      .then((s) => set({ updateState: s }))
      .catch(() => {});
    // 输入框草稿防抖落盘（composer-drafts.json；subscribe 幂等，随宿主订阅一起只装一次）
    if (!draftsPersistSubscribed) {
      draftsPersistSubscribed = true;
      useStore.subscribe((s, prev) => {
        if (s.composerDrafts !== prev.composerDrafts) scheduleDraftsPersist(s.composerDrafts);
      });
    }
    // 评审 R3-C11：getSettings 一次失败不能让应用永远卡在「启动中」——逐项兜底，ready 必达
    try {
      const settings = await window.spcode.getSettings();
      setLocale(settings.locale);
      set({ settings });
    } catch (e) {
      set({
        lastError: i18n.t("integration:settings.loadFailed", { error: e instanceof Error ? e.message : String(e) }),
      });
    }
    await get().refreshModels();
    const [registry, drafts, runRetries] = await Promise.all([
      window.spcode.listSessions().catch(() => []),
      window.spcode.getComposerDrafts().catch(() => ({})),
      Promise.resolve(window.spcode.runRetryList?.() ?? []).catch(() => []),
    ]);
    set({
      registrySessions: (registry ?? []).map((entry) => localizeDefaultTitle(entry)),
      composerDrafts: drafts ?? {},
      runRetries: runRetries ?? [],
      ready: true,
    });
  },

  async refreshModels() {
    try {
      const models = await window.spcode.command<ModelInfo[]>({ type: "models.list" });
      // 拿到结果才覆盖；空数组视为有效（确实没配置模型）
      set({ models: models ?? [] });
    } catch {
      // 评审 R3-C11：瞬时失败保留旧列表（此前 set({models:[]}) 会让模型菜单瞬间变「未配置」）
    }
  },

  async refreshSessions() {
    const registry = await window.spcode.listSessions().catch(() => null);
    if (registry) set({ registrySessions: registry.map(localizeDefaultTitle) });
  },

  async openSessionById(id) {
    const existing = get().sessions[id];
    if (existing) {
      const prev = get().activeSessionId;
      set((s) => ({ activeSessionId: id, ...pruneDrafts(s, id) }));
      if (prev && prev !== id) hibernateIfIdle(prev);
      void ensureAwake(id);
      return;
    }
    const entry = get().registrySessions.find((r) => r.id === id);
    if (entry) await get().openSession(entry);
  },

  async createSession(mode, cwd) {
    // 同范围已有空草稿：直接激活复用，避免连点产生一堆空会话（Finch 式懒创建）
    const dup = Object.values(get().sessions).find(
      (s) => s.draft && s.meta.mode === mode && (s.meta.cwd || "") === (cwd ?? ""),
    );
    if (dup) {
      set({ activeSessionId: dup.meta.id });
      return dup.meta.id;
    }
    const settings = get().settings;
    const id = `draft-${crypto.randomUUID()}`;
    const now = Date.now();
    const requestedModel = settings?.defaultModel ?? null;
    const model = isModelEnabled(requestedModel, settings?.disabledProviders, settings?.disabledModels)
      ? requestedModel
      : null;
    const thinkingLevel = settings?.defaultThinkingLevel ?? "off";
    const meta: SessionMeta = {
      id,
      mode,
      cwd: cwd ?? "",
      title: mode === "chat" ? i18n.t("common:newChat") : baseName(cwd ?? "") || i18n.t("common:newProject"),
      titleKind: "default",
      model,
      thinkingLevel,
      createdAt: now,
      updatedAt: now,
    };
    const modelInfo = get().models.find((m) => m.provider === model?.provider && m.modelId === model?.modelId);
    const session: SessionState = {
      meta,
      messages: [],
      running: false,
      usage: { ...EMPTY_USAGE },
      usageRevision: 0,
      usageLoaded: true,
      lastUsage: null,
      context: null,
      supportedThinkingLevels: modelInfo?.thinkingLevels ?? [],
      todos: [],
      tasks: [],
      planMode: false,
      // 新草稿取设置页的新会话默认档（创建时主进程也会按同一默认值落注册表）
      permissionMode: get().settings?.permissionMode ?? "ask",
      draft: true,
    };
    // 草稿只进内存、不进注册表：侧栏不出现，发送第一条消息时才真正创建（materializeDraft）
    const prevActive = get().activeSessionId;
    set((s) => {
      const pruned = pruneDrafts(s, id);
      return {
        sessions: { ...pruned.sessions, [id]: session },
        sessionOrder: [id, ...pruned.sessionOrder],
        activeSessionId: id,
      };
    });
    // 新草稿上位后被切走的会话进休眠宽限
    if (prevActive && prevActive !== id) hibernateIfIdle(prevActive);
    return id;
  },

  materializeDraft(draftId) {
    // in-flight 幂等：同一草稿的并发物化共享同一个 Promise（评审 R3-C11）
    const inflight = materializingDrafts.get(draftId);
    if (inflight) return inflight;
    const draft = get().sessions[draftId];
    if (!draft?.draft) return Promise.resolve(draftId);
    const p = doMaterializeDraft(draftId).finally(() => materializingDrafts.delete(draftId));
    materializingDrafts.set(draftId, p);
    return p;
  },

  async openSession(entry) {
    // 已激活的会话直接切换
    if (get().sessions[entry.id]) {
      const prev = get().activeSessionId;
      set((s) => ({ activeSessionId: entry.id, ...pruneDrafts(s, entry.id) }));
      if (prev && prev !== entry.id) hibernateIfIdle(prev);
      void ensureAwake(entry.id);
      return;
    }
    if (!entry.sessionFile) {
      // 死条目（历史遗留无会话文件）：静默移除并开新会话，不打扰用户
      await window.spcode.removeSession(entry.id).catch(() => {});
      set((s) => ({
        registrySessions: s.registrySessions.filter((x) => x.id !== entry.id),
      }));
      await get().createSession(entry.mode, entry.cwd?.trim() ? entry.cwd : undefined);
      return;
    }
    const prevActive = get().activeSessionId;
    const usageSnapshotPromise = window.spcode.usageSession
      ? window.spcode.usageSession(entry.id).catch(() => null)
      : Promise.resolve(null);
    const [info, usageSnapshot] = await Promise.all([
      window.spcode.command<HostSessionInfo>({
        type: "session.open",
        payload: { sessionId: entry.id, sessionFile: entry.sessionFile, cwd: entry.cwd },
      }),
      usageSnapshotPromise,
    ]);
    const session: SessionState = {
      sandbox: info.sandbox,
      meta: {
        id: entry.id,
        mode: entry.mode,
        cwd: entry.cwd,
        title: localizeDefaultTitle(entry).title,
        titleKind: localizeDefaultTitle(entry).titleKind,
        model: info.model,
        thinkingLevel: info.thinkingLevel,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      },
      messages: [],
      running: info.running ?? false,
      usage: usageSnapshot?.usage ?? { ...EMPTY_USAGE },
      usageRevision: usageSnapshot?.revision ?? 0,
      usageLoaded: usageSnapshot !== null,
      lastUsage: null,
      context: null,
      supportedThinkingLevels: info.supportedThinkingLevels ?? [],
      todos: entry.todos ?? [],
      tasks: [],
      planMode: info.planMode ?? entry.planMode ?? false,
      permissionMode: info.permissionMode ?? entry.permissionMode ?? get().settings?.permissionMode ?? "ask",
      sessionFile: info.sessionFile ?? entry.sessionFile,
      hostAwake: true,
    };
    // 历史消息由随后的 session.history 事件填充
    set((s) => {
      const pruned = pruneDrafts(s, entry.id);
      return {
        sessions: { ...pruned.sessions, [entry.id]: session },
        sessionOrder: [entry.id, ...pruned.sessionOrder.filter((x) => x !== entry.id)],
        activeSessionId: entry.id,
      };
    });
    // 之前激活的会话进休眠宽限（放在 open 成功之后，失败则不动旧会话）
    if (prevActive && prevActive !== entry.id) hibernateIfIdle(prevActive);
  },

  async deleteSession(id) {
    // 草稿会话没有宿主/注册表记录，只清理本地
    if (!get().sessions[id]?.draft) await window.spcode.removeSession(id);
    set((s) => {
      const sessions = { ...s.sessions };
      delete sessions[id];
      // 同步清掉该会话的输入框草稿与工作区面板状态
      const drafts = { ...s.composerDrafts };
      delete drafts[id];
      const workspacePanels = { ...s.workspacePanels };
      delete workspacePanels[id];
      return {
        sessions,
        composerDrafts: drafts,
        workspacePanels,
        sessionOrder: s.sessionOrder.filter((x) => x !== id),
        registrySessions: s.registrySessions.filter((x) => x.id !== id),
        activeSessionId: s.activeSessionId === id ? null : s.activeSessionId,
      };
    });
  },

  async forkSession(sourceId, opts) {
    const source = get().registrySessions.find((r) => r.id === sourceId);
    if (!source) throw new Error(i18n.t("integration:session.sourceMissing"));
    const newId = crypto.randomUUID();
    const info = await window.spcode.command<HostSessionInfo>({
      type: "session.fork",
      payload: {
        sourceSessionId: sourceId,
        newSessionId: newId,
        ...(opts.title?.trim() ? { title: opts.title.trim() } : {}),
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
        ...(typeof opts.planMode === "boolean" ? { planMode: opts.planMode } : {}),
      },
    });
    const now = Date.now();
    const title =
      opts.title?.trim() || i18n.t("integration:session.forkTitle", { title: localizeDefaultTitle(source).title });
    const planMode = info.planMode ?? opts.planMode ?? source.planMode ?? false;
    const permissionMode = info.permissionMode ?? source.permissionMode ?? "ask";
    const session: SessionState = {
      meta: {
        id: newId,
        mode: source.mode,
        cwd: source.cwd,
        title,
        titleKind: "custom",
        model: info.model,
        thinkingLevel: info.thinkingLevel,
        createdAt: now,
        updatedAt: now,
      },
      messages: [],
      running: false,
      usage: { ...EMPTY_USAGE },
      lastUsage: null,
      supportedThinkingLevels: info.supportedThinkingLevels ?? [],
      todos: source.todos ?? [],
      tasks: [],
      planMode,
      permissionMode,
      sessionFile: info.sessionFile ?? null,
      sandbox: info.sandbox,
      hostAwake: true,
    };
    // 历史消息由宿主随后的 session.history 事件填充（fork 响应后紧跟历史回放）
    set((s) => {
      const pruned = pruneDrafts(s, newId);
      return {
        sessions: { ...pruned.sessions, [newId]: session },
        sessionOrder: [newId, ...pruned.sessionOrder],
        registrySessions: [
          {
            id: newId,
            mode: source.mode,
            cwd: source.cwd,
            title,
            titleKind: "custom",
            model: info.model,
            thinkingLevel: info.thinkingLevel,
            sessionFile: info.sessionFile ?? null,
            planMode,
            permissionMode,
            planFile: null,
            forkedFrom: sourceId,
            todos: source.todos ?? [],
            tasks: [],
            createdAt: now,
            updatedAt: now,
          },
          ...s.registrySessions,
        ],
      };
    });
    // 走标准激活路径：被切走的会话进休眠宽限，新会话上位
    get().setActive(newId);
    return newId;
  },

  async exportSessionContext(id) {
    const entry = get().registrySessions.find((r) => r.id === id);
    if (!entry) return;
    try {
      const result = await window.spcode.command<ExportContextResult>({
        type: "session.exportContext",
        payload: { sessionId: id },
      });
      let copied = true;
      try {
        await navigator.clipboard.writeText(result.promptText);
      } catch {
        copied = false;
      }
      const running = get().sessions[id]?.running ?? false;
      const presentation: LocalizedText = copied
        ? running
          ? { key: "integration:export.copiedRunning", params: { dir: result.dir } }
          : { key: "integration:export.copied", params: { snapshot: "", dir: result.dir } }
        : { key: "integration:export.copyFailed", params: { path: result.promptPath } };
      set({ notice: { text: renderMessage(presentation), presentation } });
    } catch (e) {
      set({ lastError: e instanceof Error ? e.message : String(e) });
    }
  },

  setActive(id) {
    const prev = get().activeSessionId;
    // 切换时丢弃未发送的空草稿（保留目标会话本身）
    set((s) => ({ activeSessionId: id, ...pruneDrafts(s, id || null) }));
    // 宿主侧联动：切走的空闲会话进休眠宽限，目标会话若已休眠则唤醒
    if (prev && prev !== id) hibernateIfIdle(prev);
    if (id) void ensureAwake(id);
  },

  async sendPrompt(text, images, files) {
    const activeId = get().activeSessionId;
    if (!activeId || (!text.trim() && !images?.length && !files?.length)) return false;
    // 草稿会话：首次发送时才真正创建并写入历史（避免空会话刷屏侧栏）
    let sessionId = activeId;
    if (get().sessions[sessionId]?.draft) {
      try {
        sessionId = await get().materializeDraft(sessionId);
      } catch (e) {
        // 物化失败：什么都没落（消息没进会话、宿主没收到）——返回 false 让调用方恢复草稿
        set({ lastError: e instanceof Error ? e.message : String(e) });
        return false;
      }
    }
    // 运行中发送 = steer 插话：只追加用户消息，不动正在流式的 assistant 占位（deltas 继续流入它）
    const running = get().sessions[sessionId]?.running === true;
    set((s) =>
      touchSession(s, sessionId, (draft) => {
        draft.messages.push({
          id: nextMsgId(),
          role: "user",
          timestamp: Date.now(),
          segments: [{ kind: "text", id: nextMsgId(), text }],
          ...(images?.length ? { images } : {}),
          ...(files?.length ? { files } : {}),
          streaming: false,
          optimistic: true,
        });
        if (!running) {
          // 立即创建 assistant 流式占位：加载动画随点击发送同时出现，
          // 不等引擎首个 text/thinking delta（思考型模型首 token 可能数秒）
          draft.messages.push({
            id: nextMsgId(),
            role: "assistant",
            timestamp: Date.now(),
            segments: [],
            streaming: true,
          });
          draft.running = true;
          draft.runStartedAt = Date.now();
        }
        if (!draft.messages.some((m) => m.role === "user" && messageText(m) !== text)) {
          draft.meta = {
            ...draft.meta,
            title: cleanSessionTitle(text) || i18n.t("common:imageMessage"),
            titleKind: "custom" as const,
          };
        }
      }),
    );
    // 侧栏标题即时兜底更新（AI RenameSession 之后可覆盖）
    set((s) => ({
      registrySessions: s.registrySessions.map((r) =>
        r.id === sessionId && isDefaultSessionTitle(r)
          ? {
              ...r,
              title: cleanSessionTitle(text) || i18n.t("common:imageMessage"),
              titleKind: "custom" as const,
              updatedAt: Date.now(),
            }
          : r,
      ),
    }));
    try {
      await window.spcode.command({
        type: "session.prompt",
        payload: { sessionId, text, ...(images?.length ? { images } : {}) },
      });
      return true;
    } catch (e) {
      if (!running) {
        set((s) =>
          touchSession(s, sessionId, (draft) => {
            draft.running = false;
            draft.runStartedAt = undefined;
            settleStreamingTail(draft);
          }),
        );
      }
      set({ lastError: e instanceof Error ? e.message : String(e) });
      return false;
    }
  },

  async abort() {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    if (get().sessions[activeSessionId]?.draft) return; // 草稿没有宿主实例
    await window.spcode.command({ type: "session.abort", payload: { sessionId: activeSessionId } });
  },

  async continueRun(sessionId) {
    if (!get().sessions[sessionId] || get().sessions[sessionId]?.running) return;
    await window.spcode.command({ type: "session.continue", payload: { sessionId } });
  },

  async compactSession() {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    const s = get().sessions[activeSessionId];
    // 草稿无宿主实例；运行中/压缩中禁止（手动压缩会先 abort 当前运行，不在运行中途插入）
    if (!s || s.draft || s.running || s.compacting) return;
    try {
      await window.spcode.command({ type: "session.compact", payload: { sessionId: activeSessionId } });
    } catch (e) {
      // 引擎未发 compaction_end 的异常也只留在当前会话，不制造全局 Toast
      const message = e instanceof Error ? e.message : String(e);
      set((state) =>
        touchSession(state, activeSessionId, (draft) => {
          draft.messages.push({
            id: nextMsgId(),
            role: "notice",
            segments: [
              {
                kind: "text",
                id: nextMsgId(),
                text: i18n.t("integration:compaction.failed", { error: friendlyCompactionError(message) }),
              },
            ],
            streaming: false,
          });
        }),
      );
    }
  },

  async setModel(ref) {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    // 草稿会话：只记本地，落盘时随 session.create 一起传给宿主
    if (get().sessions[activeSessionId]?.draft) {
      set((s) =>
        touchSession(s, activeSessionId, (draft) => {
          draft.meta = { ...draft.meta, model: ref };
          draft.supportedThinkingLevels =
            get().models.find((m) => m.provider === ref.provider && m.modelId === ref.modelId)?.thinkingLevels ?? [];
        }),
      );
      void get().saveSettings({ defaultModel: ref });
      return;
    }
    const info = await window.spcode.command<{
      model: ModelRef | null;
      thinkingLevel: string;
      supportedThinkingLevels: string[];
    }>({ type: "session.setModel", payload: { sessionId: activeSessionId, model: ref } });
    set((s) =>
      touchSession(s, activeSessionId, (draft) => {
        if (info) {
          draft.meta = { ...draft.meta, model: info.model, thinkingLevel: info.thinkingLevel };
          draft.context = null;
          draft.supportedThinkingLevels = info.supportedThinkingLevels ?? [];
        }
      }),
    );
    void get().saveSettings({ defaultModel: ref });
  },

  async setThinkingLevel(level) {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    // 草稿会话：只记本地，落盘时随 session.create 一起传给宿主
    if (get().sessions[activeSessionId]?.draft) {
      set((s) =>
        touchSession(s, activeSessionId, (draft) => {
          draft.meta = { ...draft.meta, thinkingLevel: level };
        }),
      );
      return;
    }
    const info = await window.spcode.command<{ thinkingLevel: string }>({
      type: "session.setThinkingLevel",
      payload: { sessionId: activeSessionId, level },
    });
    set((s) =>
      touchSession(s, activeSessionId, (draft) => {
        if (info) draft.meta = { ...draft.meta, thinkingLevel: info.thinkingLevel };
      }),
    );
  },

  async setPlanMode(enabled) {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    // 草稿会话：只记本地，落盘后由 materializeDraft 同步给宿主
    if (get().sessions[activeSessionId]?.draft) {
      set((s) =>
        touchSession(s, activeSessionId, (draft) => {
          draft.planMode = enabled;
        }),
      );
      return;
    }
    // 先本地切换（按钮/提示条即时响应），宿主的 session.planmode 事件随后到达，幂等
    set((s) =>
      touchSession(s, activeSessionId, (draft) => {
        draft.planMode = enabled;
      }),
    );
    try {
      await window.spcode.command({ type: "session.setPlanMode", payload: { sessionId: activeSessionId, enabled } });
    } catch (e) {
      // 失败回滚本地状态
      set((s) =>
        touchSession(s, activeSessionId, (draft) => {
          draft.planMode = !enabled;
        }),
      );
      set({ lastError: e instanceof Error ? e.message : String(e) });
    }
  },

  async setPermissionMode(mode) {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    const current = get().sessions[activeSessionId]?.permissionMode ?? "ask";
    if (current === mode) return;
    // 先本地切换（按钮即时响应），宿主的 session.permissionmode 事件随后到达，幂等
    set((s) =>
      touchSession(s, activeSessionId, (draft) => {
        draft.permissionMode = mode;
      }),
    );
    // 草稿会话：只记本地，首次发送落盘时由 materializeDraft 同步给宿主
    if (get().sessions[activeSessionId]?.draft) return;
    try {
      await window.spcode.command({ type: "session.setPermissionMode", payload: { sessionId: activeSessionId, mode } });
    } catch (e) {
      set((s) =>
        touchSession(s, activeSessionId, (draft) => {
          draft.permissionMode = current;
        }),
      );
      set({ lastError: e instanceof Error ? e.message : String(e) });
    }
  },

  replyPermission(requestId, approved, scope) {
    window.spcode.replyPermission(requestId, approved, scope);
    set((s) => ({
      pendingPermissions: s.pendingPermissions.filter((p) => p.requestId !== requestId),
    }));
  },

  replyQuestion(requestId, answers) {
    window.spcode.replyQuestion(requestId, answers);
    set((s) => ({
      pendingQuestions: s.pendingQuestions.filter((q) => q.requestId !== requestId),
    }));
  },

  async openWorkspaceFile(input) {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    // 位图走全屏灯箱（与生图画廊同一预览效果），不再当文本读而报 binary 错误；
    // 路径守卫与签名校验仍在主进程 readWorkspaceImage 内，渲染层只按扩展名路由。
    if (input.kind === "file" && imageMimeOfPath(input.path)) {
      try {
        const result = await window.spcode.readWorkspaceImage(input.path, sessionId);
        set({
          workspaceImagePreview: { name: baseName(result.path), mimeType: result.mimeType, data: result.data },
        });
      } catch (e) {
        set({ lastError: e instanceof Error ? e.message : String(e) });
      }
      return;
    }
    try {
      const { path, text } =
        input.kind === "plan"
          ? { path: input.path, text: await window.spcode.readPlanFile(input.path) }
          : await window.spcode.readWorkspaceFile(input.path, sessionId);
      set((s) => {
        const current = s.workspacePanels[sessionId] ?? EMPTY_WORKSPACE_PANEL;
        const label = input.label?.trim() || baseName(path) || path;
        // 同路径重复打开：先扔掉旧标签再重新推入队尾，内容跟着刷新且视为最近打开
        const files = [...current.files.filter((f) => f.path !== path), { path, label, kind: input.kind, text }];
        const capped = files.length > MAX_WORKSPACE_FILES ? files.slice(files.length - MAX_WORKSPACE_FILES) : files;
        return {
          workspacePanels: {
            ...s.workspacePanels,
            [sessionId]: { files: capped, activePath: path, opened: true, dismissed: false },
          },
        };
      });
    } catch (e) {
      set({ lastError: e instanceof Error ? e.message : String(e) });
    }
  },

  async showWorkspaceFileMenu(input) {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    try {
      await window.spcode.showWorkspaceFileMenu({ ...input, sessionId });
    } catch (e) {
      // 主进程已把失败原因本地化；这里直接上抬到全局错误提示，不弹窗显式打断
      set({ lastError: e instanceof Error ? e.message : String(e) });
    }
  },

  focusWorkspaceFile(path) {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    set((s) => {
      const current = s.workspacePanels[sessionId];
      if (!current) return s;
      return {
        workspacePanels: { ...s.workspacePanels, [sessionId]: { ...current, activePath: path, dismissed: false } },
      };
    });
  },

  showWorkspaceLibrary() {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    set((s) => {
      const current = s.workspacePanels[sessionId] ?? EMPTY_WORKSPACE_PANEL;
      return {
        workspacePanels: {
          ...s.workspacePanels,
          [sessionId]: { ...current, activePath: null, opened: true, dismissed: false },
        },
      };
    });
  },

  closeWorkspaceFile(path) {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    set((s) => {
      const current = s.workspacePanels[sessionId];
      if (!current) return s;
      const files = current.files.filter((f) => f.path !== path);
      const activePath = current.activePath === path ? (files[files.length - 1]?.path ?? null) : current.activePath;
      return { workspacePanels: { ...s.workspacePanels, [sessionId]: { ...current, files, activePath } } };
    });
  },

  dismissWorkspacePanel() {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    set((s) => {
      const current = s.workspacePanels[sessionId] ?? EMPTY_WORKSPACE_PANEL;
      return { workspacePanels: { ...s.workspacePanels, [sessionId]: { ...current, dismissed: true } } };
    });
  },

  toggleWorkspacePanel() {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    const visible = workspacePanelVisible(get().sessions[sessionId], get().workspacePanels[sessionId]);
    set((s) => {
      const current = s.workspacePanels[sessionId] ?? EMPTY_WORKSPACE_PANEL;
      return {
        workspacePanels: {
          ...s.workspacePanels,
          [sessionId]: { ...current, dismissed: visible, opened: visible ? current.opened : true },
        },
      };
    });
  },

  async startPlanExecution() {
    const sessionId = get().activeSessionId;
    if (!sessionId) return false;
    const panel = get().workspacePanels[sessionId];
    const activeFile = panel?.files.find((f) => f.path === panel.activePath);
    if (activeFile?.kind !== "plan" || !get().sessions[sessionId]?.planMode) return false;
    await get().setPlanMode(false);
    // setPlanMode 失败会回滚；未真正退出就绝不发送执行指令。
    if (get().sessions[sessionId]?.planMode) return false;
    return get().sendPrompt(i18n.t("chat:plan.executePrompt", { path: activeFile.path }));
  },

  async saveSettings(patch) {
    const save = settingsSaveQueue.then(async () => {
      // 函数式补丁必须到队列真正执行时再计算：连续停用多个模型时，
      // 每次都基于上一次的权威结果累加，避免旧闭包把先前的 disabledModels 覆盖掉。
      const resolved = typeof patch === "function" ? patch(get().settings) : patch;
      const next = await window.spcode.setSettings(resolved);
      set({ settings: { ...next, locale: getLocale() } });
    });
    settingsSaveQueue = save.catch(() => {});
    return save;
  },

  async scheduleRunRetry(input) {
    const retry = await window.spcode.runRetrySchedule(input);
    set((state) => ({
      runRetries: [...state.runRetries.filter((item) => item.sessionId !== retry.sessionId), retry],
    }));
    return retry;
  },

  async cancelRunRetry(id) {
    await window.spcode.runRetryCancel(id);
    set((state) => ({ runRetries: state.runRetries.filter((item) => item.id !== id) }));
  },

  applyHostEvent(event) {
    if (event.type === "locale.changed") {
      setLocale(event.locale);
      set((state) => ({
        settings: state.settings ? { ...state.settings, locale: event.locale } : null,
        sessions: Object.fromEntries(
          Object.entries(state.sessions).map(([id, session]) => [
            id,
            {
              ...session,
              meta: localizeDefaultTitle(session.meta),
              messages: session.messages.map(relocalizeNoticeMessage),
            },
          ]),
        ),
        registrySessions: state.registrySessions.map(localizeDefaultTitle),
        notice: state.notice?.presentation
          ? { ...state.notice, text: renderMessage(state.notice.presentation) }
          : state.notice,
      }));
      return;
    }
    // 带副作用的事件在 set 之外处理：刷新注册表列表 / 弹通知
    if (event.type === "sessions.changed") {
      void get().refreshSessions();
      return;
    }
    if (event.type === "schedule.fired") {
      const presentation: LocalizedText = { key: "integration:schedule.started", params: { name: event.name } };
      set({ notice: { text: renderMessage(presentation), presentation, sessionId: event.sessionId } });
      void get().refreshSessions();
      return;
    }
    if (event.type === "runRetry.changed") {
      set({ runRetries: event.retries });
      return;
    }
    if (event.type === "session.focus") {
      void get().openSessionById(event.sessionId);
      return;
    }
    set((s) => {
      switch (event.type) {
        case "ready":
          return { ...s, hostReady: true };
        case "session.event":
          return touchSession(s, event.sessionId, (draft) =>
            applySessionEvent(draft, event.event as Record<string, unknown>),
          );
        case "session.usage":
          // 原始 usage 只用于主进程落账与远程透传；聚合由 summary、上下文由 session.context 负责
          return s;
        case "session.runGuard": {
          const reported = (event.pause.droppedSteering ?? []).map((text) => text.trim()).filter((text) => text);
          const next = touchSession(s, event.sessionId, (draft) => {
            draft.pendingGuard = event.pause;
          });
          // 会话已不在 state 里（被关掉/切成草稿）：不要凭空写孤儿草稿
          if (next === s) return next;
          // 引擎只回传文本，纯图片插话靠「未认领的乐观气泡」回收（评审 R5 P1-1）
          const current = next.sessions[event.sessionId]?.messages ?? [];
          const taken = takeUndeliveredOptimistic(current);
          // 引擎回传的是拼好 <file> 附件的最终文本，和本地原文不完全相同：
          // 只要它包含某条乐观原文就算同一条，避免同一插话被退回两遍
          const extra = reported.filter((text) => !taken.texts.some((own) => text.includes(own)));
          const restore = {
            text: [...taken.texts, ...extra],
            attachments: taken.attachments,
            fileNames: taken.fileNames,
          };
          if (restore.text.length === 0 && restore.attachments.length === 0 && restore.fileNames.length === 0)
            return next;
          const withMessages =
            taken.messages === current
              ? next
              : touchSession(next, event.sessionId, (draft) => {
                  draft.messages = taken.messages;
                });
          return {
            ...withMessages,
            composerDrafts: restoreDroppedDrafts(withMessages, event.sessionId, restore),
          };
        }
        case "session.usage.summary":
          return touchSession(s, event.sessionId, (draft) => {
            const revision = event.snapshot.revision;
            if (!draft.usageLoaded || revision > (draft.usageRevision ?? -1)) {
              draft.usage = event.snapshot.usage;
              draft.usageRevision = revision;
              draft.usageLoaded = true;
            }
          });
        case "session.context":
          return touchSession(s, event.sessionId, (draft) => {
            draft.context = event.snapshot;
          });
        case "session.sandbox":
          return touchSession(s, event.sessionId, (draft) => {
            draft.sandbox = event.sandbox;
          });
        case "session.history":
          return touchSession(s, event.sessionId, (draft) => {
            if (draft.messages.length === 0) {
              draft.messages = historyToMessages(event.messages);
              // 恢复会话时上下文环不归零：用引擎投影初始化；tokens=null 表示未知而不是 0
              draft.context = event.contextUsage ?? null;
            }
          });
        case "session.todo": {
          const withTodos = touchSession(s, event.sessionId, (draft) => {
            draft.todos = event.todos;
          });
          return {
            ...withTodos,
            registrySessions: withTodos.registrySessions.map((entry) =>
              entry.id === event.sessionId ? { ...entry, todos: event.todos } : entry,
            ),
          };
        }
        case "session.task": {
          // wire 守卫：不可用载荷直接丢弃；可用则按 taskId 覆盖式 upsert（保持到达顺序）
          const task = normalizeTaskActivity(event.task);
          if (!task) return s;
          return touchSession(s, event.sessionId, (draft) => {
            const index = draft.tasks.findIndex((item) => item.taskId === task.taskId);
            if (index >= 0) draft.tasks[index] = task;
            else draft.tasks.push(task);
          });
        }
        case "session.planmode":
          // ExitPlanMode 批准后宿主也会推这个事件；与本地乐观更新幂等
          return touchSession(s, event.sessionId, (draft) => {
            draft.planMode = event.enabled;
          });
        case "session.permissionmode":
          return touchSession(s, event.sessionId, (draft) => {
            draft.permissionMode = event.mode;
          });
        case "session.model": {
          const withMeta = touchSession(s, event.sessionId, (draft) => {
            draft.meta = { ...draft.meta, model: event.model, thinkingLevel: event.thinkingLevel };
            draft.supportedThinkingLevels = event.supportedThinkingLevels;
            draft.context = null;
          });
          return {
            ...withMeta,
            registrySessions: withMeta.registrySessions.map((entry) =>
              entry.id === event.sessionId
                ? { ...entry, model: event.model, thinkingLevel: event.thinkingLevel, updatedAt: Date.now() }
                : entry,
            ),
          };
        }
        case "session.renamed": {
          // AI 起的标题：更新会话元信息 + 侧栏注册表条目
          const withMeta = touchSession(s, event.sessionId, (draft) => {
            draft.meta = { ...draft.meta, title: event.title, titleKind: "custom" as const };
          });
          return {
            ...withMeta,
            registrySessions: withMeta.registrySessions.map((r) =>
              r.id === event.sessionId
                ? { ...r, title: event.title, titleKind: "custom" as const, updatedAt: Date.now() }
                : r,
            ),
          };
        }
        case "question.request": {
          if (s.pendingQuestions.some((q) => q.requestId === event.request.requestId)) return s;
          return { ...s, pendingQuestions: [...s.pendingQuestions, event.request] };
        }
        case "question.resolved": {
          // 超时/abort/回答/对端已答：撤卡（评审 R3-C11）
          return { ...s, pendingQuestions: s.pendingQuestions.filter((q) => q.requestId !== event.requestId) };
        }
        case "permission.request": {
          if (s.pendingPermissions.some((p) => p.requestId === event.request.requestId)) return s;
          return { ...s, pendingPermissions: [...s.pendingPermissions, event.request] };
        }
        case "permission.resolved":
          // 双端撤卡（远程控制 M3）：任一端（含本端）裁决后，撤掉同 requestId 的批准卡
          return { ...s, pendingPermissions: s.pendingPermissions.filter((p) => p.requestId !== event.requestId) };
        case "host.error":
          // fatal=宿主进程退出才影响就绪态；prompt 失败等普通错误只记 lastError（评审 P1-2）
          return event.fatal
            ? { ...s, lastError: event.message, hostReady: false }
            : { ...s, lastError: event.message };
        default:
          return s;
      }
    });
  },
}));

// ---------------------------------------------------------------------------
// 会话切换的宿主侧休眠/唤醒联动
// ---------------------------------------------------------------------------

/**
 * 被切走的空闲会话请求宿主休眠（宿主 30s 宽限，运行中会被拒）。
 * 乐观标记 hostAwake=false：命令失败回滚，成功则由宿主在宽限期后释放实例；
 * 期间任何命令（prompt 等）到达宿主都会自动取消休眠/按墓碑唤醒，语义自洽。
 */
function hibernateIfIdle(sessionId: string): void {
  const s = useStore.getState().sessions[sessionId];
  if (!s || s.draft || s.running || s.hostAwake !== true || !s.sessionFile) return;
  useStore.setState((st) =>
    touchSession(st, sessionId, (d) => {
      d.hostAwake = false;
    }),
  );
  void window.spcode.command({ type: "session.hibernate", payload: { sessionId } }).catch(() => {
    // 命令没送达：回滚标记，避免激活路径对一个其实还醒着的会话空转
    useStore.setState((st) =>
      touchSession(st, sessionId, (d) => {
        d.hostAwake = true;
      }),
    );
  });
}

/** 激活目标会话时按需唤醒宿主实例（幂等；响应落地时用户又切走则补一次休眠） */
async function ensureAwake(sessionId: string): Promise<void> {
  const s = useStore.getState().sessions[sessionId];
  if (!s || s.draft || s.hostAwake !== false || !s.sessionFile) return;
  try {
    const info = await window.spcode.command<HostSessionInfo>({
      type: "session.activate",
      payload: { sessionId, sessionFile: s.sessionFile, cwd: s.meta.cwd },
    });
    useStore.setState((st) =>
      touchSession(st, sessionId, (d) => {
        d.hostAwake = true;
        d.sessionFile = info.sessionFile ?? d.sessionFile;
        if (info.sandbox) d.sandbox = info.sandbox;
        d.meta = {
          ...d.meta,
          model: info.model ?? d.meta.model,
          thinkingLevel: info.thinkingLevel ?? d.meta.thinkingLevel,
        };
        d.supportedThinkingLevels = info.supportedThinkingLevels ?? d.supportedThinkingLevels;
        if (typeof info.planMode === "boolean") d.planMode = info.planMode;
        if (info.permissionMode) d.permissionMode = info.permissionMode;
      }),
    );
    if (useStore.getState().activeSessionId !== sessionId) hibernateIfIdle(sessionId);
  } catch {
    // 唤醒失败保持 asleep 标记，下次激活重试（宿主侧命令幂等，重复激活无害）
  }
}

/** materializeDraft 的真正实现（并发入口由 store action 里的 materializingDrafts 锁合并） */
async function doMaterializeDraft(draftId: string): Promise<string> {
  const draft = useStore.getState().sessions[draftId];
  if (!draft?.draft) return draftId;
  const id = crypto.randomUUID();
  const info = await window.spcode.command<HostSessionInfo>({
    type: "session.create",
    payload: {
      sessionId: id,
      mode: draft.meta.mode,
      cwd: draft.meta.cwd,
      model: draft.meta.model ?? undefined,
      thinkingLevel: draft.meta.thinkingLevel,
      permissionMode: draft.permissionMode,
    },
  });
  const now = Date.now();
  useStore.setState((s) => {
    const pruned = pruneDrafts(s, draftId);
    const sessions = { ...pruned.sessions };
    delete sessions[draftId];
    sessions[id] = {
      ...draft,
      draft: undefined,
      hostAwake: true,
      sessionFile: info.sessionFile ?? null,
      sandbox: info.sandbox,
      meta: { ...draft.meta, id, model: info.model, thinkingLevel: info.thinkingLevel, updatedAt: now },
      supportedThinkingLevels: info.supportedThinkingLevels ?? draft.supportedThinkingLevels,
    };
    return {
      sessions,
      sessionOrder: [id, ...pruned.sessionOrder.filter((x) => x !== draftId)],
      activeSessionId: s.activeSessionId === draftId ? id : s.activeSessionId,
      registrySessions: [
        {
          id,
          mode: draft.meta.mode,
          cwd: draft.meta.cwd,
          title: draft.meta.title,
          titleKind: draft.meta.titleKind,
          model: info.model,
          thinkingLevel: info.thinkingLevel,
          sessionFile: null,
          planMode: draft.planMode,
          permissionMode: info.permissionMode ?? draft.permissionMode,
          planFile: null,
          createdAt: draft.meta.createdAt,
          updatedAt: now,
        },
        ...s.registrySessions,
      ],
    };
  });
  // 草稿期开了计划模式：落盘后同步给宿主
  if (draft.planMode) {
    await window.spcode
      .command({ type: "session.setPlanMode", payload: { sessionId: id, enabled: true } })
      .catch(() => {});
  }
  // 草稿期改过权限模式（与创建时的默认档不同）：以本地选择为准同步给宿主
  if (info.permissionMode && info.permissionMode !== draft.permissionMode) {
    await window.spcode
      .command({ type: "session.setPermissionMode", payload: { sessionId: id, mode: draft.permissionMode } })
      .catch(() => {});
  }
  return id;
}
