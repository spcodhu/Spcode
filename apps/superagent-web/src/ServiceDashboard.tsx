/**
 * 服务大盘：运行/排队/token 趋势的时间序列图表（ECS 风格）+ 数字卡 + 服务操作 + 用量表。
 * Trace 搜索与实时日志已拆到独立的「Trace 与日志」页。
 */

import { Button, Empty, Popconfirm, Space, Table, type TableColumnProps, Typography } from "@arco-design/web-react";
import { IconRefresh } from "@arco-design/web-react/icon";
import { useCallback, useEffect, useState } from "react";
import { client } from "./api";
import { type ChartSeries, chartVar, formatCompact, LineChart, shortModelName } from "./charts";
import { readCache, refreshCache, SETTINGS_KEYS } from "./settings-cache";
import { SettingsPageHeader, SettingsPanel, SettingsSkeleton } from "./settings-ui";
import { useStore } from "./store";

type UsageRow = { day: string; inputTokens: number; outputTokens: number; costUsd: number };
type ModelUsage = { provider: string; modelId: string; inputTokens: number; outputTokens: number; costUsd: number };
type Totals = { inputTokens: number; outputTokens: number; costUsd: number };
type Metrics = Awaited<ReturnType<typeof client.adminMetrics>>;

interface ServiceCache {
  health: Record<string, unknown> | null;
  usage: UsageRow[];
  today: Totals | null;
}

const RANGES = [
  { key: "1h", label: "1小时", ms: 3_600_000 },
  { key: "3h", label: "3小时", ms: 3 * 3_600_000 },
  { key: "6h", label: "6小时", ms: 6 * 3_600_000 },
  { key: "12h", label: "12小时", ms: 12 * 3_600_000 },
  { key: "1d", label: "1天", ms: 86_400_000 },
  { key: "3d", label: "3天", ms: 3 * 86_400_000 },
  { key: "7d", label: "7天", ms: 7 * 86_400_000 },
  { key: "14d", label: "14天", ms: 14 * 86_400_000 },
] as const;
type RangeKey = (typeof RANGES)[number]["key"];

/** 桶宽自动取整：目标 ≤300 点，落在 1m/2m/5m/10m/30m/1h/2h 步长。 */
function bucketFor(ms: number): number {
  const steps = [60_000, 120_000, 300_000, 600_000, 1_800_000, 3_600_000, 7_200_000];
  for (const step of steps) if (ms / step <= 300) return step;
  return 21_600_000;
}

function bucketLabel(ms: number): string {
  return ms < 3_600_000 ? `${ms / 60_000}分钟` : `${ms / 3_600_000}小时`;
}

function localMidnight(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Top5 模型各一条线 + 其余并入「其他」，与桌面端用量图同口径。 */
function modelSeries(
  tokenSeries: Metrics["tokenSeries"],
  pick: (s: Metrics["tokenSeries"][number]) => number[],
  points: number,
): ChartSeries[] {
  const out: ChartSeries[] = tokenSeries.slice(0, 5).map((s, i) => ({
    key: `${s.provider}/${s.modelId}`,
    label: shortModelName(`${s.provider}/${s.modelId}`),
    color: chartVar(i),
    values: pick(s),
  }));
  const rest = tokenSeries.slice(5);
  if (rest.length) {
    out.push({
      key: "__other__",
      label: "其他",
      color: chartVar(11),
      values: Array.from({ length: points }, (_, i) => rest.reduce((n, s) => n + (pick(s)[i] ?? 0), 0)),
    });
  }
  return out;
}

function ChartCard({
  title,
  period,
  buckets,
  series,
  formatValue,
  testId,
}: {
  title: string;
  period: string;
  buckets: number[];
  series: ChartSeries[];
  formatValue?: (n: number) => string;
  testId: string;
}) {
  return (
    <div className="chart-card" data-testid={testId}>
      <div className="chart-card-header">
        <span className="chart-card-title">{title}</span>
        <span className="chart-card-period">周期: {period}</span>
      </div>
      <div className="chart-legend">
        {series.map((s) => (
          <span key={s.key} className="chart-legend-item">
            <span className="chart-dot" style={{ background: s.color }} />
            {s.label}
          </span>
        ))}
      </div>
      {buckets.length ? (
        <LineChart buckets={buckets} series={series} formatValue={formatValue} />
      ) : (
        <Empty description="暂无数据" />
      )}
    </div>
  );
}

export function ServiceDashboard() {
  const showToast = useStore((state) => state.showToast);
  const cached = readCache<ServiceCache>(SETTINGS_KEYS.service);
  const [health, setHealth] = useState<Record<string, unknown> | null>(cached?.health ?? null);
  const [usage, setUsage] = useState<UsageRow[]>(cached?.usage ?? []);
  const [today, setToday] = useState<Totals | null>(cached?.today ?? null);
  const [loading, setLoading] = useState(!cached);
  const [rangeKey, setRangeKey] = useState<RangeKey>("1h");
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [byModel, setByModel] = useState<ModelUsage[]>([]);

  // 常驻轮询：health + 天级用量 + 今日汇总（数字卡）
  const load = useCallback(() => {
    void refreshCache(SETTINGS_KEYS.service, async () => {
      const [nextHealth, nextUsage, nextToday] = await Promise.all([
        client.adminHealth().catch(() => null),
        client.adminUsage(14).catch(() => ({ usage: [] as UsageRow[] })),
        client.adminUsageSummary({ from: localMidnight(), to: Date.now() }).catch(() => null),
      ]);
      return { health: nextHealth, usage: nextUsage.usage, today: nextToday?.totals ?? null };
    })
      .then((data) => {
        setHealth(data.health);
        setUsage(data.usage);
        setToday(data.today);
      })
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => {
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [load]);

  // 图表：range 变化 / 手动刷新 / 60s tick 拉取；卸载即停
  const loadMetrics = useCallback(() => {
    const range = RANGES.find((r) => r.key === rangeKey)!;
    const to = Date.now();
    const from = to - range.ms;
    const bucket = bucketFor(range.ms);
    void client
      .adminMetrics({ from, to, bucket })
      .then(setMetrics)
      .catch((error) => showToast(messageOf(error)));
    void client
      .adminUsageSummary({ from, to })
      .then((result) => setByModel(result.byModel))
      .catch(() => {});
  }, [rangeKey, showToast]);
  useEffect(() => {
    loadMetrics();
    const timer = setInterval(loadMetrics, 60_000);
    return () => clearInterval(timer);
  }, [loadMetrics]);

  const usageColumns: TableColumnProps<UsageRow>[] = [
    { title: "日期", dataIndex: "day" },
    { title: "输入 tokens", dataIndex: "inputTokens", align: "right" },
    { title: "输出 tokens", dataIndex: "outputTokens", align: "right" },
    { title: "成本 USD", dataIndex: "costUsd", align: "right", render: (value) => Number(value).toFixed(4) },
  ];
  const modelTotal = (m: ModelUsage): number => m.inputTokens + m.outputTokens;
  const rangeTotal = byModel.reduce((n, m) => n + modelTotal(m), 0);
  const modelColumns: TableColumnProps<ModelUsage>[] = [
    {
      title: "模型",
      key: "model",
      render: (_, m) => (
        <Typography.Text className="text-xs">
          {m.provider}/{m.modelId}
        </Typography.Text>
      ),
    },
    { title: "输入 tokens", dataIndex: "inputTokens", align: "right" },
    { title: "输出 tokens", dataIndex: "outputTokens", align: "right" },
    { title: "成本 USD", dataIndex: "costUsd", align: "right", render: (value) => Number(value).toFixed(4) },
    {
      title: "占比",
      key: "share",
      align: "right",
      render: (_, m) => (rangeTotal > 0 ? `${Math.round((modelTotal(m) / rangeTotal) * 100)}%` : "—"),
    },
  ];

  const period = metrics ? bucketLabel(metrics.bucketMs) : "—";
  const buckets = metrics?.buckets ?? [];
  const todayTokens = (today?.inputTokens ?? 0) + (today?.outputTokens ?? 0);

  return (
    <div data-testid="settings-service">
      <SettingsPageHeader
        title="服务大盘"
        description="运行指标、token 趋势与用量分析；服务生命周期操作收在右侧按钮。"
        actions={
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
        }
      />
      {loading && !health ? (
        <SettingsSkeleton />
      ) : (
        <>
          <section className="metric-grid">
            {[
              ["执行中", health?.activeRuns ?? 0, "metric-active"],
              ["排队", health?.queuedRuns ?? 0, "metric-queued"],
              ["今日 Tokens", todayTokens.toLocaleString(), "metric-tokens"],
              ["今日成本 USD", (today?.costUsd ?? 0).toFixed(4), "metric-cost"],
            ].map(([label, value, testId]) => (
              <div className="settings-panel" key={String(testId)} data-testid={String(testId)}>
                <div className="settings-panel-body">
                  <div className="metric-label">{String(label)}</div>
                  <div className="metric-value">{String(value)}</div>
                </div>
              </div>
            ))}
          </section>

          <div className="range-bar">
            <div className="range-group">
              {RANGES.map((r) => (
                <button
                  key={r.key}
                  type="button"
                  data-testid={`metrics-range-${r.key}`}
                  aria-pressed={rangeKey === r.key}
                  className={`range-btn ${rangeKey === r.key ? "active" : ""}`}
                  onClick={() => setRangeKey(r.key)}
                >
                  {r.label}
                </button>
              ))}
            </div>
            <Button data-testid="refresh-metrics" icon={<IconRefresh />} onClick={loadMetrics}>
              刷新
            </Button>
          </div>

          <section className="chart-grid">
            <ChartCard
              title="执行中轮次"
              period={period}
              buckets={buckets}
              series={[{ key: "active", label: "执行中", color: chartVar(3), values: metrics?.activeRuns ?? [] }]}
              testId="chart-active"
            />
            <ChartCard
              title="排队轮次"
              period={period}
              buckets={buckets}
              series={[{ key: "queued", label: "排队", color: chartVar(4), values: metrics?.queuedRuns ?? [] }]}
              testId="chart-queued"
            />
            <ChartCard
              title="轮次吞吐"
              period={period}
              buckets={buckets}
              series={[
                { key: "completed", label: "完成", color: chartVar(2), values: metrics?.completed ?? [] },
                { key: "failed", label: "失败", color: chartVar(1), values: metrics?.failed ?? [] },
              ]}
              testId="chart-throughput"
            />
            <ChartCard
              title="Token 消耗（按模型）"
              period={period}
              buckets={buckets}
              series={modelSeries(
                metrics?.tokenSeries ?? [],
                (s) => s.input.map((v, i) => v + (s.output[i] ?? 0)),
                buckets.length,
              )}
              testId="chart-tokens"
            />
            <ChartCard
              title="成本 USD（按模型）"
              period={period}
              buckets={buckets}
              series={modelSeries(metrics?.tokenSeries ?? [], (s) => s.costUsd, buckets.length)}
              formatValue={(n) => `$${formatCompact(n)}`}
              testId="chart-cost"
            />
          </section>

          <SettingsPanel title="按模型用量" description="所选时间范围内各模型的 token 与成本占比。" className="flush">
            <div data-testid="usage-by-model">
              <Table
                rowKey={(m) => `${m.provider}/${m.modelId}`}
                size="small"
                columns={modelColumns}
                data={byModel}
                pagination={false}
              />
            </div>
          </SettingsPanel>

          <SettingsPanel title="用量（近 14 天）" className="flush">
            <Table rowKey="day" size="small" columns={usageColumns} data={usage} pagination={false} />
          </SettingsPanel>
        </>
      )}
    </div>
  );
}
