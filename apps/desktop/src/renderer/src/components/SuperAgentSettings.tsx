import { createRequestId } from "@spcode/shared";
import type {
  SuperAgentCommand,
  SuperAgentPublicConfig,
  SuperAgentRepositoryConfig,
  SuperAgentSnapshot,
} from "@spcode/shared/superagent";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getControlClient } from "../control";
import { SAButton, SACard, SAField, SASectionHeader } from "./SuperAgentUI";
import { Switch } from "./ui/Switch";

type RepositoryDraft = SuperAgentRepositoryConfig & { draftId: string };

const EMPTY_REPOSITORY: SuperAgentRepositoryConfig = {
  repo: "",
  localPath: "",
  chatId: "",
  defaultBranch: "main",
  labels: [],
};

export function SuperAgentSettings({
  config,
  snapshot,
  busy,
  execute,
  section = "general",
}: {
  config: SuperAgentPublicConfig | null;
  snapshot: SuperAgentSnapshot | null;
  busy: boolean;
  execute: (command: SuperAgentCommand) => Promise<void>;
  section?: "general" | "service";
}) {
  const { t } = useTranslation("superagent");
  const [enabled, setEnabled] = useState(false);
  const [concurrency, setConcurrency] = useState("2");
  const [defaultRepo, setDefaultRepo] = useState("");
  const [digestChatId, setDigestChatId] = useState("");
  const [dailyTime, setDailyTime] = useState("09:00");
  const [timezone, setTimezone] = useState("Asia/Shanghai");
  const [budget, setBudget] = useState("20");
  const [operators, setOperators] = useState("");
  const [chats, setChats] = useState("");
  const [adminChatId, setAdminChatId] = useState("");
  const [adminOperatorOpenId, setAdminOperatorOpenId] = useState("");
  const [repositories, setRepositories] = useState<RepositoryDraft[]>([]);
  const [error, setError] = useState("");
  const [confirmStop, setConfirmStop] = useState(false);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [stopped, setStopped] = useState(false);
  const dirty = useRef(false);
  const edit =
    <T,>(setter: (value: T) => void) =>
    (value: T) => {
      dirty.current = true;
      setter(value);
    };

  useEffect(() => {
    if (!config || dirty.current) return;
    setEnabled(config.enabled);
    setConcurrency(String(config.concurrency));
    setDefaultRepo(config.defaultRepo);
    setDigestChatId(config.digestChatId);
    setDailyTime(config.dailyDigestTime);
    setTimezone(config.timezone);
    setBudget(String(config.budgetUsd));
    setOperators(config.authorizedOperators.join(", "));
    setChats(config.allowedChats.join(", "));
    setAdminChatId(config.adminChatId);
    setAdminOperatorOpenId(config.adminOperatorOpenId);
    setRepositories(
      config.repositories.map((repository) => ({
        ...repository,
        labels: [...repository.labels],
        draftId: createRequestId(),
      })),
    );
  }, [config]);

  const save = async () => {
    setError("");
    await execute({
      type: "config.update",
      patch: {
        enabled,
        concurrency: Number(concurrency),
        defaultRepo: defaultRepo.trim(),
        digestChatId: digestChatId.trim(),
        dailyDigestTime: dailyTime,
        timezone: timezone.trim(),
        budgetUsd: Number(budget),
        authorizedOperators: operators
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean),
        allowedChats: chats
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean),
        adminChatId: adminChatId.trim(),
        adminOperatorOpenId: adminOperatorOpenId.trim(),
        repositories: repositories.map(({ draftId: _draftId, ...repository }) => repository),
      },
    });
    dirty.current = false;
  };

  const restartService = async () => {
    if (!confirmRestart) {
      setConfirmRestart(true);
      return;
    }
    setRestarting(true);
    setError("");
    try {
      const previousStartedAt = snapshot?.service.startedAt ?? 0;
      await getControlClient().serviceRestart();
      const deadline = Date.now() + 30_000;
      for (;;) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 500));
        const health = await getControlClient()
          .health()
          .catch(() => null);
        if (health && health.startedAt > previousStartedAt) {
          window.location.reload();
          return;
        }
        if (Date.now() > deadline) throw new Error(t("settings.restartTimeout"));
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setConfirmRestart(false);
      setRestarting(false);
    }
  };

  const stopService = async () => {
    if (!confirmStop) {
      setConfirmStop(true);
      return;
    }
    setStopping(true);
    setError("");
    try {
      await getControlClient().serviceStop();
      setStopped(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setConfirmStop(false);
    } finally {
      setStopping(false);
    }
  };

  if (section === "service") {
    return (
      <div className="sa-settings-section" data-testid="superagent-service-settings">
        <SACard className="sa-card-padded">
          <SASectionHeader
            icon="shieldCheck"
            title={t("settings.localService")}
            description={t("settings.offlineHint")}
          />
          <div className="sa-form-grid mt-5">
            <ServiceFact
              label={t("serviceStartedAt")}
              value={snapshot ? new Date(snapshot.service.startedAt).toLocaleString() : "-"}
            />
            <ServiceFact
              label={t("desktopAdapter")}
              value={snapshot?.service.desktopConnected ? t("connected") : t("disconnected")}
              hint={t("desktopAdapterHint")}
            />
          </div>
          <div className="mt-5">
            <span className="sa-field-label">{t("settings.configFile")}</span>
            <code className="sa-inline-code block rounded-xl bg-bg-main p-3">{config?.configFile}</code>
          </div>
          <p className="mt-4 text-[11px] leading-5 text-text-tertiary">{t("settings.loopback")}</p>
          {error && (
            <div className="sa-error mt-4" role="alert">
              {error}
            </div>
          )}
          <div className="mt-5 flex flex-wrap gap-3 border-t border-border pt-5">
            {!stopped && (
              <SAButton
                disabled={restarting || stopping || busy}
                onClick={() => void restartService()}
                icon="refresh"
                data-testid="restart-control-plane"
              >
                {restarting
                  ? t("settings.restarting")
                  : confirmRestart
                    ? t("settings.confirmRestart")
                    : t("settings.restart")}
              </SAButton>
            )}
            {stopped ? (
              <p className="sa-notice" role="status">
                {t("settings.stopped")}
              </p>
            ) : (
              <SAButton
                variant="danger"
                disabled={stopping || busy}
                onClick={() => void stopService()}
                data-testid="stop-local-service"
              >
                {confirmStop ? t("settings.confirmStop") : t("settings.stop")}
              </SAButton>
            )}
          </div>
        </SACard>
        {snapshot?.findings?.length ? (
          <SACard className="sa-card-padded" testId="watchdog-findings">
            <SASectionHeader icon="alert" title={t("settings.findings")} />
            <div className="mt-4 grid gap-3">
              {snapshot.findings.map((finding) => (
                <div key={finding.id} className="rounded-xl border border-warning/30 bg-warning/5 p-4 text-[11px]">
                  <div className="font-medium text-warning">{finding.type}</div>
                  <code className="mt-1 block break-all text-[10px] text-text-tertiary">{finding.subjectId}</code>
                  <pre className="mt-2 max-h-28 overflow-auto whitespace-pre-wrap break-all text-[10px]">
                    {JSON.stringify(finding.evidence)}
                  </pre>
                </div>
              ))}
            </div>
          </SACard>
        ) : null}
      </div>
    );
  }

  const updateRepository = (index: number, patch: Partial<RepositoryDraft>) => {
    dirty.current = true;
    setRepositories((current) =>
      current.map((item, itemIndex) => (itemIndex === index ? { ...item, ...patch } : item)),
    );
  };

  return (
    <div className="sa-settings-section" data-testid="superagent-general-settings">
      <SACard className="sa-card-padded">
        <SASectionHeader
          icon="clipboard"
          title={t("settings.title")}
          description={t("settings.subtitle")}
          action={
            <div className="flex items-center gap-3 rounded-xl border border-border px-3 py-2">
              <span className="text-[11px] font-medium text-text-secondary">{t("settings.enabled")}</span>
              <Switch on={enabled} onChange={(value) => edit(setEnabled)(value)} label={t("settings.enabled")} />
            </div>
          }
        />

        <div className="mt-6">
          <h3 className="sa-section-title">{t("settings.executionGroup")}</h3>
          <div className="sa-form-grid mt-4">
            <SAField
              label={t("settings.concurrency")}
              value={concurrency}
              onChange={edit(setConcurrency)}
              type="number"
              min="1"
              max="8"
            />
            <SAField label={t("settings.budget")} value={budget} onChange={edit(setBudget)} type="number" min="0" />
          </div>
        </div>

        <div className="mt-6 border-t border-border pt-6">
          <h3 className="sa-section-title">{t("settings.scheduleGroup")}</h3>
          <div className="sa-form-grid mt-4">
            <SAField label={t("settings.defaultRepo")} value={defaultRepo} onChange={edit(setDefaultRepo)} mono />
            <SAField label={t("settings.digestChat")} value={digestChatId} onChange={edit(setDigestChatId)} mono />
            <SAField label={t("settings.dailyTime")} value={dailyTime} onChange={edit(setDailyTime)} mono />
            <SAField label={t("settings.timezone")} value={timezone} onChange={edit(setTimezone)} mono />
          </div>
        </div>

        <div className="mt-6 border-t border-border pt-6">
          <SASectionHeader
            icon="shield"
            title={t("settings.authorizationGroup")}
            description={t("settings.authorizationHint")}
          />
          <div className="sa-form-grid mt-4">
            <TextAreaField label={t("settings.operators")} value={operators} onChange={edit(setOperators)} />
            <TextAreaField label={t("settings.chats")} value={chats} onChange={edit(setChats)} />
          </div>
          <div className="sa-form-grid mt-4">
            <SAField label={t("settings.adminChatId")} value={adminChatId} onChange={edit(setAdminChatId)} mono />
            <SAField
              label={t("settings.adminOperatorOpenId")}
              value={adminOperatorOpenId}
              onChange={edit(setAdminOperatorOpenId)}
              mono
            />
          </div>
          <p className="mt-3 text-[11px] leading-5 text-text-tertiary">{t("settings.adminHint")}</p>
        </div>

        <div className="mt-6 border-t border-border pt-6">
          <SASectionHeader
            icon="folder"
            title={t("settings.repositories")}
            description={t("settings.repositoryHint")}
            action={
              <SAButton
                icon="plus"
                onClick={() => {
                  dirty.current = true;
                  setRepositories((current) => [
                    ...current,
                    { ...EMPTY_REPOSITORY, labels: [], draftId: createRequestId() },
                  ]);
                }}
                data-testid="add-repository"
              >
                {t("settings.addRepository")}
              </SAButton>
            }
          />
          <div className="sa-repo-list">
            {repositories.map((repository, index) => (
              <div className="sa-repo-card" key={repository.draftId} data-testid="repository-card">
                <div className="sa-repo-card-header">
                  <strong className="text-[12px] text-text-primary">
                    {t("settings.repositoryNumber", { index: index + 1 })}
                  </strong>
                  <SAButton
                    variant="ghost"
                    icon="trash"
                    onClick={() => {
                      dirty.current = true;
                      setRepositories((current) => current.filter((_, itemIndex) => itemIndex !== index));
                    }}
                    aria-label={t("settings.removeRepository", { index: index + 1 })}
                  >
                    {t("settings.remove")}
                  </SAButton>
                </div>
                <div className="sa-form-grid">
                  <SAField
                    label={t("settings.repositoryRepo")}
                    value={repository.repo}
                    onChange={(value) => updateRepository(index, { repo: value })}
                    mono
                  />
                  <SAField
                    label={t("settings.repositoryLocalPath")}
                    value={repository.localPath}
                    onChange={(value) => updateRepository(index, { localPath: value })}
                    mono
                  />
                  <SAField
                    label={t("settings.repositoryChat")}
                    value={repository.chatId}
                    onChange={(value) => updateRepository(index, { chatId: value })}
                    mono
                  />
                  <SAField
                    label={t("settings.repositoryBranch")}
                    value={repository.defaultBranch}
                    onChange={(value) => updateRepository(index, { defaultBranch: value })}
                    mono
                  />
                </div>
                <div className="mt-4">
                  <SAField
                    label={t("settings.repositoryLabels")}
                    value={repository.labels.join(", ")}
                    onChange={(value) =>
                      updateRepository(index, {
                        labels: value
                          .split(",")
                          .map((label) => label.trim())
                          .filter(Boolean),
                      })
                    }
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        {error && (
          <div className="sa-error mt-4" role="alert">
            {error}
          </div>
        )}
        <div className="mt-6 flex justify-end border-t border-border pt-5">
          <SAButton
            variant="primary"
            icon="check"
            disabled={busy}
            onClick={() => void save()}
            data-testid="save-superagent-config"
          >
            {t("settings.save")}
          </SAButton>
        </div>
      </SACard>
    </div>
  );
}

function ServiceFact({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl border border-border bg-bg-main p-4">
      <div className="text-[10px] text-text-tertiary">{label}</div>
      <div className="mt-2 text-[12px] font-medium text-text-primary">{value}</div>
      {hint && <div className="mt-1 text-[10px] leading-4 text-text-tertiary">{hint}</div>}
    </div>
  );
}

function TextAreaField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="sa-field">
      <span className="sa-field-label">{label}</span>
      <textarea
        value={value}
        onChange={(event) => onChange(event.target.value)}
        rows={3}
        className="form-control sa-textarea"
      />
    </label>
  );
}
