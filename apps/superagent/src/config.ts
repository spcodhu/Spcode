/**
 * 非密钥业务配置：config.json 原子写 + 环境变量缺省覆盖。
 * 密钥绝不进此文件（配置中心加密管理）。
 */

import { join } from "node:path";
import { readJsonFile, writeJsonFileAtomic } from "@spcode/shared/node";
import { DEFAULT_SUPERAGENT_CONFIG, type SuperAgentConfig, sanitizeSuperAgentConfig } from "@spcode/shared/superagent";

function validateConfigFile(value: unknown): { version: 1; config: Partial<SuperAgentConfig> } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as { version?: unknown; config?: unknown };
  if (record.version !== 1 || !record.config || typeof record.config !== "object" || Array.isArray(record.config)) {
    return null;
  }
  return { version: 1, config: record.config as Partial<SuperAgentConfig> };
}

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

export class ConfigStore {
  private readonly file: string;
  private current: SuperAgentConfig;

  constructor(baseDir: string) {
    this.file = join(baseDir, "config.json");
    const loaded = readJsonFile(this.file, validateConfigFile);
    this.current = sanitizeSuperAgentConfig({
      ...DEFAULT_SUPERAGENT_CONFIG,
      ...loaded?.config,
      ...(loaded?.config?.allowedChats === undefined
        ? { allowedChats: envList(process.env.SPCODE_SUPERAGENT_ALLOWED_CHATS) }
        : {}),
      ...(loaded?.config?.authorizedOperators === undefined
        ? { authorizedOperators: envList(process.env.SPCODE_SUPERAGENT_AUTHORIZED_OPERATORS) }
        : {}),
      ...(loaded?.config?.publicUrl === undefined && process.env.SPCODE_PUBLIC_URL
        ? { publicUrl: process.env.SPCODE_PUBLIC_URL }
        : {}),
      ...(loaded?.config?.concurrency === undefined && process.env.SPCODE_CONCURRENCY
        ? { concurrency: Number(process.env.SPCODE_CONCURRENCY) }
        : {}),
      ...(process.env.SPCODE_TRACE_FULL_TEXT === "1" ? { traceFullText: true } : {}),
    });
  }

  get(): SuperAgentConfig {
    return structuredClone(this.current);
  }

  set(patch: Partial<SuperAgentConfig>): SuperAgentConfig {
    this.current = sanitizeSuperAgentConfig({ ...this.current, ...patch });
    writeJsonFileAtomic(this.file, { version: 1, config: this.current }, { mode: 0o600 });
    return this.get();
  }

  public(): SuperAgentConfig & { configFile: string } {
    return { ...this.get(), configFile: this.file };
  }
}
