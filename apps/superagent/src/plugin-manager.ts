import {
  type SuperAgentPluginCapability,
  type SuperAgentPluginManifest,
  type SuperAgentPluginRecord,
  type SuperAgentPluginSnapshot,
  sanitizePluginCapabilities,
} from "@spcode/shared/superagent-plugin";
import { defaultPluginsDir, installPluginPackage } from "./plugin-installer.js";
import type { SuperAgentStore } from "./store.js";

const REGISTRY_KEY = "plugins.registry.v1";

interface RegistryState {
  revision: number;
  records: SuperAgentPluginRecord[];
}

export interface PluginManagerOptions {
  baseDir: string;
  store: SuperAgentStore;
  onChange: () => void;
  now?: () => number;
  install?: typeof installPluginPackage;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function validateManifest(manifest: SuperAgentPluginManifest): SuperAgentPluginCapability[] {
  const declared = manifest.spcode?.superagent;
  if (declared && declared.apiVersion !== 1) {
    throw new Error(`不支持的 Super-agent 插件 API 版本：${declared.apiVersion}`);
  }
  const rawCapabilities =
    declared?.capabilities ??
    (manifest.pi?.extensions
      ? ["tools"]
      : [...(manifest.pi?.skills ? ["skills"] : []), ...(manifest.pi?.prompts ? ["prompts"] : [])]);
  if (declared && sanitizePluginCapabilities(rawCapabilities).length !== rawCapabilities.length) {
    throw new Error("插件声明了首版不支持的能力；Provider、压缩和任意上下文变换尚未开放");
  }
  const capabilities = sanitizePluginCapabilities(rawCapabilities);
  if (!capabilities.length) throw new Error("插件未声明任何首版可支持的 Pi 能力");
  return capabilities;
}

/** 全局插件事实源：SQLite 管启用与顺序，磁盘管不可变包，revision 管会话一致性。 */
export class PluginManager {
  private state: RegistryState;
  private queue: Promise<void> = Promise.resolve();
  private readonly pluginsDir: string;

  constructor(private readonly options: PluginManagerOptions) {
    this.pluginsDir = defaultPluginsDir(options.baseDir);
    this.state = options.store.getMetadata<RegistryState>(REGISTRY_KEY) ?? { revision: 1, records: [] };
    if (!Array.isArray(this.state.records) || !Number.isSafeInteger(this.state.revision)) {
      this.state = { revision: 1, records: [] };
    }
  }

  list(): SuperAgentPluginRecord[] {
    return clone(this.state.records);
  }

  snapshot(): SuperAgentPluginSnapshot {
    const packages = this.state.records
      .filter((record) => record.enabled)
      .map(({ id, version, path, digest, capabilities }) => ({ id, version, path, digest, capabilities }));
    return { revision: this.state.revision, packages };
  }

  install(source: string): Promise<SuperAgentPluginRecord> {
    return this.enqueue(async () => {
      const installed = await (this.options.install ?? installPluginPackage)(source, this.pluginsDir);
      const capabilities = validateManifest(installed.manifest);
      const now = this.options.now?.() ?? Date.now();
      const existingIndex = this.state.records.findIndex((record) => record.id === installed.manifest.name);
      const previous = existingIndex >= 0 ? this.state.records[existingIndex] : undefined;
      const record: SuperAgentPluginRecord = {
        id: installed.manifest.name,
        name: installed.manifest.spcode?.superagent?.displayName ?? installed.manifest.name,
        version: installed.manifest.version,
        source: source.trim(),
        path: installed.path,
        digest: installed.digest,
        capabilities,
        enabled: previous?.enabled ?? false,
        status: "ready",
        error: null,
        installedAt: previous?.installedAt ?? now,
        updatedAt: now,
      };
      if (existingIndex >= 0) this.state.records[existingIndex] = record;
      else this.state.records.push(record);
      if (record.enabled) this.bumpRevision();
      this.persist();
      return clone(record);
    });
  }

  setEnabled(id: string, enabled: boolean): Promise<SuperAgentPluginRecord> {
    return this.enqueue(async () => {
      const record = this.require(id);
      if (record.enabled === enabled) return clone(record);
      if (enabled && record.status === "error") throw new Error(record.error ?? "插件处于错误状态，不能启用");
      record.enabled = enabled;
      record.updatedAt = this.options.now?.() ?? Date.now();
      this.bumpRevision();
      this.persist();
      return clone(record);
    });
  }

  setOrder(ids: string[]): Promise<void> {
    return this.enqueue(async () => {
      const current = new Set(this.state.records.map((record) => record.id));
      if (ids.length !== current.size || new Set(ids).size !== ids.length || ids.some((id) => !current.has(id))) {
        throw new Error("插件排序必须包含全部且仅包含已安装插件");
      }
      const changed = ids.some((id, index) => this.state.records[index]?.id !== id);
      this.state.records = ids.map((id) => this.require(id));
      if (changed) {
        this.bumpRevision();
        this.persist();
      }
    });
  }

  remove(id: string): Promise<void> {
    return this.enqueue(async () => {
      const record = this.require(id);
      this.state.records = this.state.records.filter((candidate) => candidate.id !== id);
      if (record.enabled) this.bumpRevision();
      this.persist();
      // 安装目录有意保留：旧 revision 子进程可能仍在执行，后台 GC 需另证无引用。
    });
  }

  reportError(id: string, error: string | null): void {
    const record = this.state.records.find((candidate) => candidate.id === id);
    if (!record) return;
    record.status = error ? "error" : "ready";
    record.error = error;
    record.updatedAt = this.options.now?.() ?? Date.now();
    this.persist();
  }

  private require(id: string): SuperAgentPluginRecord {
    const record = this.state.records.find((candidate) => candidate.id === id);
    if (!record) throw new Error(`插件不存在：${id}`);
    return record;
  }

  private bumpRevision(): void {
    this.state.revision += 1;
    this.options.onChange();
  }

  private persist(): void {
    this.options.store.setMetadata(REGISTRY_KEY, this.state);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.queue.then(operation);
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }
}
