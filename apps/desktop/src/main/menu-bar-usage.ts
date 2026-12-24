/**
 * macOS 菜单栏（右上角状态栏）今日 Token 用量：
 * - 白底黑字圆角方块徽章（细边框 S_，非模板图不反色，兼容深浅主题）+ 今日累计 token（K/M/B）；
 * - 原生下拉菜单：打开 Spcode / 查看用量（跳设置 → 用量页）；
 * - 仅 darwin 启用；账本落账后增量刷新，定时对账同时处理跨零点与外部写入。
 */
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import type { UsageAggregate, UsageRecord } from "@spcode/shared";
import { i18n } from "@spcode/shared/i18n";
import {
  Menu as ElectronMenu,
  type Menu,
  type MenuItemConstructorOptions,
  nativeImage,
  systemPreferences,
  Tray,
} from "electron";
import { MENU_BAR_ICON_1X, MENU_BAR_ICON_2X } from "./menu-bar-icon.js";
import { UsageLedger } from "./usage-ledger.js";

const REFRESH_INTERVAL_MS = 60_000;
/**
 * 固定 UUID（autosaveName）：macOS 27 的 MenuBarAgent 会把溢出版本记录绑定到 autosaveName，
 * 首版用过的 7b6f… 已被系统钉在溢出布局里，升级后换用新 UUID 并配合初始位置预置。
 */
const TRAY_GUID = "22413766-bd57-400e-89eb-6c68b53dfdf0";
/**
 * macOS 未存位置的新状态项默认排在最左侧（刘海/菜单标题附近），空间不足时第一个被收进 » 溢出按钮。
 * Preferred Position 为距离右端的偏移：实测 0 落到溢出区，10 落到可见区最右端（紧贴系统控制区左侧）。
 */
const DEFAULT_PREFERRED_POSITION = 10;

/** 用量聚合口径与设置页用量页一致：输入 + 输出 + 缓存读 + 缓存写 */
export function tokensOfUsage(agg: Pick<UsageAggregate, "input" | "output" | "cacheRead" | "cacheWrite">): number {
  return agg.input + agg.output + agg.cacheRead + agg.cacheWrite;
}

function scaled(n: number, divisor: number, suffix: string): string {
  return `${Number((n / divisor).toFixed(1))}${suffix}`;
}

/** 紧凑 token 数：999 / 12.4K / 3.2M / 1.5B；进位到 1000.x 时自动升档，避免出现 1000K。 */
export function formatMenuBarTokens(tokens: number): string {
  const n = Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 0;
  if (n < 1_000) return String(n);
  if (n < 999_950) return scaled(n, 1_000, "K");
  if (n < 999_950_000) return scaled(n, 1_000_000, "M");
  return scaled(n, 1_000_000_000, "B");
}

export interface MenuBarUsageDeps {
  getTodayAggregate: () => UsageAggregate;
  openApp: () => void;
  openUsage: () => void;
  platform?: NodeJS.Platform;
  now?: () => number;
  refreshIntervalMs?: number;
}

export function createMenuBarIconImage() {
  const image = nativeImage.createEmpty();
  image.addRepresentation({ scaleFactor: 1, dataURL: MENU_BAR_ICON_1X });
  image.addRepresentation({ scaleFactor: 2, dataURL: MENU_BAR_ICON_2X });
  // 固定白底黑字（参照拼音输入法徽标），不走模板自动反色，确保深色/浅色菜单栏下都是白方块黑 S_
  image.setTemplateImage(false);
  return image;
}

/**
 * 首次创建 Tray 前预置右侧可见区位置；已有位置记录（含用户 Cmd+拖动）不覆盖。
 * 写入必须走进程内 systemPreferences.setUserDefault：子进程 defaults write 阻塞 RunLoop 时，
 * NSUserDefaults 缓存通知来不及送达，随后立即 new Tray 会读到旧缓存。
 */
export function ensureMenuBarPreferredPosition(
  options: {
    resourcesPath?: string;
    exec?: (file: string, args: string[]) => string;
    setUserDefault?: (key: string, value: number) => void;
  } = {},
): void {
  const exec =
    options.exec ??
    ((file: string, args: string[]) =>
      execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  const setDefault =
    options.setUserDefault ?? ((key: string, value: number) => systemPreferences.setUserDefault(key, "float", value));
  try {
    const infoPlist = join(dirname(options.resourcesPath ?? process.resourcesPath), "Info.plist");
    const domain = exec("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", infoPlist]).trim();
    if (!domain) return;
    const key = `NSStatusItem Preferred Position ${TRAY_GUID}`;
    try {
      exec("/usr/bin/defaults", ["read", domain, key]);
      return;
    } catch {
      setDefault(key, DEFAULT_PREFERRED_POSITION);
    }
  } catch {
    // 偏好读写失败不阻塞菜单栏创建
  }
}

export class MenuBarUsageController {
  private tray: Tray | null = null;
  private menu: Menu | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private todayDate = "";
  private tokens = 0;
  private renderedTitle: string | null = null;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly refreshIntervalMs: number;

  constructor(private readonly deps: MenuBarUsageDeps) {
    this.platform = deps.platform ?? process.platform;
    this.now = deps.now ?? Date.now;
    this.refreshIntervalMs = deps.refreshIntervalMs ?? REFRESH_INTERVAL_MS;
  }

  start(): void {
    if (this.platform !== "darwin" || this.tray) return;
    ensureMenuBarPreferredPosition();
    const tray = new Tray(createMenuBarIconImage(), TRAY_GUID);
    this.tray = tray;
    this.menu = this.buildMenu();
    // 显式处理左键与右键：点击图标或旁边的数字都弹出同一份菜单
    tray.on("click", this.popupMenu);
    tray.on("right-click", this.popupMenu);
    this.todayDate = "";
    this.refresh();
    this.timer = setInterval(() => this.refresh(), this.refreshIntervalMs);
    this.timer.unref?.();
  }

  /** 一条用量落账后增量更新；跨零点或时间戳不属于今天时回源账本全量对账 */
  noteUsage(record: Pick<UsageRecord, "timestamp" | "input" | "output" | "cacheRead" | "cacheWrite">): void {
    if (!this.tray) return;
    this.syncDay();
    if (UsageLedger.dateOf(record.timestamp) !== this.todayDate) {
      this.refresh();
      return;
    }
    this.tokens += tokensOfUsage(record);
    this.render();
  }

  /** 全量对账今日总用量（启动、定时同步与跨零点） */
  refresh(): void {
    if (!this.tray) return;
    this.todayDate = UsageLedger.dateOf(this.now());
    this.tokens = tokensOfUsage(this.deps.getTodayAggregate());
    this.render(true);
  }

  /** 语言切换后重建菜单文案与悬浮提示 */
  refreshLabels(): void {
    if (!this.tray || this.tray.isDestroyed()) return;
    this.menu = this.buildMenu();
    this.render(true);
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.tray && !this.tray.isDestroyed()) {
      this.tray.removeListener("click", this.popupMenu);
      this.tray.removeListener("right-click", this.popupMenu);
      this.tray.destroy();
    }
    this.tray = null;
    this.menu = null;
    this.renderedTitle = null;
  }

  private readonly popupMenu = (): void => {
    if (this.tray && !this.tray.isDestroyed() && this.menu) this.tray.popUpContextMenu(this.menu);
  };

  private syncDay(): void {
    const today = UsageLedger.dateOf(this.now());
    if (today !== this.todayDate) {
      this.refresh();
    }
  }

  private render(force = false): void {
    if (!this.tray || this.tray.isDestroyed()) return;
    const text = formatMenuBarTokens(this.tokens);
    if (!force && text === this.renderedTitle) return;
    // 一个前导空格拉开图标与数字间距（原生 image-title 默认约 4pt，加一个空格后约 7pt）
    this.tray.setTitle(` ${text}`, { fontType: "monospacedDigit" });
    this.tray.setToolTip(i18n.t("main:menuBar.tooltip", { tokens: text }));
    this.renderedTitle = text;
  }

  private buildMenu() {
    const template: MenuItemConstructorOptions[] = [
      { label: i18n.t("main:menuBar.openApp"), click: () => this.deps.openApp() },
      { type: "separator" },
      { label: i18n.t("main:menuBar.viewUsage"), click: () => this.deps.openUsage() },
    ];
    return ElectronMenu.buildFromTemplate(template);
  }
}
