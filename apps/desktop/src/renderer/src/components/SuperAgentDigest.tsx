import { createRequestId } from "@spcode/shared";
import type { SuperAgentCommand, SuperAgentSnapshot } from "@spcode/shared/superagent";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { SAButton, SACard, SAEmpty, SAField, SASectionHeader } from "./SuperAgentUI";

export function SuperAgentDigest({
  snapshot,
  repo,
  onRepoChange,
  busy,
  execute,
}: {
  snapshot: SuperAgentSnapshot | null;
  repo: string;
  onRepoChange: (repo: string) => void;
  busy: boolean;
  execute: (command: SuperAgentCommand) => Promise<void>;
}) {
  const { t } = useTranslation("superagent");
  const [evidence, setEvidence] = useState<Record<string, string>>({});
  return (
    <div className="space-y-5" data-testid="superagent-digest-view">
      <SACard className="sa-card-padded">
        <SASectionHeader icon="book" title={t("tabs.digest")} description={t("digest.manualHint")} />
        <div className="mt-5 flex flex-wrap items-end gap-3">
          <div className="min-w-[260px] flex-1">
            <SAField label={t("repo")} value={repo} onChange={onRepoChange} mono />
          </div>
          <SAButton
            variant="primary"
            icon="refresh"
            disabled={busy || !repo.trim()}
            onClick={() => void execute({ type: "digest.run", repo: repo.trim(), requestId: createRequestId() })}
            data-testid="run-digest"
          >
            {t("digest.run")}
          </SAButton>
        </div>
      </SACard>

      {(snapshot?.digests?.length ?? 0) === 0 ? (
        <SACard>
          <SAEmpty title={t("digest.empty")} description={t("digest.manualHint")} />
        </SACard>
      ) : (
        snapshot?.digests?.map((digest) => (
          <SACard key={digest.id} className="overflow-hidden">
            <div className="sa-list-header">
              <div>
                <h2 className="sa-section-title">{digest.repo}</h2>
                <p className="mt-1 text-[10px] text-text-tertiary">{digest.localDate}</p>
              </div>
              <code className="sa-inline-code">{digest.digestHash.slice(0, 12)}</code>
            </div>
            <div className="divide-y divide-border">
              {digest.items.length === 0 ? (
                <p className="px-5 py-6 text-[12px] text-text-tertiary">{t("digest.noIncrement")}</p>
              ) : (
                digest.items.map((item) => (
                  <article key={item.itemId} className="p-5">
                    <div className="flex flex-wrap items-start gap-4">
                      <div className="min-w-0 flex-1">
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-[14px] font-semibold text-accent hover:underline"
                        >
                          #{item.number} {item.title}
                        </a>
                        <p className="mt-2 text-[11px] text-text-tertiary">
                          {item.author} · {item.labels.join(", ") || t("digest.noLabels")} · {item.updatedAt}
                        </p>
                        <p className="mt-3 line-clamp-3 whitespace-pre-wrap text-[12px] leading-6 text-text-secondary">
                          {item.body}
                        </p>
                      </div>
                      {item.resolution ? (
                        <span className="sa-badge sa-badge-muted">
                          {item.resolution === "APPROVED" ? t("digest.approved") : t("digest.ignored")}
                        </span>
                      ) : (
                        <div className="flex shrink-0 flex-wrap gap-2">
                          <SAButton
                            variant="primary"
                            disabled={busy}
                            onClick={() =>
                              void execute({
                                type: "digest.resolve",
                                digestId: digest.id,
                                itemId: item.itemId,
                                digestHash: digest.digestHash,
                                action: "approve",
                              })
                            }
                            data-testid={`approve-issue-${item.number}`}
                          >
                            {t("digest.trigger")}
                          </SAButton>
                          <SAButton
                            disabled={busy}
                            onClick={() =>
                              void execute({
                                type: "digest.resolve",
                                digestId: digest.id,
                                itemId: item.itemId,
                                digestHash: digest.digestHash,
                                action: "ignore",
                              })
                            }
                          >
                            {t("digest.ignore")}
                          </SAButton>
                        </div>
                      )}
                    </div>
                  </article>
                ))
              )}
            </div>
          </SACard>
        ))
      )}

      {(snapshot?.outbox?.filter((item) => item.status === "UNKNOWN").length ?? 0) > 0 && (
        <SACard className="sa-card-padded border-warning/40">
          <SASectionHeader icon="alert" title={t("outbox.unknownTitle")} description={t("outbox.unknownHint")} />
          <div className="mt-4 grid gap-3">
            {snapshot?.outbox
              ?.filter((item) => item.status === "UNKNOWN")
              .map((item) => (
                <div key={item.id} className="rounded-xl border border-border bg-bg-main p-4">
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-text-secondary">
                    <code>{item.id}</code>
                    <span>{item.kind}</span>
                    <span className="ml-auto">{t("outbox.attempts", { count: item.attemptCount })}</span>
                  </div>
                  <p className="mt-2 text-[11px] text-danger">{item.lastError}</p>
                  <div className="mt-3 flex flex-wrap items-end gap-2">
                    <div className="min-w-[220px] flex-1">
                      <SAField
                        label={t("outbox.evidenceLabel")}
                        value={evidence[item.id] ?? ""}
                        onChange={(value) => setEvidence((current) => ({ ...current, [item.id]: value }))}
                        placeholder={t("outbox.evidencePlaceholder")}
                      />
                    </div>
                    <SAButton
                      variant="primary"
                      disabled={busy || !evidence[item.id]?.trim()}
                      onClick={() =>
                        void execute({
                          type: "outbox.reconcile",
                          id: item.id,
                          outcome: "SENT",
                          externalId: evidence[item.id]!.trim(),
                        })
                      }
                    >
                      {t("outbox.confirmSent")}
                    </SAButton>
                    <SAButton
                      variant="danger"
                      disabled={busy}
                      onClick={() => void execute({ type: "outbox.reconcile", id: item.id, outcome: "FAILED" })}
                    >
                      {t("outbox.confirmNotSent")}
                    </SAButton>
                  </div>
                </div>
              ))}
          </div>
        </SACard>
      )}
    </div>
  );
}
