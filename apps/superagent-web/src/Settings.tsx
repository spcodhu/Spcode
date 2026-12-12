/**
 * 系统设置：服务大盘 / Trace 与日志 / 账号与角色 / IM 集成 / 模型与供应商 / 插件。
 * 交互组件统一使用 Arco；Tailwind 仅负责布局。
 */

import {
  Alert,
  Badge,
  Button,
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
  IconCloud,
  IconDashboard,
  IconHistory,
  IconMessage,
  IconPlus,
  IconSettings,
  IconUserGroup,
} from "@arco-design/web-react/icon";
import type { CatalogProvider, ModelCatalogSyncStatus } from "@spcode/shared";
import type { AccountUserWire } from "@spcode/shared/control-client";
import { useCallback, useEffect, useState } from "react";
import { client } from "./api";
import { ContextSettings } from "./ContextSettings";
import { ImSection } from "./ImSettings";
import { ModelSettings } from "./ModelSettings";
import { PluginSettings } from "./PluginSettings";
import { ServiceDashboard } from "./ServiceDashboard";
import { readCache, refreshCache, SETTINGS_KEYS } from "./settings-cache";
import { SettingsPageHeader, SettingsPanel, SettingsSkeleton } from "./settings-ui";
import { useStore } from "./store";
import { TracesSettings } from "./TracesSettings";
import { ThemeToggle } from "./theme";

const SECTIONS = [
  { id: "service", label: "服务大盘", icon: IconDashboard },
  { id: "traces", label: "Trace 与日志", icon: IconHistory },
  { id: "accounts", label: "账号与角色", icon: IconUserGroup },
  { id: "im", label: "IM 集成", icon: IconMessage },
  { id: "context", label: "上下文与压缩", icon: IconSettings },
  { id: "models", label: "模型与供应商", icon: IconCloud },
  { id: "plugins", label: "插件", icon: IconPlus },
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

export function SettingsApp({ route }: { route: string }) {
  const current = (SECTIONS.find((section) => route.includes(section.id))?.id ?? "service") as SectionId;
  const currentLabel = SECTIONS.find((section) => section.id === current)?.label ?? "系统设置";

  // 进入设置页即预取核心配置数据（IM/模型），点开任一 Section 首帧命中缓存
  useEffect(() => {
    void refreshCache(SETTINGS_KEYS.im, async () => {
      const [status, config] = await Promise.all([client.adminImStatus(), client.adminConfig()]);
      return { status, credentials: config.credentials, receiveAllGroupMessages: config.receiveAllGroupMessages };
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
            {current === "service" && <ServiceDashboard />}
            {current === "traces" && <TracesSettings />}
            {current === "accounts" && <AccountsSection />}
            {current === "im" && <ImSection />}
            {current === "context" && <ContextSettings />}
            {current === "models" && <ModelSettings />}
            {current === "plugins" && <PluginSettings />}
          </div>
        </main>
      </div>
    </div>
  );
}
