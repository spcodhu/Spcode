import type { ControlWorkerNode } from "@spcode/shared/control-client";
import type { SuperAgentPublicConfig } from "@spcode/shared/superagent";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getControlClient } from "../control";
import { SAButton, SACard, SASectionHeader } from "./SuperAgentUI";
import { WorkerManagement } from "./WorkerManagement";

export function SuperAgentOperations({ config }: { config: SuperAgentPublicConfig | null }) {
  const { t } = useTranslation("superagent");
  const client = getControlClient();
  const [nodes, setNodes] = useState<ControlWorkerNode[]>([]);
  const [effects, setEffects] = useState<Array<Record<string, unknown>>>([]);
  const [links, setLinks] = useState<Array<Record<string, unknown>>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      const [nextNodes, nextEffects, nextLinks] = await Promise.all([
        client.workerNodes(),
        client.effects(),
        client.shareLinks(),
      ]);
      setNodes(nextNodes);
      setEffects(nextEffects);
      setLinks(nextLinks);
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const recover = async () => {
    setBusy(true);
    try {
      await client.recoverWorkers();
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5" data-testid="superagent-operations">
      <SACard className="sa-card-padded">
        <SASectionHeader
          icon="cpu"
          title={t("operations.title")}
          description={t("operations.subtitle")}
          action={
            <>
              <SAButton icon="refresh" onClick={() => void refresh()}>
                {t("refresh")}
              </SAButton>
              <SAButton variant="primary" disabled={busy} onClick={() => void recover()} data-testid="recover-workers">
                {t("operations.recover")}
              </SAButton>
            </>
          }
        />
      </SACard>
      {error && (
        <div className="sa-error" role="alert">
          {error}
        </div>
      )}
      <WorkerManagement client={client} config={config} nodes={nodes} onChanged={refresh} />
      <div className="grid gap-5 xl:grid-cols-2">
        <SACard className="overflow-hidden">
          <div className="sa-list-header">
            <h2 className="sa-section-title">{t("operations.effects", { count: effects.length })}</h2>
          </div>
          <div className="max-h-[420px] divide-y divide-border overflow-y-auto">
            {effects.length === 0 ? (
              <p className="px-5 py-8 text-center text-[12px] text-text-tertiary">{t("operations.noEffects")}</p>
            ) : (
              effects.map((effect) => (
                <div key={String(effect.id)} className="p-4 text-[11px]">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-text-primary">{String(effect.type)}</span>
                    <span className="sa-badge sa-badge-muted ml-auto">{String(effect.status)}</span>
                  </div>
                  <div className="mt-2 break-all leading-5 text-text-secondary">{String(effect.resource)}</div>
                  <div className="mt-2 font-mono text-[10px] text-text-tertiary">
                    {t("operations.fence", { value: effect.fence })} · {String(effect.externalId ?? "-")}
                  </div>
                </div>
              ))
            )}
          </div>
        </SACard>
        <SACard className="overflow-hidden">
          <div className="sa-list-header">
            <h2 className="sa-section-title">{t("operations.links", { count: links.length })}</h2>
          </div>
          <div className="divide-y divide-border">
            {links.length === 0 ? (
              <p className="px-5 py-8 text-center text-[12px] text-text-tertiary">{t("operations.noLinks")}</p>
            ) : (
              links.map((link) => (
                <div key={String(link.id)} className="flex flex-wrap items-center gap-2 p-4 text-[11px]">
                  <code className="text-text-secondary">{String(link.id)}</code>
                  <span className={link.revokedAt ? "text-danger" : "text-text-tertiary"}>
                    {link.revokedAt
                      ? t("operations.revoked")
                      : t("operations.expires", { time: new Date(Number(link.expiresAt)).toLocaleString() })}
                  </span>
                </div>
              ))
            )}
          </div>
        </SACard>
      </div>
    </div>
  );
}
