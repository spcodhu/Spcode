/**
 * Super Agent V2 Client SDK：浏览器/未来客户端共用的类型化 API 与事件订阅。
 * 事实以服务端 SQLite 为准；WSS 只是提示，收到后拉权威快照。
 */

import type {
  Artifact,
  Confirmation,
  ConfirmationDecisionInput,
  Conversation,
  ConversationPatchInput,
  ConversationSummary,
  CreateConversationInput,
  Message,
  Run,
  SendMessageInput,
  SuperAgentConfig,
  SuperAgentEvent,
  TraceSpan,
} from "./superagent.js";
import type { SuperAgentPluginRecord, SuperAgentPluginSnapshot } from "./superagent-plugin.js";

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

export interface ControlHealth {
  ok: boolean;
  authMode: "account" | "device";
  version: string;
  protocolVersion: number;
  uptimeMs: number;
}

export interface ConversationDetail {
  conversation: Conversation;
  messages: Message[];
  runs: Run[];
  activeRun: Run | null;
  pendingConfirmations: Confirmation[];
  artifacts: Artifact[];
}

export interface AccountUserWire {
  id: string;
  username: string;
  displayName: string;
  roles: Array<"viewer" | "operator" | "admin">;
  status: "ACTIVE" | "DISABLED";
  mustChangePassword: boolean;
  lastLoginAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ModelInfoWire {
  provider: string;
  modelId: string;
  displayName: string;
  contextWindow: number;
  maxTokens: number;
  available: boolean;
}

export interface ImChatOption {
  chatId: string;
  name: string;
  description?: string;
}

export interface ImChatMember {
  openId: string;
  name: string;
}

export class ControlClient {
  constructor(private readonly baseUrl = "") {}

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      credentials: "same-origin",
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    if (!response.ok) {
      const record = (parsed ?? {}) as { error?: string; code?: string };
      throw new ControlApiError(response.status, record.code ?? "UNKNOWN", record.error ?? `HTTP ${response.status}`);
    }
    return parsed as T;
  }

  health(): Promise<ControlHealth> {
    return this.request("GET", "/api/v1/health");
  }

  login(username: string, password: string): Promise<{ user: AccountUserWire; mustChangePassword: boolean }> {
    return this.request("POST", "/api/v1/auth/login", { username, password });
  }

  bootstrap(token: string): Promise<{ ok: boolean }> {
    return this.request("POST", "/api/v1/auth/bootstrap", { token });
  }

  logout(): Promise<{ ok: boolean }> {
    return this.request("POST", "/api/v1/auth/logout");
  }

  me(): Promise<{ principal: { userId?: string; username?: string; roles: string[] }; user: AccountUserWire | null }> {
    return this.request("GET", "/api/v1/auth/me");
  }

  changePassword(currentPassword: string, nextPassword: string): Promise<{ user: AccountUserWire }> {
    return this.request("POST", "/api/v1/auth/change-password", { currentPassword, nextPassword });
  }

  listConversations(query?: string): Promise<{ conversations: ConversationSummary[] }> {
    return this.request("GET", `/api/v1/conversations${query ? `?query=${encodeURIComponent(query)}` : ""}`);
  }

  createConversation(input: CreateConversationInput): Promise<{ conversation: Conversation }> {
    return this.request("POST", "/api/v1/conversations", input);
  }

  getConversation(id: string): Promise<ConversationDetail> {
    return this.request("GET", `/api/v1/conversations/${id}`);
  }

  patchConversation(id: string, patch: ConversationPatchInput): Promise<{ conversation: Conversation }> {
    return this.request("PATCH", `/api/v1/conversations/${id}`, patch);
  }

  deleteConversation(id: string): Promise<{ ok: boolean }> {
    return this.request("DELETE", `/api/v1/conversations/${id}`);
  }

  sendMessage(id: string, input: SendMessageInput): Promise<{ message: Message; run: Run }> {
    return this.request("POST", `/api/v1/conversations/${id}/messages`, input);
  }

  stopConversation(id: string): Promise<{ ok: boolean }> {
    return this.request("POST", `/api/v1/conversations/${id}/stop`);
  }

  decideConfirmation(id: string, decision: ConfirmationDecisionInput): Promise<{ confirmation: Confirmation }> {
    return this.request("POST", `/api/v1/confirmations/${id}/decide`, decision);
  }

  artifactDownloadUrl(id: string): string {
    return `${this.baseUrl}/api/v1/artifacts/${id}/download`;
  }

  shareArtifact(id: string, ttlHours?: number): Promise<{ id: string; token: string; url: string; expiresAt: number }> {
    return this.request("POST", `/api/v1/artifacts/${id}/share`, ttlHours === undefined ? {} : { ttlHours });
  }

  revokeShareLink(id: string): Promise<{ ok: boolean }> {
    return this.request("POST", `/api/v1/share-links/${id}/revoke`);
  }

  runTrace(conversationId: string, runId: string): Promise<{ run: Run; spans: TraceSpan[] }> {
    return this.request("GET", `/api/v1/conversations/${conversationId}/runs/${runId}/trace`);
  }

  models(): Promise<ModelInfoWire[]> {
    return this.request("GET", "/api/v1/models");
  }

  // ---- admin ----

  adminUsers(): Promise<{ users: AccountUserWire[] }> {
    return this.request("GET", "/api/v1/admin/users");
  }

  adminCreateUser(input: {
    username: string;
    displayName?: string;
    role: string;
  }): Promise<{ user: AccountUserWire; temporaryPassword: string }> {
    return this.request("POST", "/api/v1/admin/users", input);
  }

  adminUpdateUser(id: string, patch: { status?: string; role?: string }): Promise<{ user: AccountUserWire }> {
    return this.request("PATCH", `/api/v1/admin/users/${id}`, patch);
  }

  adminResetPassword(id: string): Promise<{ user: AccountUserWire; temporaryPassword: string }> {
    return this.request("POST", `/api/v1/admin/users/${id}/reset-password`);
  }

  adminConfig(): Promise<
    SuperAgentConfig & { configFile: string; credentials: Record<string, boolean>; providerConfig: { version: number } }
  > {
    return this.request("GET", "/api/v1/admin/config");
  }

  adminPutConfig(patch: Partial<SuperAgentConfig>): Promise<{ config: SuperAgentConfig }> {
    return this.request("PUT", "/api/v1/admin/config", patch);
  }

  adminSecrets(
    patch: Record<string, { value?: string; clear?: boolean }>,
  ): Promise<{ credentials: Record<string, boolean> }> {
    return this.request("POST", "/api/v1/admin/secrets", patch);
  }

  adminImStatus(): Promise<{
    enabled: boolean;
    connected: boolean;
    botOpenId: string | null;
    allowedChats: string[];
    authorizedOperators: string[];
    recentUnauthorized: Array<{
      eventId: string;
      chatId: string;
      operatorOpenId: string;
      chatType: "p2p" | "group";
      snippet: string;
      receivedAt: number;
    }>;
  }> {
    return this.request("GET", "/api/v1/admin/im/status");
  }

  adminImOptions(): Promise<{ chats: ImChatOption[]; botOpenId: string | null }> {
    return this.request("GET", "/api/v1/admin/im/options");
  }

  adminImChatMembers(chatId: string): Promise<{ members: ImChatMember[] }> {
    return this.request("GET", `/api/v1/admin/im/chats/${encodeURIComponent(chatId)}/members`);
  }

  adminImTest(chatId: string): Promise<{ ok: boolean; messageId?: string; error?: string }> {
    return this.request("POST", "/api/v1/admin/im/test", { chatId });
  }

  adminModels<T = unknown>(input: unknown): Promise<T> {
    return this.request("POST", "/api/v1/admin/models", input);
  }

  adminPlugins(): Promise<{ plugins: SuperAgentPluginRecord[]; snapshot: SuperAgentPluginSnapshot }> {
    return this.request("GET", "/api/v1/admin/plugins");
  }

  adminInstallPlugin(source: string): Promise<{ plugin: SuperAgentPluginRecord; snapshot: SuperAgentPluginSnapshot }> {
    return this.request("POST", "/api/v1/admin/plugins/install", { source });
  }

  adminSetPluginEnabled(
    id: string,
    enabled: boolean,
  ): Promise<{ plugin: SuperAgentPluginRecord; snapshot: SuperAgentPluginSnapshot }> {
    return this.request("POST", `/api/v1/admin/plugins/${encodeURIComponent(id)}/enable`, { enabled });
  }

  adminRemovePlugin(id: string): Promise<{ plugins: SuperAgentPluginRecord[]; snapshot: SuperAgentPluginSnapshot }> {
    return this.request("POST", `/api/v1/admin/plugins/${encodeURIComponent(id)}/remove`);
  }

  adminSetPluginOrder(
    ids: string[],
  ): Promise<{ plugins: SuperAgentPluginRecord[]; snapshot: SuperAgentPluginSnapshot }> {
    return this.request("POST", "/api/v1/admin/plugins/order", { ids });
  }

  adminHealth(): Promise<Record<string, unknown>> {
    return this.request("GET", "/api/v1/admin/health");
  }

  adminLogs(
    params: { after?: number; tail?: number; q?: string } = {},
  ): Promise<{ entries: Array<{ seq: number; ts: number; level: string; component: string; message: string }> }> {
    const query = new URLSearchParams();
    if (params.after !== undefined) query.set("after", String(params.after));
    if (params.tail !== undefined) query.set("tail", String(params.tail));
    if (params.q) query.set("q", params.q);
    return this.request("GET", `/api/v1/admin/logs?${query}`);
  }

  adminTraces(params: { conversationId?: string; eventId?: string; limit?: number } = {}): Promise<{
    traces: Array<{
      runId: string;
      conversationId: string;
      feishuEventId: string | null;
      status: string;
      startedAt: number;
      endedAt: number | null;
      spanCount: number;
    }>;
  }> {
    const query = new URLSearchParams();
    if (params.conversationId) query.set("conversationId", params.conversationId);
    if (params.eventId) query.set("eventId", params.eventId);
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    return this.request("GET", `/api/v1/admin/traces?${query}`);
  }

  adminTraceById(traceId: string): Promise<{ spans: TraceSpan[] }> {
    return this.request("GET", `/api/v1/admin/traces/${traceId}`);
  }

  adminUsage(
    days = 30,
  ): Promise<{ usage: Array<{ day: string; inputTokens: number; outputTokens: number; costUsd: number }> }> {
    return this.request("GET", `/api/v1/admin/usage?days=${days}`);
  }

  /** 区间用量汇总（数字卡 / 按模型用量表）。 */
  adminUsageSummary(params: { from: number; to: number }): Promise<{
    totals: { inputTokens: number; outputTokens: number; costUsd: number };
    byModel: Array<{ provider: string; modelId: string; inputTokens: number; outputTokens: number; costUsd: number }>;
  }> {
    return this.request("GET", `/api/v1/admin/usage/summary?from=${params.from}&to=${params.to}`);
  }

  /** 服务大盘时间序列：gauges 桶均值、吞吐/token 桶求和，token 按模型拆序列。 */
  adminMetrics(params: { from: number; to: number; bucket: number }): Promise<{
    from: number;
    to: number;
    bucketMs: number;
    buckets: number[];
    activeRuns: number[];
    queuedRuns: number[];
    completed: number[];
    failed: number[];
    tokenSeries: Array<{
      provider: string;
      modelId: string;
      input: number[];
      output: number[];
      costUsd: number[];
    }>;
    totals: { inputTokens: number; outputTokens: number; costUsd: number };
  }> {
    return this.request("GET", `/api/v1/admin/metrics?from=${params.from}&to=${params.to}&bucket=${params.bucket}`);
  }

  adminRestart(): Promise<{ ok: boolean }> {
    return this.request("POST", "/api/v1/admin/service/restart");
  }

  adminPruneArtifacts(days: number): Promise<{ removed: number }> {
    return this.request("POST", "/api/v1/admin/artifacts/prune", { days });
  }

  adminPruneTraces(days: number): Promise<{ removed: number }> {
    return this.request("POST", "/api/v1/admin/traces/prune", { days });
  }

  /** WSS 事件订阅（自动重连）；返回取消函数。 */
  subscribeEvents(onEvent: (event: SuperAgentEvent | { type: "control.hello" }) => void): () => void {
    let closed = false;
    let socket: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      if (closed) return;
      const protocol = location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(`${protocol}//${location.host}${this.baseUrl}/api/v1/events`);
      socket.onmessage = (message) => {
        try {
          onEvent(JSON.parse(String(message.data)));
        } catch {
          // 坏消息忽略
        }
      };
      socket.onclose = () => {
        if (!closed) retry = setTimeout(connect, 2000);
      };
      socket.onerror = () => socket?.close();
    };
    connect();
    return () => {
      closed = true;
      if (retry) clearTimeout(retry);
      socket?.close();
    };
  }
}
