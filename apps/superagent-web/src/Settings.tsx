/**
 * 系统设置：账号与角色 / IM 集成 / 模型与供应商 / 服务诊断。
 * 交互组件统一使用 Arco；Tailwind 仅负责布局。
 */

import {
  Alert,
  Badge,
  Button,
  Collapse,
  Form,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Table,
  type TableColumnProps,
  Tag,
  Typography,
} from "@arco-design/web-react";
import {
  IconArrowLeft,
  IconClose,
  IconCloud,
  IconDashboard,
  IconEye,
  IconMessage,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconUserGroup,
} from "@arco-design/web-react/icon";
import type { CatalogProvider, ModelCatalogSyncStatus } from "@spcode/shared";
import type { AccountUserWire } from "@spcode/shared/control-client";
import type { TraceSpan } from "@spcode/shared/superagent";
import { useCallback, useEffect, useRef, useState } from "react";
import { client } from "./api";
import { ImSection } from "./ImSettings";
import { ModelSettings } from "./ModelSettings";
import { PluginSettings } from "./PluginSettings";
import { readCache, refreshCache, SETTINGS_KEYS, writeCache } from "./settings-cache";
import { SettingsPageHeader, SettingsPanel, SettingsSkeleton } from "./settings-ui";
import { useStore } from "./store";
import { ThemeToggle } from "./theme";

const SECTIONS = [
  { id: "accounts", label: "账号与角色", icon: IconUserGroup },
  { id: "im", label: "IM 集成", icon: IconMessage },
  { id: "models", label: "模型与供应商", icon: IconCloud },
  { id: "plugins", label: "插件", icon: IconPlus },
  { id: "service", label: "服务诊断", icon: IconDashboard },
] as const;

type SectionId = (typeof SECTIONS)[number]["id"];
type Role = "viewer" | "operator" | "admin";

const ROLE_OPTIONS = [
  { value: "viewer", label: "viewer（只读）" },
  { value: "operator", label: "operator（派活/裁决）" },
  { value: "admin", label: "admin（管理）" },
];

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function AccountsSection() {
  const showToast = useStore((state) => state.showToast);
  // 有缓存时首帧直接渲染缓存内容，后台刷新回填；无缓存才显示骨架屏
  const cached = readCache<AccountUserWire[]>(SETTINGS_KEYS.accounts);
  const [users, setUsers] = useState<AccountUserWire[]>(cached ?? []);
  const [loading, setLoading] = useState(!cached);
  const [visible, setVisible] = useState(false);
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [role, setRole] = useState<Role>("operator");
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState("");

  const load = useCallback(() => {
    void refreshCache(SETTINGS_KEYS.accounts, () => client.adminUsers())
      .then((result) => setUsers(result.users))
      .catch((error) => showToast(messageOf(error)))
      .finally(() => setLoading(false));
  }, [showToast]);
  useEffect(load, [load]);

  const create = async () => {
    if (!username.trim()) {
      setFormError("请输入用户名");
      return;
    }
    setCreating(true);
    setFormError("");
    try {
      const result = await client.adminCreateUser({
        username: username.trim(),
        displayName: displayName.trim() || undefined,
        role,
      });
      showToast(`已创建 ${result.user.username}，一次性密码：${result.temporaryPassword}`);
      setUsername("");
      setDisplayName("");
      setVisible(false);
      load();
    } catch (error) {
      setFormError(messageOf(error));
    } finally {
      setCreating(false);
    }
  };

  const columns: TableColumnProps<AccountUserWire>[] = [
    {
      title: "用户",
      dataIndex: "username",
      render: (_, user) => (
        <div data-testid={`user-${user.username}`}>
          <div>{user.displayName || user.username}</div>
          <Typography.Text type="secondary" className="text-xs">
            {user.username}
          </Typography.Text>
          {user.mustChangePassword && (
            <Tag className="ml-2" size="small" color="gold">
              待改密
            </Tag>
          )}
        </div>
      ),
    },
    {
      title: "角色",
      dataIndex: "roles",
      width: 210,
      render: (_, user) => (
        <Select
          aria-label={`编辑 ${user.username} 的角色`}
          value={user.roles[0] ?? "viewer"}
          options={ROLE_OPTIONS}
          onChange={(value) => void client.adminUpdateUser(user.id, { role: String(value) }).then(load)}
        />
      ),
    },
    {
      title: "状态",
      dataIndex: "status",
      width: 110,
      render: (_, user) => (
        <Badge
          status={user.status === "ACTIVE" ? "success" : "default"}
          text={user.status === "ACTIVE" ? "启用" : "禁用"}
        />
      ),
    },
    {
      title: "操作",
      dataIndex: "id",
      width: 190,
      render: (_, user) => (
        <Space>
          <Popconfirm
            title={`重置 ${user.username} 的密码？`}
            onConfirm={async () => {
              const result = await client.adminResetPassword(user.id);
              showToast(`一次性密码：${result.temporaryPassword}`);
              load();
            }}
          >
            <Button type="text" size="small">
              重置密码
            </Button>
          </Popconfirm>
          <Popconfirm
            title={user.status === "ACTIVE" ? `禁用 ${user.username}？` : `启用 ${user.username}？`}
            onConfirm={() =>
              client.adminUpdateUser(user.id, { status: user.status === "ACTIVE" ? "DISABLED" : "ACTIVE" }).then(load)
            }
          >
            <Button type="text" size="small" status={user.status === "ACTIVE" ? "danger" : undefined}>
              {user.status === "ACTIVE" ? "禁用" : "启用"}
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <div data-testid="settings-accounts">
      <SettingsPageHeader
        title="账号与角色"
        description="管理控制台账号、角色与启停状态。viewer 只读，operator 可派活与裁决，admin 可管理系统。"
        actions={
          <Button data-testid="new-user" type="primary" icon={<IconPlus />} onClick={() => setVisible(true)}>
            新建用户
          </Button>
        }
      />
      {loading ? (
        <SettingsSkeleton />
      ) : (
        <SettingsPanel title="账号列表" description={`${users.length} 个账号`} className="flush">
          <Table rowKey="id" columns={columns} data={users} pagination={false} scroll={{ x: 720 }} />
        </SettingsPanel>
      )}
      <Modal
        title="新建用户"
        visible={visible}
        onCancel={() => setVisible(false)}
        unmountOnExit
        footer={
          <Space>
            <Button onClick={() => setVisible(false)}>取消</Button>
            <Button data-testid="create-user" type="primary" loading={creating} onClick={() => void create()}>
              创建用户
            </Button>
          </Space>
        }
      >
        {formError && <Alert className="mb-4" type="error" content={formError} />}
        <Form layout="vertical">
          <Form.Item label="用户名" required>
            <Input data-testid="new-username" value={username} onChange={setUsername} placeholder="登录用户名" />
          </Form.Item>
          <Form.Item label="显示名称">
            <Input data-testid="new-display-name" value={displayName} onChange={setDisplayName} placeholder="可选" />
          </Form.Item>
          <Form.Item label="角色" required>
            <Select
              data-testid="new-role"
              value={role}
              options={ROLE_OPTIONS}
              onChange={(value) => setRole(value as Role)}
            />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}

type TraceResult = {
  runId: string;
  conversationId: string;
  feishuEventId: string | null;
  status: string;
  startedAt: number;
  endedAt: number | null;
  spanCount: number;
};
type UsageRow = { day: string; inputTokens: number; outputTokens: number; costUsd: number };
type LogEntry = { seq: number; ts: number; level: string; component: string; message: string };
type TraceFilter = { conversationId?: string; eventId?: string };

/** 服务诊断缓存载荷：首帧快速回填；常驻轮询只刷新 health 与 usage。 */
interface ServiceCache {
  health: Record<string, unknown> | null;
  usage: UsageRow[];
  traces: TraceResult[];
}

const LOG_POLL_MS = 3000;
const LOG_TAIL = 200;
const LOG_MAX = 500;

const TRACE_STATUS_COLOR: Record<string, string> = {
  completed: "green",
  failed: "red",
  running: "arcoblue",
  waiting_confirmation: "gold",
  queued: "gray",
  interrupted: "orangered",
  cancelled: "gray",
};

function formatDuration(startedAt: number, endedAt: number | null): string {
  if (endedAt === null) return "—";
  const ms = Math.max(endedAt - startedAt, 0);
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function ServiceSection() {
  const showToast = useStore((state) => state.showToast);
  const serviceRevision = useStore((state) => state.serviceRevision);
  const cached = readCache<ServiceCache>(SETTINGS_KEYS.service);
  const [health, setHealth] = useState<Record<string, unknown> | null>(cached?.health ?? null);
  const [usage, setUsage] = useState<UsageRow[]>(cached?.usage ?? []);
  const [traces, setTraces] = useState<TraceResult[]>(cached?.traces ?? []);
  const [loading, setLoading] = useState(!cached);
  const [traceQuery, setTraceQuery] = useState("");
  const [traceFilter, setTraceFilter] = useState<TraceFilter>({});
  const [spanRunId, setSpanRunId] = useState<string | null>(null);
  const [spans, setSpans] = useState<TraceSpan[]>([]);
  const [spansLoading, setSpansLoading] = useState(false);
  const [logsVisible, setLogsVisible] = useState(false);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [logLevel, setLogLevel] = useState("all");
  const [logsRefresh, setLogsRefresh] = useState(0);
  const logSeqRef = useRef(0);
  const logBoxRef = useRef<HTMLDivElement | null>(null);

  // 常驻轮询只拉 health + usage；trace 列表事件驱动，日志与 span 详情弹窗内按需加载
  const load = useCallback(() => {
    void refreshCache(SETTINGS_KEYS.service, async () => {
      const [nextHealth, nextUsage] = await Promise.all([
        client.adminHealth().catch(() => null),
        client.adminUsage(14).catch(() => ({ usage: [] as UsageRow[] })),
      ]);
      const previous = readCache<ServiceCache>(SETTINGS_KEYS.service);
      return { health: nextHealth, usage: nextUsage.usage, traces: previous?.traces ?? [] };
    })
      .then((data) => {
        setHealth(data.health);
        setUsage(data.usage);
      })
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => {
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [load]);

  // trace 列表：进入默认拉最近 50 条；WSS run.updated（serviceRevision）驱动刷新，不做定时轮询
  // biome-ignore lint/correctness/useExhaustiveDependencies: serviceRevision 是刻意的刷新触发信号，effect 体内不引用
  useEffect(() => {
    let alive = true;
    void client
      .adminTraces({ ...traceFilter, limit: 50 })
      .then((result) => {
        if (!alive) return;
        setTraces(result.traces);
        if (!traceFilter.conversationId && !traceFilter.eventId) {
          const previous = readCache<ServiceCache>(SETTINGS_KEYS.service);
          writeCache(SETTINGS_KEYS.service, {
            health: previous?.health ?? null,
            usage: previous?.usage ?? [],
            traces: result.traces,
          });
        }
      })
      .catch((error) => {
        if (alive) showToast(messageOf(error));
      });
    return () => {
      alive = false;
    };
  }, [traceFilter, serviceRevision, showToast]);

  const openSpans = useCallback(
    (runId: string) => {
      setSpanRunId(runId);
      setSpansLoading(true);
      void client
        .adminTraceById(runId)
        .then((result) => setSpans(result.spans))
        .catch((error) => {
          setSpans([]);
          showToast(messageOf(error));
        })
        .finally(() => setSpansLoading(false));
    },
    [showToast],
  );

  const searchTraces = () => {
    const query = traceQuery.trim();
    if (query.startsWith("run_")) {
      openSpans(query);
      return;
    }
    setTraceFilter(query.startsWith("cv_") ? { conversationId: query } : query ? { eventId: query } : {});
  };

  // 实时日志：弹窗打开才拉取（首次全量，之后每 3 秒增量），关闭即停
  // biome-ignore lint/correctness/useExhaustiveDependencies: logsRefresh 是手动刷新的触发信号，effect 体内不引用
  useEffect(() => {
    if (!logsVisible) return;
    let alive = true;
    void client
      .adminLogs({ tail: LOG_TAIL })
      .then((result) => {
        if (!alive) return;
        logSeqRef.current = result.entries.length ? result.entries[result.entries.length - 1]!.seq : 0;
        setLogs(result.entries);
      })
      .catch(() => {});
    const timer = setInterval(() => {
      void client
        .adminLogs({ after: logSeqRef.current, tail: LOG_TAIL })
        .then((result) => {
          if (!alive || !result.entries.length) return;
          logSeqRef.current = result.entries[result.entries.length - 1]!.seq;
          setLogs((current) => [...current, ...result.entries].slice(-LOG_MAX));
        })
        .catch(() => {});
    }, LOG_POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [logsVisible, logsRefresh]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: logs/logLevel/logsVisible 仅作内容变化信号驱动吸底
  useEffect(() => {
    const box = logBoxRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [logs, logLevel, logsVisible]);

  const usageColumns: TableColumnProps<UsageRow>[] = [
    { title: "日期", dataIndex: "day" },
    { title: "输入 tokens", dataIndex: "inputTokens", align: "right" },
    { title: "输出 tokens", dataIndex: "outputTokens", align: "right" },
    { title: "成本 USD", dataIndex: "costUsd", align: "right", render: (value) => Number(value).toFixed(4) },
  ];
  const traceColumns: TableColumnProps<TraceResult>[] = [
    {
      title: "轮次",
      dataIndex: "runId",
      width: 230,
      render: (_, trace) => (
        <Typography.Text code className="text-xs">
          {trace.runId}
        </Typography.Text>
      ),
    },
    {
      title: "状态",
      dataIndex: "status",
      width: 140,
      render: (_, trace) => <Tag color={TRACE_STATUS_COLOR[trace.status] ?? "arcoblue"}>{trace.status}</Tag>,
    },
    { title: "Spans", dataIndex: "spanCount", width: 70, align: "right" },
    {
      title: "开始时间",
      dataIndex: "startedAt",
      width: 165,
      render: (value) => new Date(Number(value)).toLocaleString(),
    },
    {
      title: "耗时",
      key: "duration",
      width: 80,
      align: "right",
      render: (_, trace) => formatDuration(trace.startedAt, trace.endedAt),
    },
    {
      title: "飞书 eventId",
      dataIndex: "feishuEventId",
      width: 190,
      render: (_, trace) =>
        trace.feishuEventId ? (
          <Typography.Text type="secondary" className="text-xs">
            {trace.feishuEventId}
          </Typography.Text>
        ) : (
          <Typography.Text type="secondary">—</Typography.Text>
        ),
    },
    {
      title: "操作",
      key: "actions",
      width: 100,
      render: (_, trace) => (
        <Button
          data-testid={`trace-view-${trace.runId}`}
          type="text"
          size="small"
          onClick={() => openSpans(trace.runId)}
        >
          查看日志
        </Button>
      ),
    },
  ];
  const filteredLogs = logLevel === "all" ? logs : logs.filter((entry) => entry.level === logLevel);

  return (
    <div data-testid="settings-service">
      <SettingsPageHeader title="服务诊断" description="查看运行指标、检索执行轨迹、分析用量并管理服务生命周期。" />
      {loading && !health ? (
        <SettingsSkeleton />
      ) : (
        <>
          <section className="metric-grid">
            {[
              ["执行中", health?.activeRuns ?? 0],
              ["排队", health?.queuedRuns ?? 0],
              ["子进程", health?.children ?? 0],
              ["Outbox 积压", health?.outboxBacklog ?? 0],
            ].map(([label, value]) => (
              <div className="settings-panel" key={String(label)}>
                <div className="settings-panel-body">
                  <div className="metric-label">{String(label)}</div>
                  <div className="metric-value">{String(value)}</div>
                </div>
              </div>
            ))}
          </section>
          <SettingsPanel title="服务操作" description="清理和重启均需要二次确认；重启会中断在途轮次。">
            <Space wrap>
              <Popconfirm
                title="重启服务？"
                content="在途轮次会标记中断。"
                onConfirm={() => client.adminRestart().then(() => showToast("重启中…"))}
              >
                <Button data-testid="restart-service" status="warning">
                  重启服务
                </Button>
              </Popconfirm>
              <Popconfirm
                title="清理 30 天前产物？"
                onConfirm={() =>
                  client.adminPruneArtifacts(30).then((result) => showToast(`清理产物 ${result.removed} 个`))
                }
              >
                <Button data-testid="prune-artifacts">清理 30 天前产物</Button>
              </Popconfirm>
              <Popconfirm
                title="清理 30 天前轨迹？"
                onConfirm={() =>
                  client.adminPruneTraces(30).then((result) => showToast(`清理轨迹 ${result.removed} 条`))
                }
              >
                <Button data-testid="prune-traces">清理 30 天前轨迹</Button>
              </Popconfirm>
            </Space>
          </SettingsPanel>

          <SettingsPanel
            title="Trace 搜索"
            description="默认展示最近 50 条轮次，轮次事件自动刷新；输入 run_ 直接打开日志。"
            extra={
              <Button
                data-testid="refresh-traces"
                icon={<IconRefresh />}
                onClick={() => setTraceFilter({ ...traceFilter })}
              >
                刷新
              </Button>
            }
          >
            <div className="trace-search-row">
              <Input
                data-testid="trace-search-input"
                placeholder="ev_... / cv_... / run_...（空 = 全部）"
                value={traceQuery}
                onChange={setTraceQuery}
                onPressEnter={searchTraces}
              />
              <Button data-testid="trace-search-button" type="primary" icon={<IconSearch />} onClick={searchTraces}>
                搜索
              </Button>
            </div>
            <div className="mt-3" data-testid="trace-results">
              <Table
                rowKey="runId"
                size="small"
                columns={traceColumns}
                data={traces}
                pagination={false}
                scroll={{ x: 980 }}
              />
            </div>
          </SettingsPanel>

          <SettingsPanel title="用量（近 14 天）" className="flush">
            <Table rowKey="day" size="small" columns={usageColumns} data={usage} pagination={false} />
          </SettingsPanel>

          <SettingsPanel
            title="实时日志"
            description="按需加载：打开窗口后才拉取并每 3 秒增量刷新，关闭即停止，不占常驻带宽。"
          >
            <Button data-testid="open-logs" icon={<IconEye />} onClick={() => setLogsVisible(true)}>
              查看实时日志
            </Button>
          </SettingsPanel>
        </>
      )}
      <Modal
        title={
          <span className="drawer-title">
            执行轨迹 <code>{spanRunId}</code>
          </span>
        }
        visible={spanRunId !== null}
        style={{ width: 680 }}
        footer={null}
        unmountOnExit
        onCancel={() => setSpanRunId(null)}
        closeIcon={<IconClose data-testid="trace-spans-close" aria-label="关闭执行轨迹" />}
      >
        <div className="trace-modal-toolbar">
          <Typography.Text type="secondary">{spans.length} 个 span</Typography.Text>
          <Button
            size="small"
            icon={<IconRefresh />}
            loading={spansLoading}
            onClick={() => spanRunId && openSpans(spanRunId)}
          >
            刷新
          </Button>
        </div>
        <div data-testid="trace-spans" className="trace-panel">
          {spans.length ? (
            <Collapse>
              {spans.map((span) => (
                <Collapse.Item
                  key={span.spanId}
                  name={span.spanId}
                  header={
                    <span className="trace-row">
                      <time>{new Date(span.ts).toLocaleTimeString()}</time>
                      <strong>{span.stage}</strong>
                      <span>{span.event}</span>
                      {span.durationMs !== undefined && <small>{span.durationMs}ms</small>}
                    </span>
                  }
                >
                  <pre className="trace-data">{JSON.stringify(span.data ?? {}, null, 2)}</pre>
                </Collapse.Item>
              ))}
            </Collapse>
          ) : (
            <div className="empty-inline">{spansLoading ? "加载中…" : "暂无轨迹"}</div>
          )}
        </div>
      </Modal>
      <Modal
        title="实时日志"
        visible={logsVisible}
        style={{ width: 860 }}
        footer={null}
        unmountOnExit
        onCancel={() => setLogsVisible(false)}
        closeIcon={<IconClose data-testid="logs-close" aria-label="关闭实时日志" />}
      >
        <div className="trace-modal-toolbar">
          <Select
            data-testid="log-level-filter"
            value={logLevel}
            onChange={(value) => setLogLevel(String(value))}
            style={{ width: 140 }}
            options={[
              { value: "all", label: "全部级别" },
              { value: "info", label: "info" },
              { value: "warn", label: "warn" },
              { value: "error", label: "error" },
              { value: "debug", label: "debug" },
            ]}
          />
          <Button data-testid="refresh-logs" icon={<IconRefresh />} onClick={() => setLogsRefresh((key) => key + 1)}>
            刷新
          </Button>
        </div>
        <div className="log-panel log-panel-tall" data-testid="log-lines" ref={logBoxRef}>
          {filteredLogs.map((entry) => (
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
          {!filteredLogs.length && <Typography.Text type="secondary">暂无匹配日志</Typography.Text>}
        </div>
      </Modal>
    </div>
  );
}

export function SettingsApp({ route }: { route: string }) {
  const current = (SECTIONS.find((section) => route.includes(section.id))?.id ?? "service") as SectionId;
  const currentLabel = SECTIONS.find((section) => section.id === current)?.label ?? "系统设置";

  // 进入设置页即预取核心配置数据（IM/模型），点开任一 Section 首帧命中缓存
  useEffect(() => {
    void refreshCache(SETTINGS_KEYS.im, async () => {
      const [status, config] = await Promise.all([client.adminImStatus(), client.adminConfig()]);
      return { status, credentials: config.credentials };
    }).catch(() => {});
    void refreshCache(SETTINGS_KEYS.models, async () => {
      const [catalog, config, syncStatus] = await Promise.all([
        client.adminModels<CatalogProvider[]>({ type: "models.catalog" }),
        client.adminConfig(),
        client.adminModels<ModelCatalogSyncStatus>({ type: "models.catalogSyncStatus" }),
      ]);
      return { catalog: Array.isArray(catalog) ? catalog : [], config, syncStatus };
    }).catch(() => {});
  }, []);

  return (
    <div className="settings-layout">
      <aside className="settings-sidebar">
        <div className="settings-sidebar-header">
          <Button
            data-testid="back-to-chat"
            type="text"
            icon={<IconArrowLeft />}
            aria-label="返回对话"
            onClick={() => {
              location.hash = "#/";
            }}
          />
          <strong>系统设置</strong>
        </div>
        <nav className="settings-nav" aria-label="设置分区">
          {SECTIONS.map((section) => {
            const NavIcon = section.icon;
            const active = current === section.id;
            return (
              <button
                key={section.id}
                type="button"
                data-testid={`settings-tab-${section.id}`}
                aria-current={active ? "page" : undefined}
                className={`settings-nav-button ${active ? "active" : ""}`}
                onClick={() => {
                  location.hash = `#/settings/${section.id}`;
                }}
              >
                <NavIcon />
                <span>{section.label}</span>
              </button>
            );
          })}
        </nav>
      </aside>
      <div className="settings-workspace">
        <header className="settings-topbar">
          <span className="settings-breadcrumb">
            <span>系统设置</span>
            <span className="settings-breadcrumb-sep">/</span>
            <strong>{currentLabel}</strong>
          </span>
          <ThemeToggle />
        </header>
        <main className="settings-main">
          <div className="settings-content">
            {current === "accounts" && <AccountsSection />}
            {current === "im" && <ImSection />}
            {current === "models" && <ModelSettings />}
            {current === "plugins" && <PluginSettings />}
            {current === "service" && <ServiceSection />}
          </div>
        </main>
      </div>
    </div>
  );
}
