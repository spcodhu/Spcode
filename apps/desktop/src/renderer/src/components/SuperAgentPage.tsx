import { type ControlAccountUser, ControlApiError, type ControlHealth } from "@spcode/shared/control-client";
import type { SuperAgentCommand, SuperAgentPublicConfig, SuperAgentSnapshot } from "@spcode/shared/superagent";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { getControlClient, subscribeControlEvents } from "../control";
import { AccountAccess } from "./AccountAccess";
import { Icon } from "./Icon";
import { IntegrationSettings } from "./IntegrationSettings";
import { SuperAgentDigest } from "./SuperAgentDigest";
import { SuperAgentModels } from "./SuperAgentModels";
import { SuperAgentOperations } from "./SuperAgentOperations";
import { SuperAgentSettings } from "./SuperAgentSettings";
import { SAButton, SACard, SAMetric } from "./SuperAgentUI";
import { SuperAgentWork } from "./SuperAgentWork";
import { UserManagement } from "./UserManagement";

type Tab = "work" | "digest" | "settings" | "operations" | "accounts";
type SettingsSection = "general" | "models" | "integrations" | "service";

export function SuperAgentPage() {
  const { t } = useTranslation("superagent");
  const client = getControlClient();
  const [snapshot, setSnapshot] = useState<SuperAgentSnapshot | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [authRequired, setAuthRequired] = useState(false);
  const [authMode, setAuthMode] = useState<ControlHealth["authMode"] | null>(null);
  const [currentUser, setCurrentUser] = useState<ControlAccountUser | null>(null);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [repo, setRepo] = useState("spcodhu/Spcode");
  const [title, setTitle] = useState("");
  const [request, setRequest] = useState("");
  const [tab, setTab] = useState<Tab>("work");
  const [config, setConfig] = useState<SuperAgentPublicConfig | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [next, nextConfig, current, health] = await Promise.all([
        client.superAgentSnapshot(),
        client.superAgentConfig(),
        client.me(),
        client.health(),
      ]);
      setSnapshot(next);
      setConfig(nextConfig);
      setCurrentUser(current.user);
      setAuthMode(health.authMode ?? null);
      setSelectedId((current) => current ?? next.workItems[0]?.id ?? null);
      setError("");
      setAuthRequired(false);
    } catch (cause) {
      if (cause instanceof ControlApiError && (cause.status === 401 || cause.code === "PASSWORD_CHANGE_REQUIRED")) {
        const health = await client.health().catch(() => null);
        setAuthMode(health?.authMode ?? null);
        setAuthRequired(true);
      }
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [client]);

  useEffect(() => {
    void refresh();
    return subscribeControlEvents((event) => {
      if (["superagent.changed", "desktop.status", "control.hello"].includes(event.type)) void refresh();
    });
  }, [refresh]);

  const counts = useMemo(
    () => ({
      attention:
        snapshot?.workItems.filter((item) =>
          ["AWAITING_PLAN_APPROVAL", "AWAITING_RECONCILIATION", "BLOCKED", "FAILED"].includes(item.status),
        ).length ?? 0,
      active:
        snapshot?.workItems.filter((item) => ["QUEUED", "RUNNING", "VALIDATING", "COMMITTING"].includes(item.status))
          .length ?? 0,
    }),
    [snapshot],
  );

  const execute = async (command: SuperAgentCommand) => {
    setBusy(true);
    try {
      const next = await client.superAgentCommand(command);
      setSnapshot(next);
      if (command.type === "workitem.create") {
        setSelectedId(next.workItems.find((item) => item.title === command.title)?.id ?? next.workItems[0]?.id ?? null);
        setTitle("");
        setRequest("");
      }
      if (command.type === "config.update") await refresh();
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const isAdmin = currentUser?.roles.includes("admin") ?? false;
  const accountAuthenticated = useCallback(() => {
    setAuthRequired(false);
    setError("");
    void refresh();
  }, [refresh]);

  const logout = async () => {
    setBusy(true);
    try {
      await client.logoutAccount();
      setCurrentUser(null);
      setSnapshot(null);
      setAuthMode("account");
      setAuthRequired(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const authenticate = async () => {
    setBusy(true);
    try {
      await client.login(token.trim());
      setToken("");
      setAuthRequired(false);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  if (authRequired && authMode === "account") {
    return <AccountAccess client={client} onAuthenticated={accountAuthenticated} />;
  }

  const tabs: Array<{ id: Tab; icon: string }> = [
    { id: "work", icon: "clipboardCheck" },
    { id: "digest", icon: "book" },
    ...(isAdmin ? [{ id: "settings" as const, icon: "gear" }] : []),
    { id: "operations", icon: "cpu" },
    ...(authMode === "account" && isAdmin ? [{ id: "accounts" as const, icon: "shieldCheck" }] : []),
  ];

  return (
    <main className="superagent-app" data-testid="superagent-page">
      <div className="superagent-shell">
        <header className="sa-header">
          <div className="sa-brand">
            <span className="sa-logo">
              <Icon name="sparkles" size={22} />
            </span>
            <div>
              <div className="sa-eyebrow">{t("eyebrow")}</div>
              <h1 className="sa-title">{t("title")}</h1>
              <p className="sa-subtitle">{t("subtitle")}</p>
            </div>
          </div>
          <div className="sa-header-actions">
            <span className="sa-service-live">
              <span className="sa-live-dot" />
              {t("serviceLive")}
            </span>
            {authMode === "account" && currentUser && (
              <span className="sa-account">
                <span className="sa-account-avatar">{currentUser.displayName.slice(0, 1).toUpperCase()}</span>
                {currentUser.username}
              </span>
            )}
            <SAButton icon="refresh" onClick={() => void refresh()} data-testid="superagent-refresh">
              {t("refresh")}
            </SAButton>
            {window.spcode.isDesktop && window.spcode.openWorkbench && (
              <SAButton
                variant="primary"
                icon="globe"
                onClick={() => void window.spcode.openWorkbench?.()}
                data-testid="open-workbench-browser"
              >
                {t("openBrowser")}
              </SAButton>
            )}
            {authMode === "account" && currentUser && (
              <SAButton
                disabled={busy}
                onClick={() => void logout()}
                data-testid="account-logout"
                aria-label={t("account.logout")}
                icon="x"
              >
                {t("account.logout")}
              </SAButton>
            )}
          </div>
        </header>

        {authRequired && (
          <SACard className="sa-card-padded mt-5">
            <div role="alert">
              <h2 className="sa-section-title">{t("authTitle")}</h2>
              <p className="sa-section-description">{t("authDescription")}</p>
              <div className="mt-4 flex gap-2">
                <input
                  value={token}
                  onChange={(event) => setToken(event.target.value)}
                  type="password"
                  aria-label={t("authToken")}
                  placeholder={t("authToken")}
                  className="form-control sa-input min-w-0 flex-1"
                />
                <SAButton variant="primary" disabled={!token.trim() || busy} onClick={() => void authenticate()}>
                  {t("authenticate")}
                </SAButton>
              </div>
            </div>
          </SACard>
        )}
        {error && !authRequired && (
          <div className="sa-error mt-5 flex items-start justify-between gap-4" role="alert">
            <span>{error}</span>
            <button type="button" onClick={() => setError("")} aria-label={t("closeError")}>
              <Icon name="x" size={14} />
            </button>
          </div>
        )}

        <section className="sa-metrics" aria-label={t("serviceStatus")}>
          <SAMetric
            label={t("attention")}
            value={counts.attention}
            tone={counts.attention ? "warning" : "neutral"}
            icon="alert"
            hint={t("metrics.attentionHint")}
          />
          <SAMetric label={t("active")} value={counts.active} tone="accent" icon="zap" hint={t("metrics.activeHint")} />
          <SAMetric
            label={t("workerStatus")}
            value={
              snapshot?.service.workerOnlineCount
                ? t("workersOnline", { count: snapshot.service.workerOnlineCount })
                : t("disconnected")
            }
            tone={snapshot?.service.workerOnlineCount ? "success" : "neutral"}
            icon="cpu"
            hint={t("metrics.workerHint", { count: snapshot?.service.workerTotalCount ?? 0 })}
          />
          <SAMetric
            label={t("dispatchState")}
            value={snapshot?.service.processingPaused ? t("paused") : t("runningNormally")}
            tone={snapshot?.service.processingPaused ? "warning" : "success"}
            icon="gauge"
            hint={snapshot?.enabled ? t("metrics.enabled") : t("metrics.disabled")}
          />
        </section>

        <nav className="sa-tabs" aria-label={t("tabs.label")}>
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`sa-tab ${tab === item.id ? "sa-tab-active" : ""}`}
              data-testid={`superagent-tab-${item.id}`}
            >
              <Icon name={item.icon} size={14} />
              {t(`tabs.${item.id}`)}
            </button>
          ))}
        </nav>

        <div className="sa-view">
          {tab === "work" && (
            <SuperAgentWork
              snapshot={snapshot}
              repo={repo}
              onRepoChange={setRepo}
              title={title}
              onTitleChange={setTitle}
              request={request}
              onRequestChange={setRequest}
              selectedId={selectedId}
              onSelect={setSelectedId}
              busy={busy}
              execute={execute}
            />
          )}
          {tab === "digest" && (
            <SuperAgentDigest snapshot={snapshot} repo={repo} onRepoChange={setRepo} busy={busy} execute={execute} />
          )}
          {tab === "settings" && isAdmin && (
            <SettingsCenter config={config} snapshot={snapshot} busy={busy} execute={execute} onChanged={refresh} />
          )}
          {tab === "operations" && <SuperAgentOperations config={config} />}
          {tab === "accounts" && isAdmin && (
            <UserManagement client={client} currentUser={currentUser} onChanged={() => void refresh()} />
          )}
        </div>
      </div>
    </main>
  );
}

function SettingsCenter({
  config,
  snapshot,
  busy,
  execute,
  onChanged,
}: {
  config: SuperAgentPublicConfig | null;
  snapshot: SuperAgentSnapshot | null;
  busy: boolean;
  execute: (command: SuperAgentCommand) => Promise<void>;
  onChanged: () => Promise<void>;
}) {
  const { t } = useTranslation("superagent");
  const client = getControlClient();
  const [section, setSection] = useState<SettingsSection>("general");
  const items: Array<{ id: SettingsSection; icon: string }> = [
    { id: "general", icon: "clipboard" },
    { id: "models", icon: "cpu" },
    { id: "integrations", icon: "link" },
    { id: "service", icon: "shieldCheck" },
  ];
  return (
    <div className="sa-settings-layout" data-testid="superagent-settings-center">
      <SACard className="sa-settings-nav" testId="superagent-settings-nav">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`sa-settings-nav-button ${section === item.id ? "sa-settings-nav-active" : ""}`}
            onClick={() => setSection(item.id)}
            data-testid={`superagent-settings-${item.id}`}
          >
            <Icon name={item.icon} size={15} />
            {t(`settingsSections.${item.id}`)}
          </button>
        ))}
      </SACard>
      <div className="sa-settings-section">
        {section === "general" && (
          <SuperAgentSettings config={config} snapshot={snapshot} busy={busy} execute={execute} section="general" />
        )}
        {section === "models" && <SuperAgentModels config={config} execute={execute} />}
        {section === "integrations" && <IntegrationSettings client={client} config={config} onChanged={onChanged} />}
        {section === "service" && (
          <SuperAgentSettings config={config} snapshot={snapshot} busy={busy} execute={execute} section="service" />
        )}
      </div>
    </div>
  );
}
