/**
 * 全局状态（zustand）：UI 与协议层分离——client.ts 只管帧收发，
 * controller.ts 把 RemoteEvent 翻译成这里的状态变更。
 *
 * 输出流模型（M2 断线补拉）：
 * - 每会话的原始 chunk 按 seq 存进 outputRaw（实时事件与 backfill 共用一份）；
 * - 渲染列表 outputs 由 raw 推导：seq 跳号处插「断线期间未同步」缺口标记，
 *   backfill 补齐后标记自动消除；桌面只保留最近 500 个 chunk，
 *   补不齐的缺口标记保留（M1 语义）；
 * - 桌面侧 seq 每会话从 0 单调递增，故 raw 最小 seq > 0 即意味着更早的输出已截断。
 */

import type {
  ModelInfo,
  ModelRef,
  PermissionMode,
  PermissionRequest,
  QuestionRequest,
  RemoteHistoryChunk,
  RemoteHistoryPage,
  RemoteOutputChunk,
  RemoteSessionSnapshot,
  RemoteToolCall,
  ScheduleTask,
  SessionMeta,
  TodoItem,
} from "@spcode/shared";
import type { ThemeBase } from "@spcode/shared/theme";
import { create } from "zustand";
import type { ConnectionDetail, ConnectionState } from "../lib/client";
import type { PairingRecord } from "../lib/db";
import { readMobileTheme, setMobileTheme } from "../lib/theme";

export type Route = { name: "pair" } | { name: "sessions" } | { name: "session"; id: string } | { name: "schedules" };

export type SessionStatus = "running" | "idle" | "waiting_permission";

export interface OutputChunk {
  /** 列表渲染 key（自增，分配后不变） */
  id: number;
  chunk: string;
  kind: RemoteHistoryChunk["kind"];
  tool?: RemoteToolCall;
  /** seq 缺口标记（断线期间 / 桌面缓冲截断导致未同步的输出） */
  gap?: boolean;
}

export interface SessionView extends SessionMeta {
  status: SessionStatus;
  supportedThinkingLevels?: string[];
  runStartedAt?: number;
  /** 会话权限模式（注册表权威）；旧桌面不带此字段时 UI 按 ask 展示 */
  permissionMode?: PermissionMode;
  /** 计划模式状态；旧桌面不带此字段时 UI 按关展示 */
  planMode?: boolean;
  /** WritePlan 落盘的计划文件路径；null/缺省 = 尚未生成计划 */
  planFile?: string | null;
}

export type OutputSyncState = { status: "loading" } | { status: "loaded" } | { status: "error"; error: unknown };

/** 输入草稿使用单调版本而非只比较文本：等待期间改成相同文本也算继续编辑。 */
export interface InputDraft {
  text: string;
  updatedAt: number;
  version: number;
}

export interface QuestionDraft {
  answers: Record<string, string[]>;
  freeText: Record<string, string>;
  updatedAt: number;
}

/** 单会话输出缓存上限（超出丢弃最旧，防长时间挂机撑爆内存） */
const MAX_CHUNKS = 2000;

interface AppState {
  route: Route;
  connState: ConnectionState;
  connDetail?: ConnectionDetail;
  /** Authenticated locale must arrive before rendering newly connected session content. */
  localeReady: boolean;
  /** 首屏装载门禁：冷启动/新配对后，连接就绪 + 语言同步 + 首个会话列表到达（或进入需用户处理的终态）才一次性放行内容。 */
  bootSettled: boolean;
  /** 是否已收到首个权威会话列表/快照（空列表也算）；用于首屏一次性放行，避免先闪空列表再填充。 */
  sessionsLoaded: boolean;
  themeBase: ThemeBase;
  setThemeBase(base: ThemeBase): void;
  setLocaleReady(ready: boolean): void;
  setBootSettled(settled: boolean): void;
  setSessionsLoaded(loaded: boolean): void;
  pairing: PairingRecord | null;
  sessions: Record<string, SessionView>;
  models: ModelInfo[];
  defaultModel: ModelRef | null;
  outputs: Record<string, OutputChunk[]>;
  outputSync: Record<string, OutputSyncState>;
  /** undefined = 尚未加载历史；null = 已加载且没有更早页 */
  historyCursors: Record<string, number | null>;
  olderHistoryLoading: Record<string, boolean>;
  inputDrafts: Record<string, InputDraft>;
  questionDrafts: Record<string, QuestionDraft>;
  todos: Record<string, TodoItem[]>;
  permissions: PermissionRequest[];
  questions: QuestionRequest[];
  schedules: ScheduleTask[];
  /** Web Push：remote.hello 下发的 VAPID 公钥（null = 桌面未推送/不支持） */
  vapidKey: string | null;

  setRoute(route: Route): void;
  setConn(state: ConnectionState, detail?: ConnectionDetail): void;
  setPairing(record: PairingRecord | null): void;
  setSessions(
    metas: Array<SessionMeta & { permissionMode?: PermissionMode; planMode?: boolean; planFile?: string | null }>,
  ): void;
  setModels(models: ModelInfo[], defaultModel: ModelRef | null): void;
  applySessionSnapshot(
    metas: RemoteSessionSnapshot[],
    pendingPermissions: PermissionRequest[],
    pendingQuestions: QuestionRequest[],
  ): void;
  patchSession(id: string, patch: Partial<SessionView>): void;
  removeSession(id: string): void;
  appendOutput(
    sessionId: string,
    chunk: string,
    kind: RemoteOutputChunk["kind"],
    seq: number,
    tool?: RemoteToolCall,
  ): void;
  mergeBackfill(sessionId: string, chunks: RemoteOutputChunk[]): void;
  replaceHistory(sessionId: string, page: RemoteHistoryPage): void;
  prependHistory(sessionId: string, chunks: RemoteHistoryChunk[], olderBefore: number | null): void;
  setOlderHistoryLoading(sessionId: string, loading: boolean): void;
  setOutputSync(sessionId: string, state: OutputSyncState): void;
  setInputDraft(sessionId: string, text: string): number;
  restoreInputDraft(sessionId: string, text: string, expectedVersion: number): boolean;
  setQuestionDraft(requestId: string, draft: Omit<QuestionDraft, "updatedAt">): void;
  setTodos(sessionId: string, todos: TodoItem[]): void;
  pushPermission(req: PermissionRequest): void;
  dropPermission(requestId: string): void;
  pushQuestion(req: QuestionRequest): void;
  dropQuestion(requestId: string): void;
  setSchedules(tasks: ScheduleTask[]): void;
  setVapidKey(key: string | null): void;
  reset(): void;
}

const initialData = {
  route: { name: "sessions" } as Route,
  connState: "connecting" as ConnectionState,
  connDetail: undefined as ConnectionDetail | undefined,
  localeReady: false,
  bootSettled: false,
  sessionsLoaded: false,
  themeBase: readMobileTheme(),
  pairing: null as PairingRecord | null,
  sessions: {} as Record<string, SessionView>,
  models: [] as ModelInfo[],
  defaultModel: null as ModelRef | null,
  outputs: {} as Record<string, OutputChunk[]>,
  outputSync: {} as Record<string, OutputSyncState>,
  historyCursors: {} as Record<string, number | null>,
  olderHistoryLoading: {} as Record<string, boolean>,
  inputDrafts: {} as Record<string, InputDraft>,
  questionDrafts: {} as Record<string, QuestionDraft>,
  todos: {} as Record<string, TodoItem[]>,
  permissions: [] as PermissionRequest[],
  questions: [] as QuestionRequest[],
  schedules: [] as ScheduleTask[],
  vapidKey: null as string | null,
};

/** session.output 的 per-session 状态（模块级，不进 zustand 避免无谓重渲染） */
interface OutputTrack {
  /** 权威历史基线：不占实时 seq，向前翻页时 prepend */
  history: RemoteHistoryChunk[];
  /** 历史已覆盖的实时 seq 上限；小于等于它的实时帧一律视为重复 */
  historyThroughSeq: number;
  /** seq → 原始 chunk（实时与 backfill 共用，backfill 据此精确补缺口） */
  raw: Map<number, Omit<RemoteOutputChunk, "seq">>;
  /** 已收到的最大 seq（session.output.since 的 afterSeq 依据） */
  maxSeq: number;
}

const outputTracks: Record<string, OutputTrack> = {};

/** OutputChunk 渲染 key 计数器 */
let chunkIdCounter = 0;
let inputDraftVersion = 0;

function trackOf(sessionId: string): OutputTrack {
  let t = outputTracks[sessionId];
  if (!t) {
    t = { history: [], historyThroughSeq: -1, raw: new Map(), maxSeq: -1 };
    outputTracks[sessionId] = t;
  }
  return t;
}

/** raw 超限：丢弃最旧 seq（Map 重排为升序后从头删） */
function trimRaw(t: OutputTrack): void {
  if (t.raw.size <= MAX_CHUNKS) return;
  const sorted = [...t.raw.entries()].sort((a, b) => a[0] - b[0]);
  t.raw = new Map(sorted.slice(sorted.length - MAX_CHUNKS));
}

/** 追加一个输出块；工具开始/更新/结束按调用 id 原位覆盖，避免同一步重复出现。 */
function appendViewChunk(view: OutputChunk[], chunk: Omit<RemoteOutputChunk, "seq">): void {
  if (chunk.kind === "tool") {
    if (!chunk.tool) return;
    const existing = view.findIndex((item) => !item.gap && item.kind === "tool" && item.tool?.id === chunk.tool?.id);
    if (existing >= 0) {
      view[existing] = { ...view[existing]!, chunk: "", kind: "tool", tool: chunk.tool };
    } else {
      view.push({ id: chunkIdCounter++, chunk: "", kind: "tool", tool: chunk.tool });
    }
    return;
  }
  const last = view[view.length - 1];
  if (last && !last.gap && last.kind === chunk.kind && chunk.kind !== "user") {
    view[view.length - 1] = { ...last, chunk: last.chunk + chunk.chunk };
  } else {
    view.push({ id: chunkIdCounter++, chunk: chunk.chunk, kind: chunk.kind });
  }
}

/** 由历史基线 + 实时 raw 推导渲染列表：seq 跳号插缺口，相邻助手同类段合并；用户与工具保持独立。 */
function buildView(t: OutputTrack): OutputChunk[] {
  const seqs = [...t.raw.keys()].sort((a, b) => a - b);
  const view: OutputChunk[] = t.history.map((chunk) => ({ ...chunk, id: chunkIdCounter++ }));
  let prev = t.historyThroughSeq;
  for (const seq of seqs) {
    if (seq > prev + 1) view.push({ id: chunkIdCounter++, chunk: "", kind: "text", gap: true });
    const c = t.raw.get(seq)!;
    appendViewChunk(view, c);
    prev = seq;
  }
  if (view.length > MAX_CHUNKS) return view.slice(view.length - MAX_CHUNKS);
  return view;
}

/** 某会话已收到的最大 output seq；从未收到返回 undefined（backfill 时用 afterSeq=-1） */
export function getOutputMaxSeq(sessionId: string): number | undefined {
  const t = outputTracks[sessionId];
  return t && t.maxSeq >= 0 ? t.maxSeq : undefined;
}

/** 全量列表/快照共用对账：删除会话的缓存、草稿、待决卡与详情路由一并收敛。 */
function reconcileSessions(
  s: AppState,
  sessions: Record<string, SessionView>,
  pendingPermissions = s.permissions,
  pendingQuestions = s.questions,
): Partial<AppState> {
  const retained = new Set(Object.keys(sessions));
  const removed = new Set(
    [
      ...Object.keys(s.sessions),
      ...Object.keys(s.outputs),
      ...Object.keys(s.outputSync),
      ...Object.keys(s.historyCursors),
      ...Object.keys(s.olderHistoryLoading),
      ...Object.keys(s.inputDrafts),
      ...Object.keys(s.todos),
    ].filter((id) => !retained.has(id)),
  );
  for (const id of removed) delete outputTracks[id];
  const keepSessions = <T>(record: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(record).filter(([id]) => retained.has(id)));
  const permissions = pendingPermissions.filter((request) => !request.sessionId || retained.has(request.sessionId));
  const questions = pendingQuestions.filter((request) => retained.has(request.sessionId));
  const questionIds = new Set(questions.map((request) => request.requestId));
  return {
    sessions,
    outputs: keepSessions(s.outputs),
    outputSync: keepSessions(s.outputSync),
    historyCursors: keepSessions(s.historyCursors),
    olderHistoryLoading: keepSessions(s.olderHistoryLoading),
    inputDrafts: keepSessions(s.inputDrafts),
    todos: keepSessions(s.todos),
    permissions,
    questions,
    questionDrafts: Object.fromEntries(Object.entries(s.questionDrafts).filter(([id]) => questionIds.has(id))),
    route: s.route.name === "session" && !retained.has(s.route.id) ? { name: "sessions" } : s.route,
  };
}

export const useAppStore = create<AppState>((set) => ({
  ...initialData,

  setRoute: (route) => set({ route }),
  setThemeBase: (themeBase) => {
    setMobileTheme(themeBase);
    set({ themeBase });
  },
  setLocaleReady: (localeReady) => set({ localeReady }),
  setBootSettled: (bootSettled) => set({ bootSettled }),
  setSessionsLoaded: (sessionsLoaded) => set({ sessionsLoaded }),
  setConn: (connState, detail) => set({ connState, connDetail: detail }),
  setPairing: (pairing) => set({ pairing }),
  setModels: (models, defaultModel) => set({ models, defaultModel }),

  setSessions: (metas) =>
    set((s) => {
      const sessions: Record<string, SessionView> = {};
      for (const m of metas) sessions[m.id] = { ...m, status: s.sessions[m.id]?.status ?? "idle" };
      return { ...reconcileSessions(s, sessions), sessionsLoaded: true };
    }),

  applySessionSnapshot: (metas, pendingPermissions, pendingQuestions) =>
    set((s) => {
      const sessions: Record<string, SessionView> = {};
      for (const m of metas) {
        const previous = s.sessions[m.id];
        const status = m.status ?? "idle";
        sessions[m.id] = {
          ...m,
          status,
          ...(previous?.supportedThinkingLevels ? { supportedThinkingLevels: previous.supportedThinkingLevels } : {}),
          ...(status !== "idle"
            ? {
                runStartedAt:
                  previous?.status === "running" || previous?.status === "waiting_permission"
                    ? (previous.runStartedAt ?? Date.now())
                    : Date.now(),
              }
            : {}),
        };
      }
      const nextTodos = { ...s.todos };
      for (const meta of metas) {
        // 新桌面快照带注册表里的 Todo；旧桌面缺字段时保留本端已收到的实时数据
        if (meta.todos === undefined) continue;
        if (meta.todos.length > 0) nextTodos[meta.id] = meta.todos;
        else delete nextTodos[meta.id];
      }
      return {
        ...reconcileSessions(s, sessions, pendingPermissions, pendingQuestions),
        todos: nextTodos,
        sessionsLoaded: true,
      };
    }),

  patchSession: (id, patch) =>
    set((s) => (s.sessions[id] ? { sessions: { ...s.sessions, [id]: { ...s.sessions[id]!, ...patch } } } : {})),

  removeSession: (id) =>
    set((s) => {
      const sessions = { ...s.sessions };
      delete sessions[id];
      return reconcileSessions(s, sessions);
    }),

  appendOutput: (sessionId, chunk, kind, seq, tool) =>
    set((s) => {
      const t = trackOf(sessionId);
      if (seq <= t.historyThroughSeq || t.raw.has(seq)) return {}; // 历史已覆盖 / 实时与 backfill 重复
      t.raw.set(seq, { kind, chunk, ...(tool ? { tool } : {}) });
      trimRaw(t);
      const prevMax = t.maxSeq;
      t.maxSeq = Math.max(prevMax, seq);
      // 乱序（正常不会发生，relay 补投/竞争兜底）：整表重建最稳
      if (seq < prevMax) return { outputs: { ...s.outputs, [sessionId]: buildView(t) } };
      // 常见路径：增量追加（保持 M1 的渲染性能）
      const prev = s.outputs[sessionId] ?? [];
      const next = prev.slice();
      if (prevMax >= 0 && seq > prevMax + 1) {
        next.push({ id: chunkIdCounter++, chunk: "", kind: "text", gap: true });
      } else if (prevMax < 0 && seq > 0 && prev.length === 0) {
        next.push({ id: chunkIdCounter++, chunk: "", kind: "text", gap: true }); // 头部截断
      }
      appendViewChunk(next, { kind, chunk, ...(tool ? { tool } : {}) });
      if (next.length > MAX_CHUNKS)
        return { outputs: { ...s.outputs, [sessionId]: next.slice(next.length - MAX_CHUNKS) } };
      return { outputs: { ...s.outputs, [sessionId]: next } };
    }),

  mergeBackfill: (sessionId, chunks) =>
    set((s) => {
      if (chunks.length === 0) return {};
      const t = trackOf(sessionId);
      for (const c of chunks) {
        if (c.seq <= t.historyThroughSeq) continue;
        if (!t.raw.has(c.seq)) t.raw.set(c.seq, { kind: c.kind, chunk: c.chunk, ...(c.tool ? { tool: c.tool } : {}) });
        t.maxSeq = Math.max(t.maxSeq, c.seq);
      }
      // 重排为升序（backfill 可能补的是比现有 seq 小的缺口）再裁剪、重建视图：
      // 补齐的缺口标记消除，仍缺（桌面只留最近 500 个 chunk）的保留
      t.raw = new Map([...t.raw.entries()].sort((a, b) => a[0] - b[0]));
      trimRaw(t);
      return { outputs: { ...s.outputs, [sessionId]: buildView(t) } };
    }),

  replaceHistory: (sessionId, page) =>
    set((s) => {
      const t = trackOf(sessionId);
      t.history = page.chunks;
      t.historyThroughSeq = page.outputSeq;
      // 历史请求期间到达的实时帧：历史已覆盖的删除，较新的保留，避免重复或丢新输出。
      for (const seq of t.raw.keys()) {
        if (seq <= page.outputSeq) t.raw.delete(seq);
      }
      t.maxSeq = Math.max(t.maxSeq, page.outputSeq);
      return {
        outputs: { ...s.outputs, [sessionId]: buildView(t) },
        historyCursors: { ...s.historyCursors, [sessionId]: page.olderBefore },
      };
    }),

  prependHistory: (sessionId, chunks, olderBefore) =>
    set((s) => {
      const t = trackOf(sessionId);
      t.history = [...chunks, ...t.history];
      return {
        outputs: { ...s.outputs, [sessionId]: buildView(t) },
        historyCursors: { ...s.historyCursors, [sessionId]: olderBefore },
      };
    }),

  setOlderHistoryLoading: (sessionId, loading) =>
    set((s) => ({ olderHistoryLoading: { ...s.olderHistoryLoading, [sessionId]: loading } })),

  setOutputSync: (sessionId, state) => set((s) => ({ outputSync: { ...s.outputSync, [sessionId]: state } })),

  setInputDraft: (sessionId, text) => {
    const draft: InputDraft = { text, updatedAt: Date.now(), version: ++inputDraftVersion };
    set((s) => ({ inputDrafts: { ...s.inputDrafts, [sessionId]: draft } }));
    return draft.version;
  },

  restoreInputDraft: (sessionId, text, expectedVersion) => {
    let restored = false;
    set((s) => {
      const current = s.inputDrafts[sessionId];
      if (!current || current.version !== expectedVersion || current.text !== "") return {};
      restored = true;
      const draft: InputDraft = { text, updatedAt: Date.now(), version: ++inputDraftVersion };
      return { inputDrafts: { ...s.inputDrafts, [sessionId]: draft } };
    });
    return restored;
  },

  setQuestionDraft: (requestId, draft) =>
    set((s) => ({
      questionDrafts: {
        ...s.questionDrafts,
        [requestId]: { ...draft, updatedAt: Date.now() },
      },
    })),

  setTodos: (sessionId, todos) => set((s) => ({ todos: { ...s.todos, [sessionId]: todos } })),

  pushPermission: (req) =>
    set((s) =>
      s.permissions.some((p) => p.requestId === req.requestId) ? {} : { permissions: [...s.permissions, req] },
    ),

  dropPermission: (requestId) => set((s) => ({ permissions: s.permissions.filter((p) => p.requestId !== requestId) })),

  pushQuestion: (req) =>
    set((s) => (s.questions.some((q) => q.requestId === req.requestId) ? {} : { questions: [...s.questions, req] })),

  dropQuestion: (requestId) =>
    set((s) => {
      const questionDrafts = { ...s.questionDrafts };
      delete questionDrafts[requestId];
      return {
        questions: s.questions.filter((q) => q.requestId !== requestId),
        questionDrafts,
      };
    }),

  setSchedules: (schedules) => set({ schedules }),

  setVapidKey: (vapidKey) => set({ vapidKey }),

  reset: () => {
    for (const k of Object.keys(outputTracks)) delete outputTracks[k];
    // inputDraftVersion 不归零：旧异步发送跨 reset 迟到时也不能撞上新版本号。
    set({ ...initialData, themeBase: readMobileTheme() });
  },
}));
