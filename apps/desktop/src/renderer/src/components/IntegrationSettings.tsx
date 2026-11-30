import type {
  ControlClient,
  ControlIntegrationSecret,
  ControlIntegrationSecretPatch,
} from "@spcode/shared/control-client";
import type { SuperAgentPublicConfig } from "@spcode/shared/superagent";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

export function IntegrationSettings({
  client,
  config,
  onChanged,
}: {
  client: ControlClient;
  config: SuperAgentPublicConfig | null;
  onChanged: () => Promise<void>;
}) {
  const { t } = useTranslation("superagent");
  const [nginxRoot, setNginxRoot] = useState("");
  const [deploymentRoot, setDeploymentRoot] = useState("");
  const [secrets, setSecrets] = useState<Record<ControlIntegrationSecret, string>>({
    SPCODE_GITHUB_TOKEN: "",
    SPCODE_FEISHU_APP_ID: "",
    SPCODE_FEISHU_APP_SECRET: "",
    SPCODE_FEISHU_BOT_OPEN_ID: "",
    SPCODE_CLOUDFLARE_API_TOKEN: "",
  });
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setNginxRoot(config?.nginxRoot ?? "");
    setDeploymentRoot(config?.deploymentRoot ?? "");
  }, [config?.deploymentRoot, config?.nginxRoot]);

  const save = async () => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const patch: ControlIntegrationSecretPatch = {};
      for (const [name, value] of Object.entries(secrets) as Array<[ControlIntegrationSecret, string]>) {
        if (value.trim()) patch[name] = { value: value.trim() };
      }
      const result = await client.updateIntegrations({ nginxRoot, deploymentRoot, secrets: patch });
      if (result.feishuReloaded === false) setNotice(t("integrations.feishuSavedOffline"));
      else setNotice(t("integrations.saved"));
      setSecrets({
        SPCODE_GITHUB_TOKEN: "",
        SPCODE_FEISHU_APP_ID: "",
        SPCODE_FEISHU_APP_SECRET: "",
        SPCODE_FEISHU_BOT_OPEN_ID: "",
        SPCODE_CLOUDFLARE_API_TOKEN: "",
      });
      await onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const clear = async (name: ControlIntegrationSecret) => {
    if (!window.confirm(t("integrations.clearConfirm", { name }))) return;
    setBusy(true);
    setError("");
    try {
      await client.updateIntegrations({ secrets: { [name]: { clear: true } } });
      setNotice(t("integrations.cleared", { name }));
      await onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const test = async (kind: "github" | "feishu") => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await client.testIntegration(kind, config?.defaultRepo);
      setNotice(
        kind === "github"
          ? t("integrations.githubPassed", { count: result.itemCount ?? 0 })
          : t("integrations.feishuPassed"),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="sa-card sa-card-padded" data-testid="integration-settings">
      <h2 className="sa-section-title">{t("integrations.title")}</h2>
      <p className="sa-section-description">{t("integrations.subtitle")}</p>

      <div className="sa-form-grid mt-6">
        <SecretField
          label={t("integrations.githubToken")}
          configured={config?.credentials.github === true}
          value={secrets.SPCODE_GITHUB_TOKEN}
          onChange={(value) => setSecrets((current) => ({ ...current, SPCODE_GITHUB_TOKEN: value }))}
          onClear={() => void clear("SPCODE_GITHUB_TOKEN")}
          testId="github-token"
        />
        <SecretField
          label={t("integrations.feishuAppId")}
          configured={config?.credentials.feishu === true}
          value={secrets.SPCODE_FEISHU_APP_ID}
          onChange={(value) => setSecrets((current) => ({ ...current, SPCODE_FEISHU_APP_ID: value }))}
          onClear={() => void clear("SPCODE_FEISHU_APP_ID")}
          testId="feishu-app-id"
          secret={false}
        />
        <SecretField
          label={t("integrations.feishuAppSecret")}
          configured={config?.credentials.feishu === true}
          value={secrets.SPCODE_FEISHU_APP_SECRET}
          onChange={(value) => setSecrets((current) => ({ ...current, SPCODE_FEISHU_APP_SECRET: value }))}
          onClear={() => void clear("SPCODE_FEISHU_APP_SECRET")}
          testId="feishu-app-secret"
        />
        <SecretField
          label={t("integrations.feishuBotOpenId")}
          configured={config?.credentials.botIdentity === true}
          value={secrets.SPCODE_FEISHU_BOT_OPEN_ID}
          onChange={(value) => setSecrets((current) => ({ ...current, SPCODE_FEISHU_BOT_OPEN_ID: value }))}
          onClear={() => void clear("SPCODE_FEISHU_BOT_OPEN_ID")}
          testId="feishu-bot-open-id"
          secret={false}
        />
        <SecretField
          label={t("integrations.cloudflareToken")}
          configured={config?.credentials.cloudflare === true}
          value={secrets.SPCODE_CLOUDFLARE_API_TOKEN}
          onChange={(value) => setSecrets((current) => ({ ...current, SPCODE_CLOUDFLARE_API_TOKEN: value }))}
          onClear={() => void clear("SPCODE_CLOUDFLARE_API_TOKEN")}
          testId="cloudflare-token"
        />
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy || !config?.credentials.github}
          onClick={() => void test("github")}
          className="rounded-lg border border-border px-3 py-2 text-[11px] text-text-secondary disabled:opacity-40"
          data-testid="test-github"
        >
          {t("integrations.testGithub")}
        </button>
        <button
          type="button"
          disabled={busy || !config?.credentials.feishu || !config?.credentials.botIdentity}
          onClick={() => void test("feishu")}
          className="rounded-lg border border-border px-3 py-2 text-[11px] text-text-secondary disabled:opacity-40"
          data-testid="test-feishu"
        >
          {t("integrations.testFeishu")}
        </button>
      </div>

      <details className="mt-6 rounded-xl border border-border bg-bg-main p-4">
        <summary className="cursor-pointer text-[12px] font-medium text-text-secondary">
          {t("integrations.advanced")}
        </summary>
        <div className="sa-form-grid mt-4">
          <label className="sa-field">
            <span className="sa-field-label">{t("integrations.nginxRoot")}</span>
            <input
              value={nginxRoot}
              onChange={(event) => setNginxRoot(event.target.value)}
              className="form-control mt-1.5 w-full rounded-lg border border-border bg-bg-main px-3 py-2 font-mono text-[12px]"
              data-testid="nginx-root"
            />
          </label>
          <label className="sa-field">
            <span className="sa-field-label">{t("integrations.deploymentRoot")}</span>
            <input
              value={deploymentRoot}
              onChange={(event) => setDeploymentRoot(event.target.value)}
              className="form-control mt-1.5 w-full rounded-lg border border-border bg-bg-main px-3 py-2 font-mono text-[12px]"
              data-testid="deployment-root"
            />
          </label>
        </div>
        <p className="mt-3 text-[11px] leading-5 text-text-tertiary">{t("integrations.nginxBoundary")}</p>
      </details>

      <div className="mt-4 rounded-xl bg-bg-main p-4 text-[11px] text-text-secondary">
        <div>{t("integrations.providerVersion", { version: config?.providerConfig?.version ?? 0 })}</div>
        {(config?.providerConfig?.executors ?? []).map((executor) => (
          <div key={executor.id} className="mt-1 flex flex-wrap justify-between gap-2 font-mono text-[10px]">
            <span>{executor.id}</span>
            <span
              className={executor.appliedVersion === config?.providerConfig?.version ? "text-success" : "text-warning"}
            >
              {t("integrations.appliedVersion", { version: executor.appliedVersion })} ·{" "}
              {new Date(executor.updatedAt).toLocaleString()}
            </span>
          </div>
        ))}
      </div>

      {error && (
        <div className="mt-4 rounded-lg border border-danger/30 bg-danger/5 p-3 text-[12px] text-danger" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div
          className="mt-4 rounded-lg border border-success/30 bg-success/5 p-3 text-[12px] text-success"
          role="status"
        >
          {notice}
        </div>
      )}
      <div className="mt-4 flex justify-end">
        <button
          type="button"
          disabled={busy || !config}
          onClick={() => void save()}
          className="rounded-lg bg-accent px-4 py-2 text-[12px] text-on-accent disabled:opacity-40"
          data-testid="save-integrations"
        >
          {t("integrations.save")}
        </button>
      </div>
    </section>
  );
}

function SecretField({
  label,
  configured,
  value,
  onChange,
  onClear,
  testId,
  secret = true,
}: {
  label: string;
  configured: boolean;
  value: string;
  onChange: (value: string) => void;
  onClear: () => void;
  testId: string;
  secret?: boolean;
}) {
  const { t } = useTranslation("superagent");
  return (
    <label className="sa-field">
      <span className="flex items-center justify-between gap-2">
        <span>{label}</span>
        <span className={configured ? "text-success" : "text-text-tertiary"}>
          {configured ? t("settings.configured") : t("settings.notConfigured")}
        </span>
      </span>
      <span className="mt-1.5 flex gap-2">
        <input
          type={secret ? "password" : "text"}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={configured ? t("integrations.keepCurrent") : ""}
          autoComplete="off"
          className="form-control min-w-0 flex-1 rounded-lg border border-border bg-bg-main px-3 py-2 text-[12px]"
          data-testid={testId}
        />
        <button
          type="button"
          disabled={!configured}
          onClick={onClear}
          className="rounded-lg border border-border px-2 text-[10px] text-text-secondary disabled:opacity-40"
          aria-label={t("integrations.clearField", { name: label })}
        >
          {t("integrations.clear")}
        </button>
      </span>
    </label>
  );
}
