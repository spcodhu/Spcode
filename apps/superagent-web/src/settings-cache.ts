/**
 * 设置页数据缓存（stale-while-revalidate）：
 * - 切 tab / 重进设置页时先读缓存同步渲染，后台刷新回填，消灭白屏重载。
 * - inflight 去重：同一 key 并发刷新只发一次请求（预取与 Section 挂载复用同一 Promise）。
 * - 写操作成功后由调用方刷新写回；WSS 变更事件与 logout 使其失效。
 */

interface CacheEntry {
  data: unknown;
  loadedAt: number;
}

export const SETTINGS_KEYS = {
  im: "settings.im",
  models: "settings.models",
  accounts: "settings.accounts",
  plugins: "settings.plugins",
  service: "settings.service",
  traces: "settings.traces",
  context: "settings.context",
} as const;

const entries = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<unknown>>();

export function readCache<T>(key: string): T | undefined {
  return entries.get(key)?.data as T | undefined;
}

export function writeCache<T>(key: string, data: T): void {
  entries.set(key, { data, loadedAt: Date.now() });
}

/** 后台刷新并写缓存；并发调用共享同一个 Promise。 */
export function refreshCache<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
  const pending = inflight.get(key);
  if (pending) return pending as Promise<T>;
  const promise = (async () => {
    const data = await fetcher();
    entries.set(key, { data, loadedAt: Date.now() });
    return data;
  })().finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, promise);
  return promise;
}

export function invalidateCache(...keys: string[]): void {
  for (const key of keys) entries.delete(key);
}

export function clearCache(): void {
  entries.clear();
  inflight.clear();
}
