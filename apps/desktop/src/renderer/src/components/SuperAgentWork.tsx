import { createRequestId } from "@spcode/shared";
import type { PlanRevision, SuperAgentCommand, SuperAgentSnapshot, WorkItem } from "@spcode/shared/superagent";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getControlClient } from "../control";
import { Icon } from "./Icon";
import { SuperAgentProgress, type WorkerEventView } from "./SuperAgentProgress";
import { SAButton, SACard, SAEmpty, SAField, SAKindBadge, SASectionHeader, SAStatusBadge } from "./SuperAgentUI";

function canDeleteWorkItem(item: WorkItem): boolean {
  return (
    !item.activeAttemptId &&
    ["PLANNING", "AWAITING_PLAN_APPROVAL", "QUEUED", "CANCELLED", "COMPLETED", "FAILED", "BLOCKED"].includes(
      item.status,
    )
  );
}

interface WorkProps {
  snapshot: SuperAgentSnapshot | null;
  repo: string;
  onRepoChange: (value: string) => void;
  title: string;
  onTitleChange: (value: string) => void;
  request: string;
  onRequestChange: (value: string) => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
  busy: boolean;
  execute: (command: SuperAgentCommand) => Promise<void>;
  onRefresh: () => Promise<void>;
}

export function SuperAgentWork(props: WorkProps) {
  const { t } = useTranslation("superagent");
  const selected = props.snapshot?.workItems.find((item) => item.id === props.selectedId) ?? null;
  return (
    <div className="sa-work-grid" data-testid="superagent-workspace">
      <div className="sa-work-column">
        <SACard className="sa-card-padded">
          <SASectionHeader icon="plus" title={t("createTitle")} description={t("createDescription")} />
          <div className="sa-create-body">
            <SAField label={t("repo")} value={props.repo} onChange={props.onRepoChange} mono />
            <SAField
              label={t("workItemTitle")}
              value={props.title}
              onChange={props.onTitleChange}
              placeholder={t("titlePlaceholder")}
            />
            <label className="sa-field">
              <span className="sa-field-label">{t("request")}</span>
              <textarea
                value={props.request}
                onChange={(event) => props.onRequestChange(event.target.value)}
                rows={5}
                placeholder={t("requestPlaceholder")}
                className="form-control sa-textarea"
              />
            </label>
            <div className="sa-create-note">{t("createHint")}</div>
            <SAButton
              variant="primary"
              icon="sparkles"
              disabled={props.busy || !props.title.trim() || !props.request.trim() || !props.repo.trim()}
              onClick={() =>
                void props.execute({
                  type: "workitem.create",
                  requestId: createRequestId(),
                  repo: props.repo.trim(),
                  title: props.title.trim(),
                  request: props.request.trim(),
                })
              }
              data-testid="create-workitem"
              className="w-full"
            >
              {t("create")}
            </SAButton>
          </div>
        </SACard>

        <SACard className="overflow-hidden">
          <div className="sa-list-header">
            <div>
              <h2 className="sa-section-title">{t("workItems")}</h2>
              <p className="mt-1 text-[10px] text-text-tertiary">
                {t("revision", { revision: props.snapshot?.revision ?? 0 })}
              </p>
            </div>
            <span className="sa-badge sa-badge-muted">{props.snapshot?.workItems.length ?? 0}</span>
          </div>
          <div className="sa-list-body">
            {props.snapshot?.workItems.length ? (
              props.snapshot.workItems.map((item) => (
                <WorkItemRow
                  key={item.id}
                  item={item}
                  active={props.selectedId === item.id}
                  onClick={() => props.onSelect(item.id)}
                  plan={props.snapshot?.plans.find((plan) => plan.id === item.currentPlanId) ?? null}
                  busy={props.busy}
                  execute={props.execute}
                />
              ))
            ) : (
              <SAEmpty title={t("empty")} description={t("emptyHint")} />
            )}
          </div>
        </SACard>
      </div>
      <WorkItemDetail {...props} selected={selected} />
    </div>
  );
}

function WorkItemRow({
  item,
  plan,
  active,
  busy,
  onClick,
  execute,
}: {
  item: WorkItem;
  plan: PlanRevision | null;
  active: boolean;
  busy: boolean;
  onClick: () => void;
  execute: (command: SuperAgentCommand) => Promise<void>;
}) {
  const { t } = useTranslation("superagent");
  const pending = item.status === "AWAITING_PLAN_APPROVAL" && plan?.status === "PENDING";
  const planning = item.status === "PLANNING";
  const reject = () => {
    if (pending && plan) {
      void execute({
        type: "plan.reject",
        workItemId: item.id,
        planId: plan.id,
        planHash: plan.planHash,
      });
    } else if (planning) {
      void execute({ type: "workitem.cancel", workItemId: item.id });
    }
  };
  return (
    <div className={`sa-workitem ${active ? "sa-workitem-active" : ""}`}>
      <button type="button" onClick={onClick} className="sa-workitem-main">
        <div className="sa-workitem-top">
          <span className="sa-workitem-title">{item.title}</span>
          <SAStatusBadge state={item.status} />
        </div>
        <div className="sa-workitem-meta">
          <SAKindBadge kind={item.kind} />
          <span className="min-w-0 truncate">{item.repo}</span>
        </div>
      </button>
      {(pending || planning || canDeleteWorkItem(item)) && (
        <div className="sa-workitem-actions">
          {pending && plan && (
            <SAButton
              variant="primary"
              disabled={busy}
              onClick={() =>
                void execute({
                  type: "plan.approve",
                  workItemId: item.id,
                  planId: plan.id,
                  planHash: plan.planHash,
                })
              }
              data-testid={`approve-workitem-${item.id}`}
            >
              {t("approve")}
            </SAButton>
          )}
          {(pending || planning) && (
            <SAButton variant="secondary" disabled={busy} onClick={reject} data-testid={`reject-workitem-${item.id}`}>
              {t("rejectTask")}
            </SAButton>
          )}
          {canDeleteWorkItem(item) && (
            <SAButton
              variant="ghost"
              icon="trash"
              disabled={busy}
              onClick={() => {
                if (window.confirm(t("deleteConfirm", { title: item.title }))) {
                  void execute({ type: "workitem.delete", workItemId: item.id });
                }
              }}
              data-testid={`delete-workitem-${item.id}`}
              aria-label={t("deleteNamed", { title: item.title })}
            >
              {t("delete")}
            </SAButton>
          )}
        </div>
      )}
    </div>
  );
}

function WorkItemDetail(props: WorkProps & { selected: WorkItem | null }) {
  const { t } = useTranslation("superagent");
  const client = getControlClient();
  const { selected } = props;
  const [planContent, setPlanContent] = useState("");
  const [baseSha, setBaseSha] = useState("");
  const [verification, setVerification] = useState("pnpm lint && pnpm typecheck && pnpm test");
  const [changeScope, setChangeScope] = useState("");
  const [events, setEvents] = useState<WorkerEventView[]>([]);
  const [shareUrl, setShareUrl] = useState("");
  const [localError, setLocalError] = useState("");
  const [dispatching, setDispatching] = useState(false);
  const selectedId = selected?.id ?? null;
  const selectedStatus = selected?.status ?? null;
  const revision = props.snapshot?.revision ?? 0;
  const selectedPlan = props.snapshot?.plans.find((plan) => plan.id === selected?.currentPlanId) ?? null;
  const attempts = props.snapshot?.attempts.filter((attempt) => attempt.workItemId === selectedId) ?? [];
  const audit = props.snapshot?.audit.filter((entry) => entry.workItemId === selectedId) ?? [];

  // biome-ignore lint/correctness/useExhaustiveDependencies: 切换选中工作项时重置详情局部状态
  useEffect(() => {
    setPlanContent("");
    setShareUrl("");
    setLocalError("");
    setEvents([]);
    setDispatching(false);
  }, [selectedId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: revision 变化代表快照刷新，立即补拉一次事件
  useEffect(() => {
    let alive = true;
    let inFlight = false;
    if (!selectedId) return;
    const load = () => {
      // 请求挂起期间不再叠加新请求，避免弱网/服务无响应时并发累积
      if (inFlight) return;
      inFlight = true;
      client
        .workItemEvents(selectedId)
        .then((next) => {
          if (alive) setEvents(next);
        })
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    };
    void load();
    if (!selectedStatus || ["COMPLETED", "CANCELLED"].includes(selectedStatus)) {
      return () => {
        alive = false;
      };
    }
    const timer = setInterval(() => void load(), 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [client, selectedId, selectedStatus, revision]);

  if (!selected) {
    return (
      <SACard>
        <SAEmpty title={t("emptyDetail")} description={t("emptyDetailHint")} />
      </SACard>
    );
  }

  const shareArtifact = async (artifactId: string) => {
    try {
      const created = await client.createShareLink(artifactId, Date.now() + 60 * 60_000);
      setShareUrl(new URL(created.url, window.location.href).href);
      setLocalError("");
    } catch (cause) {
      setLocalError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const dispatchNow = async () => {
    setDispatching(true);
    setLocalError("");
    try {
      await client.dispatchWorkers();
      await props.onRefresh();
    } catch (cause) {
      setLocalError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDispatching(false);
    }
  };

  const submitPlan = (approve = false) => {
    void props.execute({
      type: "plan.submit",
      workItemId: selected.id,
      content: planContent.trim(),
      baseSha: baseSha.trim(),
      verification: verification
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
      changeScope: changeScope
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean),
      ...(approve ? { approve: true } : {}),
    });
  };

  return (
    <SACard className="sa-detail">
      <header className="sa-detail-header">
        <div className="sa-detail-meta">
          <SAStatusBadge state={selected.status} />
          <SAKindBadge kind={selected.kind} />
          <span className="text-[11px] text-text-tertiary">{selected.repo}</span>
          <span className="sa-detail-id">{selected.id}</span>
        </div>
        <h2 className="sa-detail-title">{selected.title}</h2>
        <p className="sa-detail-request">{selected.request}</p>
        {(selected.status === "PLANNING" || canDeleteWorkItem(selected)) && (
          <div className="mt-4 flex flex-wrap gap-2">
            {selected.status === "PLANNING" && (
              <SAButton
                variant="secondary"
                disabled={props.busy}
                onClick={() => void props.execute({ type: "workitem.cancel", workItemId: selected.id })}
                data-testid="reject-planning-workitem"
              >
                {t("rejectTask")}
              </SAButton>
            )}
            {canDeleteWorkItem(selected) && (
              <SAButton
                variant="danger"
                icon="trash"
                disabled={props.busy}
                onClick={() => {
                  if (window.confirm(t("deleteConfirm", { title: selected.title }))) {
                    void props.execute({ type: "workitem.delete", workItemId: selected.id });
                  }
                }}
                data-testid="delete-workitem"
              >
                {t("delete")}
              </SAButton>
            )}
          </div>
        )}
      </header>

      <div className="sa-detail-body">
        {localError && (
          <div className="sa-error" role="alert">
            {localError}
          </div>
        )}
        {!["COMPLETED", "CANCELLED"].includes(selected.status) && (
          <SuperAgentProgress
            item={selected}
            attempts={attempts}
            events={events}
            enabled={props.snapshot?.enabled === true}
            paused={props.snapshot?.service.processingPaused === true}
            dispatching={dispatching}
            onDispatch={() => void dispatchNow()}
          />
        )}
        {(selected.kind ?? "TASK") === "TASK" &&
          (selected.status === "PLANNING" || selected.status === "AWAITING_PLAN_APPROVAL") && (
            <section className="sa-plan-editor">
              <SASectionHeader
                icon="fileText"
                title={selectedPlan ? t("submitRevision", { revision: selectedPlan.revision }) : t("submitPlan")}
                description={t("planEntryDescription")}
              />
              <div className="mt-4 grid gap-4">
                <label className="sa-field">
                  <span className="sa-field-label">{t("planContent")}</span>
                  <textarea
                    aria-label={t("planContent")}
                    value={planContent}
                    onChange={(event) => setPlanContent(event.target.value)}
                    rows={8}
                    placeholder={t("planPlaceholder")}
                    className="form-control sa-textarea font-mono"
                  />
                </label>
                <div className="sa-form-grid">
                  <SAField
                    label={t("baseSha")}
                    value={baseSha}
                    onChange={setBaseSha}
                    placeholder={t("baseShaPlaceholder")}
                    mono
                  />
                  <SAField
                    label={t("changeScope")}
                    value={changeScope}
                    onChange={setChangeScope}
                    placeholder={t("scopePlaceholder")}
                  />
                </div>
                <label className="sa-field">
                  <span className="sa-field-label">{t("verification")}</span>
                  <textarea
                    value={verification}
                    onChange={(event) => setVerification(event.target.value)}
                    rows={3}
                    className="form-control sa-textarea min-h-20 font-mono"
                  />
                </label>
                <div className="flex flex-wrap gap-2">
                  <SAButton
                    variant="secondary"
                    disabled={props.busy || !planContent.trim() || !baseSha.trim()}
                    onClick={() => submitPlan()}
                    data-testid="submit-plan"
                  >
                    {t("savePlan")}
                  </SAButton>
                  <SAButton
                    variant="primary"
                    icon="check"
                    disabled={props.busy || !planContent.trim() || !baseSha.trim()}
                    onClick={() => submitPlan(true)}
                    data-testid="submit-and-approve-plan"
                  >
                    {t("submitAndApprove")}
                  </SAButton>
                </div>
              </div>
            </section>
          )}

        {selectedPlan && (
          <article>
            <SASectionHeader
              icon="clipboardCheck"
              title={t("planVersion", { revision: selectedPlan.revision })}
              description={`${selectedPlan.status} · ${selectedPlan.planHash.slice(0, 12)}`}
              action={
                selectedPlan.artifactId ? (
                  <a href={client.artifactUrl(selectedPlan.artifactId)} className="sa-button sa-button-secondary">
                    <Icon name="fileText" size={14} /> {t("detail.downloadPlan")}
                  </a>
                ) : undefined
              }
            />
            <div className="mt-3 grid gap-2 text-[11px] text-text-secondary sm:grid-cols-2">
              <div>
                {t("baseline")} <code>{selectedPlan.baseSha}</code>
              </div>
              <div>
                {t("publishIntent")} {selectedPlan.publishIntent ? t("publishYes") : t("publishNo")}
              </div>
            </div>
            <pre className="sa-plan-content mt-4 max-h-[360px]">{selectedPlan.content}</pre>
            {selectedPlan.status === "PENDING" && selected.status === "AWAITING_PLAN_APPROVAL" && (
              <div className="sa-approval mt-4">
                <div className="sa-approval-text">{t("approvalDescription")}</div>
                <div className="flex shrink-0 flex-wrap gap-2">
                  <SAButton
                    variant="danger"
                    disabled={props.busy}
                    onClick={() =>
                      void props.execute({
                        type: "plan.reject",
                        workItemId: selected.id,
                        planId: selectedPlan.id,
                        planHash: selectedPlan.planHash,
                      })
                    }
                    data-testid="reject-plan"
                  >
                    {t("reject")}
                  </SAButton>
                  <SAButton
                    variant="primary"
                    icon="check"
                    disabled={props.busy}
                    onClick={() =>
                      void props.execute({
                        type: "plan.approve",
                        workItemId: selected.id,
                        planId: selectedPlan.id,
                        planHash: selectedPlan.planHash,
                      })
                    }
                    data-testid="approve-plan"
                  >
                    {t("approve")}
                  </SAButton>
                </div>
              </div>
            )}
          </article>
        )}

        {selected.status === "COMPLETED" && selected.report && (
          <section className="sa-result">
            <SASectionHeader icon="check" title={t("detail.completed")} />
            <p className="sa-result-summary mt-3">{selected.report.summary}</p>
            {selected.commitSha && (
              <div className="mt-3 text-[11px] text-text-secondary">
                {t("detail.commit")} <code>{selected.commitSha}</code>
              </div>
            )}
            {selected.report.tests.map((test) => (
              <div key={test.command} className="mt-2 rounded-lg border border-border bg-white px-3 py-2 text-[11px]">
                <div className={test.status === "passed" ? "text-success" : "text-danger"}>
                  {t("detail.exit", { status: test.status, code: test.exitCode ?? "-" })}
                </div>
                <code className="mt-1 block break-all text-text-secondary">{test.command}</code>
              </div>
            ))}
            {selected.diffArtifactId && (
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <a href={client.artifactUrl(selected.diffArtifactId)} className="sa-button sa-button-secondary">
                  <Icon name="fileText" size={13} /> {t("detail.downloadDiff")}
                </a>
                <SAButton
                  variant="ghost"
                  onClick={() => void shareArtifact(selected.diffArtifactId!)}
                  data-testid="share-diff"
                >
                  {t("detail.share")}
                </SAButton>
                {shareUrl && (
                  <a href={shareUrl} target="_blank" rel="noreferrer" className="text-[11px] text-success">
                    {t("detail.shared")}
                  </a>
                )}
              </div>
            )}
          </section>
        )}

        {attempts.length > 0 && (
          <section>
            <SASectionHeader icon="chart" title={t("detail.attempts")} />
            <div className="mt-3 grid gap-2">
              {attempts.map((attempt) => (
                <div key={attempt.id} className="sa-attempt">
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-text-secondary">
                    <span className="sa-badge sa-badge-muted">{attempt.role}</span>
                    <span>{attempt.status}</span>
                    <span>{t("detail.fence", { value: attempt.fence })}</span>
                    {attempt.logArtifactId && (
                      <a href={client.artifactUrl(attempt.logArtifactId)} className="ml-auto text-accent">
                        {t("detail.log")}
                      </a>
                    )}
                  </div>
                  <code className="mt-1 block text-[10px] text-text-tertiary">{attempt.id}</code>
                </div>
              ))}
            </div>
          </section>
        )}

        {selected.diff?.patch && (
          <details className="sa-disclosure">
            <summary>{t("detail.diff")}</summary>
            <pre className="mt-3 max-h-[420px] overflow-auto whitespace-pre-wrap font-mono text-[10px] leading-5 text-text-secondary">
              {selected.diff.patch}
            </pre>
          </details>
        )}
        {selected.lastError && <div className="sa-error">{selected.lastError}</div>}

        {events.length > 0 && (
          <details className="sa-disclosure">
            <summary>{t("detail.activity", { count: events.length })}</summary>
            <div className="mt-3 grid gap-2">
              {events.slice(0, 30).map((event) => (
                <div
                  key={event.id}
                  className="rounded-lg border border-border px-3 py-2 text-[10px] text-text-secondary"
                >
                  <div>{t("detail.seq", { seq: event.seq, type: event.type })}</div>
                  <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-all">
                    {JSON.stringify(event.payload).slice(0, 600)}
                  </pre>
                </div>
              ))}
            </div>
          </details>
        )}
        {audit.length > 0 && (
          <details className="sa-disclosure">
            <summary>{t("detail.audit", { count: audit.length })}</summary>
            <div className="mt-3 space-y-2 text-[10px] text-text-secondary">
              {audit.slice(0, 50).map((entry) => (
                <div key={entry.id} className="border-b border-border pb-2 last:border-0">
                  {new Date(entry.createdAt).toLocaleString()} · {entry.actorId} · {entry.action}
                </div>
              ))}
            </div>
          </details>
        )}
        {selected.status === "QUEUED" && (
          <div className="sa-notice">
            <strong>{t("persisted")}</strong> {props.snapshot?.enabled ? t("queuedDescription") : t("queuedDisabled")}
          </div>
        )}

        <div className="sa-detail-actions">
          <SAButton
            variant="secondary"
            icon={props.snapshot?.service.processingPaused ? "zap" : "minus"}
            onClick={() =>
              void props.execute({ type: "processing.setPaused", paused: !props.snapshot?.service.processingPaused })
            }
          >
            {props.snapshot?.service.processingPaused ? t("resume") : t("pause")}
          </SAButton>
          {!["CANCELLED", "COMPLETED", "PLANNING", "AWAITING_PLAN_APPROVAL"].includes(selected.status) && (
            <SAButton
              variant="danger"
              onClick={() => void props.execute({ type: "workitem.cancel", workItemId: selected.id })}
            >
              {t("stop")}
            </SAButton>
          )}
        </div>
      </div>
    </SACard>
  );
}
