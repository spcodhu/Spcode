import type { ControlLogEntry, ControlWorkerNode } from "@spcode/shared/control-client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getControlClient } from "../control";
import { Icon } from "./Icon";
import { SAButton, SACard, SASectionHeader } from "./SuperAgentUI";

type SourceFilter = { source?: "server" | "worker"; nodeId?: string };

const LEVEL_STYLE: Record<ControlLogEntry["level"], string> = {
  debug: "text-text-tertiary",
  info: "text-text-secondary",
  warn: "text-warning",
  error: "text-danger",
};

function formatTime(ts: number): string {
  const date = new Date(ts);
  const pad = (value: number, length = 2) => String(value).padStart(length, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

/** 实时日志面板：2s 轮询 + seq 增量游标；过滤条件变更时全量重拉最近 500 条 */
export function SuperAgentLogs() {
  const { t } = useTranslation("superagent");
  const client = getControlClient();
  const [entries, setEntries] = useState<ControlLogEntry[]>([]);
  const [nodes, setNodes] = useState<ControlWorkerNode[]>([]);
  const [source, setSource] = useState("all");
  const [level, setLevel] = useState("");
  const [query, setQuery] = useState("");
  const [paused, setPaused] = useState(false);
  const [logFile, setLogFile] = useState<string | null>(null);
  const [error, setError] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottom = useRef(true);
  const lastSeq = useRef(0);

  const filter = useMemo<SourceFilter>(() => {
    if (source === "server") return { source: "server" };
    if (source.startsWith("worker:")) return { source: "worker", nodeId: source.slice("worker:".length) };
    return {};
  }, [source]);

  const reload = useCallback(async () => {
    try {
      const result = await client.adminLogs({
        tail: 500,
        ...filter,
        ...(level ? { level: level as ControlLogEntry["level"] } : {}),
        ...(query.trim() ? { q: query.trim() } : {}),
      });
      lastSeq.current = result.entries.at(-1)?.seq ?? 0;
      setEntries(result.entries);
      setLogFile(result.logFile);
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [client, filter, level, query]);

  // 过滤条件变化：重置游标并全量重拉
  useEffect(() => {
    lastSeq.current = 0;
    setEntries([]);
    void reload();
  }, [reload]);

  // 增量轮询：暂停时完全静默，恢复后立即补拉
  useEffect(() => {
    if (paused) return;
    let cancelled = false;
    let inFlight = false;
    const tick = async () => {
      // 服务端无响应时请求挂起期间不再叠加新请求，避免并发累积
      if (inFlight) return;
      inFlight = true;
      try {
        const result = await client.adminLogs({
          after: lastSeq.current,
          tail: 500,
          ...filter,
          ...(level ? { level: level as ControlLogEntry["level"] } : {}),
          ...(query.trim() ? { q: query.trim() } : {}),
        });
        if (cancelled || result.entries.length === 0) return;
        lastSeq.current = result.entries.at(-1)!.seq;
        setEntries((current) => [...current, ...result.entries].slice(-2000));
        setLogFile(result.logFile);
      } catch {
        // 轮询失败静默，下一轮重试；初始加载的错误由 reload 展示
      } finally {
        inFlight = false;
      }
    };
    const timer = setInterval(() => void tick(), 2000);
    void tick();
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [client, filter, level, query, paused]);

  useEffect(() => {
    void client
      .workerNodes()
      .then(setNodes)
      .catch(() => {});
  }, [client]);

  // 新日志到达时，只有用户本来就在底部才自动跟随
  useEffect(() => {
    const element = scrollRef.current;
    if (element && stickToBottom.current && entries.length > 0) element.scrollTop = element.scrollHeight;
  }, [entries]);

  const onScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
  };

  return (
    <div className="space-y-5" data-testid="superagent-logs">
      <SACard className="sa-card-padded">
        <SASectionHeader
          icon="clipboard"
          title={t("logs.title")}
          description={t("logs.subtitle")}
          action={
            <SAButton
              icon={paused ? "refresh" : "x"}
              onClick={() => setPaused((value) => !value)}
              data-testid="logs-toggle-pause"
            >
              {paused ? t("logs.resume") : t("logs.pause")}
            </SAButton>
          }
        />
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <select
            className="form-control sa-input max-w-[220px]"
            value={source}
            onChange={(event) => setSource(event.target.value)}
            aria-label={t("logs.source")}
            data-testid="logs-source"
          >
            <option value="all">{t("logs.sourceAll")}</option>
            <option value="server">{t("logs.sourceServer")}</option>
            {nodes.map((node) => (
              <option key={node.id} value={`worker:${node.id}`}>
                {t("logs.workerNode", { name: node.name })}
              </option>
            ))}
          </select>
          <select
            className="form-control sa-input max-w-[140px]"
            value={level}
            onChange={(event) => setLevel(event.target.value)}
            aria-label={t("logs.level")}
            data-testid="logs-level"
          >
            <option value="">{t("logs.levelAll")}</option>
            {(["debug", "info", "warn", "error"] as const).map((value) => (
              <option key={value} value={value}>
                {value.toUpperCase()}
              </option>
            ))}
          </select>
          <input
            className="form-control sa-input min-w-0 flex-1"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("logs.search")}
            aria-label={t("logs.search")}
            data-testid="logs-search"
          />
        </div>
        <p className="mt-2 text-[11px] text-text-tertiary">
          {logFile ? t("logs.file", { path: logFile }) : t("logs.fileDisabled")}
        </p>
      </SACard>
      {error && (
        <div className="sa-error" role="alert">
          {error}
        </div>
      )}
      <SACard className="overflow-hidden">
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className="max-h-[560px] overflow-y-auto bg-bg-root px-4 py-3 font-mono text-[11px] leading-5"
          data-testid="logs-stream"
        >
          {entries.length === 0 ? (
            <p className="py-10 text-center text-text-tertiary">{paused ? t("logs.empty") : t("logs.waiting")}</p>
          ) : (
            entries.map((entry) => (
              <div key={entry.seq} className="flex gap-2 whitespace-pre-wrap break-all">
                <span className="shrink-0 text-text-tertiary">{formatTime(entry.ts)}</span>
                <span className={`shrink-0 font-semibold uppercase ${LEVEL_STYLE[entry.level]}`}>
                  {entry.level.padEnd(5)}
                </span>
                <span className="shrink-0 text-accent">
                  {entry.source === "worker" ? `worker:${(entry.nodeId ?? "?").slice(0, 12)}` : "server"}
                </span>
                <span className="shrink-0 text-text-tertiary">[{entry.component}]</span>
                <span className={LEVEL_STYLE[entry.level]}>{entry.message}</span>
              </div>
            ))
          )}
        </div>
      </SACard>
      <div className="flex items-center gap-2 text-[11px] text-text-tertiary">
        <Icon name="zap" size={12} />
        <span>{entries.length > 0 ? `seq ${entries[0]!.seq} ~ ${entries.at(-1)!.seq}` : "-"}</span>
      </div>
    </div>
  );
}
