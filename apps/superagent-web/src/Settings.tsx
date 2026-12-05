/**
 * 系统设置：账号与角色 / IM 集成 / 模型与供应商 / 服务诊断（日志·trace 搜索·用量·清理·重启）。
 * IM 等配置全部收在这里，聊天主界面保持干净。
 */

import type { AccountUserWire } from "@spcode/shared/control-client";
import type { TraceSpan } from "@spcode/shared/superagent";
import { useCallback, useEffect, useState } from "react";
import { client } from "./api";
import { useStore } from "./store";

const SECTIONS = [
  { id: "accounts", label: "账号与角色" },
  { id: "im", label: "IM 集成" },
  { id: "models", label: "模型与供应商" },
  { id: "service", label: "服务诊断" },
] as const;

type SectionId = (typeof SECTIONS)[number]["id"];

function AccountsSection() {
  const showToast = useStore((s) => s.showToast);
  const [users, setUsers] = useState<AccountUserWire[]>([]);
  const [username, setUsername] = useState("");
  const [role, setRole] = useState("operator");
  const load = useCallback(() => {
    void client
      .adminUsers()
      .then((result) => setUsers(result.users))
      .catch(() => {});
  }, []);
  useEffect(load, [load]);

  const create = async () => {
    try {
      const result = await client.adminCreateUser({ username, role });
      showToast(`已创建 ${result.user.username}，一次性密码：${result.temporaryPassword}`);
      setUsername("");
      load();
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <div data-testid="settings-accounts">
      <div className="mb-4 flex gap-2">
        <input
          data-testid="new-username"
          className="rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-1.5 text-sm text-neutral-100"
          placeholder="新用户名"
          value={username}
          onChange={(event) => setUsername(event.target.value)}
        />
        <select
          data-testid="new-role"
          className="rounded-lg border border-neutral-700 bg-neutral-800 px-2 py-1.5 text-sm text-neutral-300"
          value={role}
          onChange={(event) => setRole(event.target.value)}
        >
          <option value="viewer">viewer（只读）</option>
          <option value="operator">operator（派活/裁决）</option>
          <option value="admin">admin（管理）</option>
        </select>
        <button
          type="button"
          data-testid="create-user"
          onClick={() => void create()}
          className="rounded-lg bg-blue-600 px-4 py-1.5 text-sm text-white"
        >
          创建
        </button>
      </div>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-neutral-500">
            <th className="py-2">用户</th>
            <th>角色</th>
            <th>状态</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {users.map((user) => (
            <tr key={user.id} className="border-t border-neutral-800" data-testid={`user-${user.username}`}>
              <td className="py-2 text-neutral-200">
                {user.username}
                {user.mustChangePassword && <span className="ml-2 text-[10px] text-amber-400">待改密</span>}
              </td>
              <td>
                <select
                  className="rounded border border-neutral-700 bg-neutral-800 px-1 py-0.5 text-xs text-neutral-300"
                  value={user.roles[0] ?? "viewer"}
                  onChange={(event) => void client.adminUpdateUser(user.id, { role: event.target.value }).then(load)}
                >
                  <option value="viewer">viewer</option>
                  <option value="operator">operator</option>
                  <option value="admin">admin</option>
                </select>
              </td>
              <td className="text-xs text-neutral-400">{user.status}</td>
              <td className="space-x-2 text-xs">
                <button
                  type="button"
                  className="text-blue-400 hover:underline"
                  onClick={() =>
                    void client
                      .adminResetPassword(user.id)
                      .then((result) => showToast(`一次性密码：${result.temporaryPassword}`))
                  }
                >
                  重置密码
                </button>
                <button
                  type="button"
                  className="text-neutral-400 hover:underline"
                  onClick={() =>
                    void client
                      .adminUpdateUser(user.id, { status: user.status === "ACTIVE" ? "DISABLED" : "ACTIVE" })
                      .then(load)
                  }
                >
                  {user.status === "ACTIVE" ? "禁用" : "启用"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ImSection() {
  const showToast = useStore((s) => s.showToast);
  const [status, setStatus] = useState<Awaited<ReturnType<typeof client.adminImStatus>> | null>(null);
  const [appId, setAppId] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [botOpenId, setBotOpenId] = useState("");
  const [chats, setChats] = useState("");
  const [operators, setOperators] = useState("");
  const load = useCallback(() => {
    void client
      .adminImStatus()
      .then((result) => {
        setStatus(result);
        setChats(result.allowedChats.join(", "));
        setOperators(result.authorizedOperators.join(", "));
      })
      .catch(() => {});
  }, []);
  useEffect(load, [load]);

  const saveSecrets = async () => {
    const patch: Record<string, { value?: string; clear?: boolean }> = {};
    if (appId.trim()) patch.SPCODE_FEISHU_APP_ID = { value: appId.trim() };
    if (appSecret.trim()) patch.SPCODE_FEISHU_APP_SECRET = { value: appSecret.trim() };
    if (botOpenId.trim()) patch.SPCODE_FEISHU_BOT_OPEN_ID = { value: botOpenId.trim() };
    await client.adminSecrets(patch);
    setAppId("");
    setAppSecret("");
    setBotOpenId("");
    showToast("密钥已保存（只写不回显）");
    load();
  };

  const saveAllowlist = async () => {
    await client.adminPutConfig({
      allowedChats: chats
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
      authorizedOperators: operators
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    });
    showToast("授权白名单已保存");
    load();
  };

  const allowOne = async (chatId: string, operatorOpenId: string) => {
    const nextChats = [...new Set([...(status?.allowedChats ?? []), chatId])];
    const nextOperators = [...new Set([...(status?.authorizedOperators ?? []), operatorOpenId])];
    await client.adminPutConfig({ allowedChats: nextChats, authorizedOperators: nextOperators });
    showToast("已加白");
    load();
  };

  return (
    <div data-testid="settings-im" className="space-y-6">
      <div className="flex items-center gap-3 text-sm">
        <span className={`h-2 w-2 rounded-full ${status?.connected ? "bg-green-400" : "bg-neutral-600"}`} />
        <span className="text-neutral-300">
          {status?.connected ? "飞书长连接已建立" : status?.enabled ? "已配置，未连接" : "未配置飞书应用"}
        </span>
        <button
          type="button"
          data-testid="im-test"
          className="rounded border border-neutral-700 px-2 py-1 text-xs text-neutral-400"
          onClick={() => {
            const chatId = window.prompt("发送测试消息到 chatId（oc_...）");
            if (chatId)
              void client
                .adminImTest(chatId)
                .then((result) => showToast(result.ok ? "测试消息已发送" : `失败：${result.error}`));
          }}
        >
          发送测试消息
        </button>
      </div>
      <section>
        <h3 className="mb-2 text-xs font-medium text-neutral-400">应用密钥（只写不回显，留空保留原值）</h3>
        <div className="grid grid-cols-3 gap-2">
          <input
            data-testid="feishu-app-id"
            className="rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-1.5 text-sm text-neutral-100"
            placeholder="App ID"
            value={appId}
            onChange={(event) => setAppId(event.target.value)}
          />
          <input
            data-testid="feishu-app-secret"
            type="password"
            className="rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-1.5 text-sm text-neutral-100"
            placeholder="App Secret"
            value={appSecret}
            onChange={(event) => setAppSecret(event.target.value)}
          />
          <input
            data-testid="feishu-bot-open-id"
            className="rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-1.5 text-sm text-neutral-100"
            placeholder="Bot Open ID（ou_...）"
            value={botOpenId}
            onChange={(event) => setBotOpenId(event.target.value)}
          />
        </div>
        <button
          type="button"
          data-testid="save-secrets"
          onClick={() => void saveSecrets()}
          className="mt-2 rounded-lg bg-blue-600 px-4 py-1.5 text-sm text-white"
        >
          保存密钥
        </button>
      </section>
      <section>
        <h3 className="mb-2 text-xs font-medium text-neutral-400">授权白名单（英文逗号分隔）</h3>
        <textarea
          data-testid="allowed-chats"
          rows={2}
          className="w-full rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-2 text-sm text-neutral-100"
          placeholder="授权群 chatId：oc_..."
          value={chats}
          onChange={(event) => setChats(event.target.value)}
        />
        <textarea
          data-testid="authorized-operators"
          rows={2}
          className="mt-2 w-full rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-2 text-sm text-neutral-100"
          placeholder="授权操作人 openId：ou_..."
          value={operators}
          onChange={(event) => setOperators(event.target.value)}
        />
        <button
          type="button"
          data-testid="save-allowlist"
          onClick={() => void saveAllowlist()}
          className="mt-2 rounded-lg bg-blue-600 px-4 py-1.5 text-sm text-white"
        >
          保存白名单
        </button>
      </section>
      <section>
        <h3 className="mb-2 text-xs font-medium text-neutral-400">最近未授权消息（一键加白）</h3>
        <div className="space-y-1" data-testid="unauthorized-list">
          {(status?.recentUnauthorized ?? []).map((event) => (
            <div
              key={event.eventId}
              className="flex items-center gap-2 rounded-lg border border-neutral-800 bg-neutral-900 px-3 py-1.5 text-xs"
            >
              <span className="text-neutral-400">{event.chatId}</span>
              <span className="text-neutral-500">{event.operatorOpenId}</span>
              <span className="truncate text-neutral-600">{event.snippet}</span>
              <button
                type="button"
                data-testid={`allow-${event.eventId}`}
                className="ml-auto shrink-0 text-blue-400 hover:underline"
                onClick={() => void allowOne(event.chatId, event.operatorOpenId)}
              >
                加白
              </button>
            </div>
          ))}
          {(status?.recentUnauthorized ?? []).length === 0 && <p className="text-xs text-neutral-600">暂无</p>}
        </div>
      </section>
    </div>
  );
}

function ModelsSection() {
  const showToast = useStore((s) => s.showToast);
  const loadModels = useStore((s) => s.loadModels);
  const [catalog, setCatalog] = useState<
    Array<{
      provider: string;
      name: string;
      configured: boolean;
      models: Array<{ modelId: string; displayName: string }>;
    }>
  >([]);
  const [provider, setProvider] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [defaultModel, setDefaultModel] = useState("");
  const load = useCallback(() => {
    void client
      .adminModels<typeof catalog>({ type: "models.catalog" })
      .then((result) => setCatalog(Array.isArray(result) ? result : []))
      .catch(() => {});
    void client.adminConfig().then((config) => {
      setDefaultModel(config.defaultModel ? `${config.defaultModel.provider}/${config.defaultModel.modelId}` : "");
    });
  }, []);
  useEffect(load, [load]);

  const addProvider = async () => {
    try {
      await client.adminModels({
        type: "models.addProvider",
        payload: { provider, name: provider, baseUrl, api: "openai-completions", apiKey },
      });
      showToast("供应商已添加");
      setProvider("");
      setBaseUrl("");
      setApiKey("");
      load();
      void loadModels();
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <div data-testid="settings-models" className="space-y-6">
      <section>
        <h3 className="mb-2 text-xs font-medium text-neutral-400">默认模型（新会话使用）</h3>
        <div className="flex gap-2">
          <select
            data-testid="default-model"
            className="rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-1.5 text-sm text-neutral-100"
            value={defaultModel}
            onChange={(event) => setDefaultModel(event.target.value)}
          >
            <option value="">未设置</option>
            {catalog.flatMap((entry) =>
              entry.models.map((model) => (
                <option key={`${entry.provider}/${model.modelId}`} value={`${entry.provider}/${model.modelId}`}>
                  {entry.name} · {model.displayName}
                </option>
              )),
            )}
          </select>
          <button
            type="button"
            data-testid="save-default-model"
            className="rounded-lg bg-blue-600 px-4 py-1.5 text-sm text-white"
            onClick={() => {
              const [p, m] = defaultModel.split("/");
              void client
                .adminPutConfig({ defaultModel: p && m ? { provider: p, modelId: m } : null })
                .then(() => showToast("默认模型已保存"));
            }}
          >
            保存
          </button>
        </div>
      </section>
      <section>
        <h3 className="mb-2 text-xs font-medium text-neutral-400">添加自定义供应商（OpenAI 兼容协议）</h3>
        <div className="grid grid-cols-3 gap-2">
          <input
            data-testid="provider-id"
            className="rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-1.5 text-sm text-neutral-100"
            placeholder="供应商标识（如 my-llm）"
            value={provider}
            onChange={(event) => setProvider(event.target.value)}
          />
          <input
            data-testid="provider-base-url"
            className="rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-1.5 text-sm text-neutral-100"
            placeholder="Base URL（https://.../v1）"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
          />
          <input
            data-testid="provider-api-key"
            type="password"
            className="rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-1.5 text-sm text-neutral-100"
            placeholder="API Key"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
          />
        </div>
        <button
          type="button"
          data-testid="add-provider"
          onClick={() => void addProvider()}
          className="mt-2 rounded-lg bg-blue-600 px-4 py-1.5 text-sm text-white"
        >
          添加供应商
        </button>
      </section>
      <section>
        <h3 className="mb-2 text-xs font-medium text-neutral-400">已配置供应商</h3>
        <div className="space-y-1">
          {catalog
            .filter((entry) => entry.configured)
            .map((entry) => (
              <div
                key={entry.provider}
                className="flex items-center gap-2 rounded-lg border border-neutral-800 bg-neutral-900 px-3 py-1.5 text-xs"
              >
                <span className="text-neutral-200">{entry.name}</span>
                <span className="text-neutral-500">{entry.models.length} 个模型</span>
                <button
                  type="button"
                  className="ml-auto text-blue-400 hover:underline"
                  onClick={() => {
                    const key = window.prompt(`为 ${entry.provider} 设置 API Key`);
                    if (key)
                      void client
                        .adminModels({ type: "auth.setApiKey", payload: { provider: entry.provider, apiKey: key } })
                        .then(() => {
                          showToast("密钥已保存");
                          load();
                          void loadModels();
                        });
                  }}
                >
                  设置密钥
                </button>
              </div>
            ))}
          {catalog.filter((entry) => entry.configured).length === 0 && (
            <p className="text-xs text-neutral-600">还没有已配置密钥的供应商——添加后数字员工才能思考。</p>
          )}
        </div>
      </section>
    </div>
  );
}

function ServiceSection() {
  const showToast = useStore((s) => s.showToast);
  const [health, setHealth] = useState<Record<string, unknown> | null>(null);
  const [logs, setLogs] = useState<
    Array<{ seq: number; ts: number; level: string; component: string; message: string }>
  >([]);
  const [traceQuery, setTraceQuery] = useState("");
  const [traces, setTraces] = useState<
    Array<{
      runId: string;
      conversationId: string;
      feishuEventId: string | null;
      status: string;
      startedAt: number;
      spanCount: number;
    }>
  >([]);
  const [spans, setSpans] = useState<TraceSpan[] | null>(null);
  const [usage, setUsage] = useState<
    Array<{ day: string; inputTokens: number; outputTokens: number; costUsd: number }>
  >([]);

  const load = useCallback(() => {
    void client
      .adminHealth()
      .then(setHealth)
      .catch(() => {});
    void client
      .adminLogs({ tail: 200 })
      .then((result) => setLogs(result.entries))
      .catch(() => {});
    void client
      .adminUsage(14)
      .then((result) => setUsage(result.usage))
      .catch(() => {});
  }, []);
  useEffect(() => {
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [load]);

  const searchTraces = async () => {
    const query = traceQuery.trim();
    const result = await client.adminTraces(
      query.startsWith("cv_") ? { conversationId: query } : query.startsWith("run_") ? {} : { eventId: query },
    );
    setTraces(result.traces);
    if (query.startsWith("run_")) {
      const found = await client.adminTraceById(query).catch(() => ({ spans: [] }));
      setSpans(found.spans);
    }
  };

  return (
    <div data-testid="settings-service" className="space-y-6">
      <section className="grid grid-cols-4 gap-3">
        {[
          ["执行中", health?.activeRuns ?? 0],
          ["排队", health?.queuedRuns ?? 0],
          ["子进程", health?.children ?? 0],
          ["Outbox 积压", health?.outboxBacklog ?? 0],
        ].map(([label, value]) => (
          <div key={String(label)} className="rounded-xl border border-neutral-800 bg-neutral-900 p-3">
            <p className="text-[11px] text-neutral-500">{String(label)}</p>
            <p className="text-xl font-semibold text-neutral-100">{String(value)}</p>
          </div>
        ))}
      </section>
      <section className="flex gap-2">
        <button
          type="button"
          data-testid="restart-service"
          className="rounded-lg border border-amber-700 px-4 py-1.5 text-sm text-amber-300"
          onClick={() => {
            if (window.confirm("重启服务？在途轮次会标记中断。"))
              void client.adminRestart().then(() => showToast("重启中…"));
          }}
        >
          重启服务
        </button>
        <button
          type="button"
          data-testid="prune-artifacts"
          className="rounded-lg border border-neutral-700 px-4 py-1.5 text-sm text-neutral-300"
          onClick={() =>
            void client.adminPruneArtifacts(30).then((result) => showToast(`清理产物 ${result.removed} 个`))
          }
        >
          清理 30 天前产物
        </button>
        <button
          type="button"
          data-testid="prune-traces"
          className="rounded-lg border border-neutral-700 px-4 py-1.5 text-sm text-neutral-300"
          onClick={() => void client.adminPruneTraces(30).then((result) => showToast(`清理轨迹 ${result.removed} 条`))}
        >
          清理 30 天前轨迹
        </button>
      </section>
      <section>
        <h3 className="mb-2 text-xs font-medium text-neutral-400">Trace 搜索（飞书 eventId / 会话 id / 轮次 id）</h3>
        <div className="flex gap-2">
          <input
            data-testid="trace-search-input"
            className="flex-1 rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-1.5 text-sm text-neutral-100"
            placeholder="ev_... / cv_... / run_..."
            value={traceQuery}
            onChange={(event) => setTraceQuery(event.target.value)}
            onKeyDown={(event) => event.key === "Enter" && void searchTraces()}
          />
          <button
            type="button"
            data-testid="trace-search-button"
            onClick={() => void searchTraces()}
            className="rounded-lg bg-blue-600 px-4 py-1.5 text-sm text-white"
          >
            搜索
          </button>
        </div>
        <div className="mt-2 space-y-1" data-testid="trace-results">
          {traces.map((trace) => (
            <button
              type="button"
              key={trace.runId}
              className="flex w-full items-center gap-2 rounded-lg border border-neutral-800 bg-neutral-900 px-3 py-1.5 text-left text-xs"
              onClick={() => void client.adminTraceById(trace.runId).then((result) => setSpans(result.spans))}
            >
              <span className="text-neutral-300">{trace.runId.slice(0, 16)}</span>
              <span className="text-neutral-500">{trace.status}</span>
              <span className="text-neutral-600">{trace.spanCount} spans</span>
              {trace.feishuEventId && <span className="text-neutral-600">{trace.feishuEventId}</span>}
            </button>
          ))}
        </div>
        {spans && (
          <div
            className="mt-2 max-h-64 overflow-y-auto rounded-lg border border-neutral-800 bg-neutral-950 p-2"
            data-testid="trace-spans"
          >
            {spans.map((span) => (
              <div key={span.spanId} className="flex items-center gap-2 py-0.5 text-[11px]">
                <span className="text-neutral-600">{new Date(span.ts).toLocaleTimeString()}</span>
                <span className="font-medium text-neutral-300">{span.stage}</span>
                <span className="text-neutral-500">{span.event}</span>
                {span.durationMs !== undefined && <span className="text-neutral-600">{span.durationMs}ms</span>}
              </div>
            ))}
          </div>
        )}
      </section>
      <section>
        <h3 className="mb-2 text-xs font-medium text-neutral-400">用量（近 14 天）</h3>
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-neutral-500">
              <th className="py-1">日期</th>
              <th>输入 tokens</th>
              <th>输出 tokens</th>
              <th>成本 USD</th>
            </tr>
          </thead>
          <tbody>
            {usage.map((row) => (
              <tr key={row.day} className="border-t border-neutral-800 text-neutral-300">
                <td className="py-1">{row.day}</td>
                <td>{row.inputTokens}</td>
                <td>{row.outputTokens}</td>
                <td>{row.costUsd.toFixed(4)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section>
        <h3 className="mb-2 text-xs font-medium text-neutral-400">实时日志</h3>
        <div
          className="max-h-72 overflow-y-auto rounded-lg border border-neutral-800 bg-neutral-950 p-2 font-mono text-[11px]"
          data-testid="log-lines"
        >
          {logs.map((entry) => (
            <div
              key={entry.seq}
              className={
                entry.level === "error"
                  ? "text-red-400"
                  : entry.level === "warn"
                    ? "text-amber-400"
                    : "text-neutral-400"
              }
            >
              {new Date(entry.ts).toLocaleTimeString()} [{entry.component}] {entry.message}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

export function SettingsApp({ route }: { route: string }) {
  const current = (SECTIONS.find((section) => route.includes(section.id))?.id ?? "service") as SectionId;
  return (
    <div className="flex h-screen bg-neutral-950 text-neutral-100">
      <aside className="w-56 shrink-0 border-r border-neutral-800 bg-neutral-900 p-3">
        <a href="#/" className="mb-4 block text-sm font-semibold text-neutral-100" data-testid="back-to-chat">
          ← 返回对话
        </a>
        <p className="mb-2 px-2 text-[11px] text-neutral-600">系统设置</p>
        {SECTIONS.map((section) => (
          <a
            key={section.id}
            href={`#/settings/${section.id}`}
            data-testid={`settings-tab-${section.id}`}
            className={`mb-1 block rounded-lg px-3 py-2 text-sm ${
              current === section.id ? "bg-neutral-800 text-neutral-100" : "text-neutral-400 hover:bg-neutral-800/50"
            }`}
          >
            {section.label}
          </a>
        ))}
      </aside>
      <main className="flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-4xl">
          {current === "accounts" && <AccountsSection />}
          {current === "im" && <ImSection />}
          {current === "models" && <ModelsSection />}
          {current === "service" && <ServiceSection />}
        </div>
      </main>
    </div>
  );
}
