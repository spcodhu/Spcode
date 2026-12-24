/**
 * macOS 菜单栏（右上角状态栏）今日 Token 用量：
 * - Template Image 的 S_ 图标 + 今日累计 token（K/M/B 紧凑显示）；
 * - 原生下拉菜单：打开 Spcode / 查看用量（跳设置 → 用量页）；
 * - 仅 darwin 启用；账本落账后增量刷新，定时对账同时处理跨零点与外部写入。
 */
import type { UsageAggregate, UsageRecord } from "@spcode/shared";
import { i18n } from "@spcode/shared/i18n";
import { Menu as ElectronMenu, type Menu, type MenuItemConstructorOptions, nativeImage, Tray } from "electron";
import { MENU_BAR_ICON_1X, MENU_BAR_ICON_2X } from "./menu-bar-icon.js";
import { UsageLedger } from "./usage-ledger.js";

const REFRESH_INTERVAL_MS = 60_000;
/** 固定 UUID：macOS 据此在重启之间保留菜单栏图标位置 */
const TRAY_GUID = "7b6f3c10-2d84-4e91-9a5c-6e8f0d1a2b3c";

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

export function createMenuBarTemplateImage() {
  const image = nativeImage.createEmpty();
  image.addRepresentation({ scaleFactor: 1, dataURL: MENU_BAR_ICON_1X });
  image.addRepresentation({ scaleFactor: 2, dataURL: MENU_BAR_ICON_2X });
  image.setTemplateImage(true);
  return image;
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
    const tray = new Tray(createMenuBarTemplateImage(), TRAY_GUID);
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
    this.tray.setTitle(text, { fontType: "monospacedDigit" });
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
