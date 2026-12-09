/** Super-agent 受控 Pi 插件协议；DSH/Cordis 包不通过这些类型宣称兼容。 */

export const SUPERAGENT_PLUGIN_API_VERSION = 1 as const;

export const SUPERAGENT_PLUGIN_CAPABILITIES = ["tools", "skills", "prompts", "context.append"] as const;
export type SuperAgentPluginCapability = (typeof SUPERAGENT_PLUGIN_CAPABILITIES)[number];

export interface SuperAgentPluginManifest {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  pi?: {
    extensions?: unknown;
    skills?: unknown;
    prompts?: unknown;
  };
  spcode?: {
    superagent?: {
      apiVersion: number;
      capabilities: SuperAgentPluginCapability[];
      displayName?: string;
      description?: string;
    };
  };
}

export interface SuperAgentPluginRecord {
  id: string;
  name: string;
  version: string;
  source: string;
  /** 不可变安装目录，只有控制面可写入；子进程仅读取 */
  path: string;
  digest: string;
  capabilities: SuperAgentPluginCapability[];
  enabled: boolean;
  status: "ready" | "error";
  error: string | null;
  installedAt: number;
  updatedAt: number;
}

export interface SuperAgentPluginPackageSnapshot {
  id: string;
  version: string;
  path: string;
  digest: string;
  capabilities: SuperAgentPluginCapability[];
}

export interface SuperAgentPluginSnapshot {
  revision: number;
  packages: SuperAgentPluginPackageSnapshot[];
}

export const EMPTY_SUPERAGENT_PLUGIN_SNAPSHOT: SuperAgentPluginSnapshot = { revision: 0, packages: [] };

export function sanitizePluginCapabilities(input: unknown): SuperAgentPluginCapability[] {
  if (!Array.isArray(input)) return [];
  return [
    ...new Set(
      input.filter((item): item is SuperAgentPluginCapability =>
        (SUPERAGENT_PLUGIN_CAPABILITIES as readonly unknown[]).includes(item),
      ),
    ),
  ];
}

export function pluginDisplayName(record: Pick<SuperAgentPluginRecord, "name" | "id">): string {
  return record.name.trim() || record.id;
}
