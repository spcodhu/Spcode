/** @vitest-environment jsdom */
import { DEFAULT_SETTINGS } from "@spcode/shared";
import { i18n, setLocale } from "@spcode/shared/i18n";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsPage } from "../src/renderer/src/components/SettingsPage.js";

vi.mock("../src/renderer/src/components/UsagePage.js", () => ({
  UsagePage: () => createElement("div", { "data-testid": "usage-page-stub" }, "Usage stub"),
}));

vi.mock("../src/renderer/src/store", () => ({
  useStore: (selector: (state: unknown) => unknown) =>
    selector({
      settings: DEFAULT_SETTINGS,
      saveSettings: vi.fn(),
      registrySessions: [],
      sessions: {},
      lastError: null,
    }),
}));

describe("SettingsPage initialPage", () => {
  let root: Root | null = null;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    setLocale("zh-CN");
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    Object.defineProperty(window, "spcode", {
      configurable: true,
      value: {
        windowModalOverlaySet: vi.fn().mockResolvedValue(undefined),
        usageAggregate: vi.fn().mockResolvedValue({ total: {}, byModel: {} }),
        usageSummary: vi.fn().mockResolvedValue([]),
      },
    });
  });

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = null;
    container.remove();
  });

  it("传入 usage 时直接定位到设置里的用量页", async () => {
    await act(async () => {
      root!.render(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(SettingsPage, { initialPage: "usage", onClose: vi.fn() }),
        ),
      );
    });
    expect(document.querySelector('[data-testid="usage-page-stub"]')).not.toBeNull();
    const navUsage = document.querySelector<HTMLButtonElement>('[data-testid="settings-nav-usage"]')!;
    expect(navUsage.className).toContain("bg-accent");
    expect(document.querySelector('[data-testid="settings-nav-general"]')!.className).not.toContain("bg-accent");
  });
});
