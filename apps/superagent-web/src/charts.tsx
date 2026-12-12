/**
 * 服务大盘时间序列图表：纯 SVG 折线 + hover tooltip，不引入图表库（沿用桌面端惯例）。
 * 色板 --chart-1..12 在 styles.css 定义，随主题无关；超出用黄金角色相派生。
 */

import { useEffect, useRef, useState } from "react";

const CHART_COLORS = [
  "--chart-1",
  "--chart-2",
  "--chart-3",
  "--chart-4",
  "--chart-5",
  "--chart-6",
  "--chart-7",
  "--chart-8",
  "--chart-9",
  "--chart-10",
  "--chart-11",
  "--chart-12",
] as const;

/** 色号 → CSS 颜色；同一色号在图例/曲线/tooltip 三处必然同色。 */
export function chartVar(i: number): string {
  const idx = Math.max(0, Math.trunc(i));
  const name = CHART_COLORS[idx];
  if (name) return `var(${name})`;
  const hue = Math.round((idx * 137.508) % 360);
  return `hsl(${hue} 62% 64%)`;
}

/** 向上取整到 1/2/2.5/5×10^k 的“好看”刻度（与桌面端 chart.ts 同口径）。 */
export function niceScale(v: number): { max: number; ticks: number[] } {
  if (!(v > 0) || !Number.isFinite(v)) return { max: 1, ticks: [0, 1] };
  const rawStep = v / 4;
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / mag;
  const stepNorm = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  const step = stepNorm * mag;
  const intervals = Math.max(1, Math.ceil(v / step - 1e-10));
  return { max: intervals * step, ticks: Array.from({ length: intervals + 1 }, (_, i) => i * step) };
}

/** provider/modelId → 末段短名（超长截断）。 */
export function shortModelName(model: string): string {
  const id = model.split("/").pop() ?? model;
  return id.length > 24 ? `${id.slice(0, 24)}…` : id;
}

/** 紧凑数字：1.2K / 3.4M，tooltip 与轴标签共用。 */
export function formatCompact(n: number): string {
  if (!Number.isFinite(n)) return "0";
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

export interface ChartSeries {
  key: string;
  label: string;
  color: string;
  values: number[];
}

function useContainerWidth(): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(600);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      if (w > 0) setWidth(w);
    });
    ro.observe(el);
    setWidth(el.clientWidth || 600);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

const HEIGHT = 180;
const MARGIN = { top: 10, right: 10, bottom: 22, left: 46 };

function timeLabel(ts: number, spanMs: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (spanMs > 2 * 86_400_000) return `${d.getMonth() + 1}/${d.getDate()}`;
  if (spanMs > 86_400_000) return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  return `${hh}:${mm}`;
}

/**
 * 多序列折线图：y 轴 nice 刻度 + 网格线，x 轴时间标签，hover 最近桶 tooltip。
 * buckets 为各桶起始时间戳；series.values 与 buckets 对齐。
 */
export function LineChart({
  buckets,
  series,
  formatValue = formatCompact,
  testId,
}: {
  buckets: number[];
  series: ChartSeries[];
  formatValue?: (n: number) => string;
  testId?: string;
}) {
  const [ref, width] = useContainerWidth();
  const [hover, setHover] = useState<number | null>(null);
  const n = buckets.length;
  const plotW = Math.max(width - MARGIN.left - MARGIN.right, 10);
  const plotH = HEIGHT - MARGIN.top - MARGIN.bottom;
  const maxValue = Math.max(0, ...series.flatMap((s) => s.values));
  const { max, ticks } = niceScale(maxValue);
  const xOf = (i: number): number => MARGIN.left + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const yOf = (v: number): number => MARGIN.top + plotH - (v / max) * plotH;
  const spanMs = n > 1 ? buckets[n - 1]! - buckets[0]! : 0;
  const xTickIdx = n <= 1 ? [0] : [0, Math.floor((n - 1) / 3), Math.floor((2 * (n - 1)) / 3), n - 1];

  const onMove = (e: React.MouseEvent<SVGSVGElement>): void => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left - MARGIN.left;
    const idx = Math.round((x / plotW) * (n - 1));
    setHover(Math.min(Math.max(idx, 0), n - 1));
  };

  return (
    <div className="chart-plot" ref={ref} data-testid={testId}>
      <svg
        width={width}
        height={HEIGHT}
        role="img"
        aria-label="时间序列图表"
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
      >
        {ticks.map((t) => (
          <g key={t}>
            <line
              x1={MARGIN.left}
              x2={width - MARGIN.right}
              y1={yOf(t)}
              y2={yOf(t)}
              stroke="var(--color-border)"
              strokeWidth={1}
            />
            <text x={MARGIN.left - 6} y={yOf(t) + 3} textAnchor="end" className="chart-axis-label">
              {formatValue(t)}
            </text>
          </g>
        ))}
        {xTickIdx.map((i) => (
          <text key={i} x={xOf(i)} y={HEIGHT - 6} textAnchor="middle" className="chart-axis-label">
            {timeLabel(buckets[i]!, spanMs)}
          </text>
        ))}
        {series.map((s) => (
          <polyline
            key={s.key}
            fill="none"
            stroke={s.color}
            strokeWidth={1.6}
            points={s.values.map((v, i) => `${xOf(i)},${yOf(v)}`).join(" ")}
          />
        ))}
        {hover !== null && (
          <g>
            <line
              x1={xOf(hover)}
              x2={xOf(hover)}
              y1={MARGIN.top}
              y2={MARGIN.top + plotH}
              stroke="var(--color-border-strong)"
              strokeWidth={1}
            />
            {series.map((s) => (
              <circle key={s.key} cx={xOf(hover)} cy={yOf(s.values[hover] ?? 0)} r={3} fill={s.color} />
            ))}
          </g>
        )}
      </svg>
      {hover !== null && (
        <div
          className="chart-tooltip"
          style={{
            left: Math.min(Math.max(xOf(hover) + 8, 4), Math.max(width - 150, 4)),
            top: 4,
          }}
        >
          <div className="chart-tooltip-time">{new Date(buckets[hover]!).toLocaleString()}</div>
          {series.map((s) => (
            <div key={s.key} className="chart-tooltip-row">
              <span className="chart-dot" style={{ background: s.color }} />
              <span className="chart-tooltip-label">{s.label}</span>
              <span className="chart-tooltip-value">{formatValue(s.values[hover] ?? 0)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
