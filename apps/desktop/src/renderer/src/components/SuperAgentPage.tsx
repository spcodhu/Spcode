import { type ControlAccountUser, ControlApiError, type ControlHealth } from "@spcode/shared/control-client";
import type { SuperAgentCommand, SuperAgentPublicConfig, SuperAgentSnapshot } from "@spcode/shared/superagent";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getControlClient, subscribeControlEvents } from "../control";
import { AccountAccess } from "./AccountAccess";
import { Icon } from "./Icon";
import { IntegrationSettings } from "./IntegrationSettings";
import { SuperAgentDigest } from "./SuperAgentDigest";
import { SuperAgentLogs } from "./SuperAgentLogs";
import { SuperAgentModels } from "./SuperAgentModels";
import { SuperAgentOperations } from "./SuperAgentOperations";
import { SuperAgentSettings } from "./SuperAgentSettings";
import { SAButton, SACard, SAMetric } from "./SuperAgentUI";
import { SuperAgentWork } from "./SuperAgentWork";
import { UserManagement } from "./UserManagement";

type Tab = "work" | "digest" | "settings" | "operations" | "logs" | "accounts";
type SettingsSection = "general" | "models" | "integrations" | "service";

const SETTINGS_ITEMS: Array<{ id: SettingsSection; icon: string }> = [
  { id: "general", icon: "clipboard" },
  { id: "models", icon: "cpu" },
  { id: "integrations", icon: "link" },
  { id: "service", icon: "shieldCheck" },
];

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
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [config, setConfig] = useState<SuperAgentPublicConfig | null>(null);

  const refreshInFlight = useRef(false);
  const refreshQueued = useRef(false);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(async () => {
    // 事件流高频触发时合并刷新：在飞期间到来的请求只补一轮，避免并发请求打爆浏览器资源上限
    if (refreshInFlight.current) {
      refreshQueued.current = true;
      return;
    }
    refreshInFlight.current = true;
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
      // 网络抖动/服务重启后自愈：5 秒后自动重试，无需手动刷新页面
      if (!retryTimer.current) {
        retryTimer.current = setTimeout(() => {
          retryTimer.current = null;
          void refresh();
        }, 5000);
      }
    } finally {
      refreshInFlight.current = false;
      if (refreshQueued.current) {
        refreshQueued.current = false;
        void refresh();
      }
    }
  }, [client]);

  useEffect(() => {
    void refresh();
    const unsubscribe = subscribeControlEvents((event) => {
      if (["superagent.changed", "desktop.status", "control.hello"].includes(event.type)) void refresh();
    });
    return () => {
      unsubscribe();
      if (retryTimer.current) {
        clearTimeout(retryTimer.current);
        retryTimer.current = null;
      }
    };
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
      if (command.type === "workitem.delete") setSelectedId(next.workItems[0]?.id ?? null);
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

  const primaryItems: Array<{ id: Tab; icon: string }> = [
    { id: "work", icon: "clipboardCheck" },
    { id: "digest", icon: "book" },
    { id: "operations", icon: "cpu" },
    { id: "logs", icon: "fileText" },
  ];
  const openTab = (next: Tab) => {
    setTab(next);
    setSidebarOpen(false);
  };
  const currentTitle = tab === "settings" ? t(`settingsSections.${settingsSection}`) : t(`tabs.${tab}`);
  const currentDescription =
    tab === "work"
      ? t("pageDescriptions.work")
      : tab === "digest"
        ? t("digest.manualHint")
        : tab === "operations"
          ? t("operations.subtitle")
          : tab === "logs"
            ? t("logs.subtitle")
            : tab === "accounts"
              ? t("users.subtitle")
              : settingsSection === "models"
                ? t("models.subtitle")
                : settingsSection === "integrations"
                  ? t("integrations.subtitle")
                  : settingsSection === "service"
                    ? t("settings.offlineHint")
                    : t("settings.subtitle");

  return (
    <main className="superagent-app" data-testid="superagent-page">
      {sidebarOpen && (
        <button
          type="button"
          className="sa-sidebar-scrim"
          onClick={() => setSidebarOpen(false)}
          aria-label={t("closeNavigation")}
        />
      )}
      <aside className={`sa-sidebar ${sidebarOpen ? "sa-sidebar-open" : ""}`} data-testid="superagent-sidebar">
        <div className="sa-sidebar-brand">
          <span className="sa-logo">
            <Icon name="sparkles" size={21} />
          </span>
          <div>
            <h1 className="sa-sidebar-title">{t("title")}</h1>
            <p className="sa-sidebar-eyebrow">{t("eyebrow")}</p>
          </div>
        </div>

        <nav className="sa-sidebar-menu" aria-label={t("tabs.label")}>
          <div className="sa-nav-caption">{t("navigation.workspace")}</div>
          {primaryItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => openTab(item.id)}
              className={`sa-nav-item ${tab === item.id ? "sa-nav-item-active" : ""}`}
              data-testid={`superagent-tab-${item.id}`}
            >
              <Icon name={item.icon} size={16} />
              <span>{t(`tabs.${item.id}`)}</span>
              {item.id === "work" && counts.attention > 0 && <span className="sa-nav-count">{counts.attention}</span>}
            </button>
          ))}

          {isAdmin && (
            <>
              <div className="sa-nav-caption">{t("navigation.management")}</div>
              <button
                type="button"
                onClick={() => openTab("settings")}
                className={`sa-nav-item ${tab === "settings" ? "sa-nav-item-active" : ""}`}
                data-testid="superagent-tab-settings"
              >
                <Icon name="gear" size={16} />
                <span>{t("tabs.settings")}</span>
                <Icon
                  name="chevronDown"
                  size={12}
                  className={`ml-auto transition-transform ${tab === "settings" ? "rotate-180" : ""}`}
                />
              </button>
              {tab === "settings" && (
                <div className="sa-sidebar-subnav" data-testid="superagent-settings-nav">
                  {SETTINGS_ITEMS.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={`sa-nav-subitem ${settingsSection === item.id ? "sa-nav-subitem-active" : ""}`}
                      onClick={() => {
                        setSettingsSection(item.id);
                        setSidebarOpen(false);
                      }}
                      data-testid={`superagent-settings-${item.id}`}
                    >
                      <Icon name={item.icon} size={14} />
                      {t(`settingsSections.${item.id}`)}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
          {authMode === "account" && isAdmin && (
            <button
              type="button"
              onClick={() => openTab("accounts")}
              className={`sa-nav-item ${tab === "accounts" ? "sa-nav-item-active" : ""}`}
              data-testid="superagent-tab-accounts"
            >
              <Icon name="shieldCheck" size={16} />
              <span>{t("tabs.accounts")}</span>
            </button>
          )}
        </nav>

        <div className="sa-sidebar-footer">
          <div className="sa-service-live">
            <span className="sa-live-dot" />
            <span>{t("serviceLive")}</span>
          </div>
          <div className="sa-sidebar-worker">
            {t("workerStatus")} · {snapshot?.service.workerOnlineCount ?? 0}/{snapshot?.service.workerTotalCount ?? 0}
          </div>
        </div>
      </aside>

      <section className="sa-main">
        <header className="sa-topbar">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              className="sa-mobile-menu"
              onClick={() => setSidebarOpen(true)}
              aria-label={t("openNavigation")}
              data-testid="superagent-sidebar-toggle"
            >
              <Icon name="list" size={18} />
            </button>
            <div className="min-w-0">
              <h2 className="sa-page-title">{currentTitle}</h2>
              <p className="sa-page-description">{currentDescription}</p>
            </div>
          </div>
          <div className="sa-header-actions">
            {authMode === "account" && currentUser && (
              <span className="sa-account">
                <span className="sa-account-avatar">{currentUser.displayName.slice(0, 1).toUpperCase()}</span>
                <span>{currentUser.username}</span>
              </span>
            )}
            <SAButton icon="refresh" onClick={() => void refresh()} data-testid="superagent-refresh">
              {t("refresh")}
            </SAButton>
            {window.spcode.isDesktop && window.spcode.openWorkbench && (
              <SAButton
                icon="globe"
                onClick={() => void window.spcode.openWorkbench?.()}
                data-testid="open-workbench-browser"
              >
                {t("openBrowser")}
              </SAButton>
            )}
            {authMode === "account" && currentUser && (
              <SAButton
                variant="ghost"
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

        <div className="sa-content">
          {authRequired && (
            <SACard className="sa-card-padded mb-5">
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
            <div className="sa-error mb-5 flex items-start justify-between gap-4" role="alert">
              <span>{error}</span>
              <button type="button" onClick={() => setError("")} aria-label={t("closeError")}>
                <Icon name="x" size={14} />
              </button>
            </div>
          )}

          {tab === "work" && (
            <section className="sa-metrics" aria-label={t("serviceStatus")}>
              <SAMetric
                label={t("attention")}
                value={counts.attention}
                tone={counts.attention ? "warning" : "neutral"}
                icon="alert"
                hint={t("metrics.attentionHint")}
              />
              <SAMetric
                label={t("active")}
                value={counts.active}
                tone="accent"
                icon="zap"
                hint={t("metrics.activeHint")}
              />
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
          )}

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
                onRefresh={refresh}
              />
            )}
            {tab === "digest" && (
              <SuperAgentDigest snapshot={snapshot} repo={repo} onRepoChange={setRepo} busy={busy} execute={execute} />
            )}
            {tab === "settings" && isAdmin && (
              <SettingsCenter
                section={settingsSection}
                config={config}
                snapshot={snapshot}
                busy={busy}
                execute={execute}
                onChanged={refresh}
              />
            )}
            {tab === "operations" && <SuperAgentOperations config={config} />}
            {tab === "logs" && <SuperAgentLogs />}
            {tab === "accounts" && isAdmin && (
              <UserManagement client={client} currentUser={currentUser} onChanged={() => void refresh()} />
            )}
          </div>
        </div>
      </section>
    </main>
  );
}

function SettingsCenter({
  section,
  config,
  snapshot,
  busy,
  execute,
  onChanged,
}: {
  section: SettingsSection;
  config: SuperAgentPublicConfig | null;
  snapshot: SuperAgentSnapshot | null;
  busy: boolean;
  execute: (command: SuperAgentCommand) => Promise<void>;
  onChanged: () => Promise<void>;
}) {
  const client = getControlClient();
  return (
    <div className="sa-settings-section" data-testid="superagent-settings-center">
      {section === "general" && (
        <SuperAgentSettings config={config} snapshot={snapshot} busy={busy} execute={execute} section="general" />
      )}
      {section === "models" && <SuperAgentModels config={config} execute={execute} />}
      {section === "integrations" && <IntegrationSettings client={client} config={config} onChanged={onChanged} />}
      {section === "service" && (
        <SuperAgentSettings config={config} snapshot={snapshot} busy={busy} execute={execute} section="service" />
      )}
    </div>
  );
}
