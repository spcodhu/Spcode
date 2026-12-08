/**
 * 系统设置：账号与角色 / IM 集成 / 模型与供应商 / 服务诊断。
 * 交互组件统一使用 Arco；Tailwind 仅负责布局。
 */

import {
  Alert,
  Badge,
  Button,
  Collapse,
  Empty,
  Form,
  Input,
  List,
  Menu,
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
  IconCloud,
  IconDashboard,
  IconMessage,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconUserGroup,
} from "@arco-design/web-react/icon";
import type { AccountUserWire } from "@spcode/shared/control-client";
import type { TraceSpan } from "@spcode/shared/superagent";
import { useCallback, useEffect, useState } from "react";
import { client } from "./api";
import { ImSection } from "./ImSettings";
import { SettingsPageHeader, SettingsPanel } from "./settings-ui";
import { useStore } from "./store";
import { ThemeToggle } from "./theme";

const SECTIONS = [
  { id: "accounts", label: "账号与角色", icon: IconUserGroup },
  { id: "im", label: "IM 集成", icon: IconMessage },
  { id: "models", label: "模型与供应商", icon: IconCloud },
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
  const [users, setUsers] = useState<AccountUserWire[]>([]);
  const [visible, setVisible] = useState(false);
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [role, setRole] = useState<Role>("operator");
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState("");

  const load = useCallback(() => {
    void client
      .adminUsers()
      .then((result) => setUsers(result.users))
      .catch((error) => showToast(messageOf(error)));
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
      <SettingsPanel title="账号列表" description={`${users.length} 个账号`} className="flush">
        <Table rowKey="id" columns={columns} data={users} pagination={false} scroll={{ x: 720 }} />
      </SettingsPanel>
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

type ProviderCatalogEntry = {
  provider: string;
  name: string;
  configured: boolean;
  models: Array<{ modelId: string; displayName: string }>;
};

function ModelsSection() {
  const showToast = useStore((state) => state.showToast);
  const loadModels = useStore((state) => state.loadModels);
  const [catalog, setCatalog] = useState<ProviderCatalogEntry[]>([]);
  const [provider, setProvider] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [defaultModel, setDefaultModel] = useState("");
  const [formError, setFormError] = useState("");
  const [keyTarget, setKeyTarget] = useState<ProviderCatalogEntry | null>(null);
  const [providerKey, setProviderKey] = useState("");

  const load = useCallback(() => {
    void client
      .adminModels<ProviderCatalogEntry[]>({ type: "models.catalog" })
      .then((result) => setCatalog(Array.isArray(result) ? result : []))
      .catch((error) => showToast(messageOf(error)));
    void client
      .adminConfig()
      .then((config) => {
        setDefaultModel(config.defaultModel ? `${config.defaultModel.provider}/${config.defaultModel.modelId}` : "");
      })
      .catch((error) => showToast(messageOf(error)));
  }, [showToast]);
  useEffect(load, [load]);

  const addProvider = async () => {
    if (!provider.trim() || !baseUrl.trim() || !apiKey.trim()) {
      setFormError("供应商标识、Base URL 和 API Key 均为必填项");
      return;
    }
    setFormError("");
    try {
      await client.adminModels({
        type: "models.addProvider",
        payload: {
          provider: provider.trim(),
          name: provider.trim(),
          baseUrl: baseUrl.trim(),
          api: "openai-completions",
          apiKey: apiKey.trim(),
        },
      });
      showToast("供应商已添加");
      setProvider("");
      setBaseUrl("");
      setApiKey("");
      load();
      void loadModels();
    } catch (error) {
      setFormError(messageOf(error));
    }
  };

  const saveProviderKey = async () => {
    if (!keyTarget || !providerKey.trim()) return;
    try {
      await client.adminModels({
        type: "auth.setApiKey",
        payload: { provider: keyTarget.provider, apiKey: providerKey.trim() },
      });
      showToast("密钥已保存");
      setProviderKey("");
      setKeyTarget(null);
      load();
      void loadModels();
    } catch (error) {
      showToast(messageOf(error));
    }
  };

  return (
    <div data-testid="settings-models">
      <SettingsPageHeader title="模型与供应商" description="配置数字员工使用的默认模型和 OpenAI 兼容供应商。" />
      <SettingsPanel title="默认模型" description="新建会话时默认使用，可在会话输入区单独切换。">
        <div className="flex flex-wrap gap-2">
          <Select
            data-testid="default-model"
            className="min-w-64 flex-1"
            placeholder="未设置"
            allowClear
            value={defaultModel || undefined}
            onChange={(value) => setDefaultModel(String(value ?? ""))}
            options={catalog.flatMap((entry) =>
              entry.models.map((model) => ({
                value: `${entry.provider}/${model.modelId}`,
                label: `${entry.name} · ${model.displayName}`,
              })),
            )}
          />
          <Button
            data-testid="save-default-model"
            type="primary"
            onClick={() => {
              const [providerId, modelId] = defaultModel.split("/");
              void client
                .adminPutConfig({ defaultModel: providerId && modelId ? { provider: providerId, modelId } : null })
                .then(() => showToast("默认模型已保存"))
                .catch((error) => showToast(messageOf(error)));
            }}
          >
            保存
          </Button>
        </div>
      </SettingsPanel>

      <SettingsPanel title="添加自定义供应商" description="接入 OpenAI 兼容协议；三项均为必填。">
        {formError && <Alert className="mb-4" type="error" content={formError} />}
        <Form layout="vertical" className="provider-form-grid">
          <Form.Item label="供应商标识" required>
            <Input data-testid="provider-id" placeholder="如 my-llm" value={provider} onChange={setProvider} />
          </Form.Item>
          <Form.Item label="Base URL" required>
            <Input data-testid="provider-base-url" placeholder="https://.../v1" value={baseUrl} onChange={setBaseUrl} />
          </Form.Item>
          <Form.Item label="API Key" required>
            <Input.Password
              data-testid="provider-api-key"
              placeholder="只写不回显"
              value={apiKey}
              onChange={setApiKey}
            />
          </Form.Item>
        </Form>
        <Button data-testid="add-provider" type="primary" icon={<IconPlus />} onClick={() => void addProvider()}>
          添加供应商
        </Button>
      </SettingsPanel>

      <SettingsPanel title="已配置供应商" description="更新密钥后立即刷新聊天页模型列表。">
        <List
          dataSource={catalog.filter((entry) => entry.configured)}
          noDataElement={<Empty description="还没有已配置密钥的供应商——添加后数字员工才能思考" />}
          render={(entry) => (
            <List.Item key={entry.provider}>
              <List.Item.Meta title={entry.name} description={`${entry.models.length} 个模型 · ${entry.provider}`} />
              <Button
                data-testid={`set-provider-key-${entry.provider}`}
                onClick={() => {
                  setProviderKey("");
                  setKeyTarget(entry);
                }}
              >
                设置密钥
              </Button>
            </List.Item>
          )}
        />
      </SettingsPanel>

      <Modal
        title={`为 ${keyTarget?.name ?? "供应商"} 设置 API Key`}
        visible={!!keyTarget}
        onCancel={() => setKeyTarget(null)}
        unmountOnExit
        onOk={saveProviderKey}
        okText="保存密钥"
        okButtonProps={{ disabled: !providerKey.trim() }}
      >
        <Form layout="vertical">
          <Form.Item label="API Key" required>
            <Input.Password
              data-testid="provider-key-input"
              value={providerKey}
              onChange={setProviderKey}
              placeholder="新密钥只写不回显"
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
  spanCount: number;
};
type UsageRow = { day: string; inputTokens: number; outputTokens: number; costUsd: number };
type LogEntry = { seq: number; ts: number; level: string; component: string; message: string };

function ServiceSection() {
  const showToast = useStore((state) => state.showToast);
  const [health, setHealth] = useState<Record<string, unknown> | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [logLevel, setLogLevel] = useState("all");
  const [traceQuery, setTraceQuery] = useState("");
  const [traces, setTraces] = useState<TraceResult[]>([]);
  const [spans, setSpans] = useState<TraceSpan[] | null>(null);
  const [usage, setUsage] = useState<UsageRow[]>([]);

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
    try {
      const result = await client.adminTraces(
        query.startsWith("cv_") ? { conversationId: query } : query.startsWith("run_") ? {} : { eventId: query },
      );
      setTraces(result.traces);
      if (query.startsWith("run_")) {
        const found = await client.adminTraceById(query).catch(() => ({ spans: [] }));
        setSpans(found.spans);
      }
    } catch (error) {
      showToast(messageOf(error));
    }
  };

  const usageColumns: TableColumnProps<UsageRow>[] = [
    { title: "日期", dataIndex: "day" },
    { title: "输入 tokens", dataIndex: "inputTokens", align: "right" },
    { title: "输出 tokens", dataIndex: "outputTokens", align: "right" },
    { title: "成本 USD", dataIndex: "costUsd", align: "right", render: (value) => Number(value).toFixed(4) },
  ];
  const filteredLogs = logLevel === "all" ? logs : logs.filter((entry) => entry.level === logLevel);

  return (
    <div data-testid="settings-service">
      <SettingsPageHeader title="服务诊断" description="查看运行指标、检索执行轨迹、分析用量并管理服务生命周期。" />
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
            onConfirm={() => client.adminPruneTraces(30).then((result) => showToast(`清理轨迹 ${result.removed} 条`))}
          >
            <Button data-testid="prune-traces">清理 30 天前轨迹</Button>
          </Popconfirm>
        </Space>
      </SettingsPanel>

      <SettingsPanel
        title="Trace 搜索"
        extra={<Typography.Text type="secondary">飞书 eventId / 会话 id / 轮次 id</Typography.Text>}
      >
        <div className="trace-search-row">
          <Input
            data-testid="trace-search-input"
            placeholder="ev_... / cv_... / run_..."
            value={traceQuery}
            onChange={setTraceQuery}
            onPressEnter={() => void searchTraces()}
          />
          <Button
            data-testid="trace-search-button"
            type="primary"
            icon={<IconSearch />}
            onClick={() => void searchTraces()}
          >
            搜索
          </Button>
        </div>
        <div className="mt-3" data-testid="trace-results">
          <List
            dataSource={traces}
            render={(trace) => (
              <List.Item
                key={trace.runId}
                className="cursor-pointer"
                onClick={() => void client.adminTraceById(trace.runId).then((result) => setSpans(result.spans))}
              >
                <Space wrap>
                  <Typography.Text code>{trace.runId}</Typography.Text>
                  <Tag color={trace.status === "completed" ? "green" : "arcoblue"}>{trace.status}</Tag>
                  <Typography.Text type="secondary">{trace.spanCount} spans</Typography.Text>
                  {trace.feishuEventId && <Typography.Text type="secondary">{trace.feishuEventId}</Typography.Text>}
                </Space>
              </List.Item>
            )}
          />
        </div>
        {spans && (
          <Collapse className="mt-3" data-testid="trace-spans">
            {spans.map((span) => (
              <Collapse.Item
                key={span.spanId}
                name={span.spanId}
                header={`${new Date(span.ts).toLocaleTimeString()} · ${span.stage} · ${span.event}${span.durationMs === undefined ? "" : ` · ${span.durationMs}ms`}`}
              >
                <pre className="overflow-x-auto text-xs text-neutral-400">
                  {JSON.stringify(span.data ?? {}, null, 2)}
                </pre>
              </Collapse.Item>
            ))}
          </Collapse>
        )}
      </SettingsPanel>

      <SettingsPanel title="用量（近 14 天）" className="flush">
        <Table rowKey="day" size="small" columns={usageColumns} data={usage} pagination={false} />
      </SettingsPanel>

      <SettingsPanel
        title="实时日志"
        extra={
          <Space>
            <Select
              data-testid="log-level-filter"
              value={logLevel}
              onChange={(value) => setLogLevel(String(value))}
              options={[
                { value: "all", label: "全部级别" },
                { value: "info", label: "info" },
                { value: "warn", label: "warn" },
                { value: "error", label: "error" },
                { value: "debug", label: "debug" },
              ]}
            />
            <Button data-testid="refresh-logs" icon={<IconRefresh />} onClick={load}>
              刷新
            </Button>
          </Space>
        }
      >
        <div className="log-panel" data-testid="log-lines">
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
      </SettingsPanel>
    </div>
  );
}

export function SettingsApp({ route }: { route: string }) {
  const current = (SECTIONS.find((section) => route.includes(section.id))?.id ?? "service") as SectionId;
  const currentLabel = SECTIONS.find((section) => section.id === current)?.label ?? "系统设置";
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
        <div className="settings-nav-title">工作区管理</div>
        <Menu
          selectedKeys={[current]}
          onClickMenuItem={(key) => {
            location.hash = `#/settings/${key}`;
          }}
        >
          {SECTIONS.map((section) => {
            const NavIcon = section.icon;
            return (
              <Menu.Item key={section.id} data-testid={`settings-tab-${section.id}`}>
                <span className="settings-nav-item">
                  <NavIcon />
                  <span>{section.label}</span>
                </span>
              </Menu.Item>
            );
          })}
        </Menu>
      </aside>
      <div className="settings-workspace">
        <header className="settings-topbar">
          <span>{currentLabel}</span>
          <ThemeToggle />
        </header>
        <main className="settings-main">
          <div className="settings-content">
            {current === "accounts" && <AccountsSection />}
            {current === "im" && <ImSection />}
            {current === "models" && <ModelsSection />}
            {current === "service" && <ServiceSection />}
          </div>
        </main>
      </div>
    </div>
  );
}
