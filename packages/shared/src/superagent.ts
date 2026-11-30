import { type ModelPricingOverrides, sanitizeModelPricing } from "./index.js";

/**
 * Super Agent 控制面 wire 协议。
 *
 * 浏览器、Electron、Worker 与 CLI 共用这里的类型和边界校验；禁止各端再声明
 * 一份“看起来相同”的请求或快照结构。本文件不依赖 Node / DOM 运行时。
 */

export const SUPERAGENT_PROTOCOL_VERSION = 1 as const;

export const WORK_ITEM_STATES = [
  "PLANNING",
  "AWAITING_PLAN_APPROVAL",
  "QUEUED",
  "RUNNING",
  "VALIDATING",
  "COMMITTING",
  "COMPLETED",
  "BLOCKED",
  "FAILED",
  "CANCELLED",
  "RECOVERING",
  "AWAITING_RECONCILIATION",
] as const;

export type WorkItemState = (typeof WORK_ITEM_STATES)[number];
export type DesiredState = "ACTIVE" | "STOPPED";
export type PlanStatus = "PENDING" | "APPROVED" | "SUPERSEDED" | "REJECTED";
export type WorkItemKind = "TASK" | "QUESTION" | "RESEARCH";

export interface WorkItemDispatchSnapshot {
  onlineNodes: number;
  matchingNodes: number;
  idleCapacity: number;
  matchingIdleCapacity: number;
  drainingNodes: number;
  repoFilteredNodes: number;
  builtInAvailable: boolean;
  /** 内置 Worker 配置的并发上限；未启用时缺省。 */
  builtInConcurrency?: number;
  /** 内置 Worker 当前正在执行的 Attempt 数；未启用时缺省。 */
  builtInRunning?: number;
}

export interface WorkItem {
  id: string;
  triggerId: string;
  repo: string;
  title: string;
  request: string;
  /** 旧快照缺省 TASK；QUESTION/RESEARCH 走免计划审批的只读 respond 通道。 */
  kind?: WorkItemKind;
  status: WorkItemState;
  desiredState: DesiredState;
  currentPlanId: string | null;
  activeAttemptId: string | null;
  workerSessionFile?: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  baseSha?: string | null;
  commitSha?: string | null;
  diff?: { stat: string; patch: string; files: string[]; untracked: string[] } | null;
  diffArtifactId?: string | null;
  report?: WorkerWorkReport | null;
  lastError?: string | null;
  /** QUEUED 时由控制面计算，解释为何尚未被领取。 */
  dispatch?: WorkItemDispatchSnapshot;
  createdAt: number;
  updatedAt: number;
}

export interface PlanRevision {
  id: string;
  workItemId: string;
  revision: number;
  content: string;
  planHash: string;
  baseSha: string;
  verification: string[];
  changeScope: string[];
  publishIntent: boolean;
  effectIntent: string[];
  risk: string;
  artifactId?: string | null;
  status: PlanStatus;
  createdAt: number;
}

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

export interface AttemptSnapshot {
  id: string;
  runId: string | null;
  workItemId: string;
  fence: number;
  role: WorkerRole;
  status: string;
  workerPid: number | null;
  worktreePath: string | null;
  branch: string | null;
  heartbeatAt: number | null;
  leaseExpiresAt: number | null;
  report: WorkerWorkReport | null;
  lastError: string | null;
  logArtifactId?: string | null;
  lastEventSeq: number;
  createdAt: number;
  updatedAt: number;
}

export interface AuditEntry {
  id: number;
  workItemId: string | null;
  actorId: string;
  action: string;
  subjectHash: string | null;
  detail: Record<string, unknown>;
  createdAt: number;
}

export interface ArtifactMeta {
  id: string;
  workItemId: string | null;
  kind: string;
  sha256: string;
  size: number;
  mimeType: string;
  visibility: "private";
  createdAt: number;
}

export interface WatchdogFinding {
  id: string;
  type: string;
  subjectId: string;
  status: "OPEN" | "RESOLVED";
  evidence: Record<string, unknown>;
  createdAt: number;
  lastSeenAt: number;
  resolvedAt: number | null;
}

export interface DigestSnapshot {
  id: string;
  repo: string;
  localDate: string;
  digestHash: string;
  status: string;
  items: Array<{
    itemId: string;
    digestId: string;
    id: string;
    number: number;
    title: string;
    body: string;
    author: string;
    labels: string[];
    url: string;
    updatedAt: string;
    contentHash: string;
    resolution: "APPROVED" | "IGNORED" | null;
    workItemId?: string;
  }>;
  createdAt: number;
}

export interface OutboxSnapshot {
  id: string;
  conversationId: string;
  kind: string;
  status: string;
  externalId: string | null;
  attemptCount: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SuperAgentServiceSnapshot {
  protocolVersion: typeof SUPERAGENT_PROTOCOL_VERSION;
  startedAt: number;
  database: "sqlite";
  desktopConnected: boolean;
  workerOnlineCount: number;
  workerTotalCount: number;
  processingPaused: boolean;
}

export interface SuperAgentSnapshot {
  revision: number;
  enabled: boolean;
  service: SuperAgentServiceSnapshot;
  workItems: WorkItem[];
  plans: PlanRevision[];
  attempts: AttemptSnapshot[];
  audit: AuditEntry[];
  digests?: DigestSnapshot[];
  outbox?: OutboxSnapshot[];
  artifacts?: ArtifactMeta[];
  findings?: WatchdogFinding[];
}

export type SuperAgentCommand =
  | {
      type: "workitem.create";
      requestId: string;
      repo: string;
      title: string;
      request: string;
    }
  | {
      type: "plan.submit";
      workItemId: string;
      content: string;
      baseSha: string;
      verification: string[];
      changeScope: string[];
      publishIntent?: boolean;
      approve?: boolean;
      effectIntent?: string[];
      risk?: string;
    }
  | {
      type: "plan.approve";
      workItemId: string;
      planId: string;
      planHash: string;
    }
  | {
      type: "plan.reject";
      workItemId: string;
      planId: string;
      planHash: string;
    }
  | { type: "workitem.cancel"; workItemId: string }
  | { type: "workitem.delete"; workItemId: string }
  | { type: "workitem.retry"; workItemId: string }
  | { type: "digest.run"; repo: string; requestId: string }
  | {
      type: "digest.resolve";
      digestId: string;
      itemId: string;
      digestHash: string;
      action: "approve" | "ignore";
    }
  | { type: "outbox.reconcile"; id: string; outcome: "SENT" | "FAILED"; externalId?: string }
  | { type: "config.update"; patch: Partial<SuperAgentConfig> }
  | { type: "processing.setPaused"; paused: boolean };

export interface SuperAgentChangedEvent {
  type: "superagent.changed";
  sequence: number;
  workItemId?: string;
  at: number;
}

export interface SuperAgentRepositoryConfig {
  repo: string;
  localPath: string;
  chatId: string;
  defaultBranch: string;
  labels: string[];
}

export interface SuperAgentConfig {
  enabled: boolean;
  concurrency: number;
  defaultRepo: string;
  digestChatId: string;
  dailyDigestTime: string;
  timezone: string;
  budgetUsd: number;
  authorizedOperators: string[];
  allowedChats: string[];
  adminChatId: string;
  adminOperatorOpenId: string;
  repositories: SuperAgentRepositoryConfig[];
  model: { provider: string; modelId: string } | null;
  modelCatalogAutoSync: boolean;
  disabledProviders: string[];
  disabledModels: string[];
  modelPricing: ModelPricingOverrides;
  localWorkerEnabled: boolean;
  nginxRoot: string;
  deploymentRoot: string;
}

export interface SuperAgentPublicConfig extends SuperAgentConfig {
  credentials: {
    github: boolean;
    feishu: boolean;
    botIdentity: boolean;
    cloudflare?: boolean;
  };
  configFile: string;
  providerConfig?: {
    version: number;
    executors: Array<{ id: string; appliedVersion: number; updatedAt: number }>;
  };
}

export const DEFAULT_SUPERAGENT_CONFIG: SuperAgentConfig = {
  enabled: false,
  concurrency: 2,
  defaultRepo: "spcodhu/Spcode",
  digestChatId: "",
  dailyDigestTime: "09:00",
  timezone: "Asia/Shanghai",
  budgetUsd: 20,
  authorizedOperators: [],
  allowedChats: [],
  adminChatId: "",
  adminOperatorOpenId: "",
  repositories: [],
  model: null,
  modelCatalogAutoSync: true,
  disabledProviders: [],
  disabledModels: [],
  modelPricing: {},
  localWorkerEnabled: false,
  nginxRoot: "",
  deploymentRoot: "",
};

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

function boundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

function stringList(value: unknown, maxItems = 100): string[] {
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

/** 设置入口统一 sanitize；外部配置永不直接进入 Gate 或 Worker。 */
export function sanitizeSuperAgentConfig(input: unknown): SuperAgentConfig {
  const value = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const repo = typeof value.defaultRepo === "string" ? value.defaultRepo.trim() : "";
  const time = typeof value.dailyDigestTime === "string" ? value.dailyDigestTime : "";
  const timezone = typeof value.timezone === "string" ? value.timezone.trim() : "";
  let validTimezone = DEFAULT_SUPERAGENT_CONFIG.timezone;
  try {
    if (timezone) new Intl.DateTimeFormat("en", { timeZone: timezone });
    if (timezone) validTimezone = timezone;
  } catch {
    // 非法时区回落默认值，不让调度器在后台反复抛错。
  }
  const repositories = Array.isArray(value.repositories)
    ? value.repositories.flatMap((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
        const candidate = entry as Record<string, unknown>;
        const repoName = typeof candidate.repo === "string" ? candidate.repo.trim() : "";
        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoName)) return [];
        const branch = typeof candidate.defaultBranch === "string" ? candidate.defaultBranch.trim() : "";
        return [
          {
            repo: repoName,
            localPath: typeof candidate.localPath === "string" ? candidate.localPath.trim() : "",
            chatId: typeof candidate.chatId === "string" ? candidate.chatId.trim() : "",
            defaultBranch: /^[^\s~^:?*\\]+$/.test(branch) ? branch : "main",
            labels: stringList(candidate.labels, 50),
          },
        ];
      })
    : [];
  const model =
    value.model && typeof value.model === "object" && !Array.isArray(value.model)
      ? (value.model as Record<string, unknown>)
      : null;
  const provider = model && typeof model.provider === "string" ? model.provider.trim() : "";
  const modelId = model && typeof model.modelId === "string" ? model.modelId.trim() : "";
  return {
    enabled: value.enabled === true,
    concurrency: boundedInteger(value.concurrency, DEFAULT_SUPERAGENT_CONFIG.concurrency, 1, 8),
    defaultRepo: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? repo : DEFAULT_SUPERAGENT_CONFIG.defaultRepo,
    digestChatId: typeof value.digestChatId === "string" ? value.digestChatId.trim() : "",
    dailyDigestTime: /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) ? time : DEFAULT_SUPERAGENT_CONFIG.dailyDigestTime,
    timezone: validTimezone,
    budgetUsd: boundedNumber(value.budgetUsd, DEFAULT_SUPERAGENT_CONFIG.budgetUsd, 0, 100_000),
    authorizedOperators: stringList(value.authorizedOperators),
    allowedChats: stringList(value.allowedChats),
    adminChatId: typeof value.adminChatId === "string" ? value.adminChatId.trim() : "",
    adminOperatorOpenId: typeof value.adminOperatorOpenId === "string" ? value.adminOperatorOpenId.trim() : "",
    repositories: repositories.slice(0, 50),
    model: provider && modelId ? { provider, modelId } : null,
    modelCatalogAutoSync: value.modelCatalogAutoSync !== false,
    disabledProviders: stringList(value.disabledProviders, 500),
    disabledModels: stringList(value.disabledModels, 2000),
    modelPricing: sanitizeModelPricing(value.modelPricing),
    localWorkerEnabled: value.localWorkerEnabled === true,
    nginxRoot: typeof value.nginxRoot === "string" ? value.nginxRoot.trim() : "",
    deploymentRoot: typeof value.deploymentRoot === "string" ? value.deploymentRoot.trim() : "",
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function requiredString(value: unknown, field: string, maxLength = 100_000): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

function requiredId(value: unknown, field: string): string {
  const id = requiredString(value, field, 200);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Invalid ${field}`);
  return id;
}

function optionalStringList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 100 || value.some((item) => typeof item !== "string")) {
    throw new Error(`Invalid ${field}`);
  }
  return value.map((item) => requiredString(item, field, 2000));
}

/** API 入站命令运行时校验。返回新对象，避免调用方附带额外字段进入领域层。 */
export function parseSuperAgentCommand(input: unknown): SuperAgentCommand {
  if (!isRecord(input) || typeof input.type !== "string") throw new Error("Invalid command");
  switch (input.type) {
    case "workitem.create":
      return {
        type: input.type,
        requestId: requiredId(input.requestId, "requestId"),
        repo: requiredString(input.repo, "repo", 200),
        title: requiredString(input.title, "title", 300),
        request: requiredString(input.request, "request"),
      };
    case "plan.submit":
      return {
        type: input.type,
        workItemId: requiredId(input.workItemId, "workItemId"),
        content: requiredString(input.content, "content"),
        baseSha: requiredString(input.baseSha, "baseSha", 100),
        verification: optionalStringList(input.verification, "verification"),
        changeScope: optionalStringList(input.changeScope, "changeScope"),
        ...(input.publishIntent === undefined ? {} : { publishIntent: input.publishIntent === true }),
        ...(input.approve === undefined ? {} : { approve: input.approve === true }),
        ...(input.effectIntent === undefined
          ? {}
          : { effectIntent: optionalStringList(input.effectIntent, "effectIntent") }),
        ...(input.risk === undefined ? {} : { risk: requiredString(input.risk, "risk", 20_000) }),
      };
    case "plan.approve":
    case "plan.reject":
      return {
        type: input.type,
        workItemId: requiredId(input.workItemId, "workItemId"),
        planId: requiredId(input.planId, "planId"),
        planHash: requiredString(input.planHash, "planHash", 128),
      };
    case "workitem.cancel":
    case "workitem.delete":
    case "workitem.retry":
      return { type: input.type, workItemId: requiredId(input.workItemId, "workItemId") };
    case "digest.run":
      return {
        type: input.type,
        repo: requiredString(input.repo, "repo", 200),
        requestId: requiredId(input.requestId, "requestId"),
      };
    case "digest.resolve":
      if (input.action !== "approve" && input.action !== "ignore") throw new Error("Invalid digest action");
      return {
        type: input.type,
        digestId: requiredId(input.digestId, "digestId"),
        itemId: requiredId(input.itemId, "itemId"),
        digestHash: requiredString(input.digestHash, "digestHash", 128),
        action: input.action,
      };
    case "outbox.reconcile":
      if (input.outcome !== "SENT" && input.outcome !== "FAILED") throw new Error("Invalid outbox outcome");
      return {
        type: input.type,
        id: requiredId(input.id, "id"),
        outcome: input.outcome,
        ...(input.externalId === undefined ? {} : { externalId: requiredString(input.externalId, "externalId", 500) }),
      };
    case "config.update":
      if (!isRecord(input.patch)) throw new Error("Invalid config patch");
      return { type: input.type, patch: input.patch as Partial<SuperAgentConfig> };
    case "processing.setPaused":
      if (typeof input.paused !== "boolean") throw new Error("Invalid paused");
      return { type: input.type, paused: input.paused };
    default:
      throw new Error("Unknown command");
  }
}

function validateWorkItem(value: unknown): asserts value is WorkItem {
  if (!isRecord(value)) throw new Error("Invalid work item");
  requiredId(value.id, "workItem.id");
  requiredString(value.repo, "workItem.repo", 200);
  requiredString(value.title, "workItem.title", 300);
  requiredString(value.request, "workItem.request");
  if (!WORK_ITEM_STATES.includes(value.status as WorkItemState)) throw new Error("Invalid work item status");
  if (value.desiredState !== "ACTIVE" && value.desiredState !== "STOPPED") throw new Error("Invalid desired state");
  if (typeof value.createdAt !== "number" || typeof value.updatedAt !== "number") throw new Error("Invalid timestamps");
}

function validatePlan(value: unknown): asserts value is PlanRevision {
  if (!isRecord(value)) throw new Error("Invalid plan");
  requiredId(value.id, "plan.id");
  requiredId(value.workItemId, "plan.workItemId");
  requiredString(value.content, "plan.content");
  requiredString(value.planHash, "plan.planHash", 128);
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1) throw new Error("Invalid plan revision");
  if (!["PENDING", "APPROVED", "SUPERSEDED", "REJECTED"].includes(String(value.status))) {
    throw new Error("Invalid plan status");
  }
}

/** 网络响应先验证再进入 React；坏快照失败关闭，不用局部脏数据渲染。 */
export function parseSuperAgentSnapshot(value: unknown): SuperAgentSnapshot {
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.revision) ||
    !Array.isArray(value.workItems) ||
    !Array.isArray(value.plans)
  ) {
    throw new Error("Invalid SuperAgent snapshot");
  }
  if (!isRecord(value.service) || value.service.protocolVersion !== SUPERAGENT_PROTOCOL_VERSION) {
    throw new Error("Unsupported SuperAgent protocol");
  }
  for (const item of value.workItems) validateWorkItem(item);
  for (const plan of value.plans) validatePlan(plan);
  return value as unknown as SuperAgentSnapshot;
}
