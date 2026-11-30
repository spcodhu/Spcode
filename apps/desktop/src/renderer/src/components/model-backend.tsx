import type { ModelPricingOverrides, ModelRef } from "@spcode/shared";
import { createContext, type ReactNode, useCallback, useContext, useMemo } from "react";
import { type SettingsPatch, useStore } from "../store";

export interface ModelSettingsView {
  modelCatalogAutoSync: boolean;
  disabledProviders: string[];
  disabledModels: string[];
  modelPricing: ModelPricingOverrides;
  model?: ModelRef | null;
}

export type ModelSettingsPatch =
  | Partial<ModelSettingsView>
  | ((current: ModelSettingsView) => Partial<ModelSettingsView>);

export interface ModelBackend {
  command: <T = unknown>(command: unknown) => Promise<T>;
  settings: ModelSettingsView;
  saveSettings: (patch: ModelSettingsPatch) => Promise<void>;
  refreshModels: () => Promise<void> | void;
}

const ModelBackendContext = createContext<ModelBackend | null>(null);

export function ModelBackendProvider({ value, children }: { value: ModelBackend; children: ReactNode }) {
  return <ModelBackendContext.Provider value={value}>{children}</ModelBackendContext.Provider>;
}

/** 桌面默认走原 IPC；Super Agent 用 Provider 注入控制面实现，目录 UI 完全复用。 */
export function useModelBackend(): ModelBackend {
  const override = useContext(ModelBackendContext);
  const settings = useStore((state) => state.settings);
  const saveSettings = useStore((state) => state.saveSettings);
  const refreshModels = useStore((state) => state.refreshModels);
  const command = useCallback(
    <T,>(input: unknown) => window.spcode.command<T>(input as Parameters<typeof window.spcode.command>[0]),
    [],
  );
  const save = useCallback((patch: ModelSettingsPatch) => saveSettings(patch as SettingsPatch), [saveSettings]);
  const desktop = useMemo<ModelBackend>(
    () => ({
      command,
      settings: settings ?? {
        modelCatalogAutoSync: true,
        disabledProviders: [],
        disabledModels: [],
        modelPricing: {},
      },
      saveSettings: save,
      refreshModels,
    }),
    [command, refreshModels, save, settings],
  );
  return override ?? desktop;
}
