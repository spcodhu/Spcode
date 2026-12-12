/**
 * Trace 与日志：轮次检索 + span 弹窗 + 实时日志弹窗（按需加载，关闭即停）。
 * 表格重做：短 id + 复制、状态色点中文标签、等宽数字不折行。
 */

import {
  Button,
  Collapse,
  Empty,
  Input,
  Modal,
  Select,
  Table,
  type TableColumnProps,
  Typography,
} from "@arco-design/web-react";
import { IconClose, IconCopy, IconEye, IconRefresh, IconSearch } from "@arco-design/web-react/icon";
import type { TraceSpan } from "@spcode/shared/superagent";
import { useCallback, useEffect, useRef, useState } from "react";
import { client } from "./api";
import { readCache, SETTINGS_KEYS, writeCache } from "./settings-cache";
import { SettingsPageHeader, SettingsPanel, SettingsSkeleton } from "./settings-ui";
import { useStore } from "./store";

type TraceResult = {
  runId: string;
  conversationId: string;
  feishuEventId: string | null;
  status: string;
  startedAt: number;
  endedAt: number | null;
  spanCount: number;
};
type LogEntry = { seq: number; ts: number; level: string; component: string; message: string };
type TraceFilter = { conversationId?: string; eventId?: string };

interface TracesCache {
  traces: TraceResult[];
}

const LOG_POLL_MS = 3000;
const LOG_TAIL = 200;
const LOG_MAX = 500;

const STATUS_META: Record<string, { label: string; color: string }> = {
  completed: { label: "已完成", color: "var(--color-success)" },
  failed: { label: "失败", color: "var(--color-danger)" },
  running: { label: "执行中", color: "#5b9bd5" },
  waiting_confirmation: { label: "待确认", color: "var(--color-warning)" },
  queued: { label: "排队", color: "var(--color-text-tertiary)" },
  interrupted: { label: "已中断", color: "#c76d5b" },
  cancelled: { label: "已取消", color: "var(--color-text-tertiary)" },
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatDuration(startedAt: number, endedAt: number | null): string {
  if (endedAt === null) return "—";
  const ms = Math.max(endedAt - startedAt, 0);
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function shortId(id: string): string {
  return id.length > 20 ? `${id.slice(0, 12)}…${id.slice(-6)}` : id;
}

export function TracesSettings() {
  const showToast = useStore((state) => state.showToast);
  const serviceRevision = useStore((state) => state.serviceRevision);
  const cached = readCache<TracesCache>(SETTINGS_KEYS.traces);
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

  const copy = (text: string): void => {
    void navigator.clipboard
      .writeText(text)
      .then(() => showToast("已复制"))
      .catch(() => showToast("复制失败"));
  };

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
          writeCache(SETTINGS_KEYS.traces, { traces: result.traces });
        }
      })
      .catch((error) => {
        if (alive) showToast(messageOf(error));
      })
      .finally(() => {
        if (alive) setLoading(false);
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

  const searchTraces = (): void => {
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

  const traceColumns: TableColumnProps<TraceResult>[] = [
    {
      title: "轮次",
      dataIndex: "runId",
      width: 200,
      render: (_, trace) => (
        <span className="trace-id" title={trace.runId}>
          <code>{shortId(trace.runId)}</code>
          <Button
            className="trace-copy-btn"
            type="text"
            size="mini"
            icon={<IconCopy />}
            aria-label="复制轮次 ID"
            onClick={() => copy(trace.runId)}
          />
        </span>
      ),
    },
    {
      title: "状态",
      dataIndex: "status",
      width: 100,
      render: (_, trace) => {
        const meta = STATUS_META[trace.status] ?? { label: trace.status, color: "var(--color-text-tertiary)" };
        return (
          <span className="trace-status">
            <span className="trace-status-dot" style={{ background: meta.color }} />
            {meta.label}
          </span>
        );
      },
    },
    {
      title: "Spans",
      dataIndex: "spanCount",
      width: 70,
      align: "right",
      render: (v) => <span className="trace-num">{v}</span>,
    },
    {
      title: "开始时间",
      dataIndex: "startedAt",
      width: 140,
      render: (v) => <span className="trace-num">{formatTime(Number(v))}</span>,
    },
    {
      title: "耗时",
      key: "duration",
      width: 80,
      align: "right",
      render: (_, trace) => <span className="trace-num">{formatDuration(trace.startedAt, trace.endedAt)}</span>,
    },
    {
      title: "飞书 eventId",
      dataIndex: "feishuEventId",
      width: 160,
      render: (_, trace) =>
        trace.feishuEventId ? (
          <span className="trace-id" title={trace.feishuEventId}>
            <code>{shortId(trace.feishuEventId)}</code>
            <Button
              className="trace-copy-btn"
              type="text"
              size="mini"
              icon={<IconCopy />}
              aria-label="复制 eventId"
              onClick={() => copy(trace.feishuEventId!)}
            />
          </span>
        ) : (
          <Typography.Text type="secondary">—</Typography.Text>
        ),
    },
    {
      title: "操作",
      key: "actions",
      width: 90,
      render: (_, trace) => (
        <Button
          data-testid={`trace-view-${trace.runId}`}
          type="text"
          size="small"
          onClick={() => openSpans(trace.runId)}
        >
          查看轨迹
        </Button>
      ),
    },
  ];
  const filteredLogs = logLevel === "all" ? logs : logs.filter((entry) => entry.level === logLevel);

  return (
    <div data-testid="settings-traces">
      <SettingsPageHeader title="Trace 与日志" description="检索执行轨迹、查看 span 详情与实时运维日志。" />
      {loading && !traces.length ? (
        <SettingsSkeleton />
      ) : (
        <SettingsPanel
          title="Trace 搜索"
          description="默认展示最近 50 条轮次，轮次事件自动刷新；输入 run_ 直接打开轨迹。"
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
            {traces.length ? (
              <Table
                className="trace-table"
                rowKey="runId"
                size="small"
                columns={traceColumns}
                data={traces}
                pagination={false}
                scroll={{ x: 900 }}
              />
            ) : (
              <Empty description="暂无轮次" />
            )}
          </div>
        </SettingsPanel>
      )}

      <SettingsPanel
        title="实时日志"
        description="按需加载：打开窗口后才拉取并每 3 秒增量刷新，关闭即停止，不占常驻带宽。"
      >
        <Button data-testid="open-logs" icon={<IconEye />} onClick={() => setLogsVisible(true)}>
          查看实时日志
        </Button>
      </SettingsPanel>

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
