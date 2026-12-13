/**
 * Super Agent V2 wire 协议：会话（Conversation）/ 轮次（Run）/ 确认（Confirmation）/
 * 产物（Artifact）/ IM 投递（Outbox）/ Trace。浏览器与服务端共用这里的类型与边界校验；
 * 禁止各端再声明一份“看起来相同”的请求或快照结构。本文件不依赖 Node / DOM 运行时。
 *
 * 末尾保留 agent-runtime Worker 角色所需的结构化报告类型（运行时兼容，V2 服务不使用）。
 */

import { type ModelPricingOverrides, sanitizeModelPricing } from "./index.js";

export const SUPERAGENT_PROTOCOL_VERSION = 1 as const;

// ---------------------------------------------------------------------------
// 会话与消息
// ---------------------------------------------------------------------------

export type ConversationSource = "web" | "feishu_group" | "feishu_p2p";
export type ConversationPermissionMode = "auto" | "never" | "ask";
export type ConversationStatus = "idle" | "running" | "waiting";

export interface Conversation {
  id: string;
  title: string;
  source: ConversationSource;
  /** web=会话自身 id；feishu_group=chatId[:topicId]；feishu_p2p=operatorOpenId */
  sourceKey: string;
  workspacePath: string;
  repoUrl: string | null;
  repoBranch: string | null;
  modelProvider: string | null;
  modelId: string | null;
  permissionMode: ConversationPermissionMode;
  status: ConversationStatus;
  sessionFile: string | null;
  ownerAccountId: string | null;
  createdAt: number;
  lastActiveAt: number;
  /** 上次时效压缩时间（ms）；null 表示从未压缩，供时间/条数触发判定 */
  lastCompactionAt: number | null;
  deletedAt: number | null;
}

export interface ConversationSummary {
  id: string;
  title: string;
  source: ConversationSource;
  sourceKey: string;
  status: ConversationStatus;
  modelProvider: string | null;
  modelId: string | null;
  permissionMode: ConversationPermissionMode;
  repoUrl: string | null;
  createdAt: number;
  lastActiveAt: number;
  lastMessagePreview: string | null;
}

export type MessageRole = "user" | "assistant" | "notice";
export type MessageKind = "text" | "activity" | "confirmation" | "artifact";

export interface WireAttachment {
  name: string;
  mimeType: string;
  size: number;
  /** 服务端相对下载路径（/api/v1/conversations/:id/files/...）；上传响应回填 */
  url?: string;
}

export interface MessageContent {
  text?: string;
  attachments?: WireAttachment[];
  /** 群聊背景上下文块（历史回补组装）：随 prompt 前置，仅作背景不触发轮次 */
  backgroundContext?: string;
  /** 消息发送时间（ms）：IM 用飞书 createTime，Web 用服务端 now；供模型感知消息间隔 */
  sentAt?: number;
  /** kind=confirmation 时关联的确认卡 */
  confirmationId?: string;
  /** kind=artifact 时关联的产物 */
  artifactIds?: string[];
  /** kind=activity 时的轮次执行摘要（历史水合用；实时活动走 WSS） */
  activity?: {
    toolCount: number;
    durationMs: number;
    summary: string;
    /** 执行过程段流（工具/思考/正文）：Web 复用桌面端 RunActivityTimeline 回放；旧数据缺省走 legacy 渲染 */
    segments?: import("./run-segments.js").RunProcessSegment[];
  };
}

export interface MessageOrigin {
  channel: "web" | "feishu";
  accountId?: string;
  operatorOpenId?: string;
  displayName?: string;
}

export interface Message {
  id: string;
  conversationId: string;
  role: MessageRole;
  kind: MessageKind;
  content: MessageContent;
  origin: MessageOrigin;
  runId: string | null;
  createdAt: number;
}

// ---------------------------------------------------------------------------
// 轮次（Run）
// ---------------------------------------------------------------------------

export type RunStatus =
  | "queued"
  | "running"
  | "waiting_confirmation"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  turns: number;
}

export interface Run {
  id: string;
  conversationId: string;
  triggerMessageId: string;
  status: RunStatus;
  pid: number | null;
  startedAt: number | null;
  endedAt: number | null;
  error: string | null;
  usage: RunUsage | null;
  createdAt: number;
}

export function isRunActive(status: RunStatus): boolean {
  return status === "queued" || status === "running" || status === "waiting_confirmation";
}

// ---------------------------------------------------------------------------
// 确认（权限 / 提问）
// ---------------------------------------------------------------------------

export type ConfirmationKind = "permission" | "question";
export type ConfirmationStatus = "pending" | "approved" | "denied" | "expired";
export type ToolRiskLevel = "readonly" | "write" | "outward" | "danger";

export interface ConfirmationPayload {
  /** agent-runtime 上抛的 requestId，裁决时原样回传 */
  requestId: string;
  toolName?: string;
  args?: unknown;
  risk?: ToolRiskLevel;
  sandboxed?: boolean;
  questions?: Array<{ id: string; question: string; options?: string[] }>;
}

export interface Confirmation {
  id: string;
  conversationId: string;
  runId: string;
  kind: ConfirmationKind;
  payload: ConfirmationPayload;
  status: ConfirmationStatus;
  decidedBy: string | null;
  decidedAt: number | null;
  expiresAt: number;
  imMessageId: string | null;
  createdAt: number;
}

// ---------------------------------------------------------------------------
// 产物与分享
// ---------------------------------------------------------------------------

export interface Artifact {
  id: string;
  conversationId: string;
  runId: string | null;
  name: string;
  /** 相对会话工作区的路径（outbox/ 约定） */
  relPath: string;
  sha256: string;
  size: number;
  mimeType: string;
  createdAt: number;
}

export interface ShareLink {
  id: string;
  artifactId: string;
  expiresAt: number;
  revokedAt: number | null;
  createdAt: number;
}

// ---------------------------------------------------------------------------
// IM 投递与入站事件
// ---------------------------------------------------------------------------

export type OutboxKind = "ack" | "result" | "confirmation" | "question" | "notice";
export type OutboxStatus = "pending" | "sending" | "sent" | "failed" | "unknown";

export interface OutboxRecord {
  id: string;
  conversationId: string;
  kind: OutboxKind;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  nextRunAt: number;
  externalMessageId: string | null;
  lastError: string | null;
  createdAt: number;
}

export interface ImEvent {
  eventId: string;
  chatId: string;
  operatorOpenId: string;
  chatType: "p2p" | "group";
  authorized: boolean;
  snippet: string;
  receivedAt: number;
}

/** 群聊背景上下文消息（免@累积 / 历史回补）：仅作上下文，不触发轮次。 */
export interface ImContextMessage {
  chatId: string;
  messageId: string;
  operatorOpenId: string;
  text: string;
  /** 毫秒级发送时间 */
  createTime: number;
  updateTime: number;
  /** 是否被编辑过（编辑后以最新内容覆盖旧条目） */
  isEdit: boolean;
  /** 是否 @ 了机器人（历史回补可能含 @ 消息） */
  mentionedBot: boolean;
  receivedAt: number;
  /** 已落盘 uploads/ 的附件引用（图片随@轮次直送模型）；无附件为空 */
  attachments?: WireAttachment[];
}

// ---------------------------------------------------------------------------
// Trace
// ---------------------------------------------------------------------------

export type TraceLevel = "debug" | "info" | "warn" | "error";

export interface TraceSpan {
  ts: number;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  conversationId?: string;
  runId?: string;
  /** 边界阶段：im.inbound / im.gate / run.start / child.spawn / pi.event / outbox.send ... */
  stage: string;
  event: string;
  level: TraceLevel;
  data?: Record<string, unknown>;
  durationMs?: number;
}

export interface TraceIndexEntry {
  runId: string;
  conversationId: string;
  feishuEventId: string | null;
  status: RunStatus;
  startedAt: number;
  endedAt: number | null;
  spanCount: number;
}

// ---------------------------------------------------------------------------
// 服务配置（非密钥；密钥在配置中心只写）
// ---------------------------------------------------------------------------

export interface SuperAgentConfig {
  concurrency: number;
  defaultModel: { provider: string; modelId: string } | null;
  /** 默认模型不可用时的有序备用列表；仅对跟随默认的会话生效，显式选择模型的会话不受影响。 */
  modelFallbackOrder: Array<{ provider: string; modelId: string }>;
  maxTurns: number;
  idleExitMinutes: number;
  shareTtlHours: number;
  allowedChats: string[];
  authorizedOperators: string[];
  /** 免@接收授权群内所有消息（需飞书 im:message.group_msg 敏感权限）；仍只响应@，其余作背景上下文 */
  receiveAllGroupMessages: boolean;
  /** @触发时历史回补窗口（小时）：拉取多久内的群历史作背景 */
  contextBackfillHours: number;
  /** 背景上下文块最多保留的消息条数 */
  contextMaxMessages: number;
  /** 时间锚点/时间戳所用 IANA 时区（默认 Asia/Shanghai） */
  timezone: string;
  /** 时间触发压缩：距上次活动超过该小时数则压缩旧上下文并按新话题处理（0=禁用） */
  compactionMaxAgeHours: number;
  /** 条数触发压缩：距上次压缩超过该用户轮次数则压缩（0=禁用） */
  compactionMaxTurns: number;
  traceRetentionDays: number;
  traceFullText: boolean;
  publicUrl: string;
  /** 模型选择器启停；不影响目录与历史，只过滤新选择 */
  disabledProviders: string[];
  disabledModels: string[];
  modelCatalogAutoSync: boolean;
  /** provider/modelId → USD/1M token 四项费率 */
  modelPricing: ModelPricingOverrides;
}

export const DEFAULT_SUPERAGENT_CONFIG: SuperAgentConfig = {
  concurrency: 2,
  defaultModel: null,
  modelFallbackOrder: [],
  maxTurns: 80,
  idleExitMinutes: 15,
  shareTtlHours: 24,
  allowedChats: [],
  authorizedOperators: [],
  receiveAllGroupMessages: false,
  contextBackfillHours: 48,
  contextMaxMessages: 50,
  timezone: "Asia/Shanghai",
  compactionMaxAgeHours: 12,
  compactionMaxTurns: 30,
  traceRetentionDays: 30,
  traceFullText: false,
  publicUrl: "",
  disabledProviders: [],
  disabledModels: [],
  modelCatalogAutoSync: true,
  modelPricing: {},
};

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

/** IANA 时区校验：非法/空回落 Asia/Shanghai（用 Intl 试探，避免格式化的时候才报错）。 */
function sanitizeTimeZone(value: unknown): string {
  if (typeof value === "string" && value.trim()) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value.trim() });
      return value.trim();
    } catch {
      // 非法时区回落默认
    }
  }
  return DEFAULT_SUPERAGENT_CONFIG.timezone;
}

function stringList(value: unknown, maxItems = 200): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ].slice(0, maxItems);
}

/** 模型引用列表清洗：provider/modelId 非空、按 provider/modelId 去重、上限截断。 */
function modelRefList(value: unknown, maxItems = 20): Array<{ provider: string; modelId: string }> {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: Array<{ provider: string; modelId: string }> = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const provider = typeof record.provider === "string" ? record.provider.trim() : "";
    const modelId = typeof record.modelId === "string" ? record.modelId.trim() : "";
    if (!provider || !modelId) continue;
    const key = `${provider}/${modelId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ provider, modelId });
    if (out.length >= maxItems) break;
  }
  return out;
}

/** 设置入口统一 sanitize；外部配置永不直接进入 Gate 或会话运行器。 */
export function sanitizeSuperAgentConfig(input: unknown): SuperAgentConfig {
  const value = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const model =
    value.defaultModel && typeof value.defaultModel === "object" && !Array.isArray(value.defaultModel)
      ? (value.defaultModel as Record<string, unknown>)
      : null;
  const provider = model && typeof model.provider === "string" ? model.provider.trim() : "";
  const modelId = model && typeof model.modelId === "string" ? model.modelId.trim() : "";
  const publicUrl = typeof value.publicUrl === "string" ? value.publicUrl.trim() : "";
  return {
    concurrency: boundedInteger(value.concurrency, DEFAULT_SUPERAGENT_CONFIG.concurrency, 1, 8),
    defaultModel: provider && modelId ? { provider, modelId } : null,
    modelFallbackOrder: modelRefList(value.modelFallbackOrder),
    maxTurns: boundedInteger(value.maxTurns, DEFAULT_SUPERAGENT_CONFIG.maxTurns, 1, 500),
    idleExitMinutes: boundedInteger(value.idleExitMinutes, DEFAULT_SUPERAGENT_CONFIG.idleExitMinutes, 1, 240),
    shareTtlHours: boundedInteger(value.shareTtlHours, DEFAULT_SUPERAGENT_CONFIG.shareTtlHours, 1, 720),
    allowedChats: stringList(value.allowedChats),
    authorizedOperators: stringList(value.authorizedOperators),
    receiveAllGroupMessages: value.receiveAllGroupMessages === true,
    contextBackfillHours: boundedInteger(
      value.contextBackfillHours,
      DEFAULT_SUPERAGENT_CONFIG.contextBackfillHours,
      1,
      168,
    ),
    contextMaxMessages: boundedInteger(value.contextMaxMessages, DEFAULT_SUPERAGENT_CONFIG.contextMaxMessages, 1, 200),
    timezone: sanitizeTimeZone(value.timezone),
    compactionMaxAgeHours: boundedInteger(
      value.compactionMaxAgeHours,
      DEFAULT_SUPERAGENT_CONFIG.compactionMaxAgeHours,
      0,
      720,
    ),
    compactionMaxTurns: boundedInteger(value.compactionMaxTurns, DEFAULT_SUPERAGENT_CONFIG.compactionMaxTurns, 0, 1000),
    traceRetentionDays: boundedInteger(value.traceRetentionDays, DEFAULT_SUPERAGENT_CONFIG.traceRetentionDays, 1, 365),
    traceFullText: value.traceFullText === true,
    publicUrl: /^https?:\/\/[^\s]{1,300}$/.test(publicUrl) ? publicUrl.replace(/\/+$/, "") : "",
    disabledProviders: stringList(value.disabledProviders, 500),
    disabledModels: stringList(value.disabledModels, 5000),
    modelCatalogAutoSync: value.modelCatalogAutoSync !== false,
    modelPricing: sanitizeModelPricing(value.modelPricing),
  };
}

// ---------------------------------------------------------------------------
// WSS 事件（提示 + 增量；客户端收提示后拉权威快照）
// ---------------------------------------------------------------------------

export type SuperAgentEvent =
  | { type: "conversation.created"; conversation: ConversationSummary }
  | { type: "conversation.updated"; conversation: ConversationSummary }
  | { type: "conversation.deleted"; conversationId: string }
  | { type: "message.appended"; conversationId: string; message: Message }
  | { type: "run.updated"; conversationId: string; run: Run }
  | { type: "run.activity"; conversationId: string; runId: string; event: Record<string, unknown> }
  | { type: "confirmation.created"; conversationId: string; confirmation: Confirmation }
  | {
      type: "confirmation.resolved";
      conversationId: string;
      confirmationId: string;
      status: ConfirmationStatus;
      decidedBy: string | null;
    }
  | { type: "artifact.registered"; conversationId: string; artifacts: Artifact[] }
  | { type: "models.changed"; revision: number }
  | { type: "plugins.changed"; revision: number }
  | { type: "health.changed"; health: Record<string, unknown> };

// ---------------------------------------------------------------------------
// API 入站校验
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function requiredString(value: unknown, field: string, maxLength = 100_000): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) throw new Error(`Invalid ${field}`);
  return value;
}

function requiredId(value: unknown, field: string): string {
  const id = requiredString(value, field, 200);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Invalid ${field}`);
  return id;
}

export interface SendMessageInput {
  text: string;
  attachments?: Array<{ name: string; mimeType: string; data: string }>;
  /** 已落盘 uploads/ 的上下文附件引用（IM 上下文图片直送）：合并进消息附件但不重复落盘 */
  contextAttachments?: WireAttachment[];
  /** 群聊背景上下文块（可选，由 IM 网关历史回补组装） */
  backgroundContext?: string;
  /** 消息发送时间（ms，可选）；缺省由服务端补 now */
  sentAt?: number;
}

/** 消息入站校验：文本必填（附件可空），附件 base64 有大小上限。 */
export function parseSendMessage(input: unknown): SendMessageInput {
  if (!isRecord(input)) throw new Error("Invalid message");
  const text = typeof input.text === "string" ? input.text : "";
  const attachments = Array.isArray(input.attachments) ? input.attachments : [];
  if (!text.trim() && attachments.length === 0) throw new Error("Invalid message: empty");
  if (text.length > 200_000) throw new Error("Invalid message: too long");
  if (attachments.length > 20) throw new Error("Invalid message: too many attachments");
  const parsed = attachments.map((item) => {
    if (!isRecord(item)) throw new Error("Invalid attachment");
    const data = requiredString(item.data, "attachment.data", 14_000_000);
    return {
      name: requiredString(item.name, "attachment.name", 300),
      mimeType: requiredString(item.mimeType, "attachment.mimeType", 100),
      data,
    };
  });
  const backgroundContext =
    typeof input.backgroundContext === "string" && input.backgroundContext.trim()
      ? input.backgroundContext.slice(0, 200_000)
      : "";
  const sentAt =
    typeof input.sentAt === "number" && Number.isFinite(input.sentAt) && input.sentAt > 0 ? input.sentAt : undefined;
  return {
    text,
    ...(parsed.length ? { attachments: parsed } : {}),
    ...(backgroundContext ? { backgroundContext } : {}),
    ...(sentAt !== undefined ? { sentAt } : {}),
  };
}

export interface ConfirmationDecisionInput {
  approved: boolean;
  /** kind=question 时的答案（questionId → 文本） */
  answers?: Record<string, string>;
}

export function parseConfirmationDecision(input: unknown): ConfirmationDecisionInput {
  if (!isRecord(input) || typeof input.approved !== "boolean") throw new Error("Invalid decision");
  const answers: Record<string, string> = {};
  if (input.answers !== undefined) {
    if (!isRecord(input.answers)) throw new Error("Invalid answers");
    for (const [key, value] of Object.entries(input.answers)) {
      if (typeof value !== "string" || value.length > 20_000) throw new Error("Invalid answers");
      answers[requiredId(key, "answer.key")] = value;
    }
  }
  return { approved: input.approved, ...(Object.keys(answers).length ? { answers } : {}) };
}

export interface ConversationPatchInput {
  title?: string;
  modelProvider?: string | null;
  modelId?: string | null;
  permissionMode?: ConversationPermissionMode;
  repoUrl?: string | null;
  repoBranch?: string | null;
}

export function parseConversationPatch(input: unknown): ConversationPatchInput {
  if (!isRecord(input)) throw new Error("Invalid patch");
  const patch: ConversationPatchInput = {};
  if (input.title !== undefined) patch.title = requiredString(input.title, "title", 300);
  if (input.permissionMode !== undefined) {
    if (input.permissionMode !== "auto" && input.permissionMode !== "never" && input.permissionMode !== "ask") {
      throw new Error("Invalid permissionMode");
    }
    patch.permissionMode = input.permissionMode;
  }
  for (const field of ["modelProvider", "modelId", "repoUrl", "repoBranch"] as const) {
    const value = input[field];
    if (value === undefined) continue;
    if (value !== null && (typeof value !== "string" || value.length > 500)) throw new Error(`Invalid ${field}`);
    patch[field] = value as string | null;
  }
  if (patch.repoUrl && !/^https?:\/\/[^\s]{1,400}$/.test(patch.repoUrl)) throw new Error("Invalid repoUrl");
  return patch;
}

export interface CreateConversationInput {
  title?: string;
  modelProvider?: string;
  modelId?: string;
  repoUrl?: string;
  repoBranch?: string;
}

export function parseCreateConversation(input: unknown): CreateConversationInput {
  if (input === undefined || input === null) return {};
  if (!isRecord(input)) throw new Error("Invalid conversation");
  const patch = parseConversationPatch(input);
  return {
    ...(patch.title === undefined ? {} : { title: patch.title }),
    ...(typeof patch.modelProvider === "string" ? { modelProvider: patch.modelProvider } : {}),
    ...(typeof patch.modelId === "string" ? { modelId: patch.modelId } : {}),
    ...(typeof patch.repoUrl === "string" ? { repoUrl: patch.repoUrl } : {}),
    ...(typeof patch.repoBranch === "string" ? { repoBranch: patch.repoBranch } : {}),
  };
}

// ---------------------------------------------------------------------------
// agent-runtime Worker 兼容类型（V2 服务不使用 Worker 角色；运行时保留）
// ---------------------------------------------------------------------------

export type WorkerRole = "plan" | "execute" | "respond";

export interface WorkerTestEvidence {
  command: string;
  status: "passed" | "failed" | "skipped";
  exitCode?: number;
  durationMs?: number;
  output?: string;
}

export interface WorkerWorkReport {
  status: "waiting" | "ready" | "blocked" | "failed";
  summary: string;
  tests: WorkerTestEvidence[];
  commitMessage?: string;
  artifacts?: string[];
}
