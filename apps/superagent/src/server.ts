/**
 * Super Agent V2 HTTP/WSS 服务：静态 Web 托管 + 版本化 API + 事件广播。
 *
 * 安全边界（移植 phase-2 公网安全层语义）：
 * - 公网模式：内置账号 + Secure Cookie + 可信 Host/Origin + TLS（代理 X-Forwarded-Proto）+ 限流 + 角色。
 * - 本地模式：loopback + 一次性 device bootstrap；loopback 不等于免认证。
 * - 事实先落库，广播在事务后；客户端收提示拉权威快照。
 */

import { createHash } from "node:crypto";
import { createReadStream, existsSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { extname, join, normalize, resolve, sep } from "node:path";
import { filterEnabledModels, isModelEnabled, type ModelInfo } from "@spcode/shared";
import type { LogSink } from "@spcode/shared/logger";
import {
  parseConfirmationDecision,
  parseConversationPatch,
  parseCreateConversation,
  parseSendMessage,
  type SuperAgentEvent,
  sanitizeSuperAgentConfig,
} from "@spcode/shared/superagent";
import { type WebSocket, WebSocketServer } from "ws";
import { AccountAuthError, type AccountAuthService } from "./account-auth.js";
import { type AuthService, CONTROL_COOKIE, parseCookies } from "./auth.js";
import type { ConfigStore } from "./config.js";
import type { ConfigCenter, IntegrationSecretPatch } from "./config-center.js";
import type { ConversationService } from "./conversations.js";
import { FeishuApiError, type FeishuChatMember, type FeishuChatOption } from "./integrations/feishu/api.js";
import { isModelMutation, type PiModelService } from "./model-service.js";
import type { PluginManager } from "./plugin-manager.js";
import {
  assertPublicOptions,
  isPublicDeployment,
  type PublicPrincipal,
  type PublicSecurityOptions,
  publicHost,
  RateLimiter,
} from "./public-security.js";
import { createShareLink } from "./share.js";
import type { SuperAgentStore } from "./store.js";
import type { TraceRecorder } from "./trace.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
};

const MAX_BODY_BYTES = 64 * 1024 * 1024;
const startedAt = Date.now();

export interface ImBridge {
  status(): Record<string, unknown>;
  test(chatId: string): Promise<{ ok: boolean; messageId?: string; error?: string }>;
  listChats?(): Promise<FeishuChatOption[]>;
  listChatMembers?(chatId: string): Promise<FeishuChatMember[]>;
  reload(): void;
}

export interface ServerOptions {
  store: SuperAgentStore;
  service: ConversationService;
  trace: TraceRecorder;
  config: ConfigStore;
  configCenter: ConfigCenter;
  accounts: AccountAuthService;
  deviceAuth: AuthService | null;
  models: PiModelService;
  plugins: PluginManager;
  logSink: LogSink;
  workbenchDir: string;
  dataDir: string;
  host?: string;
  port?: number;
  public?: PublicSecurityOptions;
  version: string;
  im?: ImBridge;
  requestRestart?: () => void;
}

function json(response: ServerResponse, status: number, body: unknown): undefined {
  // models.add/update/remove 等 Pi 命令成功时返回 undefined；HTTP 必须序列化为 null，
  // 不能把“已完成的写操作”误判成 Buffer.byteLength(undefined) 的 400。
  const payload = JSON.stringify(body) ?? "null";
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  response.end(payload);
  return undefined;
}

function imFailure(response: ServerResponse, error: unknown): undefined {
  const scopeMissing = error instanceof FeishuApiError && error.options.code === "SCOPE_MISSING";
  const code = scopeMissing ? "SCOPE_MISSING" : "IM_UNAVAILABLE";
  return json(response, scopeMissing ? 403 : 503, {
    code,
    error: error instanceof Error ? error.message : String(error),
  });
}

function readBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        rejectPromise(new Error("请求体过大"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (!chunks.length) return resolvePromise({});
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        rejectPromise(new Error("请求体不是合法 JSON"));
      }
    });
    request.on("error", rejectPromise);
  });
}

function bearer(request: IncomingMessage): string | undefined {
  const header = request.headers.authorization;
  if (header?.startsWith("Bearer ")) return header.slice(7).trim();
  return undefined;
}

export class SuperAgentServer {
  private readonly options: ServerOptions;
  private readonly publicMode: boolean;
  private readonly rateLimiter: RateLimiter;
  private server: Server | null = null;
  private readonly wss: WebSocketServer;
  private readonly sockets = new Set<Socket>();
  private readonly clients = new Set<WebSocket>();

  constructor(options: ServerOptions) {
    this.options = options;
    this.publicMode = isPublicDeployment(options.public ?? {});
    if (this.publicMode) assertPublicOptions(options.public ?? {});
    this.rateLimiter = new RateLimiter(options.public?.rateLimitPerMinute ?? 240);
    this.wss = new WebSocketServer({ noServer: true });
  }

  broadcast(event: SuperAgentEvent): void {
    const payload = JSON.stringify(event);
    for (const client of this.clients) {
      if (client.readyState === client.OPEN) {
        try {
          client.send(payload);
        } catch {
          this.clients.delete(client);
        }
      }
    }
  }

  async start(): Promise<{ host: string; port: number }> {
    const host = this.options.host ?? (this.publicMode ? "0.0.0.0" : "127.0.0.1");
    const port = this.options.port ?? Number(process.env.SPCODE_CONTROL_PORT ?? 47831);
    const server = createServer((request, response) => {
      void this.handle(request, response).catch((error) => {
        if (!response.headersSent) json(response, 500, { error: String(error?.message ?? error) });
        else response.end();
      });
    });
    this.server = server;
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
    server.on("upgrade", (request, socket, head) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname !== "/api/v1/events") {
        socket.destroy();
        return;
      }
      const principal = this.authenticate(request);
      if (!principal || !this.originAllowed(request)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(request, socket, head, (client) => {
        this.clients.add(client);
        client.on("close", () => this.clients.delete(client));
        client.on("error", () => this.clients.delete(client));
        client.send(JSON.stringify({ type: "control.hello", authMode: this.authMode() }));
      });
    });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.once("error", rejectPromise);
      server.listen(port, host, () => resolvePromise());
    });
    const address = server.address();
    const actualPort = typeof address === "object" && address ? address.port : port;
    return { host, port: actualPort };
  }

  async stop(): Promise<void> {
    for (const client of this.clients) client.terminate();
    this.clients.clear();
    await new Promise<void>((resolvePromise) => this.wss.close(() => resolvePromise()));
    const server = this.server;
    if (!server) return;
    await new Promise<void>((resolvePromise) => {
      server.close(() => resolvePromise());
      for (const socket of this.sockets) socket.destroy();
      this.sockets.clear();
      setTimeout(resolvePromise, 2000).unref();
    });
    this.server = null;
  }

  private authMode(): "account" | "device" {
    return this.publicMode ? "account" : "device";
  }

  private authenticate(request: IncomingMessage): PublicPrincipal | null {
    const cookies = parseCookies(request.headers.cookie);
    const token = bearer(request) ?? cookies[CONTROL_COOKIE];
    if (this.publicMode) {
      return this.options.accounts.authenticate(token);
    }
    if (this.options.deviceAuth?.authenticate(token)) {
      return { subject: "local-device", roles: ["admin"], issuer: "spcode-device" };
    }
    return null;
  }

  private clientIp(request: IncomingMessage): string {
    if (this.options.public?.trustProxy) {
      const forwarded = request.headers["x-forwarded-for"];
      if (typeof forwarded === "string" && forwarded.trim()) return forwarded.split(",")[0]!.trim();
    }
    return request.socket.remoteAddress ?? "unknown";
  }

  private hostAllowed(request: IncomingMessage): boolean {
    if (!this.publicMode) return true;
    const host = (request.headers.host ?? "").toLowerCase();
    const allowed = new Set(
      [publicHost(this.options.public ?? {}), ...(this.options.public?.trustedHosts ?? [])]
        .filter(Boolean)
        .map((value) => value!.toLowerCase()),
    );
    return allowed.has(host);
  }

  private originAllowed(request: IncomingMessage): boolean {
    if (!this.publicMode) return true;
    const origin = request.headers.origin;
    if (!origin) return true; // 非浏览器请求（curl/服务间）无 Origin；Cookie SameSite=Strict 兜底 CSRF
    const allowed = new Set(
      [this.options.public?.publicUrl, ...(this.options.public?.trustedOrigins ?? [])]
        .filter(Boolean)
        .map((value) => value!.replace(/\/+$/, "")),
    );
    return allowed.has(origin.replace(/\/+$/, ""));
  }

  private tlsSatisfied(request: IncomingMessage): boolean {
    const options = this.options.public;
    if (!this.publicMode || !options?.requireTls || options.allowInsecureForTest) return true;
    const proto = options.trustProxy
      ? String(request.headers["x-forwarded-proto"] ?? "")
          .split(",")[0]!
          .trim()
      : "http";
    return proto === "https";
  }

  private setSessionCookie(response: ServerResponse, token: string): void {
    const secure = this.publicMode && !this.options.public?.allowInsecureForTest;
    response.setHeader(
      "Set-Cookie",
      `${CONTROL_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${12 * 3600}${secure ? "; Secure" : ""}`,
    );
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const method = request.method ?? "GET";
    const pathname = url.pathname;

    if (this.publicMode) {
      const rate = this.rateLimiter.check(`${this.clientIp(request)}:${pathname}`);
      if (!rate.allowed) {
        response.setHeader("Retry-After", String(rate.retryAfterSeconds));
        return json(response, 429, { error: "请求过于频繁", code: "RATE_LIMITED" });
      }
      // 健康检查免 Host/TLS 校验（容器 healthcheck 用内部 Host 探测；只暴露最小信息）
      if (pathname === "/api/v1/health" && method === "GET") {
        return json(response, 200, {
          ok: true,
          authMode: this.authMode(),
          version: this.options.version,
          protocolVersion: 1,
          uptimeMs: Date.now() - startedAt,
        });
      }
      if (!this.hostAllowed(request)) return json(response, 421, { error: "不可信 Host", code: "UNTRUSTED_HOST" });
      if (!this.tlsSatisfied(request))
        return json(response, 403, { error: "公网部署必须使用 HTTPS", code: "TLS_REQUIRED" });
      if (method !== "GET" && method !== "HEAD" && !this.originAllowed(request)) {
        return json(response, 403, { error: "不可信 Origin", code: "UNTRUSTED_ORIGIN" });
      }
    }

    // ---- 公开路由 ----
    if (pathname === "/api/v1/health" && method === "GET") {
      return json(response, 200, {
        ok: true,
        authMode: this.authMode(),
        version: this.options.version,
        protocolVersion: 1,
        uptimeMs: Date.now() - startedAt,
      });
    }
    if (pathname === "/api/v1/auth/login" && method === "POST" && this.publicMode) {
      const body = (await readBody(request)) as { username?: unknown; password?: unknown };
      try {
        const result = await this.options.accounts.login(String(body.username ?? ""), String(body.password ?? ""));
        this.setSessionCookie(response, result.token);
        return json(response, 200, { user: result.user, mustChangePassword: result.user.mustChangePassword });
      } catch (error) {
        if (error instanceof AccountAuthError)
          return json(response, error.status, { error: error.message, code: error.code });
        throw error;
      }
    }
    if (pathname === "/api/v1/auth/bootstrap" && method === "POST" && !this.publicMode && this.options.deviceAuth) {
      const body = (await readBody(request)) as { token?: unknown };
      const token = this.options.deviceAuth.bootstrap(String(body.token ?? ""));
      if (!token) return json(response, 401, { error: "引导令牌无效", code: "INVALID_BOOTSTRAP" });
      this.setSessionCookie(response, token);
      return json(response, 200, { ok: true });
    }
    if (pathname === "/api/v1/auth/logout" && method === "POST") {
      const cookies = parseCookies(request.headers.cookie);
      if (this.publicMode) this.options.accounts.logout(bearer(request) ?? cookies[CONTROL_COOKIE]);
      response.setHeader("Set-Cookie", `${CONTROL_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
      return json(response, 200, { ok: true });
    }
    const shareMatch = pathname.match(/^\/api\/v1\/share\/([A-Za-z0-9_-]+)$/);
    if (shareMatch && method === "GET") {
      return this.serveShare(shareMatch[1]!, response);
    }

    // ---- 静态 Web（登录页无需认证；业务事实全在 /api/ 后）----
    if (!pathname.startsWith("/api/")) {
      if (method === "GET" || method === "HEAD") return this.serveStatic(pathname, method === "HEAD", response);
      return json(response, 405, { error: "方法不允许", code: "METHOD_NOT_ALLOWED" });
    }

    // ---- 认证路由 ----
    const principal = this.authenticate(request);
    if (!principal) return json(response, 401, { error: "未认证", code: "UNAUTHENTICATED" });
    if (
      principal.mustChangePassword &&
      pathname !== "/api/v1/auth/me" &&
      pathname !== "/api/v1/auth/change-password" &&
      pathname !== "/api/v1/auth/logout"
    ) {
      return json(response, 403, { error: "请先修改初始密码", code: "PASSWORD_CHANGE_REQUIRED" });
    }
    const actor = principal.userId ?? principal.subject;
    const isAdmin = principal.roles.includes("admin");
    const isOperator = isAdmin || principal.roles.includes("operator");

    if (pathname === "/api/v1/auth/me" && method === "GET") {
      const user = principal.userId ? this.options.accounts.me(principal.userId) : null;
      return json(response, 200, { principal, user });
    }
    if (pathname === "/api/v1/auth/change-password" && method === "POST" && principal.userId) {
      const body = (await readBody(request)) as { currentPassword?: unknown; nextPassword?: unknown };
      try {
        const result = await this.options.accounts.changePassword(
          principal.userId,
          String(body.currentPassword ?? ""),
          String(body.nextPassword ?? ""),
        );
        this.setSessionCookie(response, result.token);
        return json(response, 200, { user: result.user });
      } catch (error) {
        if (error instanceof AccountAuthError)
          return json(response, error.status, { error: error.message, code: error.code });
        throw error;
      }
    }

    // ---- 模型（会话选择器用，operator+）----
    if (pathname === "/api/v1/models" && method === "GET") {
      try {
        const models = await this.options.models.execute<ModelInfo[]>({ type: "models.list" });
        const current = this.options.config.get();
        return json(response, 200, filterEnabledModels(models, current.disabledProviders, current.disabledModels));
      } catch {
        return json(response, 200, []);
      }
    }

    // ---- 会话 ----
    if (pathname === "/api/v1/conversations" && method === "GET") {
      return json(response, 200, {
        conversations: this.options.store.listConversations({
          query: url.searchParams.get("query") ?? undefined,
          limit: Number(url.searchParams.get("limit") ?? 100),
        }),
      });
    }
    if (pathname === "/api/v1/conversations" && method === "POST") {
      if (!isOperator) return json(response, 403, { error: "需要 operator 角色", code: "FORBIDDEN" });
      const input = parseCreateConversation(await readBody(request));
      if (input.modelProvider || input.modelId) {
        if (!input.modelProvider || !input.modelId) throw new Error("模型供应商与模型 ID 必须同时提供");
        await this.options.service.resolveModelSelection(
          { provider: input.modelProvider, modelId: input.modelId },
          true,
        );
      }
      const conversation = this.options.service.createConversation(input, { ownerAccountId: principal.userId ?? null });
      return json(response, 201, { conversation });
    }
    const conversationMatch = pathname.match(/^\/api\/v1\/conversations\/(cv_[A-Za-z0-9]+)$/);
    if (conversationMatch) {
      const id = conversationMatch[1]!;
      const conversation = this.options.store.getConversation(id);
      if (!conversation || conversation.deletedAt !== null)
        return json(response, 404, { error: "会话不存在", code: "NOT_FOUND" });
      if (method === "GET") {
        return json(response, 200, {
          conversation,
          messages: this.options.store.listMessages(id),
          runs: this.options.store.listRuns(id),
          activeRun: this.options.store.activeRuns(id)[0] ?? null,
          pendingConfirmations: this.options.store.pendingConfirmations(id),
          artifacts: this.options.store.listArtifacts(id),
        });
      }
      if (method === "PATCH") {
        if (!isOperator) return json(response, 403, { error: "需要 operator 角色", code: "FORBIDDEN" });
        const patch = parseConversationPatch(await readBody(request));
        return json(response, 200, { conversation: await this.options.service.patchConversation(id, patch) });
      }
      if (method === "DELETE") {
        if (!isOperator) return json(response, 403, { error: "需要 operator 角色", code: "FORBIDDEN" });
        this.options.service.deleteConversation(id);
        return json(response, 200, { ok: true });
      }
    }
    const messagesMatch = pathname.match(/^\/api\/v1\/conversations\/(cv_[A-Za-z0-9]+)\/messages$/);
    if (messagesMatch && method === "POST") {
      if (!isOperator) return json(response, 403, { error: "需要 operator 角色", code: "FORBIDDEN" });
      const input = parseSendMessage(await readBody(request));
      const origin = this.options.public
        ? { channel: "web" as const, accountId: principal.userId, displayName: principal.username }
        : { channel: "web" as const, displayName: "本机用户" };
      const result = this.options.service.sendMessage(messagesMatch[1]!, input, origin);
      return json(response, 201, result);
    }
    const stopMatch = pathname.match(/^\/api\/v1\/conversations\/(cv_[A-Za-z0-9]+)\/stop$/);
    if (stopMatch && method === "POST") {
      if (!isOperator) return json(response, 403, { error: "需要 operator 角色", code: "FORBIDDEN" });
      this.options.service.stopConversation(stopMatch[1]!);
      return json(response, 200, { ok: true });
    }
    const filesMatch = pathname.match(/^\/api\/v1\/conversations\/(cv_[A-Za-z0-9]+)\/files\/(.+)$/);
    if (filesMatch && method === "GET") {
      return this.serveWorkspaceFile(filesMatch[1]!, decodeURIComponent(filesMatch[2]!), response);
    }
    const traceMatch = pathname.match(/^\/api\/v1\/conversations\/(cv_[A-Za-z0-9]+)\/runs\/(run_[A-Za-z0-9]+)\/trace$/);
    if (traceMatch && method === "GET") {
      const run = this.options.store.getRun(traceMatch[2]!);
      if (!run || run.conversationId !== traceMatch[1])
        return json(response, 404, { error: "轮次不存在", code: "NOT_FOUND" });
      const spans = this.options.trace.read(run.id, {
        offset: Number(url.searchParams.get("offset") ?? 0),
        limit: Number(url.searchParams.get("limit") ?? 5000),
      });
      return json(response, 200, { run, spans });
    }

    // ---- 确认 / 产物 / 分享 ----
    const decideMatch = pathname.match(/^\/api\/v1\/confirmations\/(cf_[A-Za-z0-9]+)\/decide$/);
    if (decideMatch && method === "POST") {
      if (!isOperator) return json(response, 403, { error: "需要 operator 角色", code: "FORBIDDEN" });
      const decision = parseConfirmationDecision(await readBody(request));
      const confirmation = this.options.service.decideConfirmation(decideMatch[1]!, decision, actor);
      return json(response, 200, { confirmation });
    }
    const artifactDownloadMatch = pathname.match(/^\/api\/v1\/artifacts\/(ar_[A-Za-z0-9]+)\/download$/);
    if (artifactDownloadMatch && method === "GET") {
      const artifact = this.options.store.getArtifact(artifactDownloadMatch[1]!);
      if (!artifact) return json(response, 404, { error: "产物不存在", code: "NOT_FOUND" });
      const conversation = this.options.store.getConversation(artifact.conversationId);
      if (!conversation) return json(response, 404, { error: "会话不存在", code: "NOT_FOUND" });
      return this.streamWorkspaceFile(conversation.workspacePath, artifact.relPath, artifact.name, response);
    }
    const artifactShareMatch = pathname.match(/^\/api\/v1\/artifacts\/(ar_[A-Za-z0-9]+)\/share$/);
    if (artifactShareMatch && method === "POST") {
      if (!isOperator) return json(response, 403, { error: "需要 operator 角色", code: "FORBIDDEN" });
      const body = (await readBody(request)) as { ttlHours?: unknown };
      const ttlHours = Math.min(
        Math.max(Number(body.ttlHours ?? this.options.config.get().shareTtlHours) || 24, 1),
        720,
      );
      const link = createShareLink(this.options.store, artifactShareMatch[1]!, ttlHours);
      if (!link) return json(response, 404, { error: "产物不存在", code: "NOT_FOUND" });
      const base = this.options.config.get().publicUrl || `http://${request.headers.host ?? "127.0.0.1"}`;
      return json(response, 201, {
        id: link.id,
        token: link.token,
        url: `${base}/api/v1/share/${link.token}`,
        expiresAt: link.expiresAt,
      });
    }
    const revokeMatch = pathname.match(/^\/api\/v1\/share-links\/(sl_[A-Za-z0-9]+)\/revoke$/);
    if (revokeMatch && method === "POST") {
      if (!isOperator) return json(response, 403, { error: "需要 operator 角色", code: "FORBIDDEN" });
      this.options.store.revokeShareLink(revokeMatch[1]!, Date.now());
      return json(response, 200, { ok: true });
    }

    // ---- 管理 ----
    if (pathname.startsWith("/api/v1/admin/")) {
      if (!isAdmin) return json(response, 403, { error: "需要 admin 角色", code: "FORBIDDEN" });
      return this.handleAdmin(pathname, method, url, request, response, actor);
    }

    if (pathname.startsWith("/api/")) return json(response, 404, { error: "未知 API", code: "NOT_FOUND" });
    return json(response, 404, { error: "未知路径", code: "NOT_FOUND" });
  }

  private async handleAdmin(
    pathname: string,
    method: string,
    url: URL,
    request: IncomingMessage,
    response: ServerResponse,
    actor: string,
  ): Promise<void> {
    const { store, accounts, config, configCenter, models, plugins, trace, service, logSink } = this.options;

    if (pathname === "/api/v1/admin/users" && method === "GET") {
      return json(response, 200, { users: accounts.listUsers() });
    }
    if (pathname === "/api/v1/admin/users" && method === "POST") {
      const body = (await readBody(request)) as { username?: unknown; displayName?: unknown; role?: unknown };
      try {
        const result = await accounts.createUser(
          {
            username: String(body.username ?? ""),
            displayName: typeof body.displayName === "string" ? body.displayName : undefined,
            role: String(body.role ?? "operator") as "viewer" | "operator" | "admin",
          },
          actor,
        );
        return json(response, 201, result);
      } catch (error) {
        if (error instanceof AccountAuthError)
          return json(response, error.status, { error: error.message, code: error.code });
        throw error;
      }
    }
    const userMatch = pathname.match(/^\/api\/v1\/admin\/users\/(usr_[A-Za-z0-9_-]+)$/);
    if (userMatch && method === "PATCH") {
      const body = (await readBody(request)) as { status?: unknown; role?: unknown };
      try {
        let user = accounts.me(userMatch[1]!);
        if (body.status === "ACTIVE" || body.status === "DISABLED")
          user = accounts.setUserStatus(user.id, body.status, actor);
        if (body.role === "viewer" || body.role === "operator" || body.role === "admin") {
          user = accounts.setUserRole(user.id, body.role, actor);
        }
        return json(response, 200, { user });
      } catch (error) {
        if (error instanceof AccountAuthError)
          return json(response, error.status, { error: error.message, code: error.code });
        throw error;
      }
    }
    const resetMatch = pathname.match(/^\/api\/v1\/admin\/users\/(usr_[A-Za-z0-9_-]+)\/reset-password$/);
    if (resetMatch && method === "POST") {
      try {
        return json(response, 200, await accounts.resetPassword(resetMatch[1]!, actor));
      } catch (error) {
        if (error instanceof AccountAuthError)
          return json(response, error.status, { error: error.message, code: error.code });
        throw error;
      }
    }
    if (pathname === "/api/v1/admin/config" && method === "GET") {
      return json(response, 200, configCenter.publicConfig());
    }
    if (pathname === "/api/v1/admin/config" && method === "PUT") {
      const previous = config.get();
      const patch = sanitizeSuperAgentConfig({ ...previous, ...((await readBody(request)) as object) });
      const defaultChanged = JSON.stringify(previous.defaultModel) !== JSON.stringify(patch.defaultModel);
      if (defaultChanged && patch.defaultModel) await service.resolveModelSelection(patch.defaultModel, true);
      // 停用当前默认供应商/模型是合法操作：清空默认值，而不是让这次启停保存失败。
      if (patch.defaultModel && !isModelEnabled(patch.defaultModel, patch.disabledProviders, patch.disabledModels)) {
        patch.defaultModel = null;
      }
      const saved = config.set(patch);
      store.appendAudit(actor, "config.updated", { fields: Object.keys(patch) });
      if (
        previous.modelCatalogAutoSync !== saved.modelCatalogAutoSync ||
        JSON.stringify(previous.modelPricing) !== JSON.stringify(saved.modelPricing)
      ) {
        await models.syncPreferences();
      }
      if (JSON.stringify(previous.modelPricing) !== JSON.stringify(saved.modelPricing)) {
        service.noteModelConfigChanged();
      }
      this.options.im?.reload();
      return json(response, 200, { config: saved });
    }
    if (pathname === "/api/v1/admin/secrets" && method === "POST") {
      const body = (await readBody(request)) as Record<string, { value?: string; clear?: boolean }>;
      const patch: IntegrationSecretPatch = {};
      for (const [key, value] of Object.entries(body)) {
        if (value && typeof value === "object") patch[key as keyof IntegrationSecretPatch] = value;
      }
      configCenter.updateSecrets(patch, actor);
      this.options.im?.reload();
      return json(response, 200, { credentials: configCenter.credentials() });
    }
    if (pathname === "/api/v1/admin/models" && method === "POST") {
      const input = await readBody(request);
      try {
        const result = await models.execute(input);
        if (isModelMutation(input)) {
          // ready 时会再次全量下发；单次偏好推送失败不回滚已经完成的原子目录写入。
          await models.syncPreferences().catch(() => {});
          const revision = service.noteModelConfigChanged();
          store.appendAudit(actor, "models.updated", {
            command: (input as { type?: unknown }).type,
            revision,
          });
        }
        return json(response, 200, result);
      } catch (error) {
        return json(response, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (pathname === "/api/v1/admin/plugins" && method === "GET") {
      return json(response, 200, { plugins: plugins.list(), snapshot: plugins.snapshot() });
    }
    if (pathname === "/api/v1/admin/plugins/install" && method === "POST") {
      const body = (await readBody(request)) as { source?: unknown };
      if (typeof body.source !== "string" || !body.source.trim() || body.source.length > 4096) {
        return json(response, 400, { error: "插件来源不能为空且最长 4096 字符" });
      }
      try {
        const record = await plugins.install(body.source);
        store.appendAudit(actor, "plugin.installed", {
          pluginId: record.id,
          version: record.version,
          digest: record.digest,
        });
        return json(response, 201, { plugin: record, snapshot: plugins.snapshot() });
      } catch (error) {
        return json(response, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (pathname === "/api/v1/admin/plugins/order" && method === "POST") {
      const body = (await readBody(request)) as { ids?: unknown };
      if (!Array.isArray(body.ids) || body.ids.some((id) => typeof id !== "string")) {
        return json(response, 400, { error: "ids 必须是插件 ID 数组" });
      }
      try {
        await plugins.setOrder(body.ids);
        store.appendAudit(actor, "plugin.reordered", { ids: body.ids });
        return json(response, 200, { plugins: plugins.list(), snapshot: plugins.snapshot() });
      } catch (error) {
        return json(response, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    const pluginEnableMatch = pathname.match(/^\/api\/v1\/admin\/plugins\/([^/]+)\/enable$/);
    if (pluginEnableMatch && method === "POST") {
      const body = (await readBody(request)) as { enabled?: unknown };
      if (typeof body.enabled !== "boolean") return json(response, 400, { error: "enabled 必须是布尔值" });
      try {
        const id = decodeURIComponent(pluginEnableMatch[1]!);
        const record = await plugins.setEnabled(id, body.enabled);
        store.appendAudit(actor, body.enabled ? "plugin.enabled" : "plugin.disabled", { pluginId: id });
        return json(response, 200, { plugin: record, snapshot: plugins.snapshot() });
      } catch (error) {
        return json(response, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    const pluginRemoveMatch = pathname.match(/^\/api\/v1\/admin\/plugins\/([^/]+)\/remove$/);
    if (pluginRemoveMatch && method === "POST") {
      try {
        const id = decodeURIComponent(pluginRemoveMatch[1]!);
        await plugins.remove(id);
        store.appendAudit(actor, "plugin.removed", { pluginId: id });
        return json(response, 200, { plugins: plugins.list(), snapshot: plugins.snapshot() });
      } catch (error) {
        return json(response, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (pathname === "/api/v1/admin/im/status" && method === "GET") {
      return json(response, 200, this.options.im?.status() ?? { enabled: false, connected: false });
    }
    if (pathname === "/api/v1/admin/im/options" && method === "GET") {
      try {
        if (!this.options.im?.listChats) {
          throw new FeishuApiError("飞书未连接或当前适配器不支持群列表", { code: "IM_UNAVAILABLE" });
        }
        const chats = await this.options.im.listChats();
        const botOpenId = this.options.im.status().botOpenId;
        return json(response, 200, { chats, botOpenId: typeof botOpenId === "string" ? botOpenId : null });
      } catch (error) {
        return imFailure(response, error);
      }
    }
    const imMembersMatch = pathname.match(/^\/api\/v1\/admin\/im\/chats\/(oc_[A-Za-z0-9_-]+)\/members$/);
    if (imMembersMatch && method === "GET") {
      try {
        if (!this.options.im?.listChatMembers) {
          throw new FeishuApiError("飞书未连接或当前适配器不支持群成员列表", { code: "IM_UNAVAILABLE" });
        }
        return json(response, 200, { members: await this.options.im.listChatMembers(imMembersMatch[1]!) });
      } catch (error) {
        return imFailure(response, error);
      }
    }
    if (pathname === "/api/v1/admin/im/test" && method === "POST") {
      const body = (await readBody(request)) as { chatId?: unknown };
      if (!this.options.im) return json(response, 400, { error: "IM 未接线" });
      return json(response, 200, await this.options.im.test(String(body.chatId ?? "")));
    }
    if (pathname === "/api/v1/admin/health" && method === "GET") {
      return json(response, 200, {
        ...service.health(),
        sandbox: await models.execute({ type: "sandbox.status" }).catch(() => ({ state: "unknown" })),
        outboxUnknown: store.listOutboxByStatus("unknown").length,
      });
    }
    if (pathname === "/api/v1/admin/logs" && method === "GET") {
      return json(response, 200, {
        entries: logSink.query({
          after: url.searchParams.has("after") ? Number(url.searchParams.get("after")) : undefined,
          tail: Number(url.searchParams.get("tail") ?? 500),
          q: url.searchParams.get("q") ?? undefined,
        }),
      });
    }
    if (pathname === "/api/v1/admin/traces" && method === "GET") {
      return json(response, 200, {
        traces: store.searchTraces({
          conversationId: url.searchParams.get("conversationId") ?? undefined,
          feishuEventId: url.searchParams.get("eventId") ?? undefined,
          since: url.searchParams.has("since") ? Number(url.searchParams.get("since")) : undefined,
          limit: Number(url.searchParams.get("limit") ?? 50),
        }),
      });
    }
    const adminTraceMatch = pathname.match(/^\/api\/v1\/admin\/traces\/([A-Za-z0-9_-]+)$/);
    if (adminTraceMatch && method === "GET") {
      return json(response, 200, { spans: trace.read(adminTraceMatch[1]!, { limit: 10_000 }) });
    }
    if (pathname === "/api/v1/admin/usage" && method === "GET") {
      return json(response, 200, { usage: store.usageSummary(Number(url.searchParams.get("days") ?? 30)) });
    }
    if (pathname === "/api/v1/admin/usage/summary" && method === "GET") {
      const now = Date.now();
      const to = Number(url.searchParams.get("to") ?? now) || now;
      const from = Number(url.searchParams.get("from") ?? to - 86_400_000) || to - 86_400_000;
      if (!(from < to) || to - from > 31 * 86_400_000) {
        return json(response, 400, { error: "时间区间无效（from < to 且跨度 ≤ 31 天）", code: "BAD_RANGE" });
      }
      return json(response, 200, store.usageRange({ from, to }));
    }
    if (pathname === "/api/v1/admin/metrics" && method === "GET") {
      const now = Date.now();
      const to = Number(url.searchParams.get("to") ?? now) || now;
      const from = Number(url.searchParams.get("from") ?? to - 3_600_000) || to - 3_600_000;
      if (!(from < to) || to - from > 31 * 86_400_000) {
        return json(response, 400, { error: "时间区间无效（from < to 且跨度 ≤ 31 天）", code: "BAD_RANGE" });
      }
      const bucket = Number(url.searchParams.get("bucket") ?? 60_000) || 60_000;
      return json(response, 200, store.metricsSeries({ from, to, bucketMs: bucket }));
    }
    if (pathname === "/api/v1/admin/service/restart" && method === "POST") {
      store.appendAudit(actor, "service.restart_requested", {});
      json(response, 200, { ok: true, restarting: true });
      setTimeout(() => this.options.requestRestart?.(), 300).unref();
      return;
    }
    if (pathname === "/api/v1/admin/artifacts/prune" && method === "POST") {
      const body = (await readBody(request)) as { days?: unknown };
      const days = Math.min(Math.max(Number(body.days ?? 30) || 30, 1), 365);
      const before = Date.now() - days * 86_400_000;
      const removed = store.pruneArtifacts(before);
      for (const artifact of removed) {
        const conversation = store.getConversation(artifact.conversationId);
        if (!conversation) continue;
        const root = resolve(conversation.workspacePath);
        const full = resolve(root, normalize(artifact.relPath));
        if (full.startsWith(root + sep)) {
          try {
            rmSync(full, { force: true });
          } catch {
            // 文件已不存在或不可删：元数据已清理，不阻塞
          }
        }
      }
      return json(response, 200, { removed: removed.length });
    }
    if (pathname === "/api/v1/admin/traces/prune" && method === "POST") {
      const body = (await readBody(request)) as { days?: unknown };
      const days = Math.min(Math.max(Number(body.days ?? config.get().traceRetentionDays) || 30, 1), 365);
      const before = Date.now() - days * 86_400_000;
      const runIds = store.pruneTraceIndex(before);
      for (const runId of runIds) trace.removeTrace(runId);
      return json(response, 200, { removed: runIds.length });
    }
    return json(response, 404, { error: "未知管理 API", code: "NOT_FOUND" });
  }

  // -------------------------------------------------------------------------
  // 文件与静态
  // -------------------------------------------------------------------------

  private serveShare(token: string, response: ServerResponse): undefined {
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const link = this.options.store.getShareLinkByTokenHash(tokenHash);
    if (!link || link.revokedAt !== null || link.expiresAt <= Date.now()) {
      return json(response, 404, { error: "分享不存在或已失效", code: "SHARE_INVALID" });
    }
    const artifact = this.options.store.getArtifact(link.artifactId);
    const conversation = artifact ? this.options.store.getConversation(artifact.conversationId) : null;
    if (!artifact || !conversation) return json(response, 404, { error: "产物不存在", code: "NOT_FOUND" });
    return this.streamWorkspaceFile(conversation.workspacePath, artifact.relPath, artifact.name, response);
  }

  private serveWorkspaceFile(conversationId: string, relPath: string, response: ServerResponse): undefined {
    const conversation = this.options.store.getConversation(conversationId);
    if (!conversation || conversation.deletedAt !== null)
      return json(response, 404, { error: "会话不存在", code: "NOT_FOUND" });
    return this.streamWorkspaceFile(conversation.workspacePath, relPath, relPath.split("/").pop() ?? "file", response);
  }

  private streamWorkspaceFile(
    workspacePath: string,
    relPath: string,
    downloadName: string,
    response: ServerResponse,
  ): undefined {
    const root = resolve(workspacePath);
    const full = resolve(root, normalize(relPath));
    if (!full.startsWith(root + sep) && full !== root) {
      return json(response, 403, { error: "路径越界", code: "PATH_FORBIDDEN" });
    }
    if (!existsSync(full) || !statSync(full).isFile())
      return json(response, 404, { error: "文件不存在", code: "NOT_FOUND" });
    const mime = MIME[extname(full).toLowerCase()] ?? "application/octet-stream";
    response.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": statSync(full).size,
      "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=300",
    });
    createReadStream(full).pipe(response);
  }

  private serveStatic(pathname: string, headOnly: boolean, response: ServerResponse): undefined {
    const root = resolve(this.options.workbenchDir);
    const requested = pathname === "/" ? "/index.html" : decodeURIComponent(pathname);
    // normalize 保留前导 "/"，resolve 遇绝对路径会丢弃 root——必须先剥掉前导斜杠
    const relative = normalize(requested).replace(/^[/\\]+/, "");
    let full = resolve(root, relative);
    if (!full.startsWith(root + sep) && full !== root) full = join(root, "index.html");
    if (!existsSync(full) || !statSync(full).isFile()) {
      // SPA fallback
      full = join(root, "index.html");
      if (!existsSync(full)) return json(response, 404, { error: "Web 工作台未构建", code: "WORKBENCH_MISSING" });
    }
    const mime = MIME[extname(full).toLowerCase()] ?? "application/octet-stream";
    const isHtml = full.endsWith(".html");
    response.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": statSync(full).size,
      "Cache-Control": isHtml ? "no-cache" : "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    });
    if (headOnly) {
      response.end();
      return;
    }
    createReadStream(full).pipe(response);
  }
}
