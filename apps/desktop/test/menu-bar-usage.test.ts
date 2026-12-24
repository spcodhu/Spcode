import { setLocale } from "@spcode/shared/i18n";
import type { MenuItemConstructorOptions, Tray } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyAgg } from "../src/main/usage-ledger.js";

const electronState = vi.hoisted(() => {
  const trays: FakeTray[] = [];
  const menus: MenuItemConstructorOptions[][] = [];
  const images: {
    addRepresentation: ReturnType<typeof vi.fn>;
    setTemplateImage: ReturnType<typeof vi.fn>;
  }[] = [];

  class FakeTray {
    title = "";
    titleOptions: unknown;
    toolTip = "";
    destroyed = false;
    listeners = new Map<string, (() => void)[]>();
    setTitle = vi.fn((title: string, options?: unknown) => {
      this.title = title;
      this.titleOptions = options;
    });
    setToolTip = vi.fn((tip: string) => {
      this.toolTip = tip;
    });
    on = vi.fn((event: string, listener: () => void) => {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    });
    removeListener = vi.fn((event: string, listener: () => void) => {
      this.listeners.set(
        event,
        (this.listeners.get(event) ?? []).filter((entry) => entry !== listener),
      );
    });
    popUpContextMenu = vi.fn();
    isDestroyed = vi.fn(() => this.destroyed);
    destroy = vi.fn(() => {
      this.destroyed = true;
    });
    constructor(
      public icon: unknown,
      public guid?: string,
    ) {
      trays.push(this);
    }
  }

  return { trays, menus, images, FakeTray };
});

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn((file: string) => {
    if (file.endsWith("plutil")) return "com.github.Electron\n";
    throw new Error("key missing");
  }),
}));

vi.mock("electron", () => ({
  systemPreferences: { setUserDefault: vi.fn() },
  Tray: electronState.FakeTray,
  nativeImage: {
    createEmpty: () => {
      const image = { addRepresentation: vi.fn(), setTemplateImage: vi.fn() };
      electronState.images.push(image);
      return image;
    },
  },
  Menu: {
    buildFromTemplate: (template: MenuItemConstructorOptions[]) => {
      electronState.menus.push(template);
      return { template };
    },
  },
}));

import {
  ensureMenuBarPreferredPosition,
  formatMenuBarTokens,
  MenuBarUsageController,
  tokensOfUsage,
} from "../src/main/menu-bar-usage.js";

function usage(input: number, output = 0, cacheRead = 0, cacheWrite = 0) {
  return Object.assign(emptyAgg(), { input, output, cacheRead, cacheWrite });
}

function clickable(template: MenuItemConstructorOptions[], label: string): MenuItemConstructorOptions {
  const item = template.find((entry) => entry.type !== "separator" && entry.label === label);
  expect(item).toBeTruthy();
  return item!;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  electronState.trays.length = 0;
  electronState.menus.length = 0;
  electronState.images.length = 0;
  setLocale("zh-CN");
});

afterEach(() => {
  vi.useRealTimers();
  setLocale("zh-CN");
});

describe("菜单栏 token 紧凑格式化", () => {
  it("按 K/M/B 量级格式化并处理 1000 进位边界", () => {
    expect(formatMenuBarTokens(0)).toBe("0");
    expect(formatMenuBarTokens(-5)).toBe("0");
    expect(formatMenuBarTokens(Number.NaN)).toBe("0");
    expect(formatMenuBarTokens(842)).toBe("842");
    expect(formatMenuBarTokens(1_000)).toBe("1K");
    expect(formatMenuBarTokens(12_345)).toBe("12.3K");
    expect(formatMenuBarTokens(999_999)).toBe("1M");
    expect(formatMenuBarTokens(1_240_000)).toBe("1.2M");
    expect(formatMenuBarTokens(2_500_000_000)).toBe("2.5B");
    expect(tokensOfUsage(usage(10, 20, 30, 40))).toBe(100);
  });
});

describe("菜单栏默认可见位置预置", () => {
  const resourcesPath = "/Applications/Spcode.app/Contents/Resources";
  const positionKey = "NSStatusItem Preferred Position 22413766-bd57-400e-89eb-6c68b53dfdf0";

  it("位置键缺失时走进程内 setUserDefault 写可见区位置，不走外部 defaults write", () => {
    const setUserDefault = vi.fn();
    const exec = vi.fn((file: string, args: string[]) => {
      if (file.endsWith("plutil")) return "com.spcode.app\n";
      if (args[0] === "read") throw new Error("missing key");
      return "";
    });
    ensureMenuBarPreferredPosition({ resourcesPath, exec, setUserDefault });
    expect(exec.mock.calls[1]).toEqual(["/usr/bin/defaults", ["read", "com.spcode.app", positionKey]]);
    expect(setUserDefault).toHaveBeenCalledWith(positionKey, 10);
    expect(exec.mock.calls.every(([, args]) => (args as string[])[0] !== "write")).toBe(true);
  });

  it("已有位置键（如用户拖动后的自定义位置）时不覆盖", () => {
    const setUserDefault = vi.fn();
    const exec = vi.fn((file: string, args: string[]) => {
      if (file.endsWith("plutil")) return "com.spcode.app\n";
      if (args[0] === "read") return "320\n";
      return "";
    });
    ensureMenuBarPreferredPosition({ resourcesPath, exec, setUserDefault });
    expect(exec).toHaveBeenCalledTimes(2);
    expect(setUserDefault).not.toHaveBeenCalled();
  });

  it("Info.plist 读取失败时不写位置也不抛错", () => {
    const setUserDefault = vi.fn();
    const exec = vi.fn(() => {
      throw new Error("plutil failed");
    });
    expect(() => ensureMenuBarPreferredPosition({ resourcesPath, exec, setUserDefault })).not.toThrow();
    expect(exec).toHaveBeenCalledTimes(1);
    expect(setUserDefault).not.toHaveBeenCalled();
  });
});

describe("macOS 菜单栏用量控制器", () => {
  it("非 macOS 不创建状态栏项", () => {
    const c = new MenuBarUsageController({
      platform: "win32",
      getTodayAggregate: () => usage(10_000),
      openApp: vi.fn(),
      openUsage: vi.fn(),
    });
    c.start();
    expect(electronState.trays).toHaveLength(0);
    c.dispose();
  });

  it("显示白底黑字非模板徽章图标与今日总量，菜单提供打开应用和查看用量两个动作", () => {
    const openApp = vi.fn();
    const openUsage = vi.fn();
    const c = new MenuBarUsageController({
      platform: "darwin",
      getTodayAggregate: () => usage(1_000_000, 240_000),
      openApp,
      openUsage,
    });
    c.start();

    expect(electronState.images).toHaveLength(1);
    expect(electronState.images[0]!.setTemplateImage).toHaveBeenCalledWith(false);
    expect(electronState.images[0]!.addRepresentation).toHaveBeenCalledTimes(2);
    expect(electronState.trays).toHaveLength(1);
    const tray = electronState.trays[0]!;
    expect(tray.title).toBe(" 1.2M");
    expect(tray.titleOptions).toEqual({ fontType: "monospacedDigit" });
    expect(tray.toolTip).toBe("今日已用 Token：1.2M");

    // 左键点图标/数字（同一状态栏项 click）与右键都弹出菜单
    for (const listener of tray.listeners.get("click") ?? []) listener();
    expect(tray.popUpContextMenu).toHaveBeenCalledTimes(1);
    for (const listener of tray.listeners.get("right-click") ?? []) listener();
    expect(tray.popUpContextMenu).toHaveBeenCalledTimes(2);

    const labels = electronState.menus[0]!.filter((i) => i.type !== "separator").map((i) => i.label);
    expect(labels).toEqual(["打开 Spcode", "查看用量"]);
    (clickable(electronState.menus[0]!, "打开 Spcode").click as () => void)();
    (clickable(electronState.menus[0]!, "查看用量").click as () => void)();
    expect(openApp).toHaveBeenCalledTimes(1);
    expect(openUsage).toHaveBeenCalledTimes(1);

    c.dispose();
    expect(tray.destroy).toHaveBeenCalledTimes(1);
    c.dispose();
    expect(tray.destroy).toHaveBeenCalledTimes(1);
  });

  it("用量落账增量刷新标题，定时对账处理跨零点，切语言刷新菜单文案", () => {
    // 本地 2026-12-24 23:59:30，跨本地零点（与 UsageLedger.dateOf 同口径）
    const base = new Date(2026, 11, 24, 23, 59, 30).getTime();
    let now = base;
    let dayTotal = usage(5_000);
    const c = new MenuBarUsageController({
      platform: "darwin",
      now: () => now,
      getTodayAggregate: () => dayTotal,
      openApp: vi.fn(),
      openUsage: vi.fn(),
      refreshIntervalMs: 60_000,
    });
    c.start();
    const tray = electronState.trays[0]!;
    expect(tray.title).toBe(" 5K");

    now += 10_000;
    c.noteUsage({ timestamp: now, ...usage(2_000) });
    expect(tray.title).toBe(" 7K");

    // 跨零点后定时器触发对账：今日归零
    now = new Date(2026, 11, 25, 0, 0, 40).getTime();
    dayTotal = usage(0);
    vi.advanceTimersByTime(60_000);
    expect(tray.title).toBe(" 0");

    // 昨日时间戳的补记不混入今天（回源对账），今天的新记录正常累加
    c.noteUsage({ timestamp: base, ...usage(99_000) });
    expect(tray.title).toBe(" 0");
    c.noteUsage({ timestamp: now, ...usage(1_500) });
    expect(tray.title).toBe(" 1.5K");

    setLocale("en");
    c.refreshLabels();
    expect(tray.toolTip).toBe("Tokens used today: 1.5K");
    expect(
      electronState.menus
        .at(-1)!
        .filter((i) => i.type !== "separator")
        .map((i) => i.label),
    ).toEqual(["Open Spcode", "View Usage"]);
    for (const listener of tray.listeners.get("click") ?? []) listener();
    const shownMenu = tray.popUpContextMenu.mock.lastCall?.[0] as { template: MenuItemConstructorOptions[] };
    expect(shownMenu.template).toBe(electronState.menus.at(-1));
    c.dispose();
  });

  it("重复 start 幂等，dispose 后不再更新", () => {
    const c = new MenuBarUsageController({
      platform: "darwin",
      getTodayAggregate: () => usage(100),
      openApp: vi.fn(),
      openUsage: vi.fn(),
    });
    c.start();
    c.start();
    expect(electronState.trays).toHaveLength(1);
    const tray = electronState.trays[0] as unknown as Tray & { title: string };
    c.dispose();
    c.noteUsage({ timestamp: Date.now(), ...usage(100) });
    expect(tray.title).toBe(" 100");
  });
});
