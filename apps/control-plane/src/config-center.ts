import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ConfigStore } from "./config.js";

export const INTEGRATION_SECRETS = [
  "SPCODE_GITHUB_TOKEN",
  "SPCODE_FEISHU_APP_ID",
  "SPCODE_FEISHU_APP_SECRET",
  "SPCODE_FEISHU_BOT_OPEN_ID",
  "SPCODE_CLOUDFLARE_API_TOKEN",
] as const;

export type IntegrationSecret = (typeof INTEGRATION_SECRETS)[number];
export type IntegrationSecretPatch = Partial<Record<IntegrationSecret, { value?: string; clear?: boolean }>>;

export class ConfigCenter {
  private readonly key: Buffer;

  constructor(
    private readonly db: DatabaseSync,
    baseDir: string,
    private readonly configuration: ConfigStore,
  ) {
    this.key = this.encryptionKey(baseDir);
  }

  getSecret(name: IntegrationSecret): string | undefined {
    if (this.readMetadata(`secret.disabled:${name}`)) return undefined;
    const stored = this.readMetadata<{ ciphertext: string }>(`secret:${name}`);
    if (stored) return this.decrypt(stored.ciphertext);
    return process.env[name]?.trim() || undefined;
  }

  feishuConfig(): { appId: string; appSecret: string; botOpenId: string } | null {
    const appId = this.getSecret("SPCODE_FEISHU_APP_ID");
    const appSecret = this.getSecret("SPCODE_FEISHU_APP_SECRET");
    const botOpenId = this.getSecret("SPCODE_FEISHU_BOT_OPEN_ID");
    return appId && appSecret && botOpenId ? { appId, appSecret, botOpenId } : null;
  }

  updateSecrets(patch: IntegrationSecretPatch, actor: string): void {
    const changed: string[] = [];
    this.db.exec("BEGIN");
    try {
      for (const [name, update] of Object.entries(patch) as Array<
        [IntegrationSecret, { value?: string; clear?: boolean }]
      >) {
        if (!INTEGRATION_SECRETS.includes(name)) throw new Error(`不支持的集成密钥：${name}`);
        if (update.clear) {
          this.deleteMetadata(`secret:${name}`);
          this.writeMetadata(`secret.disabled:${name}`, { disabled: true });
          changed.push(`${name}:clear`);
          continue;
        }
        if (update.value === undefined || update.value.trim() === "") continue;
        const ciphertext = this.encrypt(update.value.trim());
        this.writeMetadata(`secret:${name}`, { ciphertext });
        this.deleteMetadata(`secret.disabled:${name}`);
        changed.push(`${name}:set`);
      }
      if (changed.length) {
        const version = this.providerVersion() + 1;
        this.writeMetadata("provider.config.version", { version });
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (changed.length) this.audit(actor, "integration.secrets_updated", { fields: changed });
  }

  credentials(): {
    github: boolean;
    feishu: boolean;
    botIdentity: boolean;
    cloudflare: boolean;
  } {
    return {
      github: !!this.getSecret("SPCODE_GITHUB_TOKEN"),
      feishu: !!(this.getSecret("SPCODE_FEISHU_APP_ID") && this.getSecret("SPCODE_FEISHU_APP_SECRET")),
      botIdentity: !!this.getSecret("SPCODE_FEISHU_BOT_OPEN_ID"),
      cloudflare: !!this.getSecret("SPCODE_CLOUDFLARE_API_TOKEN"),
    };
  }

  publicConfig(): ReturnType<ConfigStore["public"]> & {
    providerConfig: {
      version: number;
      executors: Array<{ id: string; appliedVersion: number; updatedAt: number }>;
    };
  } {
    return {
      ...this.configuration.public(),
      credentials: this.credentials(),
      providerConfig: { version: this.providerVersion(), executors: this.executorSync() },
    };
  }

  executorConfig(): {
    version: number;
    nginxRoot: string;
    deploymentRoot: string;
    cloudflareApiToken?: string;
  } {
    const config = this.configuration.get();
    return {
      version: this.providerVersion(),
      nginxRoot: config.nginxRoot,
      deploymentRoot: config.deploymentRoot,
      cloudflareApiToken: this.getSecret("SPCODE_CLOUDFLARE_API_TOKEN"),
    };
  }

  recordExecutorSync(executorId: string, version: number): void {
    if (!Number.isSafeInteger(version) || version < 0 || version > this.providerVersion()) {
      throw new Error("Executor 配置确认版本无效");
    }
    this.writeMetadata(`executor.sync:${executorId}`, { appliedVersion: version, updatedAt: Date.now() });
  }

  private providerVersion(): number {
    return this.readMetadata<{ version: number }>("provider.config.version")?.version ?? 0;
  }

  private executorSync(): Array<{ id: string; appliedVersion: number; updatedAt: number }> {
    const rows = this.db
      .prepare("SELECT key, value FROM metadata WHERE key LIKE 'executor.sync:%'")
      .all() as unknown as Array<{
      key: string;
      value: string;
    }>;
    return rows.map((row) => {
      const value = JSON.parse(row.value) as { appliedVersion: number; updatedAt: number };
      return { id: row.key.slice("executor.sync:".length), ...value };
    });
  }

  private encryptionKey(baseDir: string): Buffer {
    mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    const configured = process.env.SPCODE_CONFIG_ENCRYPTION_KEY?.trim();
    if (configured) {
      const key = Buffer.from(configured, "base64url");
      if (key.length !== 32) throw new Error("SPCODE_CONFIG_ENCRYPTION_KEY 必须是 base64url 编码的 32 字节密钥");
      return key;
    }
    const file = join(baseDir, "config-encryption-key");
    if (existsSync(file)) {
      const key = Buffer.from(readFileSync(file, "utf8").trim(), "base64url");
      if (key.length !== 32) throw new Error("配置加密密钥文件无效");
      return key;
    }
    const key = randomBytes(32);
    writeFileSync(file, `${key.toString("base64url")}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(file, 0o600);
    return key;
  }

  private encrypt(value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return [
      "v1",
      iv.toString("base64url"),
      cipher.getAuthTag().toString("base64url"),
      encrypted.toString("base64url"),
    ].join(".");
  }

  private decrypt(value: string): string {
    const [version, iv, tag, encrypted] = value.split(".");
    if (version !== "v1" || !iv || !tag || !encrypted) throw new Error("配置密文格式无效");
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(encrypted, "base64url")), decipher.final()]).toString("utf8");
  }

  private readMetadata<T>(key: string): T | null {
    const row = this.db.prepare("SELECT value FROM metadata WHERE key = ?").get(key) as { value: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  private writeMetadata(key: string, value: unknown): void {
    this.db
      .prepare("INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, JSON.stringify(value));
  }

  private deleteMetadata(key: string): void {
    this.db.prepare("DELETE FROM metadata WHERE key = ?").run(key);
  }

  private audit(actor: string, action: string, detail: Record<string, unknown>): void {
    this.db
      .prepare(
        "INSERT INTO audit_log(work_item_id, actor_id, action, subject_hash, detail_json, created_at) VALUES (NULL, ?, ?, NULL, ?, ?)",
      )
      .run(actor, action, JSON.stringify(detail), Date.now());
  }
}
