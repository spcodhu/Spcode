/**
 * V2 Web 状态：服务端 SQLite 是事实源；WSS 提示触发合并刷新。
 * 实时活动（流式文本/工具时间线）按轮次累积，轮次终态后以持久化消息为准。
 */

import { Message } from "@arco-design/web-react";
import type { AccountUserWire, ControlHealth, ConversationDetail, ModelInfoWire } from "@spcode/shared/control-client";
import { ControlApiError } from "@spcode/shared/control-client";
import type { Confirmation, ConversationSummary, SuperAgentEvent } from "@spcode/shared/superagent";
import { createElement } from "react";
import { create } from "zustand";
import { client } from "./api";
import { clearCache, invalidateCache, SETTINGS_KEYS } from "./settings-cache";

export interface LiveTool {
  id: string;
  name: string;
  summary: string;
  status: "running" | "done" | "error";
}

export interface LiveRun {
  text: string;
  tools: LiveTool[];
  notices: Array<{ id: string; text: string; level?: string }>;
  startedAt: number;
}

interface StoreState {
  health: ControlHealth | null;
  user: AccountUserWire | null;
  roles: string[];
  mustChangePassword: boolean;
  authReady: boolean;
  conversations: ConversationSummary[];
  activeId: string | null;
  detail: ConversationDetail | null;
  /** 会话详情快照：切回会话先回填再拉新，消灭空白闪烁 */
  detailCache: Record<string, ConversationDetail>;
  live: Record<string, LiveRun>;
  models: ModelInfoWire[];
  modelsRevision: number;
  pluginsRevision: number;
  /** 轮次状态变更计数：Trace 与日志页 trace 列表据此事件驱动刷新，不做定时轮询。 */
  serviceRevision: number;
  traceRunId: string | null;

  init: () => Promise<void>;
  login: (username: string, password: string) => Promise<void>;
  bootstrap: (token: string) => Promise<void>;
  logout: () => Promise<void>;
  changePassword: (current: string, next: string) => Promise<void>;
  refreshList: (query?: string) => Promise<void>;
  select: (id: string | null) => Promise<void>;
  refreshDetail: () => Promise<void>;
  newConversation: () => Promise<void>;
  deleteConversation: (id: string) => Promise<void>;
  patchConversation: (id: string, patch: Record<string, unknown>) => Promise<void>;
  send: (text: string, files: File[]) => Promise<void>;
  stop: () => Promise<void>;
  decide: (confirmationId: string, approved: boolean, answers?: Record<string, string>) => Promise<void>;
  loadModels: () => Promise<void>;
  showToast: (message: string) => void;
  openTrace: (runId: string | null) => void;
  applyEvent: (event: SuperAgentEvent | { type: "control.hello" }) => void;
}

function summarizeArgs(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const record = args as Record<string, unknown>;
  if (typeof record.command === "string") return record.command.slice(0, 120);
  if (typeof record.path === "string") return record.path;
  if (typeof record.query === "string") return record.query;
  if (typeof record.url === "string") return record.url;
  return JSON.stringify(record).slice(0, 120);
}

let refreshQueued = false;
let refreshInFlight = false;
let unsubscribe: (() => void) | null = null;

export const useStore = create<StoreState>((set, get) => ({
  health: null,
  user: null,
  roles: [],
  mustChangePassword: false,
  authReady: false,
  conversations: [],
  activeId: null,
  detail: null,
  detailCache: {},
  live: {},
  models: [],
  modelsRevision: 0,
  pluginsRevision: 0,
  serviceRevision: 0,
  traceRunId: null,

  init: async () => {
    const health = await client.health();
    set({ health });
    if (health.authMode === "device") {
      const fragment = new URLSearchParams(location.hash.replace(/^#/, ""));
      const token = fragment.get("bootstrap");
      if (token) {
        await client.bootstrap(token);
        history.replaceState(null, "", `${location.pathname}#/`);
      }
    }
    try {
      const me = await client.me();
      set({
        user: me.user,
        roles: me.principal.roles,
        mustChangePassword: !!me.user?.mustChangePassword,
        authReady: true,
      });
      if (!me.user?.mustChangePassword) {
        await Promise.all([get().refreshList(), get().loadModels()]);
      }
    } catch (error) {
      if (error instanceof ControlApiError && error.status === 401) {
        set({ authReady: true });
      } else {
        set({ authReady: true });
      }
    }
    if (!unsubscribe) {
      unsubscribe = client.subscribeEvents((event) => get().applyEvent(event));
    }
  },

  login: async (username, password) => {
    const result = await client.login(username, password);
    set({ user: result.user, roles: result.user.roles, mustChangePassword: result.mustChangePassword });
    if (!result.mustChangePassword) {
      await Promise.all([get().refreshList(), get().loadModels()]);
    }
  },

  bootstrap: async (token) => {
    await client.bootstrap(token);
    const me = await client.me();
    set({ user: me.user, roles: me.principal.roles, authReady: true });
    await Promise.all([get().refreshList(), get().loadModels()]);
  },

  logout: async () => {
    await client.logout().catch(() => {});
    clearCache();
    set({ user: null, roles: [], conversations: [], activeId: null, detail: null, detailCache: {}, live: {} });
  },

  changePassword: async (current, next) => {
    const result = await client.changePassword(current, next);
    set({ user: result.user, roles: result.user.roles, mustChangePassword: false });
    await Promise.all([get().refreshList(), get().loadModels()]);
  },

  refreshList: async (query) => {
    const result = await client.listConversations(query);
    set({ conversations: result.conversations });
  },

  select: async (id) => {
    const cached = id ? get().detailCache[id] : undefined;
    set({ activeId: id, detail: cached ?? null, traceRunId: null });
    if (!id) return;
    const detail = await client.getConversation(id);
    if (get().activeId === id) set({ detail, detailCache: { ...get().detailCache, [id]: detail } });
  },

  refreshDetail: async () => {
    const id = get().activeId;
    if (!id) return;
    if (refreshInFlight) {
      refreshQueued = true;
      return;
    }
    refreshInFlight = true;
    try {
      const detail = await client.getConversation(id);
      if (get().activeId === id) {
        set({ detail, detailCache: { ...get().detailCache, [id]: detail } });
        // 终态轮次的实时缓存清理
        const activeIds = new Set(
          detail.runs.filter((r) => ["queued", "running", "waiting_confirmation"].includes(r.status)).map((r) => r.id),
        );
        const live = { ...get().live };
        for (const key of Object.keys(live)) if (!activeIds.has(key)) delete live[key];
        set({ live });
      }
    } finally {
      refreshInFlight = false;
      if (refreshQueued) {
        refreshQueued = false;
        void get().refreshDetail();
      }
    }
  },

  newConversation: async () => {
    const result = await client.createConversation({});
    await get().refreshList();
    await get().select(result.conversation.id);
  },

  deleteConversation: async (id) => {
    await client.deleteConversation(id);
    const detailCache = { ...get().detailCache };
    delete detailCache[id];
    if (get().activeId === id) set({ activeId: null, detail: null, detailCache });
    else set({ detailCache });
    await get().refreshList();
  },

  patchConversation: async (id, patch) => {
    await client.patchConversation(id, patch);
    await get().refreshDetail();
    await get().refreshList();
  },

  send: async (text, files) => {
    const id = get().activeId;
    if (!id) return;
    const attachments = await Promise.all(
      files.map(async (file) => ({
        name: file.name,
        mimeType: file.type || "application/octet-stream",
        data: await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        }),
      })),
    );
    // 待决提问：输入框内容作为答案
    const pendingQuestion = get().detail?.pendingConfirmations.find((c) => c.kind === "question");
    if (pendingQuestion && !files.length) {
      await get().decide(pendingQuestion.id, true, { "0": text });
      return;
    }
    await client.sendMessage(id, { text, ...(attachments.length ? { attachments } : {}) });
    await get().refreshDetail();
  },

  stop: async () => {
    const id = get().activeId;
    if (!id) return;
    await client.stopConversation(id);
    await get().refreshDetail();
  },

  decide: async (confirmationId, approved, answers) => {
    await client.decideConfirmation(confirmationId, { approved, ...(answers ? { answers } : {}) });
    await get().refreshDetail();
  },

  loadModels: async () => {
    try {
      const models = await client.models();
      set({ models: Array.isArray(models) ? models : [] });
    } catch {
      set({ models: [] });
    }
  },

  showToast: (message) => {
    Message.info({
      content: createElement("span", { "data-testid": "toast" }, message),
      duration: 3500,
      position: "bottom",
    });
  },

  openTrace: (runId) => set({ traceRunId: runId }),

  applyEvent: (event) => {
    const state = get();
    switch (event.type) {
      case "conversation.created":
      case "conversation.updated": {
        const rest = state.conversations.filter((c) => c.id !== event.conversation.id);
        set({ conversations: [event.conversation, ...rest].sort((a, b) => b.lastActiveAt - a.lastActiveAt) });
        break;
      }
      case "conversation.deleted": {
        const detailCache = { ...state.detailCache };
        delete detailCache[event.conversationId];
        set({
          conversations: state.conversations.filter((c) => c.id !== event.conversationId),
          detailCache,
        });
        if (state.activeId === event.conversationId) set({ activeId: null, detail: null });
        break;
      }
      case "message.appended":
        if (state.detail?.conversation.id === event.conversationId) {
          if (!state.detail.messages.some((m) => m.id === event.message.id)) {
            set({ detail: { ...state.detail, messages: [...state.detail.messages, event.message] } });
          }
        }
        break;
      case "run.updated": {
        set({ serviceRevision: state.serviceRevision + 1 });
        if (state.detail?.conversation.id === event.conversationId) {
          const runs = state.detail.runs.some((r) => r.id === event.run.id)
            ? state.detail.runs.map((r) => (r.id === event.run.id ? event.run : r))
            : [event.run, ...state.detail.runs];
          const activeRun = ["queued", "running", "waiting_confirmation"].includes(event.run.status) ? event.run : null;
          set({ detail: { ...state.detail, runs, activeRun } });
          if (!activeRun) void get().refreshDetail();
        }
        break;
      }
      case "run.activity": {
        const live = { ...state.live };
        const run = live[event.runId] ?? { text: "", tools: [], notices: [], startedAt: Date.now() };
        const piEvent = event.event as Record<string, unknown>;
        const type = String(piEvent.type ?? "");
        if (type === "message_update") {
          const ame = piEvent.assistantMessageEvent as { type?: string; delta?: string } | undefined;
          if (ame?.type === "text_delta" && ame.delta) run.text += ame.delta;
        } else if (type === "plugin.notify") {
          run.notices = [
            ...run.notices,
            {
              id: `notify-${run.notices.length}`,
              text: String(piEvent.message ?? ""),
              level: String(piEvent.level ?? "info"),
            },
          ];
        } else if (type === "plugin.status" && piEvent.text) {
          run.notices = [
            ...run.notices,
            { id: `status-${run.notices.length}`, text: String(piEvent.text), level: "info" },
          ];
        } else if (type === "plugin.widget" && Array.isArray(piEvent.lines)) {
          run.notices = [
            ...run.notices,
            { id: `widget-${run.notices.length}`, text: piEvent.lines.join("\n"), level: "info" },
          ];
        } else if (type === "tool_execution_start") {
          run.tools = [
            ...run.tools,
            {
              id: String(piEvent.toolCallId ?? run.tools.length),
              name: String(piEvent.toolName ?? "tool"),
              summary: summarizeArgs(piEvent.args),
              status: "running",
            },
          ];
        } else if (type === "tool_execution_end") {
          run.tools = run.tools.map((tool) =>
            tool.id === String(piEvent.toolCallId ?? "")
              ? { ...tool, status: piEvent.isError ? "error" : "done" }
              : tool,
          );
        }
        live[event.runId] = run;
        set({ live });
        break;
      }
      case "confirmation.created":
        if (state.detail?.conversation.id === event.conversationId) {
          set({
            detail: {
              ...state.detail,
              pendingConfirmations: [...state.detail.pendingConfirmations, event.confirmation],
            },
          });
        }
        break;
      case "confirmation.resolved":
        if (state.detail?.conversation.id === event.conversationId) {
          set({
            detail: {
              ...state.detail,
              pendingConfirmations: state.detail.pendingConfirmations.filter((c) => c.id !== event.confirmationId),
            },
          });
        }
        break;
      case "artifact.registered":
        if (state.detail?.conversation.id === event.conversationId) {
          set({ detail: { ...state.detail, artifacts: [...event.artifacts, ...state.detail.artifacts] } });
        }
        break;
      case "models.changed":
        set({ modelsRevision: event.revision });
        invalidateCache(SETTINGS_KEYS.models);
        void get().loadModels();
        break;
      case "plugins.changed":
        set({ pluginsRevision: event.revision });
        invalidateCache(SETTINGS_KEYS.plugins);
        break;
      default:
        break;
    }
  },
}));

export type { Confirmation };
