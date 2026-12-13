/**
 * Super Agent V2 SQLite 事实库（schema v1）。
 *
 * - WAL + 外键 + busy_timeout；事务短促，不在事务内等网络/模型/子进程。
 * - 消息与 Outbox 同事务落库后才投递；重启恢复语义见 markInterruptedRuns / recoverSending。
 * - 账号表（account_users/account_sessions）由移植的 account-auth 自建，本库不重复声明。
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  Artifact,
  Confirmation,
  ConfirmationStatus,
  Conversation,
  ConversationSummary,
  ImContextMessage,
  ImEvent,
  Message,
  OutboxRecord,
  OutboxStatus,
  Run,
  RunStatus,
  ShareLink,
  TraceIndexEntry,
  WireAttachment,
} from "@spcode/shared/superagent";

const SCHEMA_VERSION = 3;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  source TEXT NOT NULL,
  source_key TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  repo_url TEXT,
  repo_branch TEXT,
  model_provider TEXT,
  model_id TEXT,
  permission_mode TEXT NOT NULL DEFAULT 'auto',
  status TEXT NOT NULL DEFAULT 'idle',
  session_file TEXT,
  owner_account_id TEXT,
  created_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  last_compaction_at INTEGER,
  deleted_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS conversations_source_key_idx
  ON conversations(source, source_key) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  role TEXT NOT NULL,
  kind TEXT NOT NULL,
  content_json TEXT NOT NULL,
  origin_json TEXT NOT NULL,
  run_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_conversation_idx ON messages(conversation_id, created_at);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  trigger_message_id TEXT NOT NULL,
  status TEXT NOT NULL,
  pid INTEGER,
  started_at INTEGER,
  ended_at INTEGER,
  error TEXT,
  usage_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS runs_conversation_idx ON runs(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS runs_status_idx ON runs(status);
CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  decided_by TEXT,
  decided_at INTEGER,
  expires_at INTEGER NOT NULL,
  im_message_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS confirmations_status_idx ON confirmations(status);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  run_id TEXT,
  name TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS artifacts_conversation_idx ON artifacts(conversation_id);
CREATE TABLE IF NOT EXISTS share_links (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_run_at INTEGER NOT NULL,
  external_message_id TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_dispatch_idx ON outbox(status, next_run_at, created_at);
CREATE TABLE IF NOT EXISTS im_events (
  event_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  operator_open_id TEXT NOT NULL,
  chat_type TEXT NOT NULL DEFAULT 'group',
  authorized INTEGER NOT NULL,
  snippet TEXT NOT NULL,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS im_events_received_idx ON im_events(received_at);
CREATE TABLE IF NOT EXISTS im_context (
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  operator_open_id TEXT NOT NULL,
  text TEXT NOT NULL,
  create_time INTEGER NOT NULL,
  update_time INTEGER NOT NULL,
  is_edit INTEGER NOT NULL DEFAULT 0,
  mentioned_bot INTEGER NOT NULL DEFAULT 0,
  received_at INTEGER NOT NULL,
  attachments_json TEXT,
  PRIMARY KEY (chat_id, message_id)
);
CREATE INDEX IF NOT EXISTS im_context_chat_idx ON im_context(chat_id, create_time);
CREATE TABLE IF NOT EXISTS trace_index (
  run_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  feishu_event_id TEXT,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  span_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS trace_index_conversation_idx ON trace_index(conversation_id);
CREATE INDEX IF NOT EXISTS trace_index_event_idx ON trace_index(feishu_event_id);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage_daily (
  day TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (day, conversation_id, provider, model_id)
);
CREATE TABLE IF NOT EXISTS usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  conversation_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS usage_events_ts_idx ON usage_events(ts);
CREATE TABLE IF NOT EXISTS service_samples (
  ts INTEGER PRIMARY KEY,
  active_runs INTEGER NOT NULL,
  queued_runs INTEGER NOT NULL,
  children INTEGER NOT NULL,
  outbox_backlog INTEGER NOT NULL
);
`;

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function num(value: unknown): number {
  return typeof value === "number" ? value : 0;
}
function nullableStr(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
function nullableNum(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

export class SuperAgentStore {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(SCHEMA);
    const imEventColumns = this.db.prepare("PRAGMA table_info(im_events)").all() as Row[];
    if (!imEventColumns.some((column) => column.name === "chat_type")) {
      this.db.exec("ALTER TABLE im_events ADD COLUMN chat_type TEXT NOT NULL DEFAULT 'group'");
    }
    const conversationColumns = this.db.prepare("PRAGMA table_info(conversations)").all() as Row[];
    if (!conversationColumns.some((column) => column.name === "last_compaction_at")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN last_compaction_at INTEGER");
    }
    const contextColumns = this.db.prepare("PRAGMA table_info(im_context)").all() as Row[];
    if (!contextColumns.some((column) => column.name === "attachments_json")) {
      this.db.exec("ALTER TABLE im_context ADD COLUMN attachments_json TEXT");
    }
    const row = this.db.prepare("SELECT value FROM metadata WHERE key = 'schema.version'").get() as
      | { value: string }
      | undefined;
    const current = row ? Number(parseJson<number>(row.value, 0)) : 0;
    if (current > SCHEMA_VERSION) throw new Error(`Unsupported schema version: ${current}`);
    if (current < SCHEMA_VERSION) {
      this.db
        .prepare(
          "INSERT INTO metadata(key, value) VALUES ('schema.version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .run(JSON.stringify(SCHEMA_VERSION));
    }
  }

  close(): void {
    this.db.close();
  }

  /** 短事务：回调抛错即回滚。禁止在回调里等待网络/模型/子进程。 */
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // metadata / audit
  // -------------------------------------------------------------------------

  getMetadata<T>(key: string): T | null {
    const row = this.db.prepare("SELECT value FROM metadata WHERE key = ?").get(key) as { value: string } | undefined;
    return row ? parseJson<T | null>(row.value, null) : null;
  }

  setMetadata(key: string, value: unknown): void {
    this.db
      .prepare("INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, JSON.stringify(value));
  }

  appendAudit(actorId: string, action: string, detail: Record<string, unknown>): void {
    this.db
      .prepare("INSERT INTO audit_log(actor_id, action, detail_json, created_at) VALUES (?, ?, ?, ?)")
      .run(actorId, action, JSON.stringify(detail), Date.now());
  }

  // -------------------------------------------------------------------------
  // conversations
  // -------------------------------------------------------------------------

  insertConversation(conversation: Conversation): void {
    this.db
      .prepare(
        `INSERT INTO conversations(id, title, source, source_key, workspace_path, repo_url, repo_branch,
          model_provider, model_id, permission_mode, status, session_file, owner_account_id,
          created_at, last_active_at, last_compaction_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        conversation.id,
        conversation.title,
        conversation.source,
        conversation.sourceKey,
        conversation.workspacePath,
        conversation.repoUrl,
        conversation.repoBranch,
        conversation.modelProvider,
        conversation.modelId,
        conversation.permissionMode,
        conversation.status,
        conversation.sessionFile,
        conversation.ownerAccountId,
        conversation.createdAt,
        conversation.lastActiveAt,
        conversation.lastCompactionAt,
        conversation.deletedAt,
      );
  }

  private conversationFromRow(row: Row): Conversation {
    return {
      id: str(row.id),
      title: str(row.title),
      source: str(row.source) as Conversation["source"],
      sourceKey: str(row.source_key),
      workspacePath: str(row.workspace_path),
      repoUrl: nullableStr(row.repo_url),
      repoBranch: nullableStr(row.repo_branch),
      modelProvider: nullableStr(row.model_provider),
      modelId: nullableStr(row.model_id),
      permissionMode: str(row.permission_mode) as Conversation["permissionMode"],
      status: str(row.status) as Conversation["status"],
      sessionFile: nullableStr(row.session_file),
      ownerAccountId: nullableStr(row.owner_account_id),
      createdAt: num(row.created_at),
      lastActiveAt: num(row.last_active_at),
      lastCompactionAt: nullableNum(row.last_compaction_at),
      deletedAt: nullableNum(row.deleted_at),
    };
  }

  getConversation(id: string): Conversation | null {
    const row = this.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as Row | undefined;
    return row ? this.conversationFromRow(row) : null;
  }

  getConversationBySourceKey(source: Conversation["source"], sourceKey: string): Conversation | null {
    const row = this.db
      .prepare("SELECT * FROM conversations WHERE source = ? AND source_key = ? AND deleted_at IS NULL")
      .get(source, sourceKey) as Row | undefined;
    return row ? this.conversationFromRow(row) : null;
  }

  listConversations(options: { query?: string; limit?: number } = {}): ConversationSummary[] {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const query = options.query?.trim();
    const rows = query
      ? (this.db
          .prepare(
            "SELECT * FROM conversations WHERE deleted_at IS NULL AND title LIKE ? ORDER BY last_active_at DESC LIMIT ?",
          )
          .all(`%${query}%`, limit) as Row[])
      : (this.db
          .prepare("SELECT * FROM conversations WHERE deleted_at IS NULL ORDER BY last_active_at DESC LIMIT ?")
          .all(limit) as Row[]);
    return rows.map((row) => {
      const conversation = this.conversationFromRow(row);
      const last = this.db
        .prepare("SELECT content_json FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1")
        .get(conversation.id) as { content_json: string } | undefined;
      const content = parseJson<{ text?: string }>(last?.content_json, {});
      return {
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
        lastMessagePreview: content.text ? content.text.slice(0, 120) : null,
      };
    });
  }

  updateConversation(
    id: string,
    patch: Partial<
      Pick<
        Conversation,
        | "title"
        | "status"
        | "sessionFile"
        | "modelProvider"
        | "modelId"
        | "permissionMode"
        | "repoUrl"
        | "repoBranch"
        | "lastActiveAt"
        | "lastCompactionAt"
        | "deletedAt"
      >
    >,
  ): void {
    const mapping: Record<string, string> = {
      title: "title",
      status: "status",
      sessionFile: "session_file",
      modelProvider: "model_provider",
      modelId: "model_id",
      permissionMode: "permission_mode",
      repoUrl: "repo_url",
      repoBranch: "repo_branch",
      lastActiveAt: "last_active_at",
      lastCompactionAt: "last_compaction_at",
      deletedAt: "deleted_at",
    };
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    for (const [key, column] of Object.entries(mapping)) {
      const value = patch[key as keyof typeof patch];
      if (value === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(value);
    }
    if (!sets.length) return;
    values.push(id);
    this.db.prepare(`UPDATE conversations SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }

  // -------------------------------------------------------------------------
  // messages
  // -------------------------------------------------------------------------

  insertMessage(message: Message): void {
    this.db
      .prepare(
        "INSERT INTO messages(id, conversation_id, role, kind, content_json, origin_json, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        message.id,
        message.conversationId,
        message.role,
        message.kind,
        JSON.stringify(message.content),
        JSON.stringify(message.origin),
        message.runId,
        message.createdAt,
      );
  }

  private messageFromRow(row: Row): Message {
    return {
      id: str(row.id),
      conversationId: str(row.conversation_id),
      role: str(row.role) as Message["role"],
      kind: str(row.kind) as Message["kind"],
      content: parseJson<Message["content"]>(str(row.content_json), {}),
      origin: parseJson<Message["origin"]>(str(row.origin_json), { channel: "web" }),
      runId: nullableStr(row.run_id),
      createdAt: num(row.created_at),
    };
  }

  listMessages(conversationId: string, options: { limit?: number; before?: number } = {}): Message[] {
    const limit = Math.min(Math.max(options.limit ?? 500, 1), 2000);
    const rows =
      options.before === undefined
        ? (this.db
            .prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC LIMIT ?")
            .all(conversationId, limit) as Row[])
        : (this.db
            .prepare(
              "SELECT * FROM messages WHERE conversation_id = ? AND created_at < ? ORDER BY created_at ASC LIMIT ?",
            )
            .all(conversationId, options.before, limit) as Row[]);
    return rows.map((row) => this.messageFromRow(row));
  }

  // -------------------------------------------------------------------------
  // runs
  // -------------------------------------------------------------------------

  insertRun(run: Run): void {
    this.db
      .prepare(
        "INSERT INTO runs(id, conversation_id, trigger_message_id, status, pid, started_at, ended_at, error, usage_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        run.id,
        run.conversationId,
        run.triggerMessageId,
        run.status,
        run.pid,
        run.startedAt,
        run.endedAt,
        run.error,
        run.usage ? JSON.stringify(run.usage) : null,
        run.createdAt,
      );
  }

  private runFromRow(row: Row): Run {
    return {
      id: str(row.id),
      conversationId: str(row.conversation_id),
      triggerMessageId: str(row.trigger_message_id),
      status: str(row.status) as RunStatus,
      pid: nullableNum(row.pid),
      startedAt: nullableNum(row.started_at),
      endedAt: nullableNum(row.ended_at),
      error: nullableStr(row.error),
      usage: parseJson<Run["usage"]>(nullableStr(row.usage_json), null),
      createdAt: num(row.created_at),
    };
  }

  getRun(id: string): Run | null {
    const row = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as Row | undefined;
    return row ? this.runFromRow(row) : null;
  }

  updateRun(
    id: string,
    patch: Partial<Pick<Run, "status" | "pid" | "startedAt" | "endedAt" | "error" | "usage">>,
  ): void {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      values.push(patch.status);
    }
    if (patch.pid !== undefined) {
      sets.push("pid = ?");
      values.push(patch.pid);
    }
    if (patch.startedAt !== undefined) {
      sets.push("started_at = ?");
      values.push(patch.startedAt);
    }
    if (patch.endedAt !== undefined) {
      sets.push("ended_at = ?");
      values.push(patch.endedAt);
    }
    if (patch.error !== undefined) {
      sets.push("error = ?");
      values.push(patch.error);
    }
    if (patch.usage !== undefined) {
      sets.push("usage_json = ?");
      values.push(patch.usage ? JSON.stringify(patch.usage) : null);
    }
    if (!sets.length) return;
    values.push(id);
    this.db.prepare(`UPDATE runs SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }

  listRuns(conversationId: string, limit = 50): Run[] {
    const rows = this.db
      .prepare("SELECT * FROM runs WHERE conversation_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(conversationId, Math.min(Math.max(limit, 1), 500)) as Row[];
    return rows.map((row) => this.runFromRow(row));
  }

  activeRuns(conversationId?: string): Run[] {
    const rows = conversationId
      ? (this.db
          .prepare(
            "SELECT * FROM runs WHERE conversation_id = ? AND status IN ('queued','running','waiting_confirmation') ORDER BY created_at ASC",
          )
          .all(conversationId) as Row[])
      : (this.db
          .prepare(
            "SELECT * FROM runs WHERE status IN ('queued','running','waiting_confirmation') ORDER BY created_at ASC",
          )
          .all() as Row[]);
    return rows.map((row) => this.runFromRow(row));
  }

  /** 重启恢复：服务停机期间子进程必死，在途轮次标 interrupted，不自动重放。 */
  markInterruptedRuns(now: number): Run[] {
    const affected = this.activeRuns().filter((run) => run.status !== "queued");
    this.db
      .prepare(
        "UPDATE runs SET status = 'interrupted', ended_at = ?, error = COALESCE(error, '服务重启，执行中断') WHERE status IN ('running','waiting_confirmation')",
      )
      .run(now);
    return affected;
  }

  // -------------------------------------------------------------------------
  // confirmations
  // -------------------------------------------------------------------------

  insertConfirmation(confirmation: Confirmation): void {
    this.db
      .prepare(
        "INSERT INTO confirmations(id, conversation_id, run_id, kind, payload_json, status, decided_by, decided_at, expires_at, im_message_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        confirmation.id,
        confirmation.conversationId,
        confirmation.runId,
        confirmation.kind,
        JSON.stringify(confirmation.payload),
        confirmation.status,
        confirmation.decidedBy,
        confirmation.decidedAt,
        confirmation.expiresAt,
        confirmation.imMessageId,
        confirmation.createdAt,
      );
  }

  private confirmationFromRow(row: Row): Confirmation {
    return {
      id: str(row.id),
      conversationId: str(row.conversation_id),
      runId: str(row.run_id),
      kind: str(row.kind) as Confirmation["kind"],
      payload: parseJson<Confirmation["payload"]>(str(row.payload_json), { requestId: "" }),
      status: str(row.status) as ConfirmationStatus,
      decidedBy: nullableStr(row.decided_by),
      decidedAt: nullableNum(row.decided_at),
      expiresAt: num(row.expires_at),
      imMessageId: nullableStr(row.im_message_id),
      createdAt: num(row.created_at),
    };
  }

  getConfirmation(id: string): Confirmation | null {
    const row = this.db.prepare("SELECT * FROM confirmations WHERE id = ?").get(id) as Row | undefined;
    return row ? this.confirmationFromRow(row) : null;
  }

  updateConfirmation(
    id: string,
    patch: Partial<Pick<Confirmation, "status" | "decidedBy" | "decidedAt" | "imMessageId">>,
  ): void {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      values.push(patch.status);
    }
    if (patch.decidedBy !== undefined) {
      sets.push("decided_by = ?");
      values.push(patch.decidedBy);
    }
    if (patch.decidedAt !== undefined) {
      sets.push("decided_at = ?");
      values.push(patch.decidedAt);
    }
    if (patch.imMessageId !== undefined) {
      sets.push("im_message_id = ?");
      values.push(patch.imMessageId);
    }
    if (!sets.length) return;
    values.push(id);
    this.db.prepare(`UPDATE confirmations SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }

  pendingConfirmations(conversationId?: string): Confirmation[] {
    const rows = conversationId
      ? (this.db
          .prepare(
            "SELECT * FROM confirmations WHERE status = 'pending' AND conversation_id = ? ORDER BY created_at ASC",
          )
          .all(conversationId) as Row[])
      : (this.db
          .prepare("SELECT * FROM confirmations WHERE status = 'pending' ORDER BY created_at ASC")
          .all() as Row[]);
    return rows.map((row) => this.confirmationFromRow(row));
  }

  /** 重启恢复：遗留 pending 确认全部过期（子进程已死，裁决无处可送）。 */
  expirePendingConfirmations(now: number): number {
    const result = this.db
      .prepare("UPDATE confirmations SET status = 'expired', decided_at = ? WHERE status = 'pending'")
      .run(now);
    return Number(result.changes);
  }

  // -------------------------------------------------------------------------
  // artifacts / share links
  // -------------------------------------------------------------------------

  insertArtifact(artifact: Artifact): void {
    this.db
      .prepare(
        "INSERT INTO artifacts(id, conversation_id, run_id, name, rel_path, sha256, size, mime_type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        artifact.id,
        artifact.conversationId,
        artifact.runId,
        artifact.name,
        artifact.relPath,
        artifact.sha256,
        artifact.size,
        artifact.mimeType,
        artifact.createdAt,
      );
  }

  private artifactFromRow(row: Row): Artifact {
    return {
      id: str(row.id),
      conversationId: str(row.conversation_id),
      runId: nullableStr(row.run_id),
      name: str(row.name),
      relPath: str(row.rel_path),
      sha256: str(row.sha256),
      size: num(row.size),
      mimeType: str(row.mime_type),
      createdAt: num(row.created_at),
    };
  }

  getArtifact(id: string): Artifact | null {
    const row = this.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as Row | undefined;
    return row ? this.artifactFromRow(row) : null;
  }

  listArtifacts(conversationId: string): Artifact[] {
    const rows = this.db
      .prepare("SELECT * FROM artifacts WHERE conversation_id = ? ORDER BY created_at DESC")
      .all(conversationId) as Row[];
    return rows.map((row) => this.artifactFromRow(row));
  }

  /** 清理过期产物（先删分享链接再删产物）；返回被删产物供调用方清理磁盘文件。 */
  pruneArtifacts(before: number): Artifact[] {
    const rows = this.db.prepare("SELECT * FROM artifacts WHERE created_at < ?").all(before) as Row[];
    const removed = rows.map((row) => this.artifactFromRow(row));
    this.transaction(() => {
      this.db
        .prepare("DELETE FROM share_links WHERE artifact_id IN (SELECT id FROM artifacts WHERE created_at < ?)")
        .run(before);
      this.db.prepare("DELETE FROM artifacts WHERE created_at < ?").run(before);
    });
    return removed;
  }

  insertShareLink(link: ShareLink & { tokenHash: string }): void {
    this.db
      .prepare(
        "INSERT INTO share_links(id, artifact_id, token_hash, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(link.id, link.artifactId, link.tokenHash, link.expiresAt, link.revokedAt, link.createdAt);
  }

  getShareLinkByTokenHash(tokenHash: string): (ShareLink & { tokenHash: string }) | null {
    const row = this.db.prepare("SELECT * FROM share_links WHERE token_hash = ?").get(tokenHash) as Row | undefined;
    if (!row) return null;
    return {
      id: str(row.id),
      artifactId: str(row.artifact_id),
      tokenHash: str(row.token_hash),
      expiresAt: num(row.expires_at),
      revokedAt: nullableNum(row.revoked_at),
      createdAt: num(row.created_at),
    };
  }

  revokeShareLink(id: string, now: number): void {
    this.db.prepare("UPDATE share_links SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now, id);
  }

  // -------------------------------------------------------------------------
  // outbox
  // -------------------------------------------------------------------------

  insertOutbox(record: OutboxRecord): void {
    this.db
      .prepare(
        "INSERT INTO outbox(id, conversation_id, kind, payload_json, status, attempts, next_run_at, external_message_id, last_error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        record.id,
        record.conversationId,
        record.kind,
        JSON.stringify(record.payload),
        record.status,
        record.attempts,
        record.nextRunAt,
        record.externalMessageId,
        record.lastError,
        record.createdAt,
      );
  }

  private outboxFromRow(row: Row): OutboxRecord {
    return {
      id: str(row.id),
      conversationId: str(row.conversation_id),
      kind: str(row.kind) as OutboxRecord["kind"],
      payload: parseJson<Record<string, unknown>>(str(row.payload_json), {}),
      status: str(row.status) as OutboxStatus,
      attempts: num(row.attempts),
      nextRunAt: num(row.next_run_at),
      externalMessageId: nullableStr(row.external_message_id),
      lastError: nullableStr(row.last_error),
      createdAt: num(row.created_at),
    };
  }

  getOutbox(id: string): OutboxRecord | null {
    const row = this.db.prepare("SELECT * FROM outbox WHERE id = ?").get(id) as Row | undefined;
    return row ? this.outboxFromRow(row) : null;
  }

  /** 领取一条到期可投递记录（同 conversation 保序：有更早未终态记录时跳过）。 */
  claimOutbox(now: number): OutboxRecord | null {
    const row = this.db
      .prepare(
        `SELECT o.* FROM outbox o
         WHERE o.status = 'pending' AND o.next_run_at <= ?
           AND NOT EXISTS (
             SELECT 1 FROM outbox earlier
             WHERE earlier.conversation_id = o.conversation_id
               AND earlier.created_at < o.created_at
               AND earlier.status IN ('pending','sending','unknown')
           )
         ORDER BY o.created_at ASC LIMIT 1`,
      )
      .get(now) as Row | undefined;
    if (!row) return null;
    this.db.prepare("UPDATE outbox SET status = 'sending', attempts = attempts + 1 WHERE id = ?").run(str(row.id));
    return { ...this.outboxFromRow(row), status: "sending", attempts: num(row.attempts) + 1 };
  }

  updateOutbox(
    id: string,
    patch: Partial<Pick<OutboxRecord, "status" | "nextRunAt" | "externalMessageId" | "lastError">>,
  ): void {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      values.push(patch.status);
    }
    if (patch.nextRunAt !== undefined) {
      sets.push("next_run_at = ?");
      values.push(patch.nextRunAt);
    }
    if (patch.externalMessageId !== undefined) {
      sets.push("external_message_id = ?");
      values.push(patch.externalMessageId);
    }
    if (patch.lastError !== undefined) {
      sets.push("last_error = ?");
      values.push(patch.lastError);
    }
    if (!sets.length) return;
    values.push(id);
    this.db.prepare(`UPDATE outbox SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }

  /** 重启恢复：SENDING 遗留一律 UNKNOWN，不盲目重发，等人工对账或幂等重试。 */
  recoverSending(): number {
    const result = this.db
      .prepare(
        "UPDATE outbox SET status = 'unknown', last_error = COALESCE(last_error, '服务重启，投递结果未知') WHERE status = 'sending'",
      )
      .run();
    return Number(result.changes);
  }

  outboxBacklog(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM outbox WHERE status IN ('pending','sending','unknown')")
      .get() as { count: number };
    return num(row.count);
  }

  listOutboxByStatus(status: OutboxStatus, limit = 100): OutboxRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM outbox WHERE status = ? ORDER BY created_at DESC LIMIT ?")
      .all(status, Math.min(Math.max(limit, 1), 500)) as Row[];
    return rows.map((row) => this.outboxFromRow(row));
  }

  /** unknown 对账领取：超过宽限期仍结果未知的记录（幂等重试/历史对账/终态化，避免永久保序阻塞）。 */
  listUnknownOutbox(before: number, limit = 1): OutboxRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM outbox WHERE status = 'unknown' AND created_at <= ? ORDER BY created_at ASC LIMIT ?")
      .all(before, Math.min(Math.max(limit, 1), 20)) as Row[];
    return rows.map((row) => this.outboxFromRow(row));
  }

  // -------------------------------------------------------------------------
  // im events（去重 + 未授权观测）
  // -------------------------------------------------------------------------

  /** 返回 true = 首次见到该 eventId；false = 重复投递（幂等丢弃）。 */
  insertImEvent(event: ImEvent): boolean {
    const result = this.db
      .prepare(
        "INSERT OR IGNORE INTO im_events(event_id, chat_id, operator_open_id, chat_type, authorized, snippet, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        event.eventId,
        event.chatId,
        event.operatorOpenId,
        event.chatType,
        event.authorized ? 1 : 0,
        event.snippet,
        event.receivedAt,
      );
    return Number(result.changes) > 0;
  }

  recentUnauthorized(limit = 20): ImEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM im_events WHERE authorized = 0 ORDER BY received_at DESC LIMIT ?")
      .all(Math.min(Math.max(limit, 1), 100)) as Row[];
    return rows.map((row) => ({
      eventId: str(row.event_id),
      chatId: str(row.chat_id),
      operatorOpenId: str(row.operator_open_id),
      chatType: row.chat_type === "p2p" ? "p2p" : "group",
      authorized: num(row.authorized) === 1,
      snippet: str(row.snippet),
      receivedAt: num(row.received_at),
    }));
  }

  // -------------------------------------------------------------------------
  // im context（群聊背景上下文：免@累积 + 历史回补，按 message_id 去重/编辑覆盖）
  // -------------------------------------------------------------------------

  /** 写入/覆盖一条背景上下文（编辑后以最新内容覆盖同 message_id 旧条目）。 */
  upsertContextMessage(message: ImContextMessage): void {
    this.db
      .prepare(
        `INSERT INTO im_context(chat_id, message_id, operator_open_id, text, create_time, update_time, is_edit, mentioned_bot, received_at, attachments_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_id, message_id) DO UPDATE SET
           operator_open_id = excluded.operator_open_id, text = excluded.text,
           create_time = excluded.create_time, update_time = excluded.update_time,
           is_edit = excluded.is_edit, mentioned_bot = excluded.mentioned_bot, received_at = excluded.received_at,
           attachments_json = excluded.attachments_json`,
      )
      .run(
        message.chatId,
        message.messageId,
        message.operatorOpenId,
        message.text,
        message.createTime,
        message.updateTime,
        message.isEdit ? 1 : 0,
        message.mentionedBot ? 1 : 0,
        message.receivedAt,
        message.attachments?.length ? JSON.stringify(message.attachments) : null,
      );
  }

  /** 按时间升序返回某群背景上下文；since 限定起始时间，limit 截断条数。 */
  listContextMessages(chatId: string, options: { since?: number; limit?: number } = {}): ImContextMessage[] {
    const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
    const rows = (
      options.since !== undefined
        ? this.db
            .prepare(
              "SELECT * FROM im_context WHERE chat_id = ? AND create_time >= ? ORDER BY create_time ASC, message_id ASC LIMIT ?",
            )
            .all(chatId, options.since, limit)
        : this.db
            .prepare("SELECT * FROM im_context WHERE chat_id = ? ORDER BY create_time ASC, message_id ASC LIMIT ?")
            .all(chatId, limit)
    ) as Row[];
    return rows.map((row) => this.mapContextMessage(row));
  }

  /** 滚动窗口修剪：删除早于 before 或超出 maxItems 的旧条目（保留最新）。 */
  trimContext(chatId: string, options: { before?: number; maxItems?: number }): void {
    if (options.before !== undefined) {
      this.db.prepare("DELETE FROM im_context WHERE chat_id = ? AND create_time < ?").run(chatId, options.before);
    }
    if (options.maxItems !== undefined) {
      const maxItems = Math.max(options.maxItems, 0);
      this.db
        .prepare(
          `DELETE FROM im_context WHERE chat_id = ? AND message_id NOT IN (
             SELECT message_id FROM im_context WHERE chat_id = ? ORDER BY create_time DESC, message_id DESC LIMIT ?
           )`,
        )
        .run(chatId, chatId, maxItems);
    }
  }

  /** 背景上下文游标（最新 create_time）：历史回补据此增量拉取；无条目返回 0。 */
  contextCursor(chatId: string): number {
    const row = this.db.prepare("SELECT MAX(create_time) AS max_time FROM im_context WHERE chat_id = ?").get(chatId) as
      | Row
      | undefined;
    return num(row?.max_time);
  }

  private mapContextMessage(row: Row): ImContextMessage {
    const attachments = parseJson<WireAttachment[]>(
      row.attachments_json === null || row.attachments_json === undefined ? "" : String(row.attachments_json),
      [],
    );
    return {
      chatId: str(row.chat_id),
      messageId: str(row.message_id),
      operatorOpenId: str(row.operator_open_id),
      text: str(row.text),
      createTime: num(row.create_time),
      updateTime: num(row.update_time),
      isEdit: num(row.is_edit) === 1,
      mentionedBot: num(row.mentioned_bot) === 1,
      receivedAt: num(row.received_at),
      ...(attachments.length ? { attachments } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // trace index
  // -------------------------------------------------------------------------

  upsertTraceIndex(entry: TraceIndexEntry): void {
    this.db
      .prepare(
        `INSERT INTO trace_index(run_id, conversation_id, feishu_event_id, status, started_at, ended_at, span_count)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET
           status = excluded.status, ended_at = excluded.ended_at, span_count = excluded.span_count,
           feishu_event_id = COALESCE(excluded.feishu_event_id, trace_index.feishu_event_id)`,
      )
      .run(
        entry.runId,
        entry.conversationId,
        entry.feishuEventId,
        entry.status,
        entry.startedAt,
        entry.endedAt,
        entry.spanCount,
      );
  }

  searchTraces(filter: {
    conversationId?: string;
    feishuEventId?: string;
    since?: number;
    limit?: number;
  }): TraceIndexEntry[] {
    const conditions: string[] = [];
    const values: Array<string | number> = [];
    if (filter.conversationId) {
      conditions.push("conversation_id = ?");
      values.push(filter.conversationId);
    }
    if (filter.feishuEventId) {
      conditions.push("feishu_event_id = ?");
      values.push(filter.feishuEventId);
    }
    if (filter.since !== undefined) {
      conditions.push("started_at >= ?");
      values.push(filter.since);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500);
    const rows = this.db
      .prepare(`SELECT * FROM trace_index ${where} ORDER BY started_at DESC LIMIT ?`)
      .all(...values, limit) as Row[];
    return rows.map((row) => ({
      runId: str(row.run_id),
      conversationId: str(row.conversation_id),
      feishuEventId: nullableStr(row.feishu_event_id),
      status: str(row.status) as RunStatus,
      startedAt: num(row.started_at),
      endedAt: nullableNum(row.ended_at),
      spanCount: num(row.span_count),
    }));
  }

  pruneTraceIndex(before: number): string[] {
    const rows = this.db.prepare("SELECT run_id FROM trace_index WHERE started_at < ?").all(before) as Row[];
    this.db.prepare("DELETE FROM trace_index WHERE started_at < ?").run(before);
    return rows.map((row) => str(row.run_id));
  }

  // -------------------------------------------------------------------------
  // usage
  // -------------------------------------------------------------------------

  addUsage(input: {
    day: string;
    ts: number;
    conversationId: string;
    provider: string;
    modelId: string;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
  }): void {
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO usage_daily(day, conversation_id, provider, model_id, input_tokens, output_tokens, cost_usd)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(day, conversation_id, provider, model_id) DO UPDATE SET
             input_tokens = input_tokens + excluded.input_tokens,
             output_tokens = output_tokens + excluded.output_tokens,
             cost_usd = cost_usd + excluded.cost_usd`,
        )
        .run(
          input.day,
          input.conversationId,
          input.provider,
          input.modelId,
          input.inputTokens,
          input.outputTokens,
          input.costUsd,
        );
      this.db
        .prepare(
          `INSERT INTO usage_events(ts, conversation_id, provider, model_id, input_tokens, output_tokens, cost_usd)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.ts,
          input.conversationId,
          input.provider,
          input.modelId,
          input.inputTokens,
          input.outputTokens,
          input.costUsd,
        );
    });
  }

  usageSummary(days: number): Array<{ day: string; inputTokens: number; outputTokens: number; costUsd: number }> {
    const rows = this.db
      .prepare(
        `SELECT day, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(cost_usd) AS cost_usd
         FROM usage_daily GROUP BY day ORDER BY day DESC LIMIT ?`,
      )
      .all(Math.min(Math.max(days, 1), 365)) as Row[];
    return rows.map((row) => ({
      day: str(row.day),
      inputTokens: num(row.input_tokens),
      outputTokens: num(row.output_tokens),
      costUsd: num(row.cost_usd),
    }));
  }

  // -------------------------------------------------------------------------
  // 细粒度用量流水 + 服务状态采样（服务大盘时间序列图表）
  // -------------------------------------------------------------------------

  addServiceSample(input: {
    ts: number;
    activeRuns: number;
    queuedRuns: number;
    children: number;
    outboxBacklog: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO service_samples(ts, active_runs, queued_runs, children, outbox_backlog)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(ts) DO UPDATE SET
           active_runs = excluded.active_runs, queued_runs = excluded.queued_runs,
           children = excluded.children, outbox_backlog = excluded.outbox_backlog`,
      )
      .run(input.ts, input.activeRuns, input.queuedRuns, input.children, input.outboxBacklog);
  }

  /** 按模型聚合的区间用量（数字卡 / 按模型用量表 / 图表 totals 共用）。 */
  usageRange(input: { from: number; to: number }): {
    totals: { inputTokens: number; outputTokens: number; costUsd: number };
    byModel: Array<{ provider: string; modelId: string; inputTokens: number; outputTokens: number; costUsd: number }>;
  } {
    const totalRow = this.db
      .prepare(
        `SELECT SUM(input_tokens) AS i, SUM(output_tokens) AS o, SUM(cost_usd) AS c
         FROM usage_events WHERE ts >= ? AND ts < ?`,
      )
      .get(input.from, input.to) as Row | undefined;
    const modelRows = this.db
      .prepare(
        `SELECT provider, model_id, SUM(input_tokens) AS i, SUM(output_tokens) AS o, SUM(cost_usd) AS c
         FROM usage_events WHERE ts >= ? AND ts < ?
         GROUP BY provider, model_id ORDER BY (SUM(input_tokens) + SUM(output_tokens)) DESC, provider, model_id`,
      )
      .all(input.from, input.to) as Row[];
    return {
      totals: {
        inputTokens: num(totalRow?.i),
        outputTokens: num(totalRow?.o),
        costUsd: num(totalRow?.c),
      },
      byModel: modelRows.map((row) => ({
        provider: str(row.provider),
        modelId: str(row.model_id),
        inputTokens: num(row.i),
        outputTokens: num(row.o),
        costUsd: num(row.c),
      })),
    };
  }

  /**
   * 时间序列聚合：以 from 为原点按 bucketMs 分桶，缺桶补 0。
   * gauges 取桶均值（ECS 口径），吞吐与 token 取桶求和；token 按模型拆序列。
   */
  metricsSeries(input: { from: number; to: number; bucketMs: number }): {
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
  } {
    const bucketMs = Math.min(Math.max(Math.trunc(input.bucketMs), 60_000), 6 * 3_600_000);
    const count = Math.min(Math.max(Math.ceil((input.to - input.from) / bucketMs), 1), 2000);
    const buckets = Array.from({ length: count }, (_, i) => input.from + i * bucketMs);
    const zeros = (): number[] => Array.from({ length: count }, () => 0);
    const activeRuns = zeros();
    const queuedRuns = zeros();
    const completed = zeros();
    const failed = zeros();

    const gaugeRows = this.db
      .prepare(
        `SELECT CAST((ts - ?) / ? AS INTEGER) AS idx, AVG(active_runs) AS a, AVG(queued_runs) AS q
         FROM service_samples WHERE ts >= ? AND ts < ? GROUP BY idx`,
      )
      .all(input.from, bucketMs, input.from, input.to) as Row[];
    for (const row of gaugeRows) {
      const idx = num(row.idx);
      if (idx < 0 || idx >= count) continue;
      activeRuns[idx] = Math.round(num(row.a) * 10) / 10;
      queuedRuns[idx] = Math.round(num(row.q) * 10) / 10;
    }

    const runRows = this.db
      .prepare(
        `SELECT CAST((ended_at - ?) / ? AS INTEGER) AS idx,
                SUM(status = 'completed') AS c, SUM(status = 'failed') AS f
         FROM runs WHERE ended_at >= ? AND ended_at < ? AND status IN ('completed', 'failed') GROUP BY idx`,
      )
      .all(input.from, bucketMs, input.from, input.to) as Row[];
    for (const row of runRows) {
      const idx = num(row.idx);
      if (idx < 0 || idx >= count) continue;
      completed[idx] = num(row.c);
      failed[idx] = num(row.f);
    }

    const tokenRows = this.db
      .prepare(
        `SELECT CAST((ts - ?) / ? AS INTEGER) AS idx, provider, model_id,
                SUM(input_tokens) AS i, SUM(output_tokens) AS o, SUM(cost_usd) AS c
         FROM usage_events WHERE ts >= ? AND ts < ? GROUP BY idx, provider, model_id`,
      )
      .all(input.from, bucketMs, input.from, input.to) as Row[];
    const seriesMap = new Map<
      string,
      { provider: string; modelId: string; input: number[]; output: number[]; costUsd: number[] }
    >();
    for (const row of tokenRows) {
      const idx = num(row.idx);
      if (idx < 0 || idx >= count) continue;
      const key = `${str(row.provider)}/${str(row.model_id)}`;
      let series = seriesMap.get(key);
      if (!series) {
        series = {
          provider: str(row.provider),
          modelId: str(row.model_id),
          input: zeros(),
          output: zeros(),
          costUsd: zeros(),
        };
        seriesMap.set(key, series);
      }
      series.input[idx] = num(row.i);
      series.output[idx] = num(row.o);
      series.costUsd[idx] = num(row.c);
    }
    const tokenSeries = [...seriesMap.values()].sort(
      (a, b) =>
        b.input.reduce((n, v) => n + v, 0) +
        b.output.reduce((n, v) => n + v, 0) -
        (a.input.reduce((n, v) => n + v, 0) + a.output.reduce((n, v) => n + v, 0)),
    );

    return {
      from: input.from,
      to: input.to,
      bucketMs,
      buckets,
      activeRuns,
      queuedRuns,
      completed,
      failed,
      tokenSeries,
      totals: this.usageRange({ from: input.from, to: input.to }).totals,
    };
  }

  /** 清理细粒度流水与采样（与 trace 保留期同口径）。 */
  pruneMetrics(before: number): { usageRemoved: number; samplesRemoved: number } {
    const usage = this.db.prepare("DELETE FROM usage_events WHERE ts < ?").run(before);
    const samples = this.db.prepare("DELETE FROM service_samples WHERE ts < ?").run(before);
    return { usageRemoved: Number(usage.changes), samplesRemoved: Number(samples.changes) };
  }
}
