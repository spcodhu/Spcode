import {
  Alert,
  Button,
  Empty,
  Form,
  Input,
  Modal,
  Pagination,
  Popconfirm,
  Select,
  Space,
  Switch,
  Tag,
  Typography,
} from "@arco-design/web-react";
import {
  IconCloud,
  IconDelete,
  IconDown,
  IconPlus,
  IconRefresh,
  IconRight,
  IconRobot,
  IconSearch,
  IconUp,
} from "@arco-design/web-react/icon";
import type {
  AddCustomModelInput,
  CatalogModel,
  CatalogProvider,
  CustomProviderInput,
  ModelCatalogSyncStatus,
  ModelPriceRates,
  ModelPricingOverrides,
  SystemMessageRole,
} from "@spcode/shared";
import {
  CUSTOM_PROVIDER_APIS,
  supportsModelDiscovery,
  validateCustomProviderInput,
  validateModelInput,
} from "@spcode/shared";
import type { SuperAgentConfig } from "@spcode/shared/superagent";
import { useCallback, useEffect, useMemo, useState } from "react";
import { client } from "./api";
import { ModelDiscovery } from "./ModelDiscovery";
import { readCache, refreshCache, SETTINGS_KEYS } from "./settings-cache";
import { SettingsPageHeader, SettingsPanel, SettingsSkeleton } from "./settings-ui";
import { useStore } from "./store";

const PAGE_SIZE = 30;
const ROLE_APIS = new Set([
  "openai-completions",
  "openai-responses",
  "azure-openai-responses",
  "openai-codex-responses",
]);

type Config = SuperAgentConfig & { configFile: string };

/** 缓存载荷：目录 + 配置 + 同步状态，三者同进同出避免版本错位。 */
interface ModelsCache {
  catalog: CatalogProvider[];
  config: Config;
  syncStatus: ModelCatalogSyncStatus | null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function modelKey(provider: string, modelId: string): string {
  return `${provider}/${modelId}`;
}

function parseModelKey(value: string): { provider: string; modelId: string } | null {
  const separator = value.indexOf("/");
  if (separator <= 0 || separator === value.length - 1) return null;
  return { provider: value.slice(0, separator), modelId: value.slice(separator + 1) };
}

function displayError(error: unknown): string {
  const message = messageOf(error);
  const labels: Record<string, string> = {
    "models.providerInvalidId": "供应商标识只能包含字母、数字、点、下划线和连字符，且最长 64 位",
    "models.providerNameRequired": "供应商名称不能为空",
    "models.providerInvalidBaseUrl": "Base URL 必须是有效的 HTTP(S) 地址",
    "models.providerInvalidApi": "请选择 Pi 支持的 API 协议",
    "models.contextRequired": "请填写上下文窗口",
    "models.maxTokensRequired": "请填写最大输出 Token",
    "models.discoveryUnsupported": "该协议不支持在线模型发现",
    "models.discoveryAuthRequired": "请先保存供应商密钥",
  };
  return labels[message] ?? message;
}

export function ModelSettings() {
  const showToast = useStore((state) => state.showToast);
  const loadModels = useStore((state) => state.loadModels);
  const modelsRevision = useStore((state) => state.modelsRevision);
  // 有缓存时首帧直接渲染缓存内容，后台刷新回填；无缓存才显示骨架屏
  const cached = readCache<ModelsCache>(SETTINGS_KEYS.models);
  const [catalog, setCatalog] = useState<CatalogProvider[]>(cached?.catalog ?? []);
  const [config, setConfig] = useState<Config | null>(cached?.config ?? null);
  const [syncStatus, setSyncStatus] = useState<ModelCatalogSyncStatus | null>(cached?.syncStatus ?? null);
  const [loading, setLoading] = useState(!cached);
  const [detail, setDetail] = useState<string | null>(null);
  const [providerEditor, setProviderEditor] = useState<{ provider?: CatalogProvider } | null>(null);
  const [discovery, setDiscovery] = useState<CatalogProvider | null>(null);
  const [defaultValue, setDefaultValue] = useState(() =>
    cached?.config.defaultModel
      ? modelKey(cached.config.defaultModel.provider, cached.config.defaultModel.modelId)
      : "",
  );
  const [fallbackOrder, setFallbackOrder] = useState<Array<{ provider: string; modelId: string }>>(
    cached?.config.modelFallbackOrder ?? [],
  );
  const [fallbackSelect, setFallbackSelect] = useState("");
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await refreshCache(SETTINGS_KEYS.models, async () => {
        const [nextCatalog, nextConfig, nextSync] = await Promise.all([
          client.adminModels<CatalogProvider[]>({ type: "models.catalog" }),
          client.adminConfig(),
          client.adminModels<ModelCatalogSyncStatus>({ type: "models.catalogSyncStatus" }),
        ]);
        return {
          catalog: Array.isArray(nextCatalog) ? nextCatalog : [],
          config: nextConfig,
          syncStatus: nextSync,
        };
      });
      setCatalog(data.catalog);
      setDiscovery((current) =>
        current ? (data.catalog.find((item) => item.provider === current.provider) ?? null) : null,
      );
      setConfig(data.config);
      setDefaultValue(
        data.config.defaultModel ? modelKey(data.config.defaultModel.provider, data.config.defaultModel.modelId) : "",
      );
      setFallbackOrder(data.config.modelFallbackOrder ?? []);
      setSyncStatus(data.syncStatus);
    } catch (error) {
      showToast(displayError(error));
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (modelsRevision > 0) void load();
  }, [load, modelsRevision]);

  const afterModelsChanged = useCallback(async () => {
    await Promise.all([load(), loadModels()]);
  }, [load, loadModels]);

  const saveConfig = useCallback(
    async (patch: Partial<SuperAgentConfig>, success = "设置已保存") => {
      try {
        const result = await client.adminPutConfig(patch);
        setConfig((current) => (current ? { ...current, ...result.config } : current));
        if (result.config.defaultModel) {
          setDefaultValue(modelKey(result.config.defaultModel.provider, result.config.defaultModel.modelId));
        } else {
          setDefaultValue("");
        }
        setFallbackOrder(result.config.modelFallbackOrder ?? []);
        await loadModels();
        showToast(success);
        return true;
      } catch (error) {
        showToast(displayError(error));
        return false;
      }
    },
    [loadModels, showToast],
  );

  const command = useCallback(
    async <T,>(type: string, payload?: unknown): Promise<T> => {
      const result = await client.adminModels<T>({ type, ...(payload === undefined ? {} : { payload }) });
      await afterModelsChanged();
      return result;
    },
    [afterModelsChanged],
  );

  const disabledProviders = useMemo(() => new Set(config?.disabledProviders ?? []), [config]);
  const disabledModels = useMemo(() => new Set(config?.disabledModels ?? []), [config]);
  const detailProvider = detail ? catalog.find((provider) => provider.provider === detail) : null;
  const enabledDefaults = catalog.flatMap((provider) =>
    !provider.configured || disabledProviders.has(provider.provider)
      ? []
      : provider.models
          .filter((model) => !disabledModels.has(modelKey(provider.provider, model.modelId)))
          .map((model) => ({
            value: modelKey(provider.provider, model.modelId),
            label: `${provider.name} · ${model.displayName}`,
          })),
  );

  const toggleProvider = (provider: string, enabled: boolean) => {
    const next = new Set(config?.disabledProviders ?? []);
    if (enabled) next.delete(provider);
    else next.add(provider);
    void saveConfig({ disabledProviders: [...next] }, enabled ? "供应商已启用" : "供应商已停用");
  };
  const toggleModels = (keys: string[], enabled: boolean) => {
    const next = new Set(config?.disabledModels ?? []);
    for (const key of keys) {
      if (enabled) next.delete(key);
      else next.add(key);
    }
    void saveConfig({ disabledModels: [...next] }, enabled ? "模型已启用" : "模型已停用");
  };
  const isModelAvailable = (provider: string, modelId: string): boolean => {
    const p = catalog.find((item) => item.provider === provider);
    if (!p?.configured || disabledProviders.has(provider)) return false;
    return !disabledModels.has(modelKey(provider, modelId)) && p.models.some((m) => m.modelId === modelId);
  };
  const addFallback = () => {
    const ref = parseModelKey(fallbackSelect);
    if (!ref) return;
    if (fallbackOrder.some((m) => m.provider === ref.provider && m.modelId === ref.modelId)) return;
    setFallbackOrder([...fallbackOrder, ref]);
    setFallbackSelect("");
  };
  const removeFallback = (key: string) =>
    setFallbackOrder(fallbackOrder.filter((m) => modelKey(m.provider, m.modelId) !== key));
  const moveFallback = (key: string, dir: -1 | 1) => {
    const idx = fallbackOrder.findIndex((m) => modelKey(m.provider, m.modelId) === key);
    const target = idx + dir;
    if (idx < 0 || target < 0 || target >= fallbackOrder.length) return;
    const next = [...fallbackOrder];
    const [item] = next.splice(idx, 1);
    next.splice(target, 0, item!);
    setFallbackOrder(next);
  };
  const fallbackOptions = enabledDefaults.filter(
    (opt) => !fallbackOrder.some((m) => modelKey(m.provider, m.modelId) === opt.value),
  );
  const refreshCatalog = async () => {
    setRefreshing(true);
    try {
      await client.adminModels({ type: "models.refreshCatalog" });
      await afterModelsChanged();
      showToast("模型目录刷新完成");
    } catch (error) {
      showToast(displayError(error));
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div data-testid="settings-models">
      <SettingsPageHeader
        title="模型与供应商"
        description="保留 Pi 的多供应商目录、兼容端点和模型能力；密钥只写不回显。"
        actions={
          <Button
            data-testid="models-add-provider"
            type="primary"
            icon={<IconPlus />}
            onClick={() => setProviderEditor({})}
          >
            添加供应商
          </Button>
        }
      />
      {loading && !config ? (
        <SettingsSkeleton />
      ) : (
        <>
          <SettingsPanel title="默认模型" description="新会话默认使用，会话输入区可以单独切换。">
            <div className="flex flex-wrap gap-2">
              <Select
                data-testid="default-model"
                className="min-w-64 flex-1"
                placeholder="未设置"
                allowClear
                showSearch
                value={defaultValue || undefined}
                options={enabledDefaults}
                onChange={(value) => setDefaultValue(String(value ?? ""))}
              />
              <Button
                data-testid="save-default-model"
                type="primary"
                onClick={() =>
                  void saveConfig({ defaultModel: defaultValue ? parseModelKey(defaultValue) : null }, "默认模型已保存")
                }
              >
                保存
              </Button>
            </div>
          </SettingsPanel>

          <SettingsPanel
            title="备用模型顺序"
            description="默认模型不可用时按此顺序自动切换；仅对跟随默认的会话生效，显式选择模型的会话不受影响。"
          >
            {fallbackOrder.length > 0 && (
              <div className="fallback-list">
                {fallbackOrder.map((m, i) => {
                  const key = modelKey(m.provider, m.modelId);
                  const available = isModelAvailable(m.provider, m.modelId);
                  return (
                    <div className="fallback-row" key={key} data-testid={`fallback-row-${key}`}>
                      <span className="fallback-index">{i + 1}</span>
                      <span className="fallback-name">
                        {m.provider}/{m.modelId}
                      </span>
                      <Tag size="small" color={available ? "green" : "red"}>
                        {available ? "可用" : "不可用"}
                      </Tag>
                      <Space size={4}>
                        <Button
                          data-testid={`fallback-up-${key}`}
                          type="text"
                          size="mini"
                          icon={<IconUp />}
                          disabled={i === 0}
                          aria-label="上移"
                          onClick={() => moveFallback(key, -1)}
                        />
                        <Button
                          data-testid={`fallback-down-${key}`}
                          type="text"
                          size="mini"
                          icon={<IconDown />}
                          disabled={i === fallbackOrder.length - 1}
                          aria-label="下移"
                          onClick={() => moveFallback(key, 1)}
                        />
                        <Button
                          data-testid={`fallback-remove-${key}`}
                          type="text"
                          size="mini"
                          status="danger"
                          icon={<IconDelete />}
                          aria-label="移除"
                          onClick={() => removeFallback(key)}
                        />
                      </Space>
                    </div>
                  );
                })}
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <Select
                data-testid="fallback-model-select"
                className="min-w-64 flex-1"
                placeholder="选择备用模型"
                showSearch
                value={fallbackSelect || undefined}
                options={fallbackOptions}
                onChange={(value) => setFallbackSelect(String(value ?? ""))}
              />
              <Button
                data-testid="add-fallback-model"
                icon={<IconPlus />}
                disabled={!fallbackSelect}
                onClick={addFallback}
              >
                添加
              </Button>
              <Button
                data-testid="save-fallback-order"
                type="primary"
                onClick={() => void saveConfig({ modelFallbackOrder: fallbackOrder }, "备用顺序已保存")}
              >
                保存
              </Button>
            </div>
          </SettingsPanel>

          {!detailProvider && (
            <>
              <SettingsPanel
                title="模型目录"
                description="目录补丁来自 Pi；自动同步失败不影响已有目录离线使用。"
                extra={
                  <Space>
                    <Switch
                      data-testid="model-catalog-auto-sync"
                      checked={config?.modelCatalogAutoSync ?? true}
                      onChange={(checked) => void saveConfig({ modelCatalogAutoSync: checked })}
                    />
                    <Typography.Text type="secondary">自动检查更新</Typography.Text>
                    <Button
                      data-testid="models-refresh-catalog"
                      icon={<IconRefresh />}
                      loading={refreshing}
                      onClick={() => void refreshCatalog()}
                    >
                      刷新目录
                    </Button>
                  </Space>
                }
              >
                <Typography.Text type="secondary" data-testid="model-catalog-sync-status">
                  {syncStatus?.inProgress
                    ? "正在刷新…"
                    : syncStatus?.lastError
                      ? `最近刷新失败：${syncStatus.lastError}`
                      : syncStatus?.lastSyncedAt
                        ? `最近成功：${new Date(syncStatus.lastSyncedAt).toLocaleString()}`
                        : "尚未成功同步"}
                </Typography.Text>
              </SettingsPanel>
              {(["configured", "unconfigured"] as const).map((group) => {
                const configured = group === "configured";
                const providers = catalog.filter((provider) => provider.configured === configured);
                return (
                  <SettingsPanel
                    key={group}
                    title={configured ? "已配置供应商" : "未配置供应商"}
                    description={configured ? `${providers.length} 个` : "保存密钥后即可选择模型"}
                  >
                    <div
                      className="provider-list"
                      data-testid={configured ? "configured-providers" : "unconfigured-providers"}
                    >
                      {providers.length === 0 && (
                        <Empty description={configured ? "还没有已配置密钥的供应商" : "所有目录供应商均已配置"} />
                      )}
                      {providers.map((provider) => {
                        const enabledCount = provider.models.filter(
                          (model) => !disabledModels.has(modelKey(provider.provider, model.modelId)),
                        ).length;
                        const providerEnabled = !disabledProviders.has(provider.provider);
                        return (
                          <div
                            key={provider.provider}
                            className="provider-row"
                            data-testid="provider-row"
                            data-provider={provider.provider}
                          >
                            <span className="provider-row-glyph" aria-hidden>
                              <IconCloud />
                            </span>
                            <button
                              type="button"
                              data-testid="provider-open"
                              className="provider-row-name"
                              onClick={() => setDetail(provider.provider)}
                            >
                              {provider.name}
                            </button>
                            {provider.custom && (
                              <Tag size="small" className="provider-row-tag">
                                自定义
                              </Tag>
                            )}
                            <span className="provider-row-meta">
                              {provider.provider} · {provider.models.length} 个模型
                            </span>
                            {provider.configured && providerEnabled && (
                              <span className="provider-row-count">已启用 {enabledCount} 个</span>
                            )}
                            {provider.configured ? (
                              <Switch
                                data-testid={`provider-enabled-${provider.provider}`}
                                checked={providerEnabled}
                                onChange={(checked) => toggleProvider(provider.provider, checked)}
                              />
                            ) : (
                              <Button size="small" onClick={() => setDetail(provider.provider)}>
                                配置
                              </Button>
                            )}
                            <button
                              type="button"
                              className="provider-row-chevron"
                              aria-label={`打开 ${provider.name}`}
                              onClick={() => setDetail(provider.provider)}
                            >
                              <IconRight />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </SettingsPanel>
                );
              })}
            </>
          )}

          {detailProvider && config && (
            <ProviderDetail
              provider={detailProvider}
              disabledModels={disabledModels}
              onBack={() => setDetail(null)}
              onEdit={() => setProviderEditor({ provider: detailProvider })}
              onDiscover={() => setDiscovery(detailProvider)}
              onToggleModels={toggleModels}
              onCommand={command}
              onDeleted={() => setDetail(null)}
              config={config}
              onSaveConfig={saveConfig}
            />
          )}

          {providerEditor && (
            <ProviderEditor
              provider={providerEditor.provider}
              onClose={() => setProviderEditor(null)}
              onSaved={async (provider) => {
                setProviderEditor(null);
                setDetail(provider);
                await afterModelsChanged();
              }}
            />
          )}
          {discovery && (
            <ModelDiscovery provider={discovery} onClose={() => setDiscovery(null)} onImported={afterModelsChanged} />
          )}
        </>
      )}
    </div>
  );
}

function ProviderDetail({
  provider,
  disabledModels,
  onBack,
  onEdit,
  onDiscover,
  onToggleModels,
  onCommand,
  onDeleted,
  config,
  onSaveConfig,
}: {
  provider: CatalogProvider;
  disabledModels: Set<string>;
  onBack: () => void;
  onEdit: () => void;
  onDiscover: () => void;
  onToggleModels: (keys: string[], enabled: boolean) => void;
  onCommand: <T>(type: string, payload?: unknown) => Promise<T>;
  onDeleted: () => void;
  config: Config;
  onSaveConfig: (patch: Partial<SuperAgentConfig>, success?: string) => Promise<boolean>;
}) {
  const showToast = useStore((state) => state.showToast);
  const [apiKey, setApiKey] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<CatalogModel | null>(null);
  const [pricing, setPricing] = useState<CatalogModel | null>(null);
  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return provider.models;
    return provider.models.filter(
      (model) => model.displayName.toLowerCase().includes(keyword) || model.modelId.toLowerCase().includes(keyword),
    );
  }, [provider.models, query]);
  const keys = provider.models.map((model) => modelKey(provider.provider, model.modelId));
  const allEnabled = keys.length > 0 && keys.every((key) => !disabledModels.has(key));
  const allDisabled = keys.length > 0 && keys.every((key) => disabledModels.has(key));

  const saveKey = async () => {
    if (!apiKey.trim()) return;
    try {
      await onCommand("auth.setApiKey", { provider: provider.provider, apiKey: apiKey.trim() });
      setApiKey("");
      showToast("密钥已保存；运行中的任务不受影响，下一轮使用新配置");
    } catch (error) {
      showToast(displayError(error));
    }
  };
  const removeProvider = async () => {
    try {
      await onCommand("models.removeProvider", { provider: provider.provider });
      onDeleted();
      showToast(provider.custom ? "供应商已删除" : "供应商凭证已清除");
    } catch (error) {
      showToast(displayError(error));
    }
  };

  return (
    <div>
      <SettingsPageHeader
        title={provider.name}
        description={`${provider.provider} · ${provider.configured ? "已配置密钥" : "未配置密钥"}`}
        actions={
          <Space>
            <Button onClick={onBack}>返回列表</Button>
            {provider.custom && <Button onClick={onEdit}>编辑供应商</Button>}
            {(provider.custom || provider.configured) && (
              <Popconfirm
                title={provider.custom ? "删除供应商及其模型？" : "清除该供应商的本地凭证？"}
                onConfirm={() => void removeProvider()}
              >
                <Button data-testid="provider-delete" status="danger">
                  {provider.custom ? "删除供应商" : "清除凭证"}
                </Button>
              </Popconfirm>
            )}
          </Space>
        }
      />
      <SettingsPanel title="API Key" description="只写不回显；留空表示不修改已有密钥。">
        <div className="flex gap-2">
          <Input.Password
            data-testid="provider-api-key-input"
            className="flex-1"
            value={apiKey}
            onChange={setApiKey}
            placeholder={provider.configured ? "输入新密钥以替换" : "sk-..."}
          />
          <Button
            data-testid="save-provider-key"
            type="primary"
            disabled={!apiKey.trim()}
            onClick={() => void saveKey()}
          >
            保存密钥
          </Button>
        </div>
      </SettingsPanel>
      <SettingsPanel
        title={`模型（${filtered.length}）`}
        description="启停只影响新选择；自定义模型可编辑或删除。"
        extra={
          <Space>
            {provider.custom && (
              <Button
                data-testid="models-discover"
                disabled={!provider.configured || !supportsModelDiscovery(provider.api)}
                onClick={onDiscover}
              >
                在线发现
              </Button>
            )}
            <Button data-testid="models-enable-all" disabled={allEnabled} onClick={() => onToggleModels(keys, true)}>
              全部启用
            </Button>
            <Button data-testid="models-disable-all" disabled={allDisabled} onClick={() => onToggleModels(keys, false)}>
              全部停用
            </Button>
          </Space>
        }
      >
        {provider.models.length > 5 && (
          <Input
            data-testid="model-search-input"
            className="mb-3"
            prefix={<IconSearch />}
            placeholder="搜索模型名称或 ID"
            value={query}
            onChange={(value) => {
              setQuery(value);
              setPage(1);
            }}
          />
        )}
        <div className="model-list">
          {filtered.length === 0 && <Empty description={provider.models.length ? "没有匹配模型" : "尚未添加模型"} />}
          {filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((model) => {
            const key = modelKey(provider.provider, model.modelId);
            const enabled = !disabledModels.has(key);
            return (
              <div key={key}>
                <div className="model-row" data-testid="model-row" data-model={key}>
                  <span className="model-row-glyph" aria-hidden>
                    <IconRobot />
                  </span>
                  <div className="model-row-copy">
                    <div className="model-row-title">
                      <span className="model-row-name">{model.displayName}</span>
                      {model.source === "custom" && (
                        <Tag size="small" className="model-row-tag">
                          自定义
                        </Tag>
                      )}
                      {model.reasoning && (
                        <Tag size="small" color="arcoblue" className="model-row-tag">
                          推理
                        </Tag>
                      )}
                      {model.vision && (
                        <Tag size="small" color="green" className="model-row-tag" data-testid="model-vision-tag">
                          视觉
                        </Tag>
                      )}
                    </div>
                    <div className="model-row-meta">
                      {model.modelId} · 上下文 {model.contextWindow} · 输出 {model.maxTokens}
                    </div>
                  </div>
                  <div className="model-row-actions">
                    <button
                      type="button"
                      className="model-row-link"
                      data-testid="model-pricing-toggle"
                      aria-expanded={pricing?.provider === model.provider && pricing.modelId === model.modelId}
                      onClick={() =>
                        setPricing(
                          pricing?.modelId === model.modelId && pricing.provider === model.provider ? null : model,
                        )
                      }
                    >
                      价格
                    </button>
                    {model.removable && (
                      <>
                        <Button
                          size="small"
                          data-testid="model-edit"
                          aria-expanded={editing?.provider === model.provider && editing.modelId === model.modelId}
                          onClick={() =>
                            setEditing(
                              editing?.modelId === model.modelId && editing.provider === model.provider ? null : model,
                            )
                          }
                        >
                          编辑
                        </Button>
                        <Popconfirm
                          title={`删除模型 ${model.displayName}？`}
                          onConfirm={async () => {
                            try {
                              await onCommand("models.removeModel", {
                                provider: model.provider,
                                modelId: model.modelId,
                              });
                            } catch (error) {
                              showToast(displayError(error));
                            }
                          }}
                        >
                          <Button size="small" status="danger">
                            删除
                          </Button>
                        </Popconfirm>
                      </>
                    )}
                    <button
                      type="button"
                      role="switch"
                      data-testid="model-enabled-toggle"
                      aria-checked={enabled}
                      aria-label={`${enabled ? "停用" : "启用"}模型 ${model.displayName}`}
                      className={`model-toggle ${enabled ? "enabled" : ""}`}
                      onClick={() => onToggleModels([key], !enabled)}
                    >
                      {enabled ? "已启用" : "已停用"}
                    </button>
                  </div>
                </div>
                {pricing?.provider === model.provider && pricing.modelId === model.modelId && (
                  <PricingEditor model={model} config={config} onSave={onSaveConfig} />
                )}
                {editing?.provider === model.provider && editing.modelId === model.modelId && (
                  <ModelEditor
                    provider={provider}
                    model={model}
                    onCancel={() => setEditing(null)}
                    onSaved={async (input) => {
                      setEditing(null);
                      await onCommand("models.addModel", input);
                    }}
                  />
                )}
              </div>
            );
          })}
        </div>
        <Pagination
          className="mt-3"
          current={page}
          total={filtered.length}
          pageSize={PAGE_SIZE}
          hideOnSinglePage
          onChange={setPage}
        />
        <ModelEditor provider={provider} onSaved={async (input) => onCommand("models.addModel", input)} />
      </SettingsPanel>
    </div>
  );
}

function ProviderEditor({
  provider,
  onClose,
  onSaved,
}: {
  provider?: CatalogProvider;
  onClose: () => void;
  onSaved: (id: string) => Promise<void>;
}) {
  const [providerId, setProviderId] = useState(provider?.provider ?? "");
  const [name, setName] = useState(provider?.name ?? "");
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? "");
  const [api, setApi] = useState(provider?.api ?? CUSTOM_PROVIDER_APIS[0]);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input: CustomProviderInput = {
    provider: providerId.trim(),
    name: name.trim(),
    baseUrl: baseUrl.trim(),
    api,
    ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
  };
  const validation = validateCustomProviderInput(input);

  const save = async () => {
    if (validation) {
      setError(displayError(validation));
      return;
    }
    setBusy(true);
    setError("");
    try {
      await client.adminModels({ type: provider ? "models.updateProvider" : "models.addProvider", payload: input });
      await onSaved(input.provider);
    } catch (cause) {
      setError(displayError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={provider ? "编辑供应商" : "添加自定义供应商"}
      visible
      onCancel={onClose}
      unmountOnExit
      footer={
        <Space>
          <Button onClick={onClose}>取消</Button>
          <Button data-testid="provider-save" type="primary" loading={busy} onClick={() => void save()}>
            保存
          </Button>
        </Space>
      }
    >
      {error && <Alert className="mb-3" type="error" content={error} />}
      <Form layout="vertical" className="provider-form-grid">
        <Form.Item label="供应商标识" required>
          <Input
            data-testid="provider-id-input"
            disabled={!!provider}
            value={providerId}
            onChange={setProviderId}
            placeholder="如 my-llm"
          />
        </Form.Item>
        <Form.Item label="显示名称" required>
          <Input data-testid="provider-name-input" value={name} onChange={setName} placeholder="供应商名称" />
        </Form.Item>
        <Form.Item label="Base URL" required>
          <Input
            data-testid="provider-base-url-input"
            value={baseUrl}
            onChange={setBaseUrl}
            placeholder="https://.../v1"
          />
        </Form.Item>
        <Form.Item label="API 协议" required>
          <Select
            data-testid="provider-api-select"
            value={api}
            onChange={setApi}
            options={CUSTOM_PROVIDER_APIS.map((value) => ({ value, label: value }))}
          />
        </Form.Item>
        <Form.Item label="API Key（可选，只写不回显）">
          <Input.Password
            data-testid="provider-form-api-key-input"
            value={apiKey}
            onChange={setApiKey}
            placeholder={provider?.configured ? "留空保留原密钥" : "sk-..."}
          />
        </Form.Item>
      </Form>
    </Modal>
  );
}

function ModelEditor({
  provider,
  model,
  onSaved,
  onCancel,
}: {
  provider: CatalogProvider;
  model?: CatalogModel;
  onSaved: (input: AddCustomModelInput) => Promise<unknown>;
  onCancel?: () => void;
}) {
  const [modelId, setModelId] = useState(model?.modelId ?? "");
  const [name, setName] = useState(model && model.displayName !== model.modelId ? model.displayName : "");
  const [context, setContext] = useState(model?.contextWindow ? String(model.contextWindow) : "");
  const [maxTokens, setMaxTokens] = useState(model?.maxTokens ? String(model.maxTokens) : "131072");
  const [reasoning, setReasoning] = useState(model?.reasoning ?? true);
  // 视觉默认开启：所接兼容端点模型普遍支持图片输入，旧默认 false 会把视觉模型写成纯文本元数据
  const [vision, setVision] = useState(model?.vision ?? true);
  const [role, setRole] = useState<SystemMessageRole>(model?.systemMessageRole ?? "auto");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const validation = modelId.trim()
    ? !context.trim()
      ? "models.contextRequired"
      : !maxTokens.trim()
        ? "models.maxTokensRequired"
        : validateModelInput({ modelId, contextWindow: Number(context), maxTokens: Number(maxTokens) })
    : "模型 ID 不能为空";
  const input: AddCustomModelInput = {
    provider: provider.provider,
    modelId: modelId.trim(),
    displayName: name.trim() || undefined,
    contextWindow: Number(context),
    maxTokens: Number(maxTokens),
    reasoning,
    vision,
    systemMessageRole: role,
  };
  const save = async () => {
    if (validation) {
      setError(displayError(validation));
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onSaved(input);
      if (!model) {
        setModelId("");
        setName("");
        setContext("");
      }
    } catch (cause) {
      setError(displayError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid={model ? "custom-model-edit-form" : "custom-model-add-form"} className="model-editor">
      <div className="mb-3 font-medium">{model ? "编辑模型" : "添加自定义模型"}</div>
      {error && <Alert className="mb-3" type="error" content={error} />}
      <Form layout="vertical" className="provider-form-grid">
        <Form.Item label="模型 ID" required>
          <Input
            data-testid="custom-model-id-input"
            disabled={!!model}
            value={modelId}
            onChange={setModelId}
            placeholder="上游实际模型 ID"
          />
        </Form.Item>
        <Form.Item label="显示名称">
          <Input data-testid="custom-model-name-input" value={name} onChange={setName} placeholder="默认同模型 ID" />
        </Form.Item>
        <Form.Item label="上下文窗口" required>
          <Input
            data-testid="custom-model-context-input"
            type="number"
            min={1}
            value={context}
            onChange={setContext}
            placeholder="262144"
          />
        </Form.Item>
        <Form.Item label="最大输出 Token" required>
          <Input
            data-testid="custom-model-max-tokens-input"
            type="number"
            min={1}
            value={maxTokens}
            onChange={setMaxTokens}
          />
        </Form.Item>
        <Form.Item label="推理模型">
          <Switch checked={reasoning} onChange={setReasoning} />
        </Form.Item>
        <Form.Item label="支持图片输入">
          <Switch checked={vision} onChange={setVision} data-testid="custom-model-vision-switch" />
        </Form.Item>
        {ROLE_APIS.has(model?.api ?? provider.api ?? provider.models[0]?.api ?? "") && (
          <Form.Item label="系统消息角色">
            <Select
              data-testid="custom-model-system-role-select"
              value={role}
              onChange={(value) => setRole(value as SystemMessageRole)}
              options={[
                { value: "auto", label: "自动检测" },
                { value: "system", label: "system" },
                { value: "developer", label: "developer" },
              ]}
            />
          </Form.Item>
        )}
      </Form>
      <Space>
        {onCancel && <Button onClick={onCancel}>取消</Button>}
        <Button data-testid="custom-model-submit" type="primary" loading={busy} onClick={() => void save()}>
          {model ? "保存模型" : "添加模型"}
        </Button>
      </Space>
    </div>
  );
}

function PricingEditor({
  model,
  config,
  onSave,
}: {
  model: CatalogModel;
  config: Config;
  onSave: (patch: Partial<SuperAgentConfig>, success?: string) => Promise<boolean>;
}) {
  const key = modelKey(model.provider, model.modelId);
  const override = config.modelPricing[key];
  const initial = override ?? model.cost;
  const [rates, setRates] = useState<Record<keyof ModelPriceRates, string>>({
    input: String(initial.input),
    output: String(initial.output),
    cacheRead: String(initial.cacheRead),
    cacheWrite: String(initial.cacheWrite),
  });
  const [error, setError] = useState("");
  const fields: Array<{ key: keyof ModelPriceRates; label: string }> = [
    { key: "input", label: "输入" },
    { key: "output", label: "输出" },
    { key: "cacheRead", label: "缓存读取" },
    { key: "cacheWrite", label: "缓存写入" },
  ];
  const save = async () => {
    const next = {} as ModelPriceRates;
    for (const field of fields) {
      const value = Number(rates[field.key]);
      if (!rates[field.key].trim() || !Number.isFinite(value) || value < 0) {
        setError("四项费率都必须是有限非负数字");
        return;
      }
      next[field.key] = value;
    }
    setError("");
    const pricing: ModelPricingOverrides = { ...config.modelPricing, [key]: next };
    await onSave({ modelPricing: pricing }, "模型费率已保存");
  };
  const reset = async () => {
    const pricing = { ...config.modelPricing };
    delete pricing[key];
    if (await onSave({ modelPricing: pricing }, "已恢复目录默认费率")) {
      setRates({
        input: String(model.cost.input),
        output: String(model.cost.output),
        cacheRead: String(model.cost.cacheRead),
        cacheWrite: String(model.cost.cacheWrite),
      });
    }
  };
  return (
    <div data-testid="model-pricing-editor" className="model-editor">
      <Typography.Text type="secondary">USD / 1M tokens；只影响保存后新产生的用量，不回算历史。</Typography.Text>
      {error && <Alert className="my-2" type="error" content={error} />}
      <Form layout="vertical" className="provider-form-grid">
        {fields.map((field) => (
          <Form.Item key={field.key} label={field.label}>
            <Input
              data-testid={`model-price-${field.key}`}
              type="number"
              min={0}
              step="any"
              value={rates[field.key]}
              onChange={(value) => setRates((current) => ({ ...current, [field.key]: value }))}
            />
          </Form.Item>
        ))}
      </Form>
      <Space>
        <Button data-testid="model-pricing-save" type="primary" onClick={() => void save()}>
          保存费率
        </Button>
        {override && (
          <Button data-testid="model-pricing-reset" onClick={() => void reset()}>
            恢复默认
          </Button>
        )}
      </Space>
    </div>
  );
}
