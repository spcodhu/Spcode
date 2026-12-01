import {
  parseSuperAgentSnapshot,
  type SuperAgentCommand,
  type SuperAgentPublicConfig,
  type SuperAgentSnapshot,
} from "./superagent.js";
import type { WorkerNodeCapabilities, WorkerNodeRuntimeConfig } from "./worker-node.js";

export interface ControlHealth {
  ok: true;
  protocolVersion: number;
  pid: number;
  startedAt: number;
  desktopConnected: boolean;
  authMode?: "device" | "account";
}

export type ControlAccountRole = "viewer" | "operator" | "admin";

export type ControlIntegrationSecret =
  | "SPCODE_GITHUB_TOKEN"
  | "SPCODE_FEISHU_APP_ID"
  | "SPCODE_FEISHU_APP_SECRET"
  | "SPCODE_FEISHU_BOT_OPEN_ID"
  | "SPCODE_CLOUDFLARE_API_TOKEN";

export type ControlIntegrationSecretPatch = Partial<
  Record<ControlIntegrationSecret, { value?: string; clear?: boolean }>
>;

export interface ControlWorkerNode {
  id: string;
  name: string;
  owner: string;
  status: string;
  protocol_version: number;
  capabilities: WorkerNodeCapabilities;
  last_heartbeat_at: number | null;
  revoked_at: number | null;
  created_at: number;
  updated_at: number;
  configuration: WorkerNodeRuntimeConfig & { appliedVersion: number };
}

export interface ControlAccountUser {
  id: string;
  username: string;
  displayName: string;
  roles: ControlAccountRole[];
  status: "ACTIVE" | "DISABLED";
  mustChangePassword: boolean;
  lastLoginAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/** 统一日志条目：source=worker 时带 nodeId（Worker 节点实时回传） */
export interface ControlLogEntry {
  seq: number;
  ts: number;
  level: "debug" | "info" | "warn" | "error";
  component: string;
  message: string;
  source?: "server" | "worker";
  nodeId?: string;
}

export interface ControlLogsQuery {
  after?: number;
  tail?: number;
  level?: "debug" | "info" | "warn" | "error";
  source?: "server" | "worker";
  nodeId?: string;
  q?: string;
}

export class ControlApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ControlApiError";
  }
}

export interface ControlClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

/** 版本化控制面 SDK。所有写请求带自定义头，配合同源 Origin 校验形成 CSRF 边界。 */
export class ControlClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ControlClientOptions = {}) {
    this.baseUrl = options.baseUrl?.replace(/\/$/, "") ?? "";
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    parse: (value: unknown) => T = (value) => value as T,
  ): Promise<T> {
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    headers.set("X-Spcode-Control-Client", "1");
    if (init.body !== undefined && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    // 挂死的请求必须有超时：服务端无响应时若无限等待，轮询/事件刷新会把并发请求
    // 累积到浏览器资源上限（net::ERR_INSUFFICIENT_RESOURCES），整页功能随之瘫痪。
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        headers,
        credentials: "include",
        signal: init.signal ?? AbortSignal.timeout(30_000),
      });
    } catch (cause) {
      if (
        cause instanceof DOMException &&
        (cause.name === "TimeoutError" || (!init.signal && cause.name === "AbortError"))
      ) {
        throw new ControlApiError(0, "REQUEST_TIMEOUT", `控制面请求超时（${method} ${path}）`);
      }
      throw cause;
    }
    const raw = await response.text();
    let body: unknown = null;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        throw new ControlApiError(response.status, "INVALID_RESPONSE", "控制面返回了无法解析的响应");
      }
    }
    if (!response.ok) {
      const record =
        body && typeof body === "object" ? (body as { error?: { code?: unknown; message?: unknown } }) : null;
      throw new ControlApiError(
        response.status,
        typeof record?.error?.code === "string" ? record.error.code : "REQUEST_FAILED",
        typeof record?.error?.message === "string"
          ? record.error.message
          : `控制面请求失败（${method} ${response.status}）`,
      );
    }
    return parse(body);
  }

  async health(): Promise<ControlHealth> {
    return this.request("/api/v1/health");
  }

  async serviceStop(): Promise<void> {
    await this.request("/api/v1/service/stop", { method: "POST", body: JSON.stringify({}) });
  }

  async serviceRestart(): Promise<{ status: "RESTARTING"; startedAt: number }> {
    return this.request("/api/v1/service/restart", { method: "POST", body: JSON.stringify({}) });
  }

  async bootstrap(token: string): Promise<void> {
    await this.request("/api/v1/auth/bootstrap", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({}),
    });
  }

  /** 仅用于本地 loopback 设备引导；公网账号使用 loginAccount。 */
  async login(token: string): Promise<void> {
    await this.bootstrap(token);
  }

  async loginAccount(username: string, password: string): Promise<{ user: ControlAccountUser }> {
    return this.request("/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    });
  }

  async logoutAccount(): Promise<void> {
    await this.request("/api/v1/auth/logout", { method: "POST", body: "{}" });
  }

  async me(): Promise<{ user: ControlAccountUser }> {
    return this.request("/api/v1/auth/me");
  }

  async changeAccountPassword(currentPassword: string, nextPassword: string): Promise<{ user: ControlAccountUser }> {
    return this.request("/api/v1/auth/change-password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, nextPassword }),
    });
  }

  async listAccountUsers(): Promise<{ users: ControlAccountUser[] }> {
    return this.request("/api/v1/admin/users");
  }

  async createAccountUser(input: {
    username: string;
    displayName?: string;
    role: ControlAccountRole;
  }): Promise<{ user: ControlAccountUser; temporaryPassword: string }> {
    return this.request("/api/v1/admin/users", { method: "POST", body: JSON.stringify(input) });
  }

  async updateAccountUser(
    id: string,
    patch: { role?: ControlAccountRole; status?: "ACTIVE" | "DISABLED" },
  ): Promise<{ user: ControlAccountUser }> {
    return this.request(`/api/v1/admin/users/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  async resetAccountPassword(id: string): Promise<{ user: ControlAccountUser; temporaryPassword: string }> {
    return this.request(`/api/v1/admin/users/${encodeURIComponent(id)}/reset-password`, {
      method: "POST",
      body: "{}",
    });
  }

  async superAgentSnapshot(): Promise<SuperAgentSnapshot> {
    return this.request("/api/v1/superagent/snapshot", {}, parseSuperAgentSnapshot);
  }

  async superAgentConfig(): Promise<SuperAgentPublicConfig> {
    return this.request("/api/v1/superagent/config");
  }

  async updateIntegrations(input: {
    nginxRoot?: string;
    deploymentRoot?: string;
    secrets?: ControlIntegrationSecretPatch;
  }): Promise<{ config: SuperAgentPublicConfig; feishuReloaded: boolean | null }> {
    return this.request("/api/v1/admin/integrations", { method: "POST", body: JSON.stringify(input) });
  }

  async testIntegration(
    kind: "github" | "feishu",
    repo?: string,
  ): Promise<{ ok: true; kind: string; itemCount?: number; connected?: boolean }> {
    return this.request("/api/v1/admin/integrations/test", {
      method: "POST",
      body: JSON.stringify({ kind, repo }),
    });
  }

  async superAgentCommand(command: SuperAgentCommand): Promise<SuperAgentSnapshot> {
    return this.request(
      "/api/v1/superagent/commands",
      { method: "POST", body: JSON.stringify(command) },
      parseSuperAgentSnapshot,
    );
  }

  async workItemEvents(
    id: string,
  ): Promise<Array<{ id: number; seq: number; type: string; payload: unknown; createdAt: number }>> {
    return this.request(`/api/v1/superagent/workitems/${encodeURIComponent(id)}/events`, {}, (value) => {
      if (!value || typeof value !== "object" || !Array.isArray((value as { events?: unknown }).events)) {
        throw new Error("Invalid Worker event response");
      }
      return (
        value as { events: Array<{ id: number; seq: number; type: string; payload: unknown; createdAt: number }> }
      ).events;
    });
  }

  artifactUrl(id: string): string {
    return `${this.baseUrl}/api/v1/artifacts/${encodeURIComponent(id)}`;
  }

  async workerNodes(): Promise<ControlWorkerNode[]> {
    const value = await this.request<{ nodes: ControlWorkerNode[] }>("/api/v1/worker-nodes");
    return value.nodes;
  }

  /** 统一日志：after=seq 增量拉取；tail 默认 500，级别/来源/节点/关键字可过滤 */
  async adminLogs(query: ControlLogsQuery = {}): Promise<{ entries: ControlLogEntry[]; logFile: string | null }> {
    const params = new URLSearchParams();
    if (query.after !== undefined) params.set("after", String(query.after));
    if (query.tail !== undefined) params.set("tail", String(query.tail));
    if (query.level) params.set("level", query.level);
    if (query.source) params.set("source", query.source);
    if (query.nodeId) params.set("nodeId", query.nodeId);
    if (query.q) params.set("q", query.q);
    const suffix = params.size ? `?${params.toString()}` : "";
    return this.request(`/api/v1/admin/logs${suffix}`);
  }

  async preflightBuiltInWorker(): Promise<{
    ok: boolean;
    checks: Array<{ key: string; ok: boolean; message: string }>;
  }> {
    return this.request("/api/v1/admin/workers/builtin/preflight", { method: "POST", body: "{}" });
  }

  async effects(): Promise<Array<Record<string, unknown>>> {
    const value = await this.request<{ effects: Array<Record<string, unknown>> }>("/api/v1/effects");
    return value.effects;
  }

  async shareLinks(): Promise<Array<Record<string, unknown>>> {
    const value = await this.request<{ links: Array<Record<string, unknown>> }>("/api/v1/share-links");
    return value.links;
  }

  async createShareLink(artifactId: string, expiresAt: number): Promise<{ id: string; url: string }> {
    return this.request(`/api/v1/artifacts/${encodeURIComponent(artifactId)}/share`, {
      method: "POST",
      body: JSON.stringify({ expiresAt }),
    });
  }

  async dispatchWorkers(): Promise<{ dispatched: number }> {
    return this.request("/api/v1/worker-nodes/dispatch", { method: "POST", body: "{}" });
  }

  async recoverWorkers(): Promise<void> {
    await this.request("/api/v1/worker-nodes/recover", { method: "POST", body: JSON.stringify({}) });
  }

  async createWorkerPairing(input: { name: string; owner?: string; capacity: number; repos: string[] }): Promise<{
    pairToken: string;
    expiresAt: number;
    name: string;
    owner: string;
    capacity: number;
    repos: string[];
  }> {
    return this.request("/api/v1/worker-nodes/pairing", { method: "POST", body: JSON.stringify(input) });
  }

  async updateWorkerNode(
    id: string,
    patch: { name?: string; owner?: string; capacity?: number; repos?: string[]; drain?: boolean },
  ): Promise<{ configuration: WorkerNodeRuntimeConfig & { appliedVersion: number } }> {
    return this.request(`/api/v1/worker-nodes/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  async restartWorkerNode(id: string): Promise<{ status: "REQUESTED"; nodeId: string }> {
    return this.request(`/api/v1/worker-nodes/${encodeURIComponent(id)}/restart`, {
      method: "POST",
      body: "{}",
    });
  }

  async deleteWorkerNode(id: string): Promise<void> {
    await this.request(`/api/v1/worker-nodes/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  async revokeWorkerNode(id: string): Promise<void> {
    await this.request("/api/v1/worker-nodes/revoke", {
      method: "POST",
      body: JSON.stringify({ nodeId: id }),
    });
  }

  /** Super Agent 原生 Pi 模型管理；仅 admin 路由可用，响应不包含 API Key。 */
  async modelCommand<T = unknown>(command: unknown): Promise<T> {
    const envelope = await this.request<{ result: T }>("/api/v1/admin/models", {
      method: "POST",
      body: JSON.stringify({ command }),
    });
    return envelope.result;
  }

  async desktopInvoke<T = unknown>(method: string, args: unknown[] = []): Promise<T> {
    const envelope = await this.request<{ result: T }>("/api/v1/desktop/invoke", {
      method: "POST",
      body: JSON.stringify({ method, args }),
    });
    return envelope.result;
  }
}
