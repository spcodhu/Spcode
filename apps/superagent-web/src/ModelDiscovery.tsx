import { Alert, Button, Checkbox, Form, Input, Modal, Select, Spin, Switch, Typography } from "@arco-design/web-react";
import type {
  AddCustomModelInput,
  CatalogProvider,
  DiscoveredModel,
  ModelDiscoveryResult,
  ModelImportResult,
  SystemMessageRole,
} from "@spcode/shared";
import { validateModelInput } from "@spcode/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { client } from "./api";

const ROLE_APIS = new Set([
  "openai-completions",
  "openai-responses",
  "azure-openai-responses",
  "openai-codex-responses",
]);

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 在线模型发现：远端只提供候选与可得元数据，导入默认值由管理员明确确认。 */
export function ModelDiscovery({
  provider,
  onClose,
  onImported,
}: {
  provider: CatalogProvider;
  onClose: () => void;
  onImported: () => Promise<void>;
}) {
  const [models, setModels] = useState<DiscoveredModel[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [context, setContext] = useState("128000");
  const [maxTokens, setMaxTokens] = useState("16384");
  const [reasoning, setReasoning] = useState(false);
  // 视觉默认开启（与添加模型表单对齐）；在线发现带 capabilities 时仍优先模型自身标记
  const [vision, setVision] = useState(true);
  const [role, setRole] = useState<SystemMessageRole>("auto");
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<ModelImportResult | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    setImportResult(null);
    try {
      const result = await client.adminModels<ModelDiscoveryResult>({
        type: "models.discoverModels",
        payload: { provider: provider.provider },
      });
      setModels(result.models);
      setWarnings(result.warnings ?? []);
      setSelected(new Set());
    } catch (cause) {
      setModels([]);
      setError(messageOf(cause));
    } finally {
      setLoading(false);
    }
  }, [provider.provider]);

  useEffect(() => {
    void load();
  }, [load]);

  const existing = useMemo(() => new Set(provider.models.map((model) => model.modelId)), [provider.models]);
  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return models;
    return models.filter(
      (model) => model.id.toLowerCase().includes(keyword) || (model.displayName ?? "").toLowerCase().includes(keyword),
    );
  }, [models, query]);
  const defaultsError = validateModelInput({
    modelId: "import-defaults",
    contextWindow: Number(context),
    maxTokens: Number(maxTokens),
  });

  const importSelected = async () => {
    if (!selected.size || defaultsError) return;
    setImporting(true);
    setError("");
    const byId = new Map(models.map((model) => [model.id, model]));
    const payload: AddCustomModelInput[] = [...selected].flatMap((id) => {
      const model = byId.get(id);
      if (!model || existing.has(id)) return [];
      return [
        {
          provider: provider.provider,
          modelId: model.id,
          displayName: model.displayName,
          contextWindow: model.contextWindow ?? Number(context),
          maxTokens: model.maxTokens ?? Number(maxTokens),
          reasoning: model.reasoning ?? reasoning,
          vision: model.vision ?? vision,
          systemMessageRole: role,
        },
      ];
    });
    try {
      const result = await client.adminModels<ModelImportResult>({
        type: "models.importModels",
        payload: { provider: provider.provider, models: payload },
      });
      setImportResult(result);
      setSelected(new Set());
      if (result.added.length) await onImported();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setImporting(false);
    }
  };

  return (
    <Modal
      title={`发现 ${provider.name} 的模型`}
      visible
      onCancel={onClose}
      unmountOnExit
      style={{ width: 780, maxWidth: "94vw" }}
      footer={
        <div className="flex items-center justify-between gap-3">
          <Typography.Text type="secondary" data-testid="model-discovery-import-result">
            {importResult ? `新增 ${importResult.added.length} 个，跳过 ${importResult.skipped.length} 个` : ""}
          </Typography.Text>
          <Button
            data-testid="models-import-selected"
            type="primary"
            loading={importing}
            disabled={!selected.size || !!defaultsError || loading}
            onClick={() => void importSelected()}
          >
            导入选中的 {selected.size} 个模型
          </Button>
        </div>
      }
    >
      {error && (
        <Alert
          className="mb-3"
          type="error"
          content={error}
          action={<Button onClick={() => void load()}>重试</Button>}
        />
      )}
      {warnings.map((warning) => (
        <Alert key={warning} className="mb-3" type="warning" content={warning} />
      ))}
      <Spin className="w-full" loading={loading}>
        <div className="mb-3 flex flex-wrap gap-2">
          <Input.Search
            data-testid="model-discovery-search"
            className="min-w-52 flex-1"
            placeholder="按名称或模型 ID 搜索"
            value={query}
            onChange={setQuery}
          />
          <Button
            onClick={() => setSelected(new Set(models.filter((model) => !existing.has(model.id)).map((m) => m.id)))}
          >
            选择全部新模型
          </Button>
          <Button disabled={!selected.size} onClick={() => setSelected(new Set())}>
            清空
          </Button>
        </div>
        <div className="model-discovery-list mb-4">
          {filtered.map((model) => {
            const exists = existing.has(model.id);
            return (
              <div key={model.id} className="model-discovery-row">
                <Checkbox
                  data-testid="discovered-model-checkbox"
                  data-model={model.id}
                  checked={selected.has(model.id)}
                  disabled={exists}
                  onChange={(checked) =>
                    setSelected((current) => {
                      const next = new Set(current);
                      if (checked) next.add(model.id);
                      else next.delete(model.id);
                      return next;
                    })
                  }
                />
                <div className="min-w-0 flex-1">
                  <div className="mono truncate text-xs">{model.id}</div>
                  {model.displayName && model.displayName !== model.id && (
                    <Typography.Text type="secondary" className="text-xs">
                      {model.displayName}
                    </Typography.Text>
                  )}
                </div>
                {exists && <Typography.Text type="secondary">已存在</Typography.Text>}
                {model.status && <Typography.Text type="secondary">{model.status}</Typography.Text>}
              </div>
            );
          })}
          {!loading && !filtered.length && <div className="py-8 text-center text-text-tertiary">没有匹配的模型</div>}
        </div>
        {!!models.length && (
          <Form layout="vertical" className="provider-form-grid">
            <Form.Item label="默认上下文窗口">
              <Input
                data-testid="discovery-default-context"
                type="number"
                min={1}
                value={context}
                onChange={setContext}
              />
            </Form.Item>
            <Form.Item label="默认最大输出 Token">
              <Input
                data-testid="discovery-default-max-tokens"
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
              <Switch checked={vision} onChange={setVision} />
            </Form.Item>
            {ROLE_APIS.has(provider.api ?? "") && (
              <Form.Item label="系统消息角色">
                <Select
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
        )}
        {defaultsError && <Alert type="error" content={`导入默认值无效：${defaultsError}`} />}
      </Spin>
    </Modal>
  );
}
