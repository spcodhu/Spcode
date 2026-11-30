import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { PublicPrincipal, PublicRole } from "./public-security.js";

const SESSION_TTL_MS = 12 * 60 * 60_000;
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_DURATION_MS = 5 * 60_000;
const INITIAL_ADMIN_ID = "usr_initial_admin";

export interface AccountUser {
  id: string;
  username: string;
  displayName: string;
  roles: PublicRole[];
  status: "ACTIVE" | "DISABLED";
  mustChangePassword: boolean;
  lastLoginAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface AccountAuthentication {
  token: string;
  principal: PublicPrincipal;
  user: AccountUser;
}

export interface InitialAdminCredential {
  username: string;
  password: string;
  generated: boolean;
}

export class AccountAuthError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AccountAuthError";
  }
}

interface UserRow {
  id: string;
  username: string;
  username_normalized: string;
  display_name: string;
  password_hash: string;
  roles_json: string;
  status: "ACTIVE" | "DISABLED";
  must_change_password: number;
  failed_attempts: number;
  locked_until: number | null;
  password_changed_at: number | null;
  last_login_at: number | null;
  created_at: number;
  updated_at: number;
}

function normalizeUsername(value: string): string {
  return value.trim().toLocaleLowerCase("en-US");
}

function validateUsername(value: string): string {
  const username = value.trim();
  if (username.length < 2 || username.length > 64 || !/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(username)) {
    throw new AccountAuthError(400, "INVALID_USERNAME", "用户名需为 2–64 位字母、数字或 ._-，且不能以符号开头");
  }
  return username;
}

function validatePassword(value: string): void {
  if (value.length < 12 || value.length > 128 || Buffer.byteLength(value, "utf8") > 512) {
    throw new AccountAuthError(400, "WEAK_PASSWORD", "密码长度需为 12–128 个字符");
  }
}

function generatedPassword(): string {
  return randomBytes(18).toString("base64url");
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function deriveKey(password: string, salt: Buffer, keyLength: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, { N: 32_768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, derived) => {
      if (error) reject(error);
      else resolve(derived);
    });
  });
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await deriveKey(password, salt, 64);
  return `scrypt$32768$8$1$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parts = encoded.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt" || parts[1] !== "32768" || parts[2] !== "8" || parts[3] !== "1") {
    return false;
  }
  const saltValue = parts[4]!;
  const hashValue = parts[5]!;
  const expected = Buffer.from(hashValue, "base64url");
  const actual = await deriveKey(password, Buffer.from(saltValue, "base64url"), expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function roles(value: unknown): PublicRole[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value.filter((role): role is PublicRole => role === "viewer" || role === "operator" || role === "admin"),
    ),
  ];
}

function userFromRow(row: UserRow): AccountUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    roles: roles(JSON.parse(row.roles_json)),
    status: row.status,
    mustChangePassword: Number(row.must_change_password) === 1,
    lastLoginAt: row.last_login_at === null ? null : Number(row.last_login_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function migrateAccountSchema(db: DatabaseSync): void {
  const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  if (version > 8) throw new Error(`控制面数据库版本 ${version} 高于当前程序支持的版本 8`);
  if (version >= 7) return;
  if (version !== 6) throw new Error("账号认证 schema 需要从 v6 迁移");
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      CREATE TABLE account_users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        username_normalized TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        roles_json TEXT NOT NULL,
        status TEXT NOT NULL,
        must_change_password INTEGER NOT NULL DEFAULT 1,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER,
        password_changed_at INTEGER,
        last_login_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX account_users_status_idx ON account_users(status);
      CREATE TABLE account_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES account_users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX account_sessions_user_idx ON account_sessions(user_id);
      CREATE INDEX account_sessions_expiry_idx ON account_sessions(expires_at);
      PRAGMA user_version = 7;
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export class AccountAuthService {
  constructor(
    private readonly db: DatabaseSync,
    private readonly options: { initialAdminPassword?: string; initialAdminUsername?: string } = {},
  ) {}

  async initialize(): Promise<InitialAdminCredential | null> {
    const count = this.db.prepare("SELECT COUNT(*) AS n FROM account_users").get() as { n: number };
    if (Number(count.n) > 0) return null;
    const username = validateUsername(
      this.options.initialAdminUsername ?? process.env.SPCODE_ADMIN_USERNAME?.trim() ?? "admin",
    );
    const supplied = this.options.initialAdminPassword ?? process.env.SPCODE_ADMIN_INITIAL_PASSWORD;
    const password = supplied ?? generatedPassword();
    validatePassword(password);
    const now = Date.now();
    const passwordHash = await hashPassword(password);
    const result = this.db
      .prepare(
        `INSERT INTO account_users(
          id, username, username_normalized, display_name, password_hash, roles_json, status,
          must_change_password, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?) ON CONFLICT(id) DO NOTHING`,
      )
      .run(INITIAL_ADMIN_ID, username, normalizeUsername(username), "Super Admin", passwordHash, '["admin"]', now, now);
    if (Number(result.changes) !== 1) return null;
    this.audit("system", "account.initial_admin_created", { username });
    return { username, password, generated: supplied === undefined };
  }

  async login(usernameValue: string, password: string): Promise<AccountAuthentication> {
    const normalized = normalizeUsername(usernameValue);
    const row = this.db.prepare("SELECT * FROM account_users WHERE username_normalized = ?").get(normalized) as
      | UserRow
      | undefined;
    if (!row) {
      await hashPassword(password.slice(0, 512));
      this.audit("anonymous", "account.login_failed", { username: normalized.slice(0, 64) });
      throw new AccountAuthError(401, "INVALID_CREDENTIALS", "账号或密码错误");
    }
    const now = Date.now();
    const locked = Number(row.locked_until ?? 0) > now;
    const validPassword = await verifyPassword(password, row.password_hash);
    const valid = row.status === "ACTIVE" && !locked && validPassword;
    if (!valid) {
      if (row.status === "ACTIVE" && !locked) {
        const failed = Number(row.failed_attempts) + 1;
        const lockUntil = failed >= MAX_FAILED_ATTEMPTS ? now + LOCK_DURATION_MS : null;
        this.db
          .prepare("UPDATE account_users SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?")
          .run(lockUntil ? 0 : failed, lockUntil, now, row.id);
      }
      this.audit(`account:${row.username}`, "account.login_failed", {});
      throw new AccountAuthError(401, "INVALID_CREDENTIALS", "账号或密码错误");
    }
    this.db
      .prepare(
        `UPDATE account_users SET failed_attempts = 0, locked_until = NULL, last_login_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, now, row.id);
    this.db.prepare("DELETE FROM account_sessions WHERE expires_at <= ?").run(now);
    const token = randomBytes(32).toString("base64url");
    this.db
      .prepare("INSERT INTO account_sessions(token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(tokenHash(token), row.id, now, now + SESSION_TTL_MS);
    this.audit(`account:${row.username}`, "account.login", {});
    const user = userFromRow({ ...row, last_login_at: now, updated_at: now });
    return { token, user, principal: this.principal(user) };
  }

  authenticate(token: string | undefined): PublicPrincipal | null {
    if (!token) return null;
    const hash = tokenHash(token);
    const row = this.db
      .prepare(
        `SELECT u.*, s.expires_at AS session_expires_at FROM account_sessions s
         JOIN account_users u ON u.id = s.user_id WHERE s.token_hash = ?`,
      )
      .get(hash) as (UserRow & { session_expires_at: number }) | undefined;
    if (!row) return null;
    if (Number(row.session_expires_at) <= Date.now() || row.status !== "ACTIVE") {
      this.db.prepare("DELETE FROM account_sessions WHERE token_hash = ?").run(hash);
      return null;
    }
    return this.principal(userFromRow(row));
  }

  me(userId: string): AccountUser {
    return userFromRow(this.userRow(userId));
  }

  logout(token: string | undefined): void {
    if (token) this.db.prepare("DELETE FROM account_sessions WHERE token_hash = ?").run(tokenHash(token));
  }

  async changePassword(userId: string, currentPassword: string, nextPassword: string): Promise<AccountAuthentication> {
    const row = this.userRow(userId);
    if (!(await verifyPassword(currentPassword, row.password_hash))) {
      throw new AccountAuthError(401, "INVALID_CREDENTIALS", "当前密码错误");
    }
    validatePassword(nextPassword);
    if (await verifyPassword(nextPassword, row.password_hash)) {
      throw new AccountAuthError(400, "PASSWORD_UNCHANGED", "新密码不能与当前密码相同");
    }
    const now = Date.now();
    const passwordHash = await hashPassword(nextPassword);
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `UPDATE account_users SET password_hash = ?, must_change_password = 0, failed_attempts = 0,
           locked_until = NULL, password_changed_at = ?, updated_at = ? WHERE id = ?`,
        )
        .run(passwordHash, now, now, userId);
      this.db.prepare("DELETE FROM account_sessions WHERE user_id = ?").run(userId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    const token = randomBytes(32).toString("base64url");
    this.db
      .prepare("INSERT INTO account_sessions(token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(tokenHash(token), userId, now, now + SESSION_TTL_MS);
    this.audit(`account:${row.username}`, "account.password_changed", {});
    const user = this.me(userId);
    return { token, user, principal: this.principal(user) };
  }

  listUsers(): AccountUser[] {
    const rows = this.db.prepare("SELECT * FROM account_users ORDER BY created_at").all() as unknown as UserRow[];
    return rows.map(userFromRow);
  }

  async createUser(
    input: { username: string; displayName?: string; role: PublicRole },
    actor: string,
  ): Promise<{ user: AccountUser; temporaryPassword: string }> {
    const username = validateUsername(input.username);
    const role = roles([input.role])[0];
    if (!role) throw new AccountAuthError(400, "INVALID_ROLE", "用户角色无效");
    const temporaryPassword = generatedPassword();
    const now = Date.now();
    const id = `usr_${randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO account_users(
          id, username, username_normalized, display_name, password_hash, roles_json, status,
          must_change_password, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?)`,
      )
      .run(
        id,
        username,
        normalizeUsername(username),
        input.displayName?.trim().slice(0, 100) || username,
        await hashPassword(temporaryPassword),
        JSON.stringify([role]),
        now,
        now,
      );
    this.audit(actor, "account.user_created", { userId: id, username, role });
    return { user: this.me(id), temporaryPassword };
  }

  setUserStatus(id: string, status: "ACTIVE" | "DISABLED", actor: string): AccountUser {
    const row = this.userRow(id);
    if (status === "DISABLED") this.assertNotLastAdmin(row);
    const now = Date.now();
    this.db.exec("BEGIN");
    try {
      this.db.prepare("UPDATE account_users SET status = ?, updated_at = ? WHERE id = ?").run(status, now, id);
      if (status === "DISABLED") this.db.prepare("DELETE FROM account_sessions WHERE user_id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.audit(actor, status === "ACTIVE" ? "account.user_enabled" : "account.user_disabled", { userId: id });
    return this.me(id);
  }

  setUserRole(id: string, role: PublicRole, actor: string): AccountUser {
    if (!roles([role]).length) throw new AccountAuthError(400, "INVALID_ROLE", "用户角色无效");
    const row = this.userRow(id);
    if (userFromRow(row).roles.includes("admin") && role !== "admin") this.assertNotLastAdmin(row);
    const now = Date.now();
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare("UPDATE account_users SET roles_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify([role]), now, id);
      this.db.prepare("DELETE FROM account_sessions WHERE user_id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.audit(actor, "account.user_role_changed", { userId: id, role });
    return this.me(id);
  }

  async resetPassword(id: string, actor: string): Promise<{ user: AccountUser; temporaryPassword: string }> {
    this.userRow(id);
    const temporaryPassword = generatedPassword();
    const now = Date.now();
    const passwordHash = await hashPassword(temporaryPassword);
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `UPDATE account_users SET password_hash = ?, must_change_password = 1, failed_attempts = 0,
           locked_until = NULL, password_changed_at = ?, updated_at = ? WHERE id = ?`,
        )
        .run(passwordHash, now, now, id);
      this.db.prepare("DELETE FROM account_sessions WHERE user_id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.audit(actor, "account.password_reset", { userId: id });
    return { user: this.me(id), temporaryPassword };
  }

  private userRow(id: string): UserRow {
    const row = this.db.prepare("SELECT * FROM account_users WHERE id = ?").get(id) as UserRow | undefined;
    if (!row) throw new AccountAuthError(404, "USER_NOT_FOUND", "用户不存在");
    return row;
  }

  private principal(user: AccountUser): PublicPrincipal {
    return {
      subject: user.id,
      roles: user.roles,
      issuer: "spcode-account",
      userId: user.id,
      username: user.username,
      mustChangePassword: user.mustChangePassword,
    };
  }

  private assertNotLastAdmin(row: UserRow): void {
    const user = userFromRow(row);
    if (user.status !== "ACTIVE" || !user.roles.includes("admin")) return;
    const activeAdmins = this.listUsers().filter(
      (candidate) => candidate.status === "ACTIVE" && candidate.roles.includes("admin"),
    );
    if (activeAdmins.length <= 1) {
      throw new AccountAuthError(409, "LAST_ADMIN_REQUIRED", "系统至少需要保留一个有效管理员");
    }
  }

  private audit(actor: string, action: string, detail: Record<string, unknown>): void {
    this.db
      .prepare(
        `INSERT INTO audit_log(work_item_id, actor_id, action, subject_hash, detail_json, created_at)
         VALUES (NULL, ?, ?, NULL, ?, ?)`,
      )
      .run(actor, action, JSON.stringify(detail), Date.now());
  }
}
