import type { AttemptSnapshot, WorkItem } from "@spcode/shared/superagent";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Icon } from "./Icon";
import { SAButton } from "./SuperAgentUI";

export interface WorkerEventView {
  id: number;
  seq: number;
  type: string;
  payload: unknown;
  createdAt: number;
}

function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function activityName(event: WorkerEventView): string {
  if (!event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) return event.type;
  const payload = event.payload as { event?: { type?: unknown }; type?: unknown };
  const nested = payload.event?.type;
  return typeof nested === "string" ? `${event.type} · ${nested}` : event.type;
}

export function SuperAgentProgress({
  item,
  attempts,
  events,
  enabled,
  paused,
  dispatching,
  onDispatch,
}: {
  item: WorkItem;
  attempts: AttemptSnapshot[];
  events: WorkerEventView[];
  enabled: boolean;
  paused: boolean;
  dispatching: boolean;
  onDispatch: () => void;
}) {
  const { t } = useTranslation("superagent");
  const [now, setNow] = useState(Date.now());
  const terminal = ["COMPLETED", "CANCELLED"].includes(item.status);
  useEffect(() => {
    if (terminal) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [terminal]);
  const activeAttempt =
    attempts.find((attempt) => attempt.id === item.activeAttemptId) ??
    attempts.find((attempt) => !["COMPLETED", "FAILED", "CANCELLED", "RECOVERED"].includes(attempt.status)) ??
    null;
  const latestEvent = events[0] ?? null;
  const readonly = item.kind === "QUESTION" || item.kind === "RESEARCH";
  const steps = readonly
    ? [
        { key: "queue", label: t("progress.steps.queue") },
        { key: "working", label: t("progress.steps.readonly") },
        { key: "report", label: t("progress.steps.report") },
      ]
    : [
        { key: "plan", label: t("progress.steps.plan") },
        { key: "approval", label: t("progress.steps.approval") },
        { key: "working", label: t("progress.steps.execution") },
        { key: "report", label: t("progress.steps.completion") },
      ];
  const activeIndex = useMemo(() => {
    if (readonly) {
      if (item.status === "COMPLETED") return 2;
      if (item.status === "QUEUED") return 0;
      return 1;
    }
    if (item.status === "PLANNING") return 0;
    if (item.status === "AWAITING_PLAN_APPROVAL") return 1;
    if (["VALIDATING", "COMMITTING", "COMPLETED"].includes(item.status)) return 3;
    return 2;
  }, [item.status, readonly]);
  const startedAt = activeAttempt?.createdAt ?? item.createdAt;
  const dispatch = item.dispatch;
  // QUEUED 尚未被领取；PLANNING 无 Attempt 同样是静默卡点（内置 Worker 未启用/并发为 0/暂停等），都给出诊断。
  const showDiagnostic = item.status === "QUEUED" || (item.status === "PLANNING" && !activeAttempt);
  const builtInIdle = dispatch?.builtInAvailable
    ? Math.max(0, (dispatch.builtInConcurrency ?? 2) - (dispatch.builtInRunning ?? 0))
    : 0;
  const anyIdle = (dispatch?.matchingIdleCapacity ?? 0) > 0 || builtInIdle > 0;
  const queueReason = !enabled
    ? t("progress.reasons.disabled")
    : paused
      ? t("progress.reasons.paused")
      : dispatch?.builtInAvailable && dispatch.builtInConcurrency === 0
        ? t("progress.reasons.zeroConcurrency")
        : !dispatch || (dispatch.onlineNodes === 0 && !dispatch.builtInAvailable)
          ? t("progress.reasons.noWorker")
          : dispatch.matchingNodes === 0 && !dispatch.builtInAvailable && dispatch.repoFilteredNodes > 0
            ? t("progress.reasons.repo")
            : !anyIdle
              ? t("progress.reasons.capacity")
              : item.status === "PLANNING"
                ? t("progress.reasons.planningStuck")
                : t("progress.reasons.waiting");

  return (
    <section
      className={`sa-progress ${item.status === "QUEUED" ? "sa-progress-queued" : ""}`}
      data-testid="workitem-progress"
    >
      <div className="sa-progress-heading">
        <div>
          <span className="sa-progress-eyebrow">{t("progress.title")}</span>
          <div className="sa-progress-current">
            <span className={terminal ? "sa-progress-dot" : "sa-progress-dot sa-progress-dot-live"} />
            {activeAttempt ? t(`progress.role.${activeAttempt.role}`) : t(`state.${item.status}`)}
            <span className="sa-progress-elapsed">{duration(now - startedAt)}</span>
          </div>
        </div>
        {activeAttempt?.heartbeatAt && (
          <span className="sa-progress-heartbeat">
            {t("progress.heartbeat", { time: new Date(activeAttempt.heartbeatAt).toLocaleTimeString() })}
          </span>
        )}
      </div>

      <div className="sa-progress-steps">
        {steps.map((step, index) => (
          <div
            key={step.key}
            className={`sa-progress-step ${index < activeIndex || item.status === "COMPLETED" ? "sa-progress-step-done" : index === activeIndex ? "sa-progress-step-active" : ""}`}
          >
            <span className="sa-progress-step-marker">
              {index < activeIndex || item.status === "COMPLETED" ? <Icon name="check" size={11} /> : index + 1}
            </span>
            <span>{step.label}</span>
          </div>
        ))}
      </div>

      {showDiagnostic && (
        <div className="sa-queue-diagnostic" data-testid="queue-diagnostic">
          <div className="min-w-0 flex-1">
            <div className="sa-queue-reason">{queueReason}</div>
            {dispatch && (
              <div className="sa-queue-detail">
                {t("progress.workerSummary", {
                  online: dispatch.onlineNodes + (dispatch.builtInAvailable ? 1 : 0),
                  matching: dispatch.matchingNodes + (dispatch.builtInAvailable ? 1 : 0),
                  idle: dispatch.matchingIdleCapacity + builtInIdle,
                  draining: dispatch.drainingNodes,
                })}
                {dispatch.builtInAvailable &&
                  ` · ${t("progress.builtInSummary", {
                    running: dispatch.builtInRunning ?? 0,
                    concurrency: dispatch.builtInConcurrency ?? 0,
                  })}`}
              </div>
            )}
          </div>
          <SAButton
            variant="secondary"
            icon="zap"
            disabled={dispatching || !enabled || paused}
            onClick={onDispatch}
            data-testid="dispatch-workitem"
          >
            {dispatching ? t("progress.dispatching") : t("progress.dispatchNow")}
          </SAButton>
        </div>
      )}

      <div className="sa-progress-activity" data-testid="latest-worker-activity">
        <span>{t("progress.latest")}</span>
        {latestEvent ? (
          <span className="min-w-0 truncate">
            {new Date(latestEvent.createdAt).toLocaleTimeString()} · {activityName(latestEvent)}
          </span>
        ) : (
          <span className="text-text-tertiary">
            {activeAttempt ? t("progress.waitingActivity") : t("progress.noActivity")}
          </span>
        )}
      </div>
    </section>
  );
}
