import type { CatalogProvider } from "@spcode/shared";
import type { SuperAgentCommand, SuperAgentPublicConfig } from "@spcode/shared/superagent";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { getControlClient } from "../control";
import { ModelsPage } from "./ModelsPage";
import {
  type ModelBackend,
  ModelBackendProvider,
  type ModelSettingsPatch,
  type ModelSettingsView,
} from "./model-backend";
import { Select } from "./ui/Select";

const EMPTY_SETTINGS: ModelSettingsView = {
  modelCatalogAutoSync: true,
  disabledProviders: [],
  disabledModels: [],
  modelPricing: {},
  model: null,
};

export function SuperAgentModels({
  config,
  execute,
}: {
  config: SuperAgentPublicConfig | null;
  execute: (command: SuperAgentCommand) => Promise<void>;
}) {
  const { t } = useTranslation("superagent");
  const client = getControlClient();
  const [catalog, setCatalog] = useState<CatalogProvider[]>([]);
  const command = useCallback(<T,>(input: unknown) => client.modelCommand<T>(input), [client]);
  const settings = useMemo<ModelSettingsView>(
    () =>
      config
        ? {
            modelCatalogAutoSync: config.modelCatalogAutoSync,
            disabledProviders: config.disabledProviders,
            disabledModels: config.disabledModels,
            modelPricing: config.modelPricing,
            model: config.model,
          }
        : EMPTY_SETTINGS,
    [config],
  );
  const saveSettings = useCallback(
    async (patch: ModelSettingsPatch) => {
      const resolved = typeof patch === "function" ? patch(settings) : patch;
      await execute({ type: "config.update", patch: resolved });
    },
    [execute, settings],
  );
  const refreshModels = useCallback(() => {}, []);
  const backend = useMemo<ModelBackend>(
    () => ({ command, settings, saveSettings, refreshModels }),
    [command, settings, saveSettings, refreshModels],
  );
  const options = useMemo(() => {
    const disabledProviders = new Set(settings.disabledProviders);
    const disabledModels = new Set(settings.disabledModels);
    const available = catalog
      .filter((provider) => provider.configured && !disabledProviders.has(provider.provider))
      .flatMap((provider) =>
        provider.models
          .filter((model) => !disabledModels.has(`${provider.provider}/${model.modelId}`))
          .map((model) => ({
            value: `${provider.provider}/${model.modelId}`,
            label: `${provider.name} / ${model.displayName}`,
          })),
      );
    if (
      config?.model &&
      !available.some((option) => option.value === `${config.model?.provider}/${config.model?.modelId}`)
    ) {
      available.push({
        value: `${config.model.provider}/${config.model.modelId}`,
        label: `${config.model.provider} / ${config.model.modelId}`,
      });
    }
    return [{ value: "", label: t("models.followWorker") }, ...available];
  }, [catalog, config?.model, settings.disabledModels, settings.disabledProviders, t]);
  const selected = config?.model ? `${config.model.provider}/${config.model.modelId}` : "";

  return (
    <ModelBackendProvider value={backend}>
      <section
        className="mt-5 rounded-xl border border-border bg-bg-elevated p-5"
        data-testid="superagent-model-settings"
      >
        <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-[15px] font-medium text-text-primary">{t("models.title")}</h2>
            <p className="mt-1 text-[11px] leading-5 text-text-tertiary">{t("models.subtitle")}</p>
          </div>
          <span className="rounded-full bg-accent-soft px-2.5 py-1 text-[10px] text-text-secondary">
            {t("models.engine")}
          </span>
        </div>
        <div className="mb-5 max-w-xl rounded-xl border border-border bg-bg-main p-4">
          <div className="mb-2 text-[12px] font-medium text-text-secondary">{t("models.default")}</div>
          <Select
            value={selected}
            options={options}
            onChange={(value) => {
              const separator = value.indexOf("/");
              void saveSettings({
                model:
                  separator > 0 ? { provider: value.slice(0, separator), modelId: value.slice(separator + 1) } : null,
              });
            }}
            label={t("models.default")}
            testId="superagent-default-model"
          />
          <p className="mt-2 text-[11px] leading-5 text-text-tertiary">{t("models.credentialBoundary")}</p>
        </div>
        <ModelsPage onCatalogChange={setCatalog} embedded />
      </section>
    </ModelBackendProvider>
  );
}
