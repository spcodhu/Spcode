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
    return catalog
      .filter((provider) => provider.configured && !disabledProviders.has(provider.provider))
      .flatMap((provider) =>
        provider.models
          .filter((model) => !disabledModels.has(`${provider.provider}/${model.modelId}`))
          .map((model) => ({
            value: `${provider.provider}/${model.modelId}`,
            label: `${provider.name} / ${model.displayName}`,
          })),
      );
  }, [catalog, settings.disabledModels, settings.disabledProviders]);
  const configuredProviderCount = catalog.filter((provider) => provider.configured).length;
  const selectedKey = config?.model ? `${config.model.provider}/${config.model.modelId}` : "";
  const selected = options.some((option) => option.value === selectedKey) ? selectedKey : "";
  const disabled = options.length === 0;
  const hint =
    configuredProviderCount === 0
      ? t("models.configureKeyFirst")
      : options.length === 0
        ? t("models.addModelFirst")
        : !selected
          ? t("models.chooseHint")
          : "";

  return (
    <ModelBackendProvider value={backend}>
      <section
        className="mt-5 rounded-xl border border-border bg-bg-elevated p-5"
        data-testid="superagent-model-settings"
      >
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
            disabled={disabled}
            placeholder={t("models.selectPlaceholder")}
          />
          {hint && <p className="mt-2 text-[11px] leading-5 text-text-tertiary">{hint}</p>}
        </div>
        <ModelsPage onCatalogChange={setCatalog} embedded />
      </section>
    </ModelBackendProvider>
  );
}
