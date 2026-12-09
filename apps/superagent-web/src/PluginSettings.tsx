import {
  Alert,
  Button,
  Drawer,
  Empty,
  Form,
  Input,
  List,
  Modal,
  Popconfirm,
  Space,
  Switch,
  Tag,
  Typography,
} from "@arco-design/web-react";
import { IconArrowDown, IconArrowUp, IconPlus, IconRefresh } from "@arco-design/web-react/icon";
import type { SuperAgentPluginRecord, SuperAgentPluginSnapshot } from "@spcode/shared/superagent-plugin";
import { useCallback, useEffect, useState } from "react";
import { client } from "./api";
import { readCache, refreshCache, SETTINGS_KEYS } from "./settings-cache";
import { SettingsPageHeader, SettingsPanel, SettingsSkeleton } from "./settings-ui";
import { useStore } from "./store";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 缓存载荷：插件列表 + 启用快照。 */
interface PluginsCache {
  plugins: SuperAgentPluginRecord[];
  snapshot: SuperAgentPluginSnapshot;
}

export function PluginSettings() {
  const showToast = useStore((state) => state.showToast);
  const pluginsRevision = useStore((state) => state.pluginsRevision);
  // 有缓存时首帧直接渲染缓存内容，后台刷新回填；无缓存才显示骨架屏
  const cached = readCache<PluginsCache>(SETTINGS_KEYS.plugins);
  const [plugins, setPlugins] = useState<SuperAgentPluginRecord[]>(cached?.plugins ?? []);
  const [snapshot, setSnapshot] = useState<SuperAgentPluginSnapshot>(cached?.snapshot ?? { revision: 0, packages: [] });
  const [loading, setLoading] = useState(!cached);
  const [source, setSource] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmSource, setConfirmSource] = useState("");
  const [detail, setDetail] = useState<SuperAgentPluginRecord | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await refreshCache(SETTINGS_KEYS.plugins, () => client.adminPlugins());
      setPlugins(result.plugins);
      setSnapshot(result.snapshot);
    } catch (error) {
      showToast(messageOf(error));
    } finally {
      setLoading(false);
    }
  }, [showToast]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (pluginsRevision > 0) void load();
  }, [load, pluginsRevision]);

  const install = async () => {
    if (!confirmSource.trim()) return;
    setBusy(true);
    try {
      const result = await client.adminInstallPlugin(confirmSource.trim());
      showToast(`已安装 ${result.plugin.name}@${result.plugin.version}，审核后启用`);
      setSource("");
      setConfirmSource("");
      await load();
    } catch (error) {
      showToast(messageOf(error));
    } finally {
      setBusy(false);
    }
  };
  const toggle = async (record: SuperAgentPluginRecord, enabled: boolean) => {
    try {
      await client.adminSetPluginEnabled(record.id, enabled);
      showToast(enabled ? "插件已启用；下一轮使用新快照" : "插件已停用；下一轮使用新快照");
      await load();
    } catch (error) {
      showToast(messageOf(error));
    }
  };
  const move = async (record: SuperAgentPluginRecord, offset: number) => {
    const index = plugins.findIndex((item) => item.id === record.id);
    const target = index + offset;
    if (index < 0 || target < 0 || target >= plugins.length) return;
    const ids = plugins.map((item) => item.id);
    [ids[index], ids[target]] = [ids[target]!, ids[index]!];
    try {
      await client.adminSetPluginOrder(ids);
      await load();
    } catch (error) {
      showToast(messageOf(error));
    }
  };

  return (
    <div data-testid="settings-plugins">
      <SettingsPageHeader
        title="插件"
        description="全局管理员选配的 Pi 原生能力；安装与启用分离，每轮绑定不可变快照。"
        actions={
          <Button icon={<IconRefresh />} onClick={() => void load()}>
            刷新
          </Button>
        }
      />
      <Alert
        className="mb-4"
        type="warning"
        content="插件代码在 Pi 进程内执行，可读取会话与凭据，不受 Bash 沙盒隔离。仅安装你审查过来源和代码的包；Provider、压缩、任意上下文变换和 DSH/Cordis 包首版不兼容。"
      />
      {loading ? (
        <SettingsSkeleton />
      ) : (
        <>
          <SettingsPanel
            title="安装受信 Pi 包"
            description="支持精确 npm 版本、完整 Git commit 或本地目录；安装后默认停用。"
          >
            <Form
              layout="vertical"
              onSubmit={(event) => {
                event.preventDefault();
                setConfirmSource(source.trim());
              }}
            >
              <Form.Item label="插件来源" required>
                <Input
                  data-testid="plugin-source"
                  value={source}
                  onChange={setSource}
                  placeholder="npm:@example/pi-tools@1.2.3、git:https://...#40位commit、file:/path/to/package"
                />
              </Form.Item>
              <Button
                data-testid="install-plugin"
                type="primary"
                icon={<IconPlus />}
                loading={busy}
                disabled={!source.trim()}
                onClick={() => setConfirmSource(source.trim())}
              >
                安装插件
              </Button>
            </Form>
          </SettingsPanel>
          <SettingsPanel
            title={`已安装（${plugins.length}）`}
            description={`当前快照 revision ${snapshot.revision}，包含 ${snapshot.packages.length} 个启用包；启停或更新在当前轮次结束后生效。`}
          >
            <List
              dataSource={plugins}
              noDataElement={<Empty description="尚未安装插件" />}
              render={(record, index) => (
                <List.Item key={record.id} data-testid="plugin-row" data-plugin={record.id}>
                  <List.Item.Meta
                    title={
                      <Space>
                        <Button type="text" onClick={() => setDetail(record)}>
                          {record.name}
                        </Button>
                        <Tag size="small">{record.version}</Tag>
                        {record.status === "error" && (
                          <Tag size="small" color="red">
                            错误
                          </Tag>
                        )}
                      </Space>
                    }
                    description={
                      <Space wrap>
                        <span className="mono text-xs">{record.id}</span>
                        {record.capabilities.map((capability) => (
                          <Tag key={capability} size="small" color="arcoblue">
                            {capability}
                          </Tag>
                        ))}
                      </Space>
                    }
                  />
                  <Space>
                    <Button
                      aria-label={`上移 ${record.name}`}
                      disabled={index === 0}
                      icon={<IconArrowUp />}
                      onClick={() => void move(record, -1)}
                    />
                    <Button
                      aria-label={`下移 ${record.name}`}
                      disabled={index === plugins.length - 1}
                      icon={<IconArrowDown />}
                      onClick={() => void move(record, 1)}
                    />
                    <Switch
                      data-testid="plugin-enabled-toggle"
                      checked={record.enabled}
                      disabled={!record.enabled && record.status === "error"}
                      onChange={(checked) => void toggle(record, checked)}
                    />
                    <Popconfirm
                      title={`卸载 ${record.name}？旧运行快照的文件会保留，避免中断任务。`}
                      onConfirm={async () => {
                        try {
                          await client.adminRemovePlugin(record.id);
                          showToast("插件已卸载；下一轮使用新快照");
                          await load();
                        } catch (error) {
                          showToast(messageOf(error));
                        }
                      }}
                    >
                      <Button status="danger">卸载</Button>
                    </Popconfirm>
                  </Space>
                </List.Item>
              )}
            />
          </SettingsPanel>
          <Modal
            title="确认安装受信插件"
            visible={!!confirmSource}
            onCancel={() => setConfirmSource("")}
            unmountOnExit
            footer={
              <Space>
                <Button onClick={() => setConfirmSource("")}>取消</Button>
                <Button
                  data-testid="confirm-install-plugin"
                  type="primary"
                  loading={busy}
                  onClick={() => void install()}
                >
                  确认安装
                </Button>
              </Space>
            }
          >
            <Alert
              className="mb-3"
              type="warning"
              content="安装会下载并保存第三方代码，启用后将在 Pi 进程内执行。请确认你已审查来源、精确版本/提交和依赖；不要安装不可信包。"
            />
            <Typography.Paragraph className="mono break-all">{confirmSource}</Typography.Paragraph>
          </Modal>
          <Drawer
            title={detail?.name ?? "插件详情"}
            visible={!!detail}
            onCancel={() => setDetail(null)}
            footer={null}
            width={560}
          >
            {detail && (
              <div className="plugin-detail">
                {detail.error && <Alert className="mb-3" type="error" content={detail.error} />}
                <Typography.Paragraph>
                  <strong>ID：</strong>
                  <span className="mono">{detail.id}</span>
                </Typography.Paragraph>
                <Typography.Paragraph>
                  <strong>版本：</strong>
                  {detail.version}
                </Typography.Paragraph>
                <Typography.Paragraph>
                  <strong>来源：</strong>
                  <span className="mono break-all">{detail.source}</span>
                </Typography.Paragraph>
                <Typography.Paragraph>
                  <strong>安装目录：</strong>
                  <span className="mono break-all">{detail.path}</span>
                </Typography.Paragraph>
                <Typography.Paragraph>
                  <strong>内容摘要：</strong>
                  <span className="mono break-all">{detail.digest}</span>
                </Typography.Paragraph>
                <Typography.Paragraph>
                  <strong>能力：</strong>
                  {detail.capabilities.join("、")}
                </Typography.Paragraph>
                <Typography.Paragraph>
                  <strong>状态：</strong>
                  {detail.enabled ? "已启用" : "已停用"} / {detail.status}
                </Typography.Paragraph>
                <Typography.Paragraph type="secondary">
                  插件只获授权使用声明能力；实际 Pi 注册项仍会在加载时复核。
                </Typography.Paragraph>
              </div>
            )}
          </Drawer>
        </>
      )}
    </div>
  );
}
