import { type ChildProcess, fork } from "node:child_process";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { dirname, extname, join, resolve, sep } from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import type { EffectRequestInput, EffectResult, EffectType } from "@spcode/shared/effect";
import { getLogger, installConsoleBridge, type LogLevel, LogSink, setDefaultLogSink } from "@spcode/shared/logger";
import { resolveSpcodeHome } from "@spcode/shared/node";
import {
  parseSuperAgentCommand,
  SUPERAGENT_PROTOCOL_VERSION,
  type SuperAgentConfig,
  type SuperAgentSnapshot,
} from "@spcode/shared/superagent";
import { WORKER_NODE_PROTOCOL_VERSION, type WorkerNodeCapabilities } from "@spcode/shared/worker-node";
import { SuperAgentEngine } from "@spcode/superagent";
import { WebSocketServer } from "ws";
import { AccountAuthError, AccountAuthService } from "./account-auth.js";
import { AuthService, CONTROL_COOKIE, ensureDeviceToken, parseCookies, tokensEqual } from "./auth.js";
import { ConfigStore } from "./config.js";
import { ConfigCenter, type IntegrationSecretPatch } from "./config-center.js";
import { DesktopHub } from "./desktop-hub.js";
import { readRuntimeInfo, removeRuntimeInfo, writeRuntimeInfo } from "./discovery.js";
import { EffectGateway } from "./effect-gateway.js";
import { GitWorkspaceManager } from "./git-workspace.js";
import { type FeishuApi, LarkFeishuApi } from "./integrations/feishu/api.js";
import { FeishuGateway } from "./integrations/feishu/gateway.js";
import { OutboxDispatcher } from "./integrations/feishu/outbox.js";
import { PiModelService } from "./model-service.js";
import {
  assertPublicOptions,
  type PublicPrincipal,
  type PublicSecurityOptions,
  RateLimiter,
} from "./public-security.js";
import { RouterStore } from "./router-store.js";
import { ShareLinkStore } from "./share-link-store.js";
import { SourceStore } from "./source-store.js";
import { DigestService, GitHubConnector, type GitHubIssueConnector } from "./sources/github.js";
import { PostgresSuperAgentStore } from "./store-postgres.js";
import { SqliteSuperAgentStore } from "./store-sqlite.js";
import { type ThreadEventInput, ThreadService } from "./thread-service.js";
import type { WatchdogHealth } from "./watchdog.js";
import { WatchdogStore } from "./watchdog-store.js";
import { WorkerManager } from "./worker-manager.js";
import { WorkerNodeService } from "./worker-node-service.js";
import { checkBuiltInWorker } from "./worker-preflight.js";
import { createDefaultWorkerRunner, type WorkerRunner } from "./worker-runner.js";
import { WorkerStore } from "./worker-store.js";

const DESKTOP_METHODS = new Set([
  "command",
  "getSettings",
  "setSettings",
  "listSessions",
  "removeSession",
  "searchSessions",
  "getComposerDrafts",
  "setComposerDrafts",
  "runRetryList",
  "runRetrySchedule",
  "runRetryCancel",
  "usageSession",
  "usageSummary",
  "usageAggregate",
  "quotaQuery",
  "sandboxStatus",
  "scheduleList",
  "scheduleCreate",
  "scheduleUpdate",
  "scheduleDelete",
  "scheduleRunNow",
  "replyPermission",
  "replyQuestion",
  "revokePermissions",
  "sessionGitState",
  "sessionGitDiff",
  "sessionGitRevert",
  "readPlanFile",
  "readWorkspaceFile",
  "readWorkspaceImage",
]);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
};

function envList(value: string | undefined): string[] {
  return [
    ...new Set(
      (value ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

function sanitizeCapabilities(value: unknown): WorkerNodeCapabilities {
  const input = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const list = (key: string) =>
    Array.isArray(input[key])
      ? input[key].filter((item): item is string => typeof item === "string").slice(0, 100)
      : [];
  const capacity = Number(input.capacity);
  return {
    platform: typeof input.platform === "string" ? input.platform.slice(0, 50) : process.platform,
    hostname: typeof input.hostname === "string" ? input.hostname.slice(0, 200) : "worker-node",
    capacity: Number.isSafeInteger(capacity) && capacity >= 1 && capacity <= 4 ? capacity : 1,
    repos: list("repos"),
    models: list("models"),
  };
}

function parseEffectRequest(value: unknown): EffectRequestInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Effect 请求格式无效");
  const input = value as Record<string, unknown>;
  const types = new Set<EffectType>([
    "artifact.report",
    "git.push",
    "git.pr",
    "nginx.reload",
    "deployment.apply",
    "dns.upsert",
    "system.exec",
  ]);
  if (!types.has(input.type as EffectType)) throw new Error("Effect 类型不允许");
  if (
    typeof input.workItemId !== "string" ||
    typeof input.planHash !== "string" ||
    typeof input.resource !== "string" ||
    typeof input.idempotencyKey !== "string"
  ) {
    throw new Error("Effect 请求缺少必要字段");
  }
  if (
    !Number.isSafeInteger(input.expectedRevision) ||
    !input.input ||
    typeof input.input !== "object" ||
    Array.isArray(input.input)
  ) {
    throw new Error("Effect expectedRevision/input 无效");
  }
  return { ...input, type: input.type as EffectType } as EffectRequestInput;
}

export interface ControlPlaneOptions {
  baseDir?: string;
  databaseFile?: string;
  workbenchDir: string;
  host?: string;
  port?: number;
  superAgentEnabled?: boolean;
  spcodeHome?: string;
  resolveRepoPath?: (repo: string) => string;
  workerRunner?: WorkerRunner;
  workerPollMs?: number;
  afterCommit?: () => void;
  githubConnector?: GitHubIssueConnector;
  feishuApi?: FeishuApi;
  digestChatId?: string;
  digestSchedulerEnabled?: boolean;
  outboxPollMs?: number;
  watchdogEnabled?: boolean;
  watchdogEntry?: string;
  watchdogPollMs?: number;
  exitOnStop?: boolean;
  afterOutboxSend?: () => void;
  public?: PublicSecurityOptions;
  postgres?: { connectionString: string; workerFile: URL };
  artifactBackend?: import("./object-artifact-backend.js").ObjectArtifactBackend;
  /** false 表示仅使用远程 Worker Node，不在本 Router 启动本地 WorkerManager。 */
  localWorkerEnabled?: boolean;
  initialAdminPassword?: string;
  initialAdminUsername?: string;
  /** 测试可替换 Pi 入口；生产始终使用打包后的 agent-runtime。 */
  modelEntry?: string;
}

export class ControlPlane {
  readonly startedAt = Date.now();
  readonly baseDir: string;
  readonly host: string;
  private readonly requestedPort: number;
  private readonly workbenchDir: string;
  private readonly logSink: LogSink;
  private readonly store: SqliteSuperAgentStore;
  private readonly router: RouterStore;
  private readonly workerNodes: WorkerNodeService;
  private readonly effects: EffectGateway;
  private readonly routerId = `router_${process.pid}_${Math.random().toString(36).slice(2, 10)}`;
  private readonly workers: WorkerStore;
  private readonly sources: SourceStore;
  private feishuApi: FeishuApi | null = null;
  private readonly configuration: ConfigStore;
  private readonly configCenter: ConfigCenter;
  private readonly models: PiModelService;
  private readonly watchdog: WatchdogStore;
  private readonly shareLinks: ShareLinkStore;
  private readonly threads: ThreadService;
  private readonly digest: DigestService;
  private readonly auth: AuthService;
  private readonly accounts: AccountAuthService;
  private readonly rateLimiter: RateLimiter;
  private readonly publicSecurity: PublicSecurityOptions;
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private readonly browserWss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  private readonly desktopWss = new WebSocketServer({ noServer: true, maxPayload: 25 * 1024 * 1024 });
  private hub!: DesktopHub;
  private engine!: SuperAgentEngine;
  private workerManager: WorkerManager | null = null;
  private feishuGateway: FeishuGateway | null = null;
  private outboxDispatcher: OutboxDispatcher | null = null;
  private digestTimer: NodeJS.Timeout | null = null;
  private routerTimer: NodeJS.Timeout | null = null;
  private effectTimer: NodeJS.Timeout | null = null;
  private readonly sourceLeases = new Set<string>();
  private sourcesRunning = false;
  private sourceConnected = false;
  private watchdogChild: ChildProcess | null = null;
  private port = 0;
  private closing = false;
  private exitCode = 0;

  private get publicMode(): boolean {
    return !!this.publicSecurity.publicUrl;
  }

  private get enabled(): boolean {
    return this.options.superAgentEnabled ?? this.configuration.get().enabled;
  }

  private get localWorkerEnabled(): boolean {
    return this.options.localWorkerEnabled ?? this.configuration.get().localWorkerEnabled;
  }

  constructor(private readonly options: ControlPlaneOptions) {
    this.baseDir = options.baseDir ?? join(resolveSpcodeHome(), "superagent");
    this.host = options.host ?? "127.0.0.1";
    if (this.host !== "127.0.0.1" && this.host !== "localhost") throw new Error("阶段一控制面只允许监听 loopback");
    this.requestedPort = options.port ?? 0;
    this.workbenchDir = resolve(options.workbenchDir);
    // 统一日志：终端 + <baseDir>/logs/control-plane.log + 环形缓冲（管理端实时查看）。
    // console.* 全部桥接进来，已有模块无需逐处改造即可获得时间戳与落盘。
    const logOutput = (process.env.SPCODE_CONTROL_LOG_OUTPUT ?? "both").trim().toLowerCase();
    const logLevel = (process.env.SPCODE_CONTROL_LOG_LEVEL ?? "info").trim().toLowerCase();
    const logFile =
      logOutput === "terminal"
        ? undefined
        : (process.env.SPCODE_CONTROL_LOG_FILE ?? join(this.baseDir, "logs", "control-plane.log"));
    this.logSink = new LogSink({
      terminal: logOutput !== "file",
      ...(logFile ? { file: logFile } : {}),
      ringSize: 5000,
      minLevel: (["debug", "info", "warn", "error"].includes(logLevel) ? logLevel : "info") as LogLevel,
    });
    setDefaultLogSink(this.logSink);
    installConsoleBridge("control-plane");
    this.store = options.postgres
      ? new PostgresSuperAgentStore({
          ...options.postgres,
          baseDir: this.baseDir,
          artifactBackend: options.artifactBackend,
        })
      : new SqliteSuperAgentStore(options.databaseFile ?? join(this.baseDir, "control.sqlite"), {
          artifactBackend: options.artifactBackend,
        });
    this.router = new RouterStore(this.store.db);
    this.configuration = new ConfigStore(this.baseDir, options.superAgentEnabled);
    this.configCenter = new ConfigCenter(this.store.db, this.baseDir, this.configuration);
    this.models = new PiModelService(
      options.spcodeHome ?? dirname(this.baseDir),
      () => {
        const config = this.configuration.get();
        return { modelCatalogAutoSync: config.modelCatalogAutoSync, modelPricing: config.modelPricing };
      },
      options.modelEntry,
    );
    this.watchdog = new WatchdogStore(this.store.db);
    this.shareLinks = new ShareLinkStore(this.store.db);
    this.threads = new ThreadService(this.store, (sequence, workItemId) => this.publishEvent(sequence, workItemId));
    this.workers = new WorkerStore(this.store.db, (sequence, workItemId) => this.publishEvent(sequence, workItemId));
    this.sources = new SourceStore(
      this.store.db,
      this.store,
      (sequence, workItemId) => this.publishEvent(sequence, workItemId),
      () => {
        const config = this.configuration.get();
        return config.adminChatId && config.adminOperatorOpenId
          ? { chatId: config.adminChatId, operatorOpenId: config.adminOperatorOpenId }
          : null;
      },
      (workItemId) => this.reportLinkFor(workItemId),
    );
    this.workerNodes = new WorkerNodeService(
      this.store,
      this.workers,
      this.router,
      () => this.enabled,
      () => this.configuration.get().model ?? undefined,
    );
    this.effects = new EffectGateway(this.store, this.workers, (sequence, workItemId) =>
      this.publishEvent(sequence, workItemId),
    );
    this.digest = new DigestService(
      this.sources,
      options.githubConnector ??
        new GitHubConnector({ token: () => this.configCenter.getSecret("SPCODE_GITHUB_TOKEN") }),
    );
    this.auth = new AuthService(this.store.db, ensureDeviceToken(this.baseDir));
    this.accounts = new AccountAuthService(this.store.db, {
      initialAdminPassword: options.initialAdminPassword,
      initialAdminUsername: options.initialAdminUsername,
    });
    this.publicSecurity = options.public ?? {};
    assertPublicOptions(this.publicSecurity);
    this.rateLimiter = new RateLimiter(this.publicSecurity.rateLimitPerMinute ?? (this.publicMode ? 120 : 6000));
    this.server = createServer((request, response) => void this.handle(request, response));
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
    this.server.on("upgrade", (request, socket, head) => this.upgrade(request, socket, head));
  }

  async start(): Promise<{ port: number; deviceToken: string }> {
    if (this.publicMode) {
      const initial = await this.accounts.initialize();
      if (initial) {
        console.log(`[auth] 已创建超级管理员 ${initial.username}，首次登录后必须修改密码。`);
        if (initial.generated) console.log(`[auth] 初始密码（仅首次显示）：${initial.password}`);
        else console.log("[auth] 初始密码来自 SPCODE_ADMIN_INITIAL_PASSWORD，不会写入日志。");
      }
    }
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error) => rejectListen(error);
      this.server.once("error", onError);
      this.server.listen(this.requestedPort, this.host, () => {
        this.server.off("error", onError);
        resolveListen();
      });
    });
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("控制面端口绑定失败");
    this.port = address.port;
    getLogger("control-plane").info(
      `控制面已启动 http://${this.host}:${this.port}（日志文件：${this.logSink.filePath ?? "未启用，仅终端输出"}）`,
    );
    const runtime = writeRuntimeInfo(this.baseDir, this.port, this.startedAt);
    this.hub = new DesktopHub(
      runtime.serviceToken,
      () => {},
      (method, args) => this.desktopControl(method, args),
    );
    this.engine = new SuperAgentEngine(this.store, {
      publish: (event) => this.publishEvent(event.sequence, event.workItemId),
    });
    this.router.register(this.routerId, `http://${this.host}:${this.port}`);
    this.workerNodes.attachEngine(this.engine);
    this.workerNodes.start();
    this.effectTimer = setInterval(() => this.effects.recoverStale(), 5000);
    this.routerTimer = setInterval(() => {
      this.router.heartbeat(this.routerId);
      for (const source of this.sourceLeases) this.router.renewSourceLease(source, this.routerId);
    }, 5000);
    await this.initializeFeishu();
    this.sources.recoverSending();
    this.sources.projectNotifications();
    await this.startSuperAgent();
    this.startWatchdog();
    return { port: this.port, deviceToken: ensureDeviceToken(this.baseDir) };
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.watchdogChild?.kill("SIGTERM");
    this.watchdogChild = null;
    if (this.routerTimer) clearInterval(this.routerTimer);
    if (this.effectTimer) clearInterval(this.effectTimer);
    this.routerTimer = null;
    this.effectTimer = null;
    await this.stopSuperAgent();
    await this.models.close();
    this.router.offline(this.routerId);
    this.workerNodes.close();
    this.hub?.close();
    // server.close 不会主动结束已升级的 WebSocket；先终止客户端，避免关闭流程永久等待。
    for (const client of this.browserWss.clients) client.terminate();
    for (const client of this.desktopWss.clients) client.terminate();
    this.browserWss.close();
    this.desktopWss.close();
    const closed = new Promise<void>((resolveClose) => this.server.close(() => resolveClose()));
    // close 只停止接收新连接；keep-alive 与已升级 socket 必须由服务显式销毁。
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await closed;
    this.store.close();
    removeRuntimeInfo(this.baseDir);
    if (this.options.exitOnStop) process.exit(this.exitCode);
  }

  private startWatchdog(): void {
    if (this.options.watchdogEnabled === false || this.watchdogChild) return;
    const entry =
      this.options.watchdogEntry ?? resolve(dirname(fileURLToPath(import.meta.url)), "../dist/watchdog.mjs");
    if (!existsSync(entry)) return;
    const child = fork(entry, [], {
      detached: true,
      execArgv: [],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        SPCODE_SUPERAGENT_DIR: this.baseDir,
        SPCODE_WATCHDOG_POLL_MS: String(this.options.watchdogPollMs ?? 5000),
      },
    });
    child.stdout?.on("data", (data) => console.warn("[watchdog]", String(data).trim()));
    child.stderr?.on("data", (data) => console.error("[watchdog]", String(data).trim()));
    child.unref();
    child.once("exit", (code) => {
      if (this.watchdogChild === child) this.watchdogChild = null;
      console.warn(`[watchdog] 进程退出 code=${code}`);
    });
    this.watchdogChild = child;
  }

  private async initializeFeishu(): Promise<void> {
    const config = this.configCenter.feishuConfig();
    this.feishuApi = this.options.feishuApi ?? (config ? await LarkFeishuApi.create(config) : null);
    if (!this.feishuApi) return;
    this.feishuGateway = new FeishuGateway(
      this.sources,
      this.feishuApi,
      () => ({
        enabled: this.enabled,
        allowedChats: this.configuration.get().allowedChats,
        authorizedOperators: this.configuration.get().authorizedOperators,
        defaultRepo: this.configuration.get().defaultRepo,
        botOpenId: this.configCenter.getSecret("SPCODE_FEISHU_BOT_OPEN_ID") ?? "",
        adminChatId: this.configuration.get().adminChatId,
        adminOperatorOpenId: this.configuration.get().adminOperatorOpenId,
        repoForChat: (chatId) =>
          this.configuration.get().repositories.find((repository) => repository.chatId === chatId)?.repo,
      }),
      (input) => {
        this.engine.execute(
          { type: "plan.approve", workItemId: input.workItemId, planId: input.planId, planHash: input.planHash },
          `feishu:${input.actorId}`,
        );
        this.sources.projectNotifications();
      },
      async (message) => {
        if (this.hub.connected) {
          const handled = await this.hub
            .invoke("feishu.privateMessage", [message])
            .then(() => true)
            .catch(() => false);
          if (handled) return;
        }
        if (!this.feishuApi) return;
        await this.feishuApi.replyText(
          message.messageId,
          "Spcode 当前以 headless 控制面运行，私聊仅用于连通性检查，通用私聊对话尚未启用。请在授权群中 @机器人 提交任务，或使用 Web 工作台。",
        );
      },
      async (action) => {
        await this.hub.invoke("feishu.privateCard", [action]).catch(() => {});
      },
      (input) => {
        this.engine.execute(
          { type: "plan.reject", workItemId: input.workItemId, planId: input.planId, planHash: input.planHash },
          `feishu:${input.actorId}`,
        );
        this.sources.projectNotifications();
      },
    );
    this.outboxDispatcher = new OutboxDispatcher(this.sources, this.feishuApi, {
      pollMs: this.options.outboxPollMs,
      afterSend: this.options.afterOutboxSend,
      composeAccepted: (input) => this.composeAcceptedReply(input.kind, input.text),
    });
  }

  private async reloadFeishu(): Promise<boolean> {
    await this.outboxDispatcher?.stop();
    await this.feishuGateway?.stop().catch(() => {});
    this.outboxDispatcher = null;
    this.feishuGateway = null;
    this.feishuApi = null;
    this.sourceConnected = false;
    if (this.sourceLeases.has("feishu")) {
      this.router.releaseSourceLease("feishu", this.routerId);
      this.sourceLeases.delete("feishu");
    }
    await this.initializeFeishu();
    const gateway = this.feishuGateway as FeishuGateway | null;
    const outbox = this.outboxDispatcher as OutboxDispatcher | null;
    if (this.enabled && gateway) {
      try {
        if (this.acquireSource("feishu")) {
          await gateway.start();
          outbox?.start();
          this.sourceConnected = true;
        }
      } catch (error) {
        this.sourceConnected = false;
        console.error("[feishu] 配置热重载失败", error);
      }
    }
    return this.sourceConnected;
  }

  /**
   * 只读任务完成后的报告链接：Artifact（Markdown 报告）+ ShareLink（7 天有效）。
   * 同一 WorkItem 复用既有链接；未配置公网地址时返回 null（本地部署不发链接）。
   */
  private reportLinkFor(workItemId: string): string | null {
    const publicUrl = this.publicSecurity.publicUrl?.replace(/\/+$/, "");
    if (!publicUrl) return null;
    const metadataKey = `report.link:${workItemId}`;
    const cached = this.store.db.prepare("SELECT value FROM metadata WHERE key = ?").get(metadataKey) as
      | { value: string }
      | undefined;
    if (cached) {
      try {
        const saved = JSON.parse(cached.value) as { token?: string; expiresAt?: number };
        if (
          saved.token &&
          (saved.expiresAt ?? 0) > Date.now() + 24 * 60 * 60_000 &&
          this.shareLinks.resolve(saved.token)
        ) {
          return `${publicUrl}/api/v1/share/${saved.token}`;
        }
      } catch {
        // 缓存损坏时重建
      }
    }
    const item = this.workers.getItem(workItemId);
    const report = item.report;
    if (!report?.summary) return null;
    const finishedAt = new Date().toISOString();
    const markdown = [
      `# ${item.title}`,
      "",
      `- 仓库：${item.repo}`,
      `- 类型：${item.kind === "RESEARCH" ? "只读调研" : item.kind === "QUESTION" ? "问答" : item.kind}`,
      `- 生成时间：${finishedAt}`,
      "",
      "## 需求",
      "",
      item.request,
      "",
      "## 结论",
      "",
      report.summary,
    ].join("\n");
    const artifact = this.store.artifacts.put({
      workItemId,
      kind: "report",
      content: markdown,
      mimeType: "text/markdown",
    });
    const created = this.shareLinks.create({
      artifactId: artifact.id,
      actorId: "super-agent",
      expiresAt: Date.now() + 7 * 24 * 60 * 60_000,
    });
    this.store.db
      .prepare("INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(
        metadataKey,
        JSON.stringify({ token: created.token, artifactId: artifact.id, expiresAt: created.record.expiresAt }),
      );
    return `${publicUrl}/api/v1/share/${created.token}`;
  }

  /** IM 受理回执：模型生成口语化一句话；10s 超时或失败返回 null，由 Outbox 回落模板 */
  private async composeAcceptedReply(kind: string, text: string): Promise<string | null> {
    try {
      const instruction =
        kind === "RESEARCH"
          ? `用户在群里说：「${text.slice(0, 200)}」。你已经接下这个调研任务并开始执行。用一两句话回复用户：表示收到、正在调研、完成后把结果发给他。每次说法可以有点变化。`
          : `用户在群里说：「${text.slice(0, 200)}」。你已经开始处理。用一两句话回复用户：表示收到、在看了、马上给答案。每次说法可以有点变化。`;
      const model = this.configuration.get().model ?? undefined;
      const result = await Promise.race([
        this.models.execute<{ text?: string }>({
          type: "assistant.compose",
          payload: { instruction, ...(model ? { model } : {}) },
        }),
        new Promise<null>((resolveTimeout) => setTimeout(() => resolveTimeout(null), 10_000)),
      ]);
      const reply = result?.text?.trim();
      return reply || null;
    } catch {
      return null;
    }
  }

  private async startSuperAgent(): Promise<void> {
    if (!this.enabled || this.closing) return;
    if (!this.sourcesRunning) {
      if (this.feishuGateway) {
        try {
          if (this.acquireSource("feishu")) {
            await this.feishuGateway.start();
            this.outboxDispatcher?.start();
            this.sourceConnected = true;
          }
        } catch (error) {
          this.sourceConnected = false;
          console.error("[feishu] 长连接启动失败，Outbox 保持持久化等待恢复", error);
        }
      }
      await this.runDueDigests();
      this.digestTimer = setInterval(() => void this.runDueDigests(), 30_000);
      this.sourcesRunning = true;
    }
    if (this.workerManager) return;
    if (!this.localWorkerEnabled) return;
    const git = new GitWorkspaceManager(this.baseDir, (repo) => this.repoSource(repo));
    this.workerManager = new WorkerManager({
      baseDir: this.baseDir,
      store: this.store,
      workers: this.workers,
      git,
      runner:
        this.options.workerRunner ??
        createDefaultWorkerRunner(
          this.baseDir,
          this.options.spcodeHome ?? dirname(this.baseDir),
          // 内置 Worker 的子进程输出也进统一日志通道，管理端可实时查看
          (attemptId, _stream, line) =>
            this.logSink.write({ level: "info", component: `attempt:${attemptId.slice(0, 13)}`, message: line }),
        ),
      engine: this.engine,
      artifacts: this.store.artifacts,
      concurrency: () => this.configuration.get().concurrency,
      budgetUsd: () => this.configuration.get().budgetUsd,
      model: this.configuration.get().model ?? undefined,
      pollMs: this.options.workerPollMs,
      afterCommit: this.options.afterCommit,
      onError: (error, workItemId) => console.error(`[worker] ${workItemId}:`, error),
    });
    await this.workerManager.start();
    getLogger("control-plane").info("内置 Worker 已启动");
  }

  private async stopSuperAgent(): Promise<void> {
    if (this.digestTimer) clearInterval(this.digestTimer);
    this.digestTimer = null;
    await this.outboxDispatcher?.stop();
    await this.feishuGateway?.stop().catch(() => {});
    this.sourceConnected = false;
    this.sourcesRunning = false;
    await this.workerManager?.stop();
    this.workerManager = null;
    this.releaseSources();
  }

  private acquireSource(source: string): boolean {
    const acquired = this.router.acquireSourceLease(source, this.routerId);
    if (acquired) this.sourceLeases.add(source);
    return acquired;
  }

  private releaseSources(): void {
    for (const source of this.sourceLeases) this.router.releaseSourceLease(source, this.routerId);
    this.sourceLeases.clear();
  }

  recoverWorkerNodes(): void {
    this.workerNodes.recoverStale();
  }

  private async desktopControl(method: string, args: unknown[]): Promise<unknown> {
    if (!this.feishuApi) throw new Error("飞书控制面未配置");
    if (method === "feishu.sendPrivateText") {
      if (!this.feishuApi.sendPrivateText) throw new Error("当前飞书 Provider 不支持私聊文本");
      return this.feishuApi.sendPrivateText(String(args[0]), String(args[1]));
    }
    if (method === "feishu.sendPrivateCard") {
      if (!this.feishuApi.sendPrivateCard) throw new Error("当前飞书 Provider 不支持私聊卡片");
      return this.feishuApi.sendPrivateCard(String(args[0]), args[1] as Record<string, unknown>);
    }
    if (method === "feishu.updateCard") {
      return this.feishuApi.updateCard(String(args[0]), args[1] as Record<string, unknown>);
    }
    throw new Error(`未知控制面回调：${method}`);
  }

  private repoSource(repo: string): string {
    if (this.options.resolveRepoPath) return this.options.resolveRepoPath(repo);
    const configuredRepo = this.configuration.get().repositories.find((candidate) => candidate.repo === repo);
    if (configuredRepo?.localPath) return configuredRepo.localPath;
    const configured = process.env.SPCODE_SUPERAGENT_REPOS?.trim();
    if (configured) {
      try {
        const parsed = JSON.parse(configured) as Record<string, unknown>;
        if (typeof parsed[repo] === "string") return parsed[repo];
      } catch {
        throw new Error('SPCODE_SUPERAGENT_REPOS 必须是 {"owner/repo":"本地路径"} JSON');
      }
    }
    const localPath = process.env.SPCODE_SUPERAGENT_REPO_PATH?.trim();
    if (localPath && repo === this.configuration.get().defaultRepo) return localPath;
    return `https://github.com/${repo}.git`;
  }

  private snapshot(): SuperAgentSnapshot {
    const base = this.store.snapshot();
    const builtIn = this.workerManager?.diagnostics();
    return {
      ...base,
      workItems: base.workItems.map((item) =>
        item.status === "QUEUED" || (item.status === "PLANNING" && !item.currentPlanId)
          ? {
              ...item,
              dispatch: {
                ...this.workerNodes.diagnostics(item.repo, !!this.workerManager),
                ...(builtIn ? { builtInConcurrency: builtIn.concurrency, builtInRunning: builtIn.running } : {}),
              },
            }
          : item,
      ),
      findings: this.watchdog.list(),
      enabled: this.enabled,
      digests: this.sources.listDigests(),
      outbox: this.sources.listOutbox().map((record) => ({
        id: record.id,
        conversationId: record.conversationId,
        kind: record.kind,
        status: record.status,
        externalId: record.externalId,
        attemptCount: record.attemptCount,
        lastError: record.lastError,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      })),
      service: {
        protocolVersion: SUPERAGENT_PROTOCOL_VERSION,
        startedAt: this.startedAt,
        database: "sqlite",
        desktopConnected: this.hub.connected,
        workerOnlineCount: this.workerNodes.onlineCount() + (this.workerManager ? 1 : 0),
        workerTotalCount: this.workerNodes.totalCount() + (this.workerManager ? 1 : 0),
        processingPaused: this.store.processingPaused(),
      },
    };
  }

  private publishEvent(sequence: number, workItemId?: string): void {
    this.hub?.publish(sequence, workItemId);
    this.sources?.projectNotifications();
    if (workItemId) this.workerNodes?.kick();
  }

  private digestChatId(repo: string): string {
    const config = this.configuration.get();
    return (
      config.repositories.find((candidate) => candidate.repo === repo)?.chatId ||
      this.options.digestChatId ||
      config.digestChatId ||
      process.env.SPCODE_SUPERAGENT_DIGEST_CHAT_ID ||
      ""
    );
  }

  private async runDueDigests(): Promise<void> {
    if (!this.enabled || this.closing || this.options.digestSchedulerEnabled === false) return;
    const repos = envList(process.env.SPCODE_SUPERAGENT_DIGEST_REPOS);
    const config = this.configuration.get();
    const configuredRepos = config.repositories.length ? config.repositories.map((item) => item.repo) : repos;
    for (const repo of configuredRepos.length ? configuredRepos : [config.defaultRepo]) {
      const chatId = this.digestChatId(repo);
      try {
        if (
          this.digest.dueDaily(repo, config.timezone, config.dailyDigestTime) &&
          this.acquireSource(`digest:${repo}`)
        ) {
          await this.digest.run({ repo, chatId, mode: "daily", timezone: config.timezone });
        }
      } catch (error) {
        console.error(`[digest] ${repo}:`, error);
      }
    }
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      if (!this.validHost(request.headers.host)) {
        this.json(response, 403, { error: { code: "UNTRUSTED_HOST", message: "不可信的 Host" } });
        return;
      }
      const url = new URL(request.url ?? "/", `http://${this.host}:${this.port}`);
      if (this.publicMode && this.publicSecurity.requireTls !== false) {
        const forwarded = request.headers["x-forwarded-proto"];
        if (forwarded !== "https" && !this.publicSecurity.allowInsecureForTest) {
          this.json(response, 403, { error: { code: "TLS_REQUIRED", message: "公网请求必须经 HTTPS 反向代理" } });
          return;
        }
      }
      const clientIp = this.publicSecurity.trustProxy
        ? String(request.headers["x-forwarded-for"] ?? request.socket.remoteAddress ?? "unknown")
            .split(",")[0]!
            .trim()
        : (request.socket.remoteAddress ?? "unknown");
      const rate = this.rateLimiter.check(`${clientIp}:${url.pathname}`);
      if (!rate.allowed) {
        response.setHeader("Retry-After", String(rate.retryAfterSeconds));
        this.json(response, 429, { error: { code: "RATE_LIMITED", message: "请求过于频繁" } });
        return;
      }
      if (url.pathname === "/api/v1/health" && request.method === "GET") {
        this.json(response, 200, {
          ok: true,
          protocolVersion: SUPERAGENT_PROTOCOL_VERSION,
          pid: process.pid,
          startedAt: this.startedAt,
          desktopConnected: this.hub.connected,
          authMode: this.publicMode ? "account" : "device",
        });
        return;
      }
      if (url.pathname === "/api/v1/watchdog/health" && request.method === "GET" && this.internalAuthorized(request)) {
        const outbox = this.sources.listOutbox();
        const pending = outbox.filter((item) => item.status === "PENDING" || item.status === "RETRY");
        const oldest = pending.length ? Math.min(...pending.map((item) => item.createdAt)) : null;
        const health: WatchdogHealth = {
          controlPlane: { pid: process.pid, startedAt: this.startedAt, database: true },
          processingPaused: this.store.processingPaused(),
          attempts: this.workers.listActiveAttempts().map((attempt) => ({
            id: attempt.id,
            workItemId: attempt.workItemId,
            role: attempt.role,
            status: attempt.status,
            heartbeatAt: attempt.heartbeatAt,
            leaseExpiresAt: attempt.leaseExpiresAt,
            workerPid: attempt.workerPid,
            fence: attempt.fence,
          })),
          outbox: {
            pendingCount: pending.length,
            oldestPendingAgeMs: oldest === null ? null : Date.now() - oldest,
            unknownCount: outbox.filter((item) => item.status === "UNKNOWN").length,
            failedCount: outbox.filter((item) => item.status === "FAILED").length,
          },
          source: { configured: !!this.feishuApi, connected: this.sourceConnected },
        };
        this.json(response, 200, health);
        return;
      }
      if (
        url.pathname === "/api/v1/watchdog/findings" &&
        request.method === "POST" &&
        this.internalAuthorized(request)
      ) {
        const action = (await this.readJson(request)) as {
          open?: { type?: string; subjectId?: string; workItemId?: string; evidence?: Record<string, unknown> };
        };
        if (!action.open?.type || !action.open.subjectId || !action.open.evidence) throw new Error("Finding 格式无效");
        this.watchdog.open(action.open.type, action.open.subjectId, action.open.evidence, action.open.workItemId);
        this.hub.publish(this.store.snapshot().revision);
        this.json(response, 200, { ok: true });
        return;
      }
      if (
        url.pathname === "/api/v1/watchdog/resolve" &&
        request.method === "POST" &&
        this.internalAuthorized(request)
      ) {
        const action = (await this.readJson(request)) as { type?: string; subjectId?: string };
        if (!action.type || !action.subjectId) throw new Error("Finding 解决格式无效");
        this.watchdog.resolve(action.type, action.subjectId);
        this.hub.publish(this.store.snapshot().revision);
        this.json(response, 200, { ok: true });
        return;
      }
      if (url.pathname === "/api/v1/share-links" && request.method === "GET") {
        if (!this.principal(request)) {
          this.json(response, 401, { error: { code: "UNAUTHENTICATED", message: "请先登录" } });
          return;
        }
        this.json(response, 200, { links: this.shareLinks.list() });
        return;
      }
      if (url.pathname.startsWith("/api/v1/share/") && request.method === "GET") {
        const token = url.pathname.slice("/api/v1/share/".length);
        if (token.length > 256) {
          this.json(response, 400, { error: { code: "INVALID_SHARE", message: "ShareLink 无效" } });
          return;
        }
        const resolved = this.shareLinks.resolve(token);
        if (!resolved) {
          this.json(response, 404, { error: { code: "SHARE_NOT_FOUND", message: "ShareLink 已过期、撤销或不存在" } });
          return;
        }
        const artifact = this.store.artifacts.get(resolved.artifactId);
        if (!artifact) {
          this.json(response, 404, { error: { code: "NOT_FOUND", message: "Artifact 不存在" } });
          return;
        }
        const content = this.store.artifacts.read(artifact);
        response.writeHead(200, {
          "Content-Type": artifact.mimeType,
          "Content-Length": content.byteLength,
          "Content-Disposition": `attachment; filename="${artifact.id}"`,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'",
        });
        response.end(content);
        return;
      }
      const shareMatch = url.pathname.match(/^\/api\/v1\/artifacts\/(ar_[A-Za-z0-9_-]+)\/share$/);
      if (shareMatch && request.method === "POST") {
        const principal = this.principal(request);
        if (!principal?.roles.some((role) => role === "operator" || role === "admin")) {
          this.json(response, 403, {
            error: { code: "FORBIDDEN", message: "匿名分享需要独立的 operator/admin 发布授权" },
          });
          return;
        }
        if (!this.validMutation(request, response)) return;
        const artifactId = shareMatch[1]!;
        if (!this.store.artifacts.get(artifactId)) throw new Error("Artifact 不存在");
        const input = (await this.readJson(request)) as { expiresAt?: number; scope?: string };
        const created = this.shareLinks.create({
          artifactId,
          actorId: this.commandActor(principal),
          expiresAt: Number(input.expiresAt),
          scope: input.scope,
        });
        this.json(response, 200, { id: created.id, url: `/api/v1/share/${created.token}`, record: created.record });
        return;
      }
      const revokeShareMatch = url.pathname.match(/^\/api\/v1\/share-links\/(sl_[A-Za-z0-9_-]+)\/revoke$/);
      if (revokeShareMatch && request.method === "POST") {
        const principal = this.principal(request);
        if (!principal?.roles.some((role) => role === "operator" || role === "admin")) {
          this.json(response, 403, { error: { code: "FORBIDDEN", message: "只有分享创建者或 admin 可以撤销" } });
          return;
        }
        if (!this.validMutation(request, response)) return;
        this.shareLinks.revoke(revokeShareMatch[1]!, this.commandActor(principal), principal.roles.includes("admin"));
        this.json(response, 200, { ok: true });
        return;
      }
      if (url.pathname === "/api/v1/threads/events" && request.method === "POST") {
        const principal = this.principal(request);
        if (!principal?.roles.some((role) => role === "operator" || role === "admin")) {
          this.json(response, 403, {
            error: { code: "FORBIDDEN", message: "只有 operator/admin 可以写入 ThreadEvent" },
          });
          return;
        }
        if (!this.validMutation(request, response)) return;
        const input = (await this.readJson(request)) as Omit<ThreadEventInput, "actorId">;
        const result = this.threads.record({ ...input, actorId: this.commandActor(principal) });
        if (result.requiresStop) {
          this.engine.execute({ type: "workitem.cancel", workItemId: input.workItemId }, this.commandActor(principal));
          await this.workerManager?.cancel(input.workItemId);
        }
        this.json(response, 200, result);
        return;
      }
      if (url.pathname === "/api/v1/threads/events" && request.method === "GET") {
        if (!this.principal(request)) {
          this.json(response, 401, { error: { code: "UNAUTHENTICATED", message: "请先登录" } });
          return;
        }
        const workItemId = url.searchParams.get("workItemId");
        if (!workItemId) throw new Error("workItemId 必填");
        this.json(response, 200, { events: this.threads.list(workItemId) });
        return;
      }
      if (url.pathname === "/api/v1/worker-nodes/dispatch" && request.method === "POST") {
        const principal = this.principal(request);
        if (!principal?.roles.some((role) => role === "operator" || role === "admin")) {
          this.json(response, 403, { error: { code: "FORBIDDEN", message: "只有 operator/admin 可以立即派工" } });
          return;
        }
        if (!this.validMutation(request, response)) return;
        const dispatched = await this.workerNodes.dispatchAll();
        await this.workerManager?.tick();
        this.auditAdmin(this.commandActor(principal), "worker.dispatch_requested", { dispatched });
        this.json(response, 200, { dispatched });
        return;
      }
      if (url.pathname === "/api/v1/worker-nodes/recover" && request.method === "POST") {
        const principal = this.principal(request);
        if (!principal?.roles.some((role) => role === "operator" || role === "admin")) {
          this.json(response, 403, {
            error: { code: "FORBIDDEN", message: "只有 operator/admin 可以恢复失联 Worker" },
          });
          return;
        }
        if (!this.validMutation(request, response)) return;
        this.recoverWorkerNodes();
        this.json(response, 200, { ok: true });
        return;
      }
      if (url.pathname === "/api/v1/worker-nodes/pairing" && request.method === "POST") {
        const principal = this.principal(request);
        if (!principal?.roles.includes("admin")) {
          this.json(response, 403, { error: { code: "FORBIDDEN", message: "只有 admin 可以创建配对码" } });
          return;
        }
        if (!this.validMutation(request, response)) return;
        const input = (await this.readJson(request)) as {
          name?: unknown;
          owner?: unknown;
          capacity?: unknown;
          repos?: unknown;
        };
        const pairing = this.workerNodes.createPairing({
          name: String(input.name ?? ""),
          owner: typeof input.owner === "string" ? input.owner : "",
          capacity: Number(input.capacity ?? 1),
          repos: Array.isArray(input.repos)
            ? input.repos.filter((repo): repo is string => typeof repo === "string")
            : [],
        });
        this.auditAdmin(this.commandActor(principal), "worker.pairing_created", { name: pairing.name });
        this.json(response, 200, pairing);
        return;
      }
      const workerRestartMatch = url.pathname.match(/^\/api\/v1\/worker-nodes\/(wn_[A-Za-z0-9_-]+)\/restart$/);
      if (workerRestartMatch && request.method === "POST") {
        const principal = this.principal(request);
        if (!principal?.roles.includes("admin")) {
          this.json(response, 403, { error: { code: "FORBIDDEN", message: "只有 admin 可以重启 Worker" } });
          return;
        }
        if (!this.validMutation(request, response)) return;
        if (!this.workerNodes.restart(workerRestartMatch[1]!)) throw new Error("Worker 不在线，无法发送重启请求");
        this.auditAdmin(this.commandActor(principal), "worker.restart_requested", { nodeId: workerRestartMatch[1] });
        this.json(response, 200, { status: "REQUESTED", nodeId: workerRestartMatch[1] });
        return;
      }
      const workerConfigMatch = url.pathname.match(/^\/api\/v1\/worker-nodes\/(wn_[A-Za-z0-9_-]+)$/);
      if (workerConfigMatch && request.method === "DELETE") {
        const principal = this.principal(request);
        if (!principal?.roles.includes("admin")) {
          this.json(response, 403, { error: { code: "FORBIDDEN", message: "只有 admin 可以删除 Worker" } });
          return;
        }
        if (!this.validMutation(request, response)) return;
        this.workerNodes.delete(workerConfigMatch[1]!);
        this.auditAdmin(this.commandActor(principal), "worker.deleted", { nodeId: workerConfigMatch[1] });
        this.json(response, 200, { ok: true });
        return;
      }
      if (workerConfigMatch && request.method === "PATCH") {
        const principal = this.principal(request);
        if (!principal?.roles.includes("admin")) {
          this.json(response, 403, { error: { code: "FORBIDDEN", message: "只有 admin 可以修改 Worker 配置" } });
          return;
        }
        if (!this.validMutation(request, response)) return;
        const input = (await this.readJson(request)) as {
          name?: unknown;
          owner?: unknown;
          capacity?: unknown;
          repos?: unknown;
          drain?: unknown;
        };
        const configuration = this.workerNodes.updateNode(workerConfigMatch[1]!, {
          name: typeof input.name === "string" ? input.name : undefined,
          owner: typeof input.owner === "string" ? input.owner : undefined,
          capacity: input.capacity === undefined ? undefined : Number(input.capacity),
          repos: Array.isArray(input.repos)
            ? input.repos.filter((repo): repo is string => typeof repo === "string")
            : undefined,
          drain: typeof input.drain === "boolean" ? input.drain : undefined,
        });
        this.auditAdmin(this.commandActor(principal), "worker.config_updated", {
          nodeId: workerConfigMatch[1],
          version: configuration.version,
        });
        // 白名单/并发/排水变更可能解除排队卡点，主动补派一轮，不必等节点下次 pull。
        this.workerNodes.kick();
        this.json(response, 200, { configuration });
        return;
      }
      if (url.pathname === "/api/v1/worker-nodes/pair" && request.method === "POST") {
        const principal = this.principal(request);
        if (!this.validMutation(request, response)) return;
        const input = (await this.readJson(request)) as {
          name?: string;
          protocolVersion?: number;
          capabilities?: WorkerNodeCapabilities;
        };
        const authorization = request.headers.authorization ?? "";
        const pairToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
        const capabilities = sanitizeCapabilities(input.capabilities);
        if (pairToken.startsWith("wp_")) {
          const paired = this.workerNodes.pairWithToken(
            pairToken,
            Number(input.protocolVersion ?? WORKER_NODE_PROTOCOL_VERSION),
            capabilities,
          );
          this.json(response, 200, paired);
          return;
        }
        if (!this.internalAuthorized(request) && !principal?.roles.includes("admin")) {
          this.json(response, 403, {
            error: { code: "FORBIDDEN", message: "只有 admin、一次性配对码或本地 serviceToken 可以配对节点" },
          });
          return;
        }
        const paired = this.workerNodes.pair(
          String(input.name ?? ""),
          Number(input.protocolVersion ?? WORKER_NODE_PROTOCOL_VERSION),
          capabilities,
        );
        this.json(response, 200, paired);
        return;
      }
      if (url.pathname === "/api/v1/worker-nodes/revoke" && request.method === "POST") {
        const principal = this.principal(request);
        if (!this.internalAuthorized(request) && !principal?.roles.includes("admin")) {
          this.json(response, 403, {
            error: { code: "FORBIDDEN", message: "只有 admin 或本地 serviceToken 可以吊销节点" },
          });
          return;
        }
        if (!this.validMutation(request, response)) return;
        const input = (await this.readJson(request)) as { nodeId?: string };
        if (!input.nodeId) throw new Error("nodeId 必填");
        this.workerNodes.revoke(input.nodeId);
        this.json(response, 200, { ok: true });
        return;
      }
      if (url.pathname === "/api/v1/worker-nodes" && request.method === "GET") {
        if (!this.principal(request)) {
          this.json(response, 401, { error: { code: "UNAUTHENTICATED", message: "请先登录" } });
          return;
        }
        this.json(response, 200, { nodes: this.workerNodes.nodes() });
        return;
      }
      if (url.pathname === "/api/v1/admin/logs" && request.method === "GET") {
        // 统一日志查询：管理端实时日志面板；支持 seq 增量、级别/来源/节点/关键字过滤
        if (!this.principal(request)) {
          this.json(response, 401, { error: { code: "UNAUTHENTICATED", message: "请先登录" } });
          return;
        }
        const levelParam = url.searchParams.get("level");
        const sourceParam = url.searchParams.get("source");
        const entries = this.logSink.query({
          ...(url.searchParams.get("after") ? { after: Number(url.searchParams.get("after")) } : {}),
          ...(url.searchParams.get("tail") ? { tail: Number(url.searchParams.get("tail")) } : {}),
          ...(levelParam && ["debug", "info", "warn", "error"].includes(levelParam)
            ? { minLevel: levelParam as LogLevel }
            : {}),
          ...(sourceParam === "server" || sourceParam === "worker" ? { source: sourceParam } : {}),
          ...(url.searchParams.get("nodeId") ? { nodeId: url.searchParams.get("nodeId")! } : {}),
          ...(url.searchParams.get("q") ? { q: url.searchParams.get("q")! } : {}),
        });
        this.json(response, 200, { entries, serverTime: Date.now(), logFile: this.logSink.filePath ?? null });
        return;
      }
      if (url.pathname === "/api/v1/worker-node/artifacts" && request.method === "POST") {
        const body = await this.readBody(request, 16 * 1024 * 1024);
        const artifact = await this.workerNodes.handleArtifact(request, body);
        this.json(response, 200, { id: artifact.id, sha256: artifact.sha256, size: artifact.size });
        return;
      }
      if (url.pathname === "/api/v1/effects/request" && request.method === "POST") {
        const principal = this.principal(request);
        if (!principal?.roles.some((role) => role === "operator" || role === "admin")) {
          this.json(response, 403, { error: { code: "FORBIDDEN", message: "只有 operator/admin 可以请求 Effect" } });
          return;
        }
        if (!this.validMutation(request, response)) return;
        const input = parseEffectRequest(await this.readJson(request));
        this.json(response, 200, this.effects.request(input, this.commandActor(principal)));
        return;
      }
      if (url.pathname === "/api/v1/effects/approve" && request.method === "POST") {
        const principal = this.principal(request);
        if (!principal?.roles.some((role) => role === "operator" || role === "admin")) {
          this.json(response, 403, { error: { code: "FORBIDDEN", message: "只有 operator/admin 可以批准 Effect" } });
          return;
        }
        if (!this.validMutation(request, response)) return;
        const input = (await this.readJson(request)) as { effectId?: string; inputHash?: string };
        if (!input.effectId || !input.inputHash) throw new Error("effectId/inputHash 必填");
        this.json(response, 200, this.effects.approve(input.effectId, input.inputHash, this.commandActor(principal)));
        return;
      }
      if (url.pathname === "/api/v1/effects/claim" && request.method === "POST") {
        if (!this.executorAuthorized(request)) {
          this.json(response, 403, { error: { code: "FORBIDDEN", message: "Executor 凭据无效" } });
          return;
        }
        const effect = this.effects.claim(String(request.headers["x-spcode-executor-id"] ?? "executor-local"));
        this.json(response, 200, effect ? { effect, request: this.effects.payload(effect.id) } : { effect: null });
        return;
      }
      if (url.pathname === "/api/v1/effects/complete" && request.method === "POST") {
        if (!this.executorAuthorized(request)) {
          this.json(response, 403, { error: { code: "FORBIDDEN", message: "Executor 凭据无效" } });
          return;
        }
        const input = (await this.readJson(request)) as {
          effectId?: string;
          executorId?: string;
          fence?: number;
          result?: EffectResult;
        };
        if (!input.effectId || !input.executorId || !input.result) throw new Error("Effect 回执格式无效");
        this.effects.complete(input.effectId, input.executorId, Number(input.fence), input.result);
        this.json(response, 200, { ok: true });
        return;
      }
      if (url.pathname === "/api/v1/effects/reconcile" && request.method === "POST") {
        const principal = this.principal(request);
        if (!principal?.roles.some((role) => role === "operator" || role === "admin")) {
          this.json(response, 403, { error: { code: "FORBIDDEN", message: "只有 operator/admin 可以对账" } });
          return;
        }
        if (!this.validMutation(request, response)) return;
        const input = (await this.readJson(request)) as { effectId?: string; result?: EffectResult };
        if (!input.effectId || !input.result) throw new Error("Effect 对账格式无效");
        this.json(response, 200, this.effects.reconcile(input.effectId, input.result));
        return;
      }
      if (url.pathname === "/api/v1/effects/retry" && request.method === "POST") {
        const principal = this.principal(request);
        if (!principal?.roles.some((role) => role === "operator" || role === "admin")) {
          this.json(response, 403, { error: { code: "FORBIDDEN", message: "只有 operator/admin 可以重试" } });
          return;
        }
        if (!this.validMutation(request, response)) return;
        const input = (await this.readJson(request)) as { effectId?: string };
        if (!input.effectId) throw new Error("effectId 必填");
        this.json(response, 200, this.effects.retry(input.effectId));
        return;
      }
      if (url.pathname === "/api/v1/effects" && request.method === "GET") {
        if (!this.principal(request)) {
          this.json(response, 401, { error: { code: "UNAUTHENTICATED", message: "请先登录" } });
          return;
        }
        this.json(response, 200, { effects: this.effects.list() });
        return;
      }
      if (url.pathname === "/api/v1/effect-artifacts" && request.method === "POST") {
        if (!this.executorAuthorized(request)) {
          this.json(response, 403, { error: { code: "FORBIDDEN", message: "Executor 凭据无效" } });
          return;
        }
        const body = await this.readBody(request, 16 * 1024 * 1024);
        const effectId = String(request.headers["x-spcode-effect-id"] ?? "");
        const record = this.effects.record(effectId);
        const artifact = this.store.artifacts.put({
          workItemId: record.workItemId,
          kind: "effect-report",
          content: body,
          mimeType: "application/json",
        });
        this.json(response, 200, { id: artifact.id });
        return;
      }
      if (url.pathname === "/api/v1/executor/config" && request.method === "GET") {
        if (!this.executorAuthorized(request)) {
          this.json(response, 403, { error: { code: "FORBIDDEN", message: "Executor 凭据无效" } });
          return;
        }
        this.json(response, 200, this.configCenter.executorConfig());
        return;
      }
      if (url.pathname === "/api/v1/executor/config/ack" && request.method === "POST") {
        if (!this.executorAuthorized(request)) {
          this.json(response, 403, { error: { code: "FORBIDDEN", message: "Executor 凭据无效" } });
          return;
        }
        if (!this.validMutation(request, response)) return;
        const input = (await this.readJson(request)) as { version?: unknown };
        const executorId = String(request.headers["x-spcode-executor-id"] ?? "").trim();
        if (!executorId || executorId.length > 100) throw new Error("Executor ID 无效");
        this.configCenter.recordExecutorSync(executorId, Number(input.version));
        this.json(response, 200, { ok: true });
        return;
      }
      if (url.pathname === "/api/v1/auth/login" && request.method === "POST") {
        if (!this.publicMode) {
          this.json(response, 403, { error: { code: "ACCOUNT_AUTH_DISABLED", message: "账号登录未启用" } });
          return;
        }
        if (!this.validMutation(request, response)) return;
        const input = (await this.readJson(request)) as { username?: unknown; password?: unknown };
        if (
          typeof input.username !== "string" ||
          typeof input.password !== "string" ||
          input.username.length > 128 ||
          input.password.length > 512
        ) {
          this.json(response, 400, { error: { code: "INVALID_INPUT", message: "账号或密码格式无效" } });
          return;
        }
        try {
          const result = await this.accounts.login(input.username, input.password);
          this.setAccountCookie(response, result.token);
          this.json(response, 200, { user: result.user });
        } catch (error) {
          if (!(error instanceof AccountAuthError)) throw error;
          this.json(response, error.status, { error: { code: error.code, message: error.message } });
        }
        return;
      }
      if (url.pathname === "/api/v1/auth/logout" && request.method === "POST") {
        if (!this.publicMode) {
          this.json(response, 403, { error: { code: "ACCOUNT_AUTH_DISABLED", message: "账号登录未启用" } });
          return;
        }
        if (!this.validMutation(request, response)) return;
        this.accounts.logout(parseCookies(request.headers.cookie)[CONTROL_COOKIE]);
        this.setAccountCookie(response, "", 0);
        this.json(response, 200, { ok: true });
        return;
      }
      if (url.pathname === "/api/v1/auth/bootstrap" && request.method === "POST") {
        if (this.publicMode) {
          this.json(response, 403, {
            error: { code: "DEVICE_BOOTSTRAP_DISABLED", message: "公网模式请使用 Spcode 账号登录" },
          });
          return;
        }
        if (!this.validMutation(request, response)) return;
        const authorization = request.headers.authorization ?? "";
        const token = authorization.startsWith("Bearer ") ? this.auth.bootstrap(authorization.slice(7)) : null;
        if (!token) {
          this.json(response, 401, { error: { code: "INVALID_BOOTSTRAP", message: "本地设备引导令牌无效" } });
          return;
        }
        response.setHeader(
          "Set-Cookie",
          `${CONTROL_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 24 * 3600}`,
        );
        this.json(response, 200, { ok: true });
        return;
      }
      if (url.pathname.startsWith("/api/")) {
        const principal = this.principal(request);
        if (!principal) {
          this.json(response, 401, {
            error: {
              code: "UNAUTHENTICATED",
              message: this.publicMode ? "请先使用 Spcode 账号登录" : "请先使用本地启动链接完成设备认证",
            },
          });
          return;
        }
        if (
          principal.mustChangePassword &&
          url.pathname !== "/api/v1/auth/me" &&
          url.pathname !== "/api/v1/auth/change-password"
        ) {
          this.json(response, 403, {
            error: { code: "PASSWORD_CHANGE_REQUIRED", message: "首次登录必须先修改初始密码" },
          });
          return;
        }
        if (!this.authorized(principal, request.method ?? "GET", url)) {
          this.json(response, 403, { error: { code: "FORBIDDEN", message: "当前身份无权执行此动作" } });
          return;
        }
        if (request.method !== "GET" && !this.validMutation(request, response)) return;
        if (this.closing && request.method !== "GET") {
          this.json(response, 503, { error: { code: "STOPPING", message: "控制面正在停止，不再接收新命令" } });
          return;
        }
        if (url.pathname === "/api/v1/auth/me" && request.method === "GET") {
          this.json(response, 200, {
            user: principal.userId
              ? this.accounts.me(principal.userId)
              : {
                  id: principal.subject,
                  username: principal.username ?? principal.subject,
                  displayName: principal.username ?? principal.subject,
                  roles: principal.roles,
                  status: "ACTIVE",
                  mustChangePassword: false,
                  lastLoginAt: null,
                  createdAt: this.startedAt,
                  updatedAt: this.startedAt,
                },
          });
          return;
        }
        if (url.pathname === "/api/v1/auth/change-password" && request.method === "POST" && principal.userId) {
          const input = (await this.readJson(request)) as { currentPassword?: unknown; nextPassword?: unknown };
          if (typeof input.currentPassword !== "string" || typeof input.nextPassword !== "string") {
            this.json(response, 400, { error: { code: "INVALID_INPUT", message: "密码字段不完整" } });
            return;
          }
          try {
            const result = await this.accounts.changePassword(
              principal.userId,
              input.currentPassword,
              input.nextPassword,
            );
            this.setAccountCookie(response, result.token);
            this.json(response, 200, { user: result.user });
          } catch (error) {
            if (!(error instanceof AccountAuthError)) throw error;
            this.json(response, error.status, { error: { code: error.code, message: error.message } });
          }
          return;
        }
        if (url.pathname === "/api/v1/admin/users" && request.method === "GET") {
          this.json(response, 200, { users: this.accounts.listUsers() });
          return;
        }
        if (url.pathname === "/api/v1/admin/users" && request.method === "POST") {
          const input = (await this.readJson(request)) as { username?: unknown; displayName?: unknown; role?: unknown };
          if (typeof input.username !== "string") throw new AccountAuthError(400, "INVALID_INPUT", "用户名必填");
          const created = await this.accounts.createUser(
            {
              username: input.username,
              displayName: typeof input.displayName === "string" ? input.displayName : undefined,
              role: input.role as "viewer" | "operator" | "admin",
            },
            this.commandActor(principal),
          );
          this.json(response, 200, created);
          return;
        }
        const resetPasswordMatch = url.pathname.match(
          /^\/api\/v1\/admin\/users\/(usr_[A-Za-z0-9_-]+)\/reset-password$/,
        );
        if (resetPasswordMatch && request.method === "POST") {
          this.json(
            response,
            200,
            await this.accounts.resetPassword(resetPasswordMatch[1]!, this.commandActor(principal)),
          );
          return;
        }
        const userMatch = url.pathname.match(/^\/api\/v1\/admin\/users\/(usr_[A-Za-z0-9_-]+)$/);
        if (userMatch && request.method === "PATCH") {
          const input = (await this.readJson(request)) as { status?: unknown; role?: unknown };
          let user = this.accounts.me(userMatch[1]!);
          if (input.role !== undefined) {
            user = this.accounts.setUserRole(
              user.id,
              input.role as "viewer" | "operator" | "admin",
              this.commandActor(principal),
            );
          }
          if (input.status !== undefined) {
            if (input.status !== "ACTIVE" && input.status !== "DISABLED") {
              throw new AccountAuthError(400, "INVALID_STATUS", "用户状态无效");
            }
            user = this.accounts.setUserStatus(user.id, input.status, this.commandActor(principal));
          }
          if (input.role === undefined && input.status === undefined) {
            throw new AccountAuthError(400, "EMPTY_PATCH", "没有需要更新的用户字段");
          }
          this.json(response, 200, { user });
          return;
        }
        if (url.pathname === "/api/v1/admin/models" && request.method === "POST") {
          const input = (await this.readJson(request)) as { command?: unknown };
          if (!input || typeof input !== "object" || input.command === undefined) throw new Error("模型命令不能为空");
          const result = await this.models.execute(input.command);
          this.json(response, 200, { result });
          return;
        }
        if (url.pathname === "/api/v1/admin/integrations" && request.method === "POST") {
          const input = (await this.readJson(request)) as {
            nginxRoot?: unknown;
            deploymentRoot?: unknown;
            secrets?: IntegrationSecretPatch;
          };
          const patch: Partial<SuperAgentConfig> = {};
          if (input.nginxRoot !== undefined) {
            if (typeof input.nginxRoot !== "string") throw new Error("Nginx Root 格式无效");
            patch.nginxRoot = input.nginxRoot;
          }
          if (input.deploymentRoot !== undefined) {
            if (typeof input.deploymentRoot !== "string") throw new Error("Deployment Root 格式无效");
            patch.deploymentRoot = input.deploymentRoot;
          }
          if (Object.keys(patch).length) {
            this.configuration.set(patch);
            this.auditAdmin(this.commandActor(principal), "integration.paths_updated", {
              fields: Object.keys(patch),
            });
          }
          this.configCenter.updateSecrets(input.secrets ?? {}, this.commandActor(principal));
          const feishuReloaded = Object.keys(input.secrets ?? {}).some((key) => key.startsWith("SPCODE_FEISHU_"))
            ? await this.reloadFeishu()
            : null;
          this.json(response, 200, { config: this.configCenter.publicConfig(), feishuReloaded });
          return;
        }
        if (url.pathname === "/api/v1/admin/integrations/test" && request.method === "POST") {
          const input = (await this.readJson(request)) as { kind?: unknown; repo?: unknown };
          if (input.kind === "github") {
            const repo =
              typeof input.repo === "string" && input.repo.trim() ? input.repo : this.configuration.get().defaultRepo;
            const connector = new GitHubConnector({ token: () => this.configCenter.getSecret("SPCODE_GITHUB_TOKEN") });
            const issues = await connector.listUpdatedOpenIssues(repo, new Date(0).toISOString(), true);
            this.json(response, 200, { ok: true, kind: "github", itemCount: issues.length });
            return;
          }
          if (input.kind === "feishu") {
            const connected = await this.reloadFeishu();
            if (!connected) throw new Error("飞书未连接，请检查凭据、网络与 SuperAgent 启用状态");
            this.json(response, 200, { ok: true, kind: "feishu", connected });
            return;
          }
          this.json(response, 400, { error: { code: "INVALID_INPUT", message: "不支持的连接测试类型" } });
          return;
        }
        if (url.pathname === "/api/v1/admin/workers/builtin/preflight" && request.method === "POST") {
          this.json(
            response,
            200,
            checkBuiltInWorker(
              this.baseDir,
              this.options.spcodeHome ?? dirname(this.baseDir),
              this.configuration.get(),
            ),
          );
          return;
        }
        if (url.pathname === "/api/v1/service/restart" && request.method === "POST") {
          this.exitCode = 75;
          this.json(response, 202, { status: "RESTARTING", startedAt: this.startedAt });
          setImmediate(() => void this.close());
          return;
        }
        if (url.pathname === "/api/v1/service/stop" && request.method === "POST") {
          this.json(response, 200, { ok: true });
          setImmediate(() => void this.close());
          return;
        }
        if (url.pathname === "/api/v1/superagent/snapshot" && request.method === "GET") {
          this.json(response, 200, this.snapshot());
          return;
        }
        if (url.pathname === "/api/v1/superagent/config" && request.method === "GET") {
          this.json(response, 200, this.configCenter.publicConfig());
          return;
        }
        const workItemEventsMatch = url.pathname.match(
          /^\/api\/v1\/superagent\/workitems\/(wi_[A-Za-z0-9_-]+)\/events$/,
        );
        if (workItemEventsMatch && request.method === "GET") {
          this.json(response, 200, { events: this.workers.workerEvents(workItemEventsMatch[1]!) });
          return;
        }
        const artifactMatch = url.pathname.match(/^\/api\/v1\/artifacts\/(ar_[A-Za-z0-9_-]+)$/);
        if (artifactMatch && request.method === "GET") {
          const artifact = this.store.artifacts.get(artifactMatch[1]!);
          if (!artifact) {
            this.json(response, 404, { error: { code: "NOT_FOUND", message: "Artifact 不存在" } });
            return;
          }
          const content = this.store.artifacts.read(artifact);
          response.writeHead(200, {
            "Content-Type": artifact.mimeType,
            "Content-Length": content.byteLength,
            "Content-Disposition": `attachment; filename="${artifact.id}"`,
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'",
          });
          response.end(content);
          return;
        }
        if (url.pathname === "/api/v1/superagent/commands" && request.method === "POST") {
          const command = parseSuperAgentCommand(await this.readJson(request));
          if (command.type === "config.update") {
            if (!principal.roles.includes("admin")) {
              this.json(response, 403, { error: { code: "FORBIDDEN", message: "只有 admin 可以修改配置" } });
              return;
            }
            const wasEnabled = this.enabled;
            const wasLocalWorkerEnabled = this.localWorkerEnabled;
            this.configuration.set(command.patch);
            this.auditAdmin(this.commandActor(principal), "config.updated", { fields: Object.keys(command.patch) });
            this.sources.projectNotifications();
            if (wasEnabled !== this.enabled) {
              if (this.enabled) await this.startSuperAgent();
              else await this.stopSuperAgent();
            }
            if (this.enabled && wasLocalWorkerEnabled !== this.localWorkerEnabled) {
              if (this.localWorkerEnabled) await this.startSuperAgent();
              else {
                await this.workerManager?.stop();
                this.workerManager = null;
              }
            }
            this.hub.publish(this.store.snapshot().revision);
            this.json(response, 200, this.snapshot());
            return;
          }
          if (command.type === "digest.run") {
            if (!this.enabled) throw new Error("SuperAgent 未启用");
            const chatId = this.digestChatId(command.repo);
            if (!chatId) throw new Error("请先配置 SPCODE_SUPERAGENT_DIGEST_CHAT_ID");
            await this.digest.run({
              repo: command.repo,
              chatId,
              mode: "manual",
              requestId: command.requestId,
              timezone: this.configuration.get().timezone,
            });
          } else if (command.type === "digest.resolve") {
            this.sources.resolveDigestItem({
              ...command,
              actorId: this.commandActor(principal),
              chatId: this.sources.digestConversation(command.digestId),
            });
          } else if (command.type === "outbox.reconcile") {
            this.sources.reconcileOutbox(command.id, command.outcome, command.externalId);
          } else {
            this.engine.execute(command, this.commandActor(principal));
            if (command.type === "workitem.create") await this.workerManager?.tick();
            if (command.type === "workitem.cancel") await this.workerManager?.cancel(command.workItemId);
          }
          this.json(response, 200, this.snapshot());
          return;
        }
        if (url.pathname === "/api/v1/desktop/invoke" && request.method === "POST") {
          const input = await this.readJson(request);
          if (
            !input ||
            typeof input !== "object" ||
            typeof (input as { method?: unknown }).method !== "string" ||
            !Array.isArray((input as { args?: unknown }).args)
          ) {
            throw new Error("桌面调用格式无效");
          }
          const { method, args } = input as { method: string; args: unknown[] };
          if (!DESKTOP_METHODS.has(method)) {
            this.json(response, 403, { error: { code: "METHOD_NOT_ALLOWED", message: "该桌面能力尚未开放 Web 适配" } });
            return;
          }
          this.json(response, 200, { result: await this.hub.invoke(method, args) });
          return;
        }
        this.json(response, 404, { error: { code: "NOT_FOUND", message: "控制面接口不存在" } });
        return;
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        this.json(response, 405, { error: { code: "METHOD_NOT_ALLOWED", message: "静态工作台只支持 GET" } });
        return;
      }
      this.serveStatic(url.pathname, request.method === "HEAD", response);
    } catch (error) {
      if (error instanceof AccountAuthError) {
        this.json(response, error.status, { error: { code: error.code, message: error.message } });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.json(response, 400, { error: { code: "BAD_REQUEST", message } });
    }
  }

  private upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!this.validHost(request.headers.host)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    const url = new URL(request.url ?? "/", `http://${this.host}:${this.port}`);
    if (this.publicMode && this.publicSecurity.requireTls !== false && !this.publicSecurity.allowInsecureForTest) {
      if (request.headers["x-forwarded-proto"] !== "https") {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
    }
    if (url.pathname === "/api/v1/worker-node") {
      this.workerNodes.handleUpgrade(request, socket, head);
      return;
    }
    if (url.pathname === "/api/v1/desktop") {
      this.hub.handleDesktopUpgrade(request, socket, head, this.desktopWss);
      return;
    }
    if (url.pathname === "/api/v1/events" && this.authenticated(request) && this.validOrigin(request.headers.origin)) {
      this.hub.handleBrowserUpgrade(request, socket, head, this.browserWss);
      return;
    }
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
  }

  private internalAuthorized(request: IncomingMessage): boolean {
    const runtime = readRuntimeInfo(this.baseDir);
    const authorization = request.headers.authorization ?? "";
    return (
      !!runtime && authorization.startsWith("Bearer ") && tokensEqual(authorization.slice(7), runtime.serviceToken)
    );
  }

  private executorAuthorized(request: IncomingMessage): boolean {
    if (this.internalAuthorized(request)) return true;
    const token = process.env.SPCODE_EXECUTOR_TOKEN;
    const authorization = request.headers.authorization ?? "";
    return !!token && authorization.startsWith("Bearer ") && tokensEqual(authorization.slice(7), token);
  }

  private authenticated(request: IncomingMessage): boolean {
    return !!this.principal(request);
  }

  private setAccountCookie(response: ServerResponse, token: string, maxAge = 12 * 3600): void {
    response.setHeader(
      "Set-Cookie",
      `${CONTROL_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${this.publicSecurity.publicUrl?.startsWith("https:") ? "; Secure" : ""}`,
    );
  }

  private principal(request: IncomingMessage): PublicPrincipal | null {
    const cookies = parseCookies(request.headers.cookie);
    const token = cookies[CONTROL_COOKIE];
    if (this.publicMode) return this.accounts.authenticate(token);
    return this.auth.authenticate(token) ? { subject: "local-device", roles: ["admin"], issuer: "local" } : null;
  }

  private authorized(principal: PublicPrincipal, method: string, url: URL): boolean {
    if (url.pathname.startsWith("/api/v1/admin/")) return principal.roles.includes("admin");
    if (url.pathname === "/api/v1/auth/change-password") return true;
    if (method === "GET" || method === "HEAD") return true;
    const admin = principal.roles.includes("admin");
    if (["/api/v1/service/stop", "/api/v1/service/restart", "/api/v1/desktop/invoke"].includes(url.pathname))
      return admin;
    if (url.pathname === "/api/v1/superagent/commands" && !admin) {
      // config.update 需要 admin，其余工作项命令 operator 即可；请求体由后续运行时校验。
      return principal.roles.includes("operator");
    }
    return admin || principal.roles.includes("operator");
  }

  private commandActor(principal: PublicPrincipal): string {
    if (principal.issuer === "spcode-account") return `account:${principal.username ?? principal.subject}`;
    return this.publicMode ? `external:${principal.subject}` : "local-device";
  }

  private auditAdmin(actor: string, action: string, detail: Record<string, unknown>): void {
    this.store.db
      .prepare(
        "INSERT INTO audit_log(work_item_id, actor_id, action, subject_hash, detail_json, created_at) VALUES (NULL, ?, ?, NULL, ?, ?)",
      )
      .run(actor, action, JSON.stringify(detail), Date.now());
    this.sources.notifyAdmin(action, detail);
  }

  private validMutation(request: IncomingMessage, response: ServerResponse): boolean {
    if (request.headers["x-spcode-control-client"] !== "1" || !this.validOrigin(request.headers.origin)) {
      this.json(response, 403, { error: { code: "CSRF_REJECTED", message: "请求来源或客户端标记不受信任" } });
      return false;
    }
    return true;
  }

  private validOrigin(origin: string | undefined): boolean {
    if (!origin) return true;
    try {
      const url = new URL(origin);
      if (this.publicMode) {
        const trusted = new Set([
          ...(this.publicSecurity.trustedOrigins ?? []),
          ...(this.publicSecurity.publicUrl ? [new URL(this.publicSecurity.publicUrl).origin] : []),
        ]);
        return trusted.has(url.origin);
      }
      return (url.protocol === "http:" || url.protocol === "https:") && this.validHost(url.host);
    } catch {
      return false;
    }
  }

  private validHost(host: string | undefined): boolean {
    if (!host) return false;
    if (this.publicMode) {
      const publicHost = this.publicSecurity.publicUrl ? new URL(this.publicSecurity.publicUrl).host : null;
      const trusted = new Set([...(this.publicSecurity.trustedHosts ?? []), ...(publicHost ? [publicHost] : [])]);
      return trusted.has(host) || host === `${this.host}:${this.port}` || host === `127.0.0.1:${this.port}`;
    }
    return (
      host === `${this.host}:${this.port}` || host === `127.0.0.1:${this.port}` || host === `localhost:${this.port}`
    );
  }

  private async readBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > maxBytes) throw new Error("请求体超过大小限制");
      chunks.push(buffer);
    }
    return Buffer.concat(chunks);
  }

  private async readJson(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > 25 * 1024 * 1024) throw new Error("请求体超过 25MB 限制");
      chunks.push(buffer);
    }
    if (size === 0) return {};
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }

  private json(response: ServerResponse, status: number, body: unknown): void {
    if (response.headersSent) return;
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(JSON.stringify(body));
  }

  private serveStatic(pathname: string, headOnly: boolean, response: ServerResponse): void {
    const requested = pathname === "/" ? "/index.html" : decodeURIComponent(pathname);
    let file = resolve(this.workbenchDir, `.${requested}`);
    if (!file.startsWith(`${this.workbenchDir}${sep}`) && file !== join(this.workbenchDir, "index.html")) {
      this.json(response, 403, { error: { code: "INVALID_PATH", message: "静态资源路径无效" } });
      return;
    }
    if (!existsSync(file) || !statSync(file).isFile()) {
      if (extname(requested)) {
        this.json(response, 404, { error: { code: "NOT_FOUND", message: "静态资源不存在" } });
        return;
      }
      file = join(this.workbenchDir, "index.html");
    }
    if (!existsSync(file)) {
      this.json(response, 503, {
        error: {
          code: "WORKBENCH_NOT_BUILT",
          message: "工作台尚未构建，请先运行 pnpm --filter @spcode/workbench build",
        },
      });
      return;
    }
    response.writeHead(200, {
      "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
      "Cache-Control": extname(file) === ".html" ? "no-store" : "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
    if (headOnly) response.end();
    else createReadStream(file).pipe(response);
  }
}
