/**
 * 会话引擎：消息 → 轮次队列 → 子进程执行 → 确认裁决 → 产物注册 → 结果落库。
 *
 * 不变量：
 * - 每会话同时最多一个 active Run；新消息 FIFO 排队；全局并发受 config.concurrency 限制。
 * - 事实先落库（消息/轮次/确认/产物），WSS 与 IM 投递都在事务提交后。
 * - 权限/提问上抛为 Confirmation（Web+IM 双端裁决），绝不自动拒绝；超时按拒绝/未答收尾。
 * - 每个边界默认落 trace（框架内置，联调不补日志）。
 */

import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  applyRunSegmentEvent,
  capRunSegments,
  type HostEvent,
  isModelEnabled,
  type ModelRef,
  type QuestionAnswers,
  type RunProcessSegment,
} from "@spcode/shared";
import { getLogger } from "@spcode/shared/logger";
import type {
  Artifact,
  Confirmation,
  ConfirmationDecisionInput,
  Conversation,
  ConversationPatchInput,
  ConversationSource,
  CreateConversationInput,
  Message,
  MessageOrigin,
  Run,
  RunStatus,
  RunUsage,
  SendMessageInput,
  SuperAgentConfig,
  SuperAgentEvent,
} from "@spcode/shared/superagent";
import { EMPTY_SUPERAGENT_PLUGIN_SNAPSHOT, type SuperAgentPluginSnapshot } from "@spcode/shared/superagent-plugin";
import {
  assertConversationOperable,
  deriveConversationStatus,
  expireConfirmation,
  formatTimestamp,
  modelFallbackChain,
  newId,
  nextRunStatus,
  resolveConfirmation,
} from "@spcode/superagent";
import type { ImageAttachment, SessionHandle, SessionRunner } from "./session-runner.js";
import type { SuperAgentStore } from "./store.js";
import type { TraceRecorder } from "./trace.js";
import { cloneRepo, ensureWorkspace, saveUploads, scanOutbox } from "./workspace.js";

export interface RunOutcome {
  status: RunStatus;
  text: string;
  /** 本轮真实工具调用次数；IM 据此区分普通聊天与执行任务。 */
  toolCount: number;
  artifacts: Artifact[];
  error?: string;
  usage?: RunUsage | null;
}

export interface ServiceHooks {
  /** 首次真实工具调用：IM 到此刻才进入任务模式并发送受理回执。 */
  onToolCallStarted?: (run: Run, conversation: Conversation) => void;
  onConfirmationCreated?: (confirmation: Confirmation, conversation: Conversation) => void;
  onConfirmationResolved?: (confirmation: Confirmation, conversation: Conversation) => void;
  onRunFinished?: (run: Run, conversation: Conversation, outcome: RunOutcome) => void;
}

export interface ServiceDeps {
  store: SuperAgentStore;
  trace: TraceRecorder;
  config: () => SuperAgentConfig;
  dataDir: string;
  runner: SessionRunner;
  /** 控制面用实时 Pi 目录解析模型；测试缺省时只按启停配置判断 */
  resolveModel?: (requested: ModelRef | null, explicit: boolean) => Promise<ModelRef | null>;
  /** 可用模型目录（启用且已配密钥，带 vision 标记），供运行期回退链过滤与视觉降级说明；测试缺省时不回退 */
  listAvailableModels?: () => Promise<Array<ModelRef & { vision?: boolean }>>;
  plugins?: () => SuperAgentPluginSnapshot;
  onPluginDiagnostic?: (error: { extensionPath: string; event: string; error: string; stack?: string }) => void;
  emit?: (event: SuperAgentEvent) => void;
  hooks?: ServiceHooks;
  getGithubToken?: () => string | undefined;
  now?: () => number;
  idleExitMs?: number;
  permissionTtlMs?: number;
  questionTtlMs?: number;
  stuckThresholdMs?: number;
}

interface RunAccum {
  text: string;
  toolCount: number;
  startedAt: number;
  lastEventAt: number;
  usage: RunUsage;
  error?: string;
  cancelled?: boolean;
  deltaBuffer: string;
  flushTimer?: NodeJS.Timeout;
  /** 执行过程段流（双端共用 reducer 累积）：轮次结束持久化供 Web 回放 */
  segments: RunProcessSegment[];
  thinkingBuffer: string;
  thinkingFlushTimer?: NodeJS.Timeout;
}

interface ChildEntry {
  handle: SessionHandle;
  token: object;
  configRevision: number;
  model: ModelRef | null;
  idleTimer?: NodeJS.Timeout;
}

const PERMISSION_TTL_MS = 10 * 60_000;
const QUESTION_TTL_MS = 30 * 60_000;
const STUCK_THRESHOLD_MS = 10 * 60_000;
const MAX_TEXT = 200_000;

/** 运维日志：轮次生命周期进 LogSink（服务诊断「实时日志」可见），细节仍走 trace。 */
const logger = getLogger("run");

export class ConversationService {
  readonly store: SuperAgentStore;
  private readonly trace: TraceRecorder;
  private readonly deps: ServiceDeps;
  private readonly children = new Map<string, ChildEntry>();
  private readonly accum = new Map<string, RunAccum>();
  private readonly confirmationTimers = new Map<string, NodeJS.Timeout>();
  private readonly starting = new Set<string>();
  private configRevision = 1;
  private disposed = false;

  constructor(deps: ServiceDeps) {
    this.deps = deps;
    this.store = deps.store;
    this.trace = deps.trace;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private emit(event: SuperAgentEvent): void {
    try {
      this.deps.emit?.(event);
    } catch {
      // 广播失败不影响事实
    }
  }

  private conversationOrThrow(id: string): Conversation {
    const conversation = this.store.getConversation(id);
    if (!conversation) throw new Error("会话不存在");
    assertConversationOperable(conversation);
    return conversation;
  }

  private summary(conversation: Conversation) {
    const list = this.store.listConversations({ limit: 500 });
    return (
      list.find((item) => item.id === conversation.id) ?? {
        id: conversation.id,
        title: conversation.title,
        source: conversation.source,
        sourceKey: conversation.sourceKey,
        status: conversation.status,
        modelProvider: conversation.modelProvider,
        modelId: conversation.modelId,
        permissionMode: conversation.permissionMode,
        repoUrl: conversation.repoUrl,
        createdAt: conversation.createdAt,
        lastActiveAt: conversation.lastActiveAt,
        lastMessagePreview: null,
      }
    );
  }

  private refreshStatus(conversationId: string): void {
    const statuses = this.store.activeRuns(conversationId).map((run) => run.status);
    const status = deriveConversationStatus(statuses);
    this.store.updateConversation(conversationId, { status, lastActiveAt: this.now() });
    const conversation = this.store.getConversation(conversationId);
    if (conversation) this.emit({ type: "conversation.updated", conversation: this.summary(conversation) });
  }

  // -------------------------------------------------------------------------
  // 会话生命周期
  // -------------------------------------------------------------------------

  createConversation(
    input: CreateConversationInput,
    options: { source?: ConversationSource; sourceKey?: string; ownerAccountId?: string | null } = {},
  ): Conversation {
    const source = options.source ?? "web";
    const id = newId("cv");
    const sourceKey = options.sourceKey ?? id;
    const existing = this.store.getConversationBySourceKey(source, sourceKey);
    if (existing) return existing;
    const workspacePath = ensureWorkspace(this.deps.dataDir, id);
    const now = this.now();
    const conversation: Conversation = {
      id,
      title: input.title ?? "新会话",
      source,
      sourceKey,
      workspacePath,
      repoUrl: input.repoUrl ?? null,
      repoBranch: input.repoBranch ?? null,
      // null 表示跟随当前默认模型；具体运行在 ensureChild 时按实时目录解析。
      modelProvider: input.modelProvider ?? null,
      modelId: input.modelId ?? null,
      permissionMode: "auto",
      status: "idle",
      sessionFile: null,
      ownerAccountId: options.ownerAccountId ?? null,
      createdAt: now,
      lastActiveAt: now,
      lastCompactionAt: null,
      deletedAt: null,
    };
    this.store.insertConversation(conversation);
    this.trace.emit({
      traceId: id,
      stage: "conversation.create",
      event: "created",
      conversationId: id,
      data: { source, sourceKey, workspacePath, repoUrl: conversation.repoUrl },
    });
    this.emit({ type: "conversation.created", conversation: this.summary(conversation) });
    return conversation;
  }

  async resolveModelSelection(requested: ModelRef | null, explicit: boolean): Promise<ModelRef | null> {
    if (this.deps.resolveModel) return this.deps.resolveModel(requested, explicit);
    const config = this.deps.config();
    const candidate = requested ?? config.defaultModel;
    if (isModelEnabled(candidate, config.disabledProviders, config.disabledModels)) return candidate;
    if (explicit && requested) throw new Error("所选模型不存在或已停用，请重新选择");
    for (const ref of config.modelFallbackOrder) {
      if (isModelEnabled(ref, config.disabledProviders, config.disabledModels)) return ref;
    }
    return null;
  }

  /** 插件启停/顺序/版本变化：旧轮次继续，空闲/下一轮子进程使用新快照。 */
  notePluginConfigChanged(): number {
    this.configRevision += 1;
    for (const [conversationId, entry] of [...this.children]) {
      const running = this.store.activeRuns(conversationId).some((run) => run.status !== "queued");
      if (!running) void this.retireChild(conversationId, entry);
    }
    this.emit({ type: "plugins.changed", revision: this.configRevision });
    return this.configRevision;
  }

  /** 模型目录或凭证变化：旧轮次继续，空闲/下一轮子进程使用新快照。 */
  noteModelConfigChanged(): number {
    this.configRevision += 1;
    for (const [conversationId, entry] of [...this.children]) {
      const running = this.store.activeRuns(conversationId).some((run) => run.status !== "queued");
      if (!running) void this.retireChild(conversationId, entry);
    }
    this.emit({ type: "models.changed", revision: this.configRevision });
    return this.configRevision;
  }

  private async retireChild(conversationId: string, entry: ChildEntry): Promise<void> {
    if (this.children.get(conversationId) !== entry) return;
    this.children.delete(conversationId);
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    await entry.handle.shutdown().catch(() => {});
  }

  async patchConversation(id: string, patch: ConversationPatchInput): Promise<Conversation> {
    this.conversationOrThrow(id);
    let modelProvider = patch.modelProvider;
    let modelId = patch.modelId;
    if (patch.modelProvider !== undefined || patch.modelId !== undefined) {
      if ((patch.modelProvider === null) !== (patch.modelId === null)) {
        throw new Error("模型供应商与模型 ID 必须同时设置或同时清除");
      }
      const explicit = patch.modelProvider !== null && patch.modelId !== null;
      const requested = explicit ? { provider: patch.modelProvider!, modelId: patch.modelId! } : null;
      const resolved = await this.resolveModelSelection(requested, explicit);
      const child = this.children.get(id);
      if (child?.handle.isAlive()) {
        if (resolved) {
          await child.handle.setModel(resolved);
          child.model = resolved;
        } else await this.retireChild(id, child);
      }
      modelProvider = resolved?.provider ?? null;
      modelId = resolved?.modelId ?? null;
    }
    this.store.updateConversation(id, {
      ...(patch.title === undefined ? {} : { title: patch.title }),
      ...(patch.modelProvider === undefined ? {} : { modelProvider }),
      ...(patch.modelId === undefined ? {} : { modelId }),
      ...(patch.permissionMode === undefined ? {} : { permissionMode: patch.permissionMode }),
      ...(patch.repoUrl === undefined ? {} : { repoUrl: patch.repoUrl }),
      ...(patch.repoBranch === undefined ? {} : { repoBranch: patch.repoBranch }),
    });
    this.trace.emit({
      traceId: id,
      stage: "conversation.patch",
      event: "updated",
      conversationId: id,
      data: { ...patch },
    });
    const updated = this.conversationOrThrow(id);
    this.emit({ type: "conversation.updated", conversation: this.summary(updated) });
    return updated;
  }

  stopConversation(id: string): void {
    this.conversationOrThrow(id);
    const active = this.store.activeRuns(id);
    const child = this.children.get(id);
    for (const run of active) {
      if (run.status === "queued") {
        this.store.updateRun(run.id, { status: "cancelled", endedAt: this.now() });
        this.trace.emit({ traceId: run.id, stage: "run.end", event: "cancelled", conversationId: id, runId: run.id });
        this.emit({ type: "run.updated", conversationId: id, run: this.store.getRun(run.id)! });
        continue;
      }
      const accum = this.accum.get(run.id);
      if (accum) accum.cancelled = true;
      this.store.updateRun(run.id, { status: "cancelled", endedAt: this.now() });
      for (const confirmation of this.store.pendingConfirmations(id)) {
        if (confirmation.runId !== run.id) continue;
        this.store.updateConfirmation(confirmation.id, { status: "expired", decidedAt: this.now() });
        this.clearConfirmationTimer(confirmation.id);
        this.emit({
          type: "confirmation.resolved",
          conversationId: id,
          confirmationId: confirmation.id,
          status: "expired",
          decidedBy: null,
        });
        const expired = this.store.getConfirmation(confirmation.id);
        const conv = this.store.getConversation(id);
        if (expired && conv) this.deps.hooks?.onConfirmationResolved?.(expired, conv);
      }
      this.trace.emit({ traceId: run.id, stage: "run.end", event: "cancelled", conversationId: id, runId: run.id });
      this.emit({ type: "run.updated", conversationId: id, run: this.store.getRun(run.id)! });
    }
    if (child) void child.handle.abort();
    this.refreshStatus(id);
  }

  deleteConversation(id: string): void {
    this.stopConversation(id);
    this.store.updateConversation(id, { deletedAt: this.now() });
    this.trace.emit({ traceId: id, stage: "conversation.delete", event: "deleted", conversationId: id });
    this.emit({ type: "conversation.deleted", conversationId: id });
  }

  // -------------------------------------------------------------------------
  // 消息与轮次
  // -------------------------------------------------------------------------

  sendMessage(conversationId: string, input: SendMessageInput, origin: MessageOrigin): { message: Message; run: Run } {
    const conversation = this.conversationOrThrow(conversationId);
    const now = this.now();
    const attachments = input.attachments?.length
      ? saveUploads(conversation.workspacePath, conversationId, input.attachments)
      : [];
    // 上下文附件引用已落盘：合并进消息附件但不重复 saveUploads（IM 上下文图片直送）
    const contextAttachments = (input.contextAttachments ?? []).filter((attachment) => attachment.url);
    const allAttachments = [...attachments, ...contextAttachments];
    const message: Message = {
      id: newId("msg"),
      conversationId,
      role: "user",
      kind: "text",
      content: {
        text: input.text,
        ...(allAttachments.length ? { attachments: allAttachments } : {}),
        ...(input.backgroundContext ? { backgroundContext: input.backgroundContext } : {}),
        sentAt: input.sentAt ?? now,
      },
      origin,
      runId: null,
      createdAt: now,
    };
    const run: Run = {
      id: newId("run"),
      conversationId,
      triggerMessageId: message.id,
      status: "queued",
      pid: null,
      startedAt: null,
      endedAt: null,
      error: null,
      usage: null,
      createdAt: now,
    };
    message.runId = run.id;
    this.store.transaction(() => {
      this.store.insertMessage(message);
      this.store.insertRun(run);
      this.store.updateConversation(conversationId, { lastActiveAt: now });
    });
    this.trace.emit({
      traceId: run.id,
      stage: "message.persist",
      event: "user_message",
      conversationId,
      runId: run.id,
      data: { messageId: message.id, text: input.text, attachmentCount: attachments.length, origin },
    });
    this.trace.emit({
      traceId: run.id,
      stage: "run.queue",
      event: "queued",
      conversationId,
      runId: run.id,
      data: { position: this.store.activeRuns(conversationId).length },
    });
    this.emit({ type: "message.appended", conversationId, message });
    this.emit({ type: "run.updated", conversationId, run });
    this.refreshStatus(conversationId);
    this.pump();
    return { message, run };
  }

  /** 全局并发调度：FIFO 领取 queued 轮次，同会话互斥。 */
  private pump(): void {
    if (this.disposed) return;
    const config = this.deps.config();
    const active = this.store.activeRuns();
    let busy = active.filter((run) => run.status !== "queued").length;
    for (const run of active) {
      if (busy >= config.concurrency) break;
      if (run.status !== "queued" || this.starting.has(run.id)) continue;
      const siblings = this.store.activeRuns(run.conversationId);
      if (siblings.some((other) => other.id !== run.id && other.status !== "queued")) continue;
      this.starting.add(run.id);
      busy += 1;
      void this.startRun(run).finally(() => this.starting.delete(run.id));
    }
  }

  private async startRun(run: Run): Promise<void> {
    const conversation = this.store.getConversation(run.conversationId);
    if (!conversation || conversation.deletedAt !== null) {
      this.store.updateRun(run.id, { status: "cancelled", endedAt: this.now() });
      return;
    }
    const now = this.now();
    this.store.updateRun(run.id, { status: "running", startedAt: now });
    this.store.upsertTraceIndex({
      runId: run.id,
      conversationId: run.conversationId,
      feishuEventId: null,
      status: "running",
      startedAt: now,
      endedAt: null,
      spanCount: 0,
    });
    this.accum.set(run.id, {
      text: "",
      toolCount: 0,
      startedAt: now,
      lastEventAt: now,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, turns: 0 },
      deltaBuffer: "",
      segments: [],
      thinkingBuffer: "",
    });
    this.trace.emit({
      traceId: run.id,
      stage: "run.start",
      event: "start",
      conversationId: run.conversationId,
      runId: run.id,
    });
    logger.info(`轮次开始 ${run.id}（会话 ${run.conversationId}）`);
    this.emit({ type: "run.updated", conversationId: run.conversationId, run: this.store.getRun(run.id)! });
    this.refreshStatus(run.conversationId);

    const trigger = this.store.listMessages(run.conversationId).find((message) => message.id === run.triggerMessageId);
    let text = trigger?.content.text ?? "";
    const timeZone = this.deps.config().timezone;
    // 时间感知：每轮用户消息前置发送时间戳，让模型感知历史消息间隔
    if (trigger?.content.sentAt) {
      text = `[发送于 ${formatTimestamp(trigger.content.sentAt, timeZone)}] ${text}`;
    }
    // 群聊背景上下文（历史回补组装）前置：仅作背景，不改变触发消息本体
    if (trigger?.content.backgroundContext) {
      text = `${trigger.content.backgroundContext}\n\n${text}`;
    }
    // 当前时间锚点：让模型知道“现在”，正确理解“昨天/前几天”等相对时间
    text = `[当前时间 ${formatTimestamp(now, timeZone)} (${timeZone})]\n${text}`;
    const images: ImageAttachment[] = [];
    for (const attachment of trigger?.content.attachments ?? []) {
      if (attachment.mimeType.startsWith("image/") && attachment.url) {
        // 上传已落盘 uploads/；读回 base64 随 prompt 传给引擎
        const fileName = decodeURIComponent(attachment.url.split("/").pop() ?? "");
        try {
          const data = readFileSync(join(conversation.workspacePath, "uploads", fileName)).toString("base64");
          images.push({ name: attachment.name, mimeType: attachment.mimeType, data });
        } catch {
          text += `\n\n[图片附件读取失败] ${attachment.name}`;
        }
      } else if (attachment.url) {
        text += `\n\n[上传文件] ${attachment.name}（工作区 uploads/ 下）`;
      }
    }

    try {
      if (conversation.repoUrl) {
        const name = basename(conversation.repoUrl.replace(/\.git$/, "").replace(/\/+$/, "")) || "repo";
        if (!existsSync(join(conversation.workspacePath, name))) {
          const span = this.trace.startSpan({
            traceId: run.id,
            stage: "repo.clone",
            event: "start",
            conversationId: run.conversationId,
            runId: run.id,
            data: { repoUrl: conversation.repoUrl, branch: conversation.repoBranch },
          });
          try {
            await cloneRepo(
              conversation.workspacePath,
              conversation.repoUrl,
              conversation.repoBranch,
              this.deps.getGithubToken?.(),
            );
            span.end("cloned");
          } catch (error) {
            span.end("failed", { error: String(error) }, "error");
            throw error;
          }
        }
      }
      const explicit = !!(conversation.modelProvider && conversation.modelId);
      let child = await this.ensureChild(conversation, run.id);
      this.store.updateRun(run.id, { pid: child.handle.pid });
      this.trace.emit({
        traceId: run.id,
        stage: "session.open",
        event: child.reused ? "reused" : "created",
        conversationId: run.conversationId,
        runId: run.id,
        data: {
          pid: child.handle.pid,
          sessionFile: child.handle.sessionFile(),
          permissionMode: conversation.permissionMode,
        },
      });
      // 时间/条数时效压缩：长间隔或过多轮次 → 压缩旧上下文并前置断点提示（压缩失败不阻塞本轮）
      const episode = this.evaluateEpisodeCompaction(conversation, trigger, now);
      if (episode) {
        const compactSpan = this.trace.startSpan({
          traceId: run.id,
          stage: "context.compact",
          event: "start",
          conversationId: conversation.id,
          runId: run.id,
          data: { reason: episode.reason, gapHours: episode.gapHours, turns: episode.turns },
        });
        try {
          await child.handle.compact(episode.instructions);
          compactSpan.end("compacted");
        } catch (error) {
          compactSpan.end("failed", { error: String(error) }, "warn");
        }
        this.store.updateConversation(conversation.id, { lastCompactionAt: now });
        text = `${episode.note}\n${text}`;
        this.trace.emit({
          traceId: run.id,
          stage: "context.compact",
          event: "note",
          conversationId: conversation.id,
          runId: run.id,
          data: { reason: episode.reason, note: episode.note },
        });
      }
      // 视觉降级说明：有图但当前模型未开视觉时 pi 会静默丢图；
      // 不切换模型（尊重显式选择与计费语义），说明兜底路径并引导开启配置
      if (images.length && this.deps.listAvailableModels) {
        const available = await this.deps.listAvailableModels();
        const current = available.find(
          (model) => model.provider === child.model?.provider && model.modelId === child.model?.modelId,
        );
        if (current?.vision === false) {
          text += `\n\n[视觉说明] 当前模型 ${child.model?.provider}/${child.model?.modelId} 未开启视觉，图片不会进入模型。图片已存工作区 uploads/（见上文路径），可用 OCR 等工具兜底分析，并告知用户可在模型设置开启「支持图片输入」或改用支持视觉的模型。`;
          this.trace.emit({
            traceId: run.id,
            stage: "model.vision",
            event: "non_vision_note",
            level: "warn",
            conversationId: conversation.id,
            data: { model: child.model, imageCount: images.length },
          });
        }
      }
      // 回退链：跟随默认的会话 = [当前模型, ...备用顺序] 过滤可用去重；显式会话严格单模型。
      const chain = explicit ? (child.model ? [child.model] : []) : await this.buildFallbackChain(child.model);
      const attempts: Array<ModelRef | null> = chain.length ? chain : [child.model];
      let lastError: string | undefined;
      for (let attempt = 0; attempt < attempts.length; attempt++) {
        const attemptModel = attempts[attempt]!;
        if (attempt > 0) {
          await this.switchChildModel(conversation, run.id, attemptModel);
          const switched = this.children.get(conversation.id)!;
          child = { handle: switched.handle, reused: true, model: switched.model };
          this.store.updateRun(run.id, { pid: child.handle.pid });
        }
        const promptSpan = this.trace.startSpan({
          traceId: run.id,
          stage: "prompt.send",
          event: "send",
          conversationId: run.conversationId,
          runId: run.id,
          data: { text, model: attemptModel, attempt },
        });
        try {
          await child.handle.prompt(text, images.length ? images : undefined);
          promptSpan.end("settled");
          const settled = this.accum.get(run.id);
          // settle 后仍带模型错误（pi 自动重试耗尽）视为失败，进入回退或收尾
          if (settled?.error) throw new Error(settled.error);
          await this.finishRun(run.id, "completed");
          return;
        } catch (error) {
          promptSpan.end("failed", { error: String(error) }, "error");
          const accum = this.accum.get(run.id);
          lastError = error instanceof Error ? error.message : String(error);
          // 已执行过工具不重试（避免重复副作用）；取消不重试；链耗尽不重试
          const canRetry = !accum?.cancelled && (accum?.toolCount ?? 0) === 0 && attempt < attempts.length - 1;
          if (!canRetry) {
            await this.finishRun(run.id, accum?.cancelled ? "cancelled" : "failed", lastError);
            return;
          }
          const next = attempts[attempt + 1]!;
          this.trace.emit({
            traceId: run.id,
            stage: "model.fallback",
            event: "switch",
            level: "warn",
            conversationId: run.conversationId,
            runId: run.id,
            data: { from: attemptModel, to: next, reason: lastError, attempt: attempt + 1 },
          });
          this.insertFallbackNotice(conversation, run.id, attemptModel, next, lastError);
          logger.warn(
            `模型回退 ${run.id}：${attemptModel?.provider}/${attemptModel?.modelId} → ${next?.provider}/${next?.modelId}（${lastError}）`,
          );
          if (accum) {
            accum.text = "";
            accum.error = undefined;
            accum.deltaBuffer = "";
            accum.segments = [];
            accum.thinkingBuffer = "";
            if (accum.flushTimer) {
              clearTimeout(accum.flushTimer);
              accum.flushTimer = undefined;
            }
            if (accum.thinkingFlushTimer) {
              clearTimeout(accum.thinkingFlushTimer);
              accum.thinkingFlushTimer = undefined;
            }
          }
        }
      }
      await this.finishRun(run.id, "failed", lastError);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const accum = this.accum.get(run.id);
      await this.finishRun(run.id, accum?.cancelled ? "cancelled" : "failed", message);
    }
  }

  /**
   * 时间/条数时效压缩判定：距上次活动超过 compactionMaxAgeHours，或距上次压缩的用户轮次
   * 超过 compactionMaxTurns，则压缩旧上下文并把本次消息按新话题处理。短对话压缩可能无操作，
   * 但断点提示仍生效（保证语义正确）。两个阈值均为 0 时禁用。
   */
  private evaluateEpisodeCompaction(
    conversation: Conversation,
    trigger: Message | undefined,
    now: number,
  ): { note: string; instructions: string; reason: string; gapHours: number; turns: number } | null {
    const config = this.deps.config();
    if (config.compactionMaxAgeHours <= 0 && config.compactionMaxTurns <= 0) return null;
    const messages = this.store.listMessages(conversation.id);
    const triggerIndex = messages.findIndex((message) => message.id === trigger?.id);
    const previous = triggerIndex > 0 ? messages[triggerIndex - 1] : undefined;
    const triggerTime = trigger?.content.sentAt ?? trigger?.createdAt ?? now;
    const gapHours = previous ? Math.max(0, triggerTime - previous.createdAt) / 3600_000 : 0;
    const since = conversation.lastCompactionAt ?? 0;
    const turns = messages.filter((message) => message.role === "user" && message.createdAt > since).length;
    const ageTrigger = config.compactionMaxAgeHours > 0 && gapHours >= config.compactionMaxAgeHours;
    const turnTrigger = config.compactionMaxTurns > 0 && turns > config.compactionMaxTurns;
    if (!ageTrigger && !turnTrigger) return null;
    const reason = ageTrigger && turnTrigger ? "age+turns" : ageTrigger ? "age" : "turns";
    const gapText = gapHours >= 24 ? `约 ${(gapHours / 24).toFixed(1)} 天` : `约 ${gapHours.toFixed(1)} 小时`;
    const note = ageTrigger
      ? `[时间断点] 距上次对话已过去${gapText}。之前的对话仅作背景参考，请把本次消息当作一个新的请求，不要默认延续旧任务的语气或未完成步骤。`
      : `[上下文压缩] 本会话已累积较多轮次（${turns} 轮），早期对话已折叠为摘要；请聚焦本次消息，必要时参考摘要中的关键结论。`;
    const instructions =
      "这是一次因长时间间隔或过多轮次触发的上下文压缩。请把早期对话总结为简洁背景：已完成的事、关键结论、未决事项与可复用事实；" +
      "丢弃过时的过程性细节与寒暄。压缩后模型会把新消息当作新话题处理。";
    return { note, instructions, reason, gapHours, turns };
  }

  private async ensureChild(
    conversation: Conversation,
    runId: string,
    modelOverride?: ModelRef | null,
  ): Promise<{ handle: SessionHandle; reused: boolean; model: ModelRef | null }> {
    const config = this.deps.config();
    const explicit = !!(conversation.modelProvider && conversation.modelId);
    const requested: ModelRef | null = explicit
      ? { provider: conversation.modelProvider!, modelId: conversation.modelId! }
      : null;
    const model = modelOverride !== undefined ? modelOverride : await this.resolveModelSelection(requested, explicit);
    let existing = this.children.get(conversation.id);
    if (existing?.handle.isAlive() && existing.configRevision !== this.configRevision) {
      await this.retireChild(conversation.id, existing);
      existing = undefined;
    }
    if (existing?.handle.isAlive()) {
      if (existing.idleTimer) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = undefined;
      }
      // 复用活子进程时若解析出的模型与子进程当前模型不同（改默认/回退），先切换
      if (
        model &&
        (!existing.model || existing.model.provider !== model.provider || existing.model.modelId !== model.modelId)
      ) {
        await existing.handle.setModel(model);
        existing.model = model;
      }
      this.trace.emit({
        traceId: runId,
        stage: "child.spawn",
        event: "reused",
        conversationId: conversation.id,
        runId,
        data: { pid: existing.handle.pid },
      });
      return { handle: existing.handle, reused: true, model };
    }
    const pluginSnapshot = this.deps.plugins?.() ?? EMPTY_SUPERAGENT_PLUGIN_SNAPSHOT;
    const spawnSpan = this.trace.startSpan({
      traceId: runId,
      stage: "child.spawn",
      event: "fork",
      conversationId: conversation.id,
      runId,
      data: {
        workspacePath: conversation.workspacePath,
        model,
        permissionMode: conversation.permissionMode,
        configRevision: this.configRevision,
        pluginRevision: pluginSnapshot.revision,
        pluginIds: pluginSnapshot.packages.map((record) => `${record.id}@${record.version}`),
      },
    });
    const token = {};
    const handle = await this.deps.runner.start(
      {
        conversationId: conversation.id,
        workspacePath: conversation.workspacePath,
        sessionFile: conversation.sessionFile,
        model,
        permissionMode: conversation.permissionMode,
        maxTurns: config.maxTurns,
        configRevision: this.configRevision,
        modelPricing: config.modelPricing,
        pluginSnapshot,
        homeDir: this.deps.dataDir,
        logFile: join(this.deps.dataDir, "logs", `child-${conversation.id}.log`),
      },
      {
        onEvent: (event) => this.handleHostEvent(conversation.id, event),
        onExit: (info) => this.handleChildExit(conversation.id, info, token),
      },
    );
    spawnSpan.end("ready", { pid: handle.pid });
    this.children.set(conversation.id, { handle, token, configRevision: this.configRevision, model });
    if (handle.sessionFile() && handle.sessionFile() !== conversation.sessionFile) {
      this.store.updateConversation(conversation.id, { sessionFile: handle.sessionFile() });
    }
    return { handle, reused: false, model };
  }

  /** 运行期回退链：当前模型 + 配置备用顺序，过滤可用去重；无目录查询能力时退化为单模型。 */
  private async buildFallbackChain(current: ModelRef | null): Promise<ModelRef[]> {
    if (!this.deps.listAvailableModels) return current ? [current] : [];
    const available = await this.deps.listAvailableModels();
    return modelFallbackChain(current, this.deps.config().modelFallbackOrder, available);
  }

  /** 回退切换模型：活子进程优先 setModel；失败或已死则回收重开。 */
  private async switchChildModel(conversation: Conversation, runId: string, model: ModelRef | null): Promise<void> {
    const entry = this.children.get(conversation.id);
    if (entry?.handle.isAlive() && model) {
      try {
        await entry.handle.setModel(model);
        entry.model = model;
        return;
      } catch {
        // setModel 失败（子进程异常）：回收重开
      }
      await this.retireChild(conversation.id, entry);
    }
    await this.ensureChild(conversation, runId, model);
  }

  /** 回退透明化：会话内插一条 notice 说明切换原因，Web 可见。 */
  private insertFallbackNotice(
    conversation: Conversation,
    runId: string,
    from: ModelRef | null,
    to: ModelRef | null,
    reason: string,
  ): void {
    const message: Message = {
      id: newId("msg"),
      conversationId: conversation.id,
      role: "notice",
      kind: "text",
      content: {
        text: `模型 ${from ? `${from.provider}/${from.modelId}` : "（未设置）"} 不可用（${reason}），已按备用顺序切换到 ${to ? `${to.provider}/${to.modelId}` : "（无）"} 重试。`,
      },
      origin: { channel: conversation.source === "web" ? "web" : "feishu" },
      runId,
      createdAt: this.now(),
    };
    this.store.insertMessage(message);
    this.emit({ type: "message.appended", conversationId: conversation.id, message });
  }

  private handleChildExit(
    conversationId: string,
    info: { code: number | null; signal: string | null; unexpected: boolean },
    token: object,
  ): void {
    const entry = this.children.get(conversationId);
    if (!entry || entry.token !== token) return;
    this.children.delete(conversationId);
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    if (!info.unexpected) return;
    const active = this.store.activeRuns(conversationId).filter((run) => run.status !== "queued");
    for (const run of active) {
      const accum = this.accum.get(run.id);
      void this.finishRun(
        run.id,
        accum?.cancelled ? "cancelled" : "failed",
        `会话子进程异常退出（code=${info.code} signal=${info.signal}）`,
      );
    }
  }

  // -------------------------------------------------------------------------
  // 宿主事件 → trace / WSS / 累积
  // -------------------------------------------------------------------------

  private activeRunOf(conversationId: string): Run | undefined {
    return this.store.activeRuns(conversationId).find((run) => run.status !== "queued");
  }

  private handleHostEvent(conversationId: string, event: HostEvent): void {
    const run = this.activeRunOf(conversationId);
    const runId = run?.id;
    const accum = runId ? this.accum.get(runId) : undefined;
    if (accum) accum.lastEventAt = this.now();

    switch (event.type) {
      case "session.event": {
        const piEvent = (event as { event?: Record<string, unknown> }).event;
        if (piEvent) this.handlePiEvent(conversationId, runId, piEvent);
        break;
      }
      case "session.usage": {
        const usage = event.usage;
        if (usage && accum) {
          const input = Number(usage.input ?? 0);
          const output = Number(usage.output ?? 0);
          const cost = Number(usage.costTotal ?? 0);
          accum.usage.inputTokens += input;
          accum.usage.outputTokens += output;
          accum.usage.totalTokens += input + output;
          accum.usage.costUsd += cost;
          accum.usage.turns += 1;
          const model = usage.model;
          const now = this.now();
          const day = new Date(now).toISOString().slice(0, 10);
          this.store.addUsage({
            day,
            ts: now,
            conversationId,
            provider: model?.provider ?? "unknown",
            modelId: model?.modelId ?? "unknown",
            inputTokens: input,
            outputTokens: output,
            costUsd: cost,
          });
          if (runId) {
            this.trace.emit({
              traceId: runId,
              stage: "pi.event",
              event: "usage",
              level: "debug",
              conversationId,
              runId,
              data: { input, output, costTotal: cost, model },
            });
          }
        }
        break;
      }
      case "plugin.activity": {
        this.trace.emit({
          traceId: runId ?? conversationId,
          stage: "plugin.activity",
          event: String(event.activity.type ?? "event"),
          conversationId,
          ...(runId ? { runId } : {}),
          data: event.activity,
        });
        if (runId) this.emit({ type: "run.activity", conversationId, runId, event: event.activity });
        break;
      }
      case "plugin.diagnostic": {
        this.deps.onPluginDiagnostic?.(event.error);
        this.trace.emit({
          traceId: runId ?? conversationId,
          stage: "plugin.diagnostic",
          event: event.error.event,
          level: "warn",
          conversationId,
          ...(runId ? { runId } : {}),
          data: { extensionPath: event.error.extensionPath, error: event.error.error },
        });
        break;
      }
      case "session.renamed": {
        const title = (event as { title?: string }).title;
        if (title) {
          this.store.updateConversation(conversationId, { title });
          const conversation = this.store.getConversation(conversationId);
          if (conversation) {
            this.trace.emit({
              traceId: conversationId,
              stage: "conversation.rename",
              event: "renamed",
              conversationId,
              data: { title },
            });
            this.emit({ type: "conversation.updated", conversation: this.summary(conversation) });
          }
        }
        break;
      }
      case "permission.request": {
        if (run && runId) {
          const request = event.request;
          this.createConfirmation(run, "permission", {
            requestId: request.requestId,
            toolName: request.toolName,
            args: request.args,
            risk: request.risk,
            sandboxed: request.sandboxed === true,
          });
        }
        break;
      }
      case "question.request": {
        if (run && runId) {
          const request = event.request;
          this.createConfirmation(run, "question", {
            requestId: request.requestId,
            questions: request.questions.map((question, index) => ({
              id: String(index),
              question: question.question,
              ...(question.options ? { options: question.options.map((option) => option.label) } : {}),
            })),
          });
        }
        break;
      }
      case "permission.resolved":
      case "question.resolved": {
        // runtime 侧超时兜底已裁决：服务侧仍 pending 的确认同步过期（不重复回传）
        const requestId = (event as { requestId?: string }).requestId;
        if (!requestId) break;
        for (const confirmation of this.store.pendingConfirmations(conversationId)) {
          if (confirmation.payload.requestId !== requestId) continue;
          this.store.updateConfirmation(confirmation.id, { status: "expired", decidedAt: this.now() });
          this.clearConfirmationTimer(confirmation.id);
          this.emit({
            type: "confirmation.resolved",
            conversationId,
            confirmationId: confirmation.id,
            status: "expired",
            decidedBy: null,
          });
          const expired = this.store.getConfirmation(confirmation.id);
          const conv = this.store.getConversation(conversationId);
          if (expired && conv) this.deps.hooks?.onConfirmationResolved?.(expired, conv);
        }
        break;
      }
      case "host.error": {
        if (accum) accum.error = (event as { message?: string }).message ?? "宿主错误";
        if (runId) {
          this.trace.emit({
            traceId: runId,
            stage: "pi.event",
            event: "host.error",
            level: "error",
            conversationId,
            runId,
            data: { message: accum?.error },
          });
        }
        break;
      }
      default:
        break;
    }
  }

  private handlePiEvent(conversationId: string, runId: string | undefined, piEvent: Record<string, unknown>): void {
    const type = String(piEvent.type ?? "");
    const accum = runId ? this.accum.get(runId) : undefined;
    if (accum) accum.lastEventAt = this.now();
    if (accum) applyRunSegmentEvent(accum.segments, piEvent);

    if (type === "message_update") {
      const ame = piEvent.assistantMessageEvent as { type?: string; delta?: string } | undefined;
      if (ame?.type === "text_delta" && ame.delta && accum) {
        if (accum.text.length < MAX_TEXT) accum.text += ame.delta;
        accum.deltaBuffer += ame.delta;
        if (!accum.flushTimer && runId) {
          accum.flushTimer = setTimeout(() => {
            accum.flushTimer = undefined;
            const delta = accum.deltaBuffer;
            accum.deltaBuffer = "";
            if (delta) {
              this.emit({
                type: "run.activity",
                conversationId,
                runId,
                event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta } },
              });
            }
          }, 120);
        }
      }
      if (ame?.type === "thinking_delta" && ame.delta && accum) {
        accum.thinkingBuffer += ame.delta;
        if (!accum.thinkingFlushTimer && runId) {
          accum.thinkingFlushTimer = setTimeout(() => {
            accum.thinkingFlushTimer = undefined;
            const delta = accum.thinkingBuffer;
            accum.thinkingBuffer = "";
            if (delta) {
              this.emit({
                type: "run.activity",
                conversationId,
                runId,
                event: { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta } },
              });
            }
          }, 120);
        }
      }
      return;
    }

    if (type === "message_end") {
      const msg = piEvent.message as
        | { role?: string; content?: unknown; stopReason?: string; errorMessage?: string }
        | undefined;
      if (msg?.role === "assistant" && accum) {
        if (!accum.text && Array.isArray(msg.content)) {
          accum.text = (msg.content as Array<{ type?: string; text?: string }>)
            .filter((block) => block.type === "text" && block.text)
            .map((block) => block.text)
            .join("\n\n")
            .slice(0, MAX_TEXT);
        }
        if (msg.stopReason === "error") accum.error = msg.errorMessage?.trim() || "模型回合错误";
        else accum.error = undefined; // pi 自动重试恢复后不留陈旧错误
      }
    }

    if (type === "tool_execution_start" && accum && runId) {
      accum.toolCount += 1;
      if (accum.toolCount === 1) {
        const run = this.store.getRun(runId);
        const conversation = this.store.getConversation(conversationId);
        if (run && conversation) this.deps.hooks?.onToolCallStarted?.(run, conversation);
      }
    }

    // 工具与关键边界落 trace + 实时转发；流式 delta 已聚合，不逐条落 trace
    if (
      runId &&
      [
        "tool_execution_start",
        "tool_execution_end",
        "agent_start",
        "agent_settled",
        "compaction_start",
        "compaction_end",
        "auto_retry_start",
        "auto_retry_end",
        "message_end",
      ].includes(type)
    ) {
      this.trace.emit({
        traceId: runId,
        stage: "pi.event",
        event: type,
        level: type === "message_end" && accum?.error ? "warn" : "debug",
        conversationId,
        runId,
        data: piEvent,
      });
    }
    if (runId && type !== "message_update") {
      this.emit({ type: "run.activity", conversationId, runId, event: piEvent });
    }
  }

  // -------------------------------------------------------------------------
  // 确认
  // -------------------------------------------------------------------------

  private createConfirmation(run: Run, kind: Confirmation["kind"], payload: Confirmation["payload"]): void {
    const now = this.now();
    const ttl =
      kind === "permission"
        ? (this.deps.permissionTtlMs ?? PERMISSION_TTL_MS)
        : (this.deps.questionTtlMs ?? QUESTION_TTL_MS);
    const confirmation: Confirmation = {
      id: newId("cf"),
      conversationId: run.conversationId,
      runId: run.id,
      kind,
      payload,
      status: "pending",
      decidedBy: null,
      decidedAt: null,
      expiresAt: now + ttl,
      imMessageId: null,
      createdAt: now,
    };
    this.store.insertConfirmation(confirmation);
    if (run.status === "running") {
      this.store.updateRun(run.id, { status: nextRunStatus(run.status, "confirmationRequested") });
      this.emit({ type: "run.updated", conversationId: run.conversationId, run: this.store.getRun(run.id)! });
      this.refreshStatus(run.conversationId);
    }
    this.trace.emit({
      traceId: run.id,
      stage: "permission.request",
      event: kind,
      conversationId: run.conversationId,
      runId: run.id,
      data: { confirmationId: confirmation.id, ...payload, expiresAt: confirmation.expiresAt },
    });
    this.emit({ type: "confirmation.created", conversationId: run.conversationId, confirmation });
    const conversation = this.store.getConversation(run.conversationId);
    if (conversation) this.deps.hooks?.onConfirmationCreated?.(confirmation, conversation);

    const timer = setTimeout(() => {
      this.confirmationTimers.delete(confirmation.id);
      const current = this.store.getConfirmation(confirmation.id);
      if (current?.status !== "pending") return;
      const resolution = expireConfirmation(current, this.now());
      if (!resolution.changed) return;
      this.store.updateConfirmation(current.id, { status: "expired", decidedAt: resolution.confirmation.decidedAt });
      this.trace.emit({
        traceId: current.runId,
        stage: "permission.decide",
        event: "expired",
        level: "warn",
        conversationId: current.conversationId,
        runId: current.runId,
        data: { confirmationId: current.id },
      });
      this.emit({
        type: "confirmation.resolved",
        conversationId: current.conversationId,
        confirmationId: current.id,
        status: "expired",
        decidedBy: null,
      });
      this.replyToRuntime(current, false, {});
      const updated = this.store.getConfirmation(current.id);
      const conv = this.store.getConversation(current.conversationId);
      if (updated && conv) this.deps.hooks?.onConfirmationResolved?.(updated, conv);
    }, ttl);
    this.confirmationTimers.set(confirmation.id, timer);
  }

  decideConfirmation(confirmationId: string, decision: ConfirmationDecisionInput, actor: string): Confirmation {
    const current = this.store.getConfirmation(confirmationId);
    if (!current) throw new Error("确认不存在");
    const resolution = resolveConfirmation(current, { approved: decision.approved, actor, now: this.now() });
    if (!resolution.changed) return resolution.confirmation;
    const next = resolution.confirmation;
    this.store.updateConfirmation(next.id, {
      status: next.status,
      decidedBy: next.decidedBy,
      decidedAt: next.decidedAt,
    });
    this.clearConfirmationTimer(next.id);
    this.trace.emit({
      traceId: next.runId,
      stage: "permission.decide",
      event: next.status,
      conversationId: next.conversationId,
      runId: next.runId,
      data: { confirmationId: next.id, actor, approved: decision.approved },
    });
    this.emit({
      type: "confirmation.resolved",
      conversationId: next.conversationId,
      confirmationId: next.id,
      status: next.status,
      decidedBy: next.decidedBy,
    });
    // 边界点击（now≥expiresAt）记录为 expired 时不得回传 approved
    this.replyToRuntime(next, next.status === "approved", decision.answers ?? {});
    const conversation = this.store.getConversation(next.conversationId);
    if (conversation) this.deps.hooks?.onConfirmationResolved?.(next, conversation);
    return next;
  }

  private replyToRuntime(confirmation: Confirmation, approved: boolean, decisionAnswers: Record<string, string>): void {
    const run = this.store.getRun(confirmation.runId);
    if (
      !run ||
      run.status === "completed" ||
      run.status === "failed" ||
      run.status === "cancelled" ||
      run.status === "interrupted"
    ) {
      return;
    }
    const child = this.children.get(confirmation.conversationId);
    if (child?.handle.isAlive()) {
      if (confirmation.kind === "permission") {
        child.handle.replyPermission(confirmation.payload.requestId, approved);
      } else {
        // API 答案按问题索引（id=索引）键控；转换为引擎 QuestionAnswers
        const answers: QuestionAnswers = {};
        if (approved) {
          for (const [key, value] of Object.entries(decisionAnswers)) {
            if (/^\d+$/.test(key)) answers[key] = { kind: "text", text: value };
          }
        }
        child.handle.replyQuestion(confirmation.payload.requestId, answers);
      }
    }
    // 全部待决确认结清后回到 running
    const remaining = this.store
      .pendingConfirmations(confirmation.conversationId)
      .filter((c) => c.runId === confirmation.runId);
    if (!remaining.length && run.status === "waiting_confirmation") {
      this.store.updateRun(run.id, { status: nextRunStatus(run.status, "confirmationResolved") });
      this.emit({ type: "run.updated", conversationId: run.conversationId, run: this.store.getRun(run.id)! });
      this.refreshStatus(run.conversationId);
    }
  }

  private clearConfirmationTimer(id: string): void {
    const timer = this.confirmationTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.confirmationTimers.delete(id);
    }
  }

  // -------------------------------------------------------------------------
  // 轮次收尾
  // -------------------------------------------------------------------------

  private async finishRun(runId: string, status: RunStatus, error?: string): Promise<void> {
    const run = this.store.getRun(runId);
    if (!run) return;
    if (
      run.status === "completed" ||
      run.status === "failed" ||
      run.status === "cancelled" ||
      run.status === "interrupted"
    ) {
      this.accum.delete(runId);
      return;
    }
    const conversation = this.store.getConversation(run.conversationId);
    if (!conversation) return;
    const accum = this.accum.get(runId);
    if (accum) {
      // 收尾前补发未 flush 的尾 delta，避免 live 文本/思考缺尾巴
      if (accum.flushTimer) {
        clearTimeout(accum.flushTimer);
        accum.flushTimer = undefined;
      }
      if (accum.deltaBuffer) {
        const delta = accum.deltaBuffer;
        accum.deltaBuffer = "";
        this.emit({
          type: "run.activity",
          conversationId: run.conversationId,
          runId,
          event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta } },
        });
      }
      if (accum.thinkingFlushTimer) {
        clearTimeout(accum.thinkingFlushTimer);
        accum.thinkingFlushTimer = undefined;
      }
      if (accum.thinkingBuffer) {
        const delta = accum.thinkingBuffer;
        accum.thinkingBuffer = "";
        this.emit({
          type: "run.activity",
          conversationId: run.conversationId,
          runId,
          event: { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta } },
        });
      }
    }
    const now = this.now();
    const finalStatus = accum?.cancelled ? "cancelled" : status;
    const text = accum?.text ?? "";
    const usage = accum?.usage ?? null;

    // 产物：扫描 outbox/ 注册新文件
    const scan = scanOutbox(
      conversation.workspacePath,
      conversation.id,
      runId,
      this.store.listArtifacts(conversation.id),
      now,
    );
    this.store.transaction(() => {
      for (const artifact of scan.artifacts) this.store.insertArtifact(artifact);
      this.store.updateRun(runId, {
        status: finalStatus,
        endedAt: now,
        error: finalStatus === "failed" ? (error ?? accum?.error ?? "未知错误") : null,
        usage,
      });
      if (finalStatus === "completed" || (text && finalStatus !== "cancelled")) {
        this.store.insertMessage({
          id: newId("msg"),
          conversationId: conversation.id,
          role: "assistant",
          kind: "text",
          content: { text: text || (finalStatus === "completed" ? "（本轮无文本输出）" : "") },
          origin: { channel: conversation.source === "web" ? "web" : "feishu" },
          runId,
          createdAt: now,
        });
      }
      if (accum && (accum.toolCount > 0 || accum.segments.length > 0)) {
        this.store.insertMessage({
          id: newId("msg"),
          conversationId: conversation.id,
          role: "notice",
          kind: "activity",
          content: {
            activity: {
              toolCount: accum.toolCount,
              durationMs: now - accum.startedAt,
              summary: `${accum.toolCount} 次工具调用`,
              segments: capRunSegments(accum.segments),
            },
          },
          origin: { channel: conversation.source === "web" ? "web" : "feishu" },
          runId,
          createdAt: now,
        });
      }
      if (scan.artifacts.length) {
        this.store.insertMessage({
          id: newId("msg"),
          conversationId: conversation.id,
          role: "assistant",
          kind: "artifact",
          content: { artifactIds: scan.artifacts.map((artifact) => artifact.id), text: "本轮交付产物" },
          origin: { channel: conversation.source === "web" ? "web" : "feishu" },
          runId,
          createdAt: now,
        });
      }
      if (finalStatus === "failed") {
        this.store.insertMessage({
          id: newId("msg"),
          conversationId: conversation.id,
          role: "notice",
          kind: "text",
          content: { text: `执行失败：${error ?? accum?.error ?? "未知错误"}` },
          origin: { channel: conversation.source === "web" ? "web" : "feishu" },
          runId,
          createdAt: now,
        });
      }
    });

    const child = this.children.get(conversation.id);
    if (child?.handle.sessionFile() && child.handle.sessionFile() !== conversation.sessionFile) {
      this.store.updateConversation(conversation.id, { sessionFile: child.handle.sessionFile() });
    }
    this.trace.emit({
      traceId: runId,
      stage: "run.end",
      event: finalStatus,
      level: finalStatus === "failed" ? "error" : "info",
      conversationId: conversation.id,
      runId,
      data: {
        status: finalStatus,
        error,
        usage,
        toolCount: accum?.toolCount ?? 0,
        artifactCount: scan.artifacts.length,
        skipped: scan.skipped,
      },
      durationMs: accum ? now - accum.startedAt : undefined,
    });
    const endMessage = `轮次结束 ${runId} status=${finalStatus} tools=${accum?.toolCount ?? 0}${accum ? ` duration=${now - accum.startedAt}ms` : ""}`;
    if (finalStatus === "failed") logger.error(endMessage);
    else if (finalStatus === "completed") logger.info(endMessage);
    else logger.warn(endMessage);
    if (scan.artifacts.length) {
      this.trace.emit({
        traceId: runId,
        stage: "artifact.register",
        event: "registered",
        conversationId: conversation.id,
        runId,
        data: {
          artifacts: scan.artifacts.map((artifact) => ({ id: artifact.id, name: artifact.name, size: artifact.size })),
        },
      });
      this.emit({ type: "artifact.registered", conversationId: conversation.id, artifacts: scan.artifacts });
    }
    const updatedRun = this.store.getRun(runId)!;
    this.store.upsertTraceIndex({
      runId,
      conversationId: conversation.id,
      feishuEventId: null,
      status: finalStatus,
      startedAt: updatedRun.startedAt ?? now,
      endedAt: now,
      spanCount: this.trace.spanCount(runId),
    });
    this.emit({ type: "run.updated", conversationId: conversation.id, run: updatedRun });
    for (const message of this.store
      .listMessages(conversation.id)
      .filter((m) => m.runId === runId && m.role !== "user")) {
      this.emit({ type: "message.appended", conversationId: conversation.id, message });
    }
    this.refreshStatus(conversation.id);
    this.accum.delete(runId);

    const outcome: RunOutcome = {
      status: finalStatus,
      text,
      toolCount: accum?.toolCount ?? 0,
      artifacts: scan.artifacts,
      ...(finalStatus === "failed" ? { error: error ?? accum?.error ?? "未知错误" } : {}),
      usage,
    };
    const freshConversation = this.store.getConversation(conversation.id);
    if (freshConversation) this.deps.hooks?.onRunFinished?.(updatedRun, freshConversation, outcome);

    this.scheduleIdleExit(conversation.id);
    this.pump();
  }

  private scheduleIdleExit(conversationId: string): void {
    const entry = this.children.get(conversationId);
    if (!entry) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    const idleMs = this.deps.idleExitMs ?? this.deps.config().idleExitMinutes * 60_000;
    entry.idleTimer = setTimeout(() => {
      const current = this.children.get(conversationId);
      if (!current) return;
      if (this.store.activeRuns(conversationId).length > 0) return;
      this.trace.emit({
        traceId: conversationId,
        stage: "child.idleExit",
        event: "shutdown",
        conversationId,
        data: { pid: current.handle.pid },
      });
      this.children.delete(conversationId);
      void current.handle.shutdown();
    }, idleMs);
  }

  // -------------------------------------------------------------------------
  // 重启恢复 / 健康 / 停机
  // -------------------------------------------------------------------------

  recoverAfterRestart(): void {
    const now = this.now();
    const interrupted = this.store.markInterruptedRuns(now);
    for (const run of interrupted) {
      this.store.upsertTraceIndex({
        runId: run.id,
        conversationId: run.conversationId,
        feishuEventId: null,
        status: "interrupted",
        startedAt: run.startedAt ?? now,
        endedAt: now,
        spanCount: this.trace.spanCount(run.id),
      });
    }
    this.store.expirePendingConfirmations(now);
    this.store.recoverSending();
    for (const run of interrupted) {
      this.store.insertMessage({
        id: newId("msg"),
        conversationId: run.conversationId,
        role: "notice",
        kind: "text",
        content: { text: "服务重启，上一轮执行已中断；如需继续请重新发送消息。" },
        origin: { channel: "web" },
        runId: run.id,
        createdAt: now,
      });
      this.trace.emit({
        traceId: run.id,
        stage: "run.end",
        event: "interrupted",
        level: "warn",
        conversationId: run.conversationId,
        runId: run.id,
        data: { reason: "service_restart" },
      });
      this.emit({ type: "run.updated", conversationId: run.conversationId, run: this.store.getRun(run.id)! });
      this.refreshStatus(run.conversationId);
    }
    this.pump();
  }

  health(): Record<string, unknown> {
    const active = this.store.activeRuns();
    const now = this.now();
    const threshold = this.deps.stuckThresholdMs ?? STUCK_THRESHOLD_MS;
    const stuck = active
      .filter((run) => run.status !== "queued")
      .map((run) => ({ run, accum: this.accum.get(run.id) }))
      .filter(({ accum }) => accum && now - accum.lastEventAt > threshold)
      .map(({ run, accum }) => ({
        runId: run.id,
        conversationId: run.conversationId,
        silentMs: now - (accum?.lastEventAt ?? now),
      }));
    return {
      activeRuns: active.filter((run) => run.status !== "queued").length,
      queuedRuns: active.filter((run) => run.status === "queued").length,
      children: this.children.size,
      outboxBacklog: this.store.outboxBacklog(),
      stuckRuns: stuck,
      traceWriteFailures: this.trace.getWriteFailures(),
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const timer of this.confirmationTimers.values()) clearTimeout(timer);
    this.confirmationTimers.clear();
    const entries = [...this.children.values()];
    this.children.clear();
    for (const entry of entries) {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      await entry.handle.shutdown().catch(() => {});
    }
    for (const accum of this.accum.values()) {
      if (accum.flushTimer) clearTimeout(accum.flushTimer);
    }
    this.accum.clear();
  }
}
