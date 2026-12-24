import type { SettingsNavigationTarget, WindowCloseAction } from "@spcode/shared";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChatView } from "./components/ChatView";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ForkDialog } from "./components/ForkDialog";
import { Icon } from "./components/Icon";
import { ImageLightbox } from "./components/ImageLightbox";
import { ResizeHandle } from "./components/ResizeHandle";
import { SchedulePage } from "./components/SchedulePage";
import { SearchPalette } from "./components/SearchPalette";
import { SettingsPage } from "./components/SettingsPage";
import { Sidebar } from "./components/Sidebar";
import { ToastRegion } from "./components/ToastRegion";
import { TopBar } from "./components/TopBar";
import { closeTopModal } from "./components/ui/Modal";
import { WindowCloseDialog } from "./components/WindowCloseDialog";
import { WorkspacePanelFrame } from "./components/WorkspacePanel";
import {
  constrainLayoutWidths,
  DEFAULT_LAYOUT_WIDTHS,
  LAYOUT_STORAGE_KEY,
  parseLayoutWidths,
  planRange,
  sidebarRange,
} from "./layout";
import { teardownHostEvents, useStore, workspacePanelVisible } from "./store";
import { applyAppearance } from "./theme";

export default function App() {
  const { t } = useTranslation("chat");
  const ready = useStore((s) => s.ready);
  const activeSessionId = useStore((s) => s.activeSessionId);
  const forkDialogFor = useStore((s) => s.forkDialogFor);
  const setForkDialogFor = useStore((s) => s.setForkDialogFor);
  const workspaceImagePreview = useStore((s) => s.workspaceImagePreview);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTarget, setSettingsTarget] = useState<SettingsNavigationTarget | undefined>(undefined);
  const [settingsInstance, setSettingsInstance] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [windowCloseOpen, setWindowCloseOpen] = useState(false);
  // 右侧工作区面板是否占位：有已打开文件、任务清单或计划模式任一就算（与 WorkspacePanel 自身的显示判断同源）
  const workspaceOpen = useStore((s) => {
    const id = s.activeSessionId;
    return !!id && workspacePanelVisible(s.sessions[id], s.workspacePanels[id]);
  });
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [widths, setWidths] = useState(() => parseLayoutWidths(localStorage.getItem(LAYOUT_STORAGE_KEY)));
  const layout = constrainLayoutWidths(widths, viewportWidth, workspaceOpen);
  const [sidebarMin, sidebarMax] = sidebarRange(viewportWidth, layout.plan, workspaceOpen);
  const [planMin, planMax] = planRange(viewportWidth, layout.sidebar);

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  useEffect(() => {
    try {
      localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(widths));
    } catch {
      // 存储不可用时保留内存态，不影响拖拽
    }
  }, [widths]);

  useEffect(() => {
    void useStore.getState().init();
    // StrictMode 会挂载→卸载→重挂载：卸载时退订，保证任意时刻只有一个事件监听器
    return () => teardownHostEvents();
  }, []);

  useEffect(() => window.spcode.onWindowCloseRequested(() => setWindowCloseOpen(true)), []);

  useEffect(
    () =>
      window.spcode.onOpenSettings((target) => {
        setSearchOpen(false);
        setScheduleOpen(false);
        setSettingsTarget(target);
        setSettingsInstance((n) => n + 1);
        setSettingsOpen(true);
      }),
    [],
  );

  // 灯箱展示的是打开时会话工作区的图；切换会话即关闭，避免上一会话的图留在新会话上
  // biome-ignore lint/correctness/useExhaustiveDependencies: activeSessionId 仅作会话切换信号，effect 体内不引用
  useEffect(() => {
    useStore.setState({ workspaceImagePreview: null });
  }, [activeSessionId]);

  const resolveWindowClose = (action: WindowCloseAction) => {
    setWindowCloseOpen(false);
    void window.spcode.windowCloseResolve(action).catch(() => setWindowCloseOpen(true));
  };

  // 快捷键：Cmd+, 切换设置；Cmd+K 用搜索替换当前弹层；Esc 只关闭最上层。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === "," || e.code === "Comma")) {
        e.preventDefault();
        if (!closeTopModal()) setSettingsOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.code === "KeyK")) {
        e.preventDefault();
        if (searchOpen) {
          setSearchOpen(false);
        } else {
          closeTopModal();
          setSearchOpen(true);
        }
      } else if (e.key === "Escape") {
        closeTopModal();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [searchOpen]);

  // 外观设置变化时即时应用（主题/字体）
  const settings = useStore((s) => s.settings);
  useEffect(() => {
    if (settings) void applyAppearance(settings);
  }, [settings]);

  if (!ready) {
    return <div className="flex h-full items-center justify-center text-text-secondary">{t("app.starting")}</div>;
  }

  return (
    <ErrorBoundary label={t("app.application")}>
      <div className="flex h-full">
        <Sidebar
          width={layout.sidebar}
          onOpenSettings={() => {
            setSettingsTarget(undefined);
            setSettingsOpen(true);
          }}
          onOpenSearch={() => setSearchOpen(true)}
          onOpenSchedule={() => setScheduleOpen(true)}
        />
        <ResizeHandle
          label={t("layout.resizeSidebar")}
          testId="sidebar-resize-handle"
          value={layout.sidebar}
          min={sidebarMin}
          max={sidebarMax}
          direction={1}
          onChange={(sidebar) => setWidths((current) => ({ ...current, sidebar }))}
          onReset={() => setWidths((current) => ({ ...current, sidebar: DEFAULT_LAYOUT_WIDTHS.sidebar }))}
        />
        <div className="flex min-w-0 flex-1 flex-col">
          <TopBar />
          <div className="min-h-0 flex-1">
            {activeSessionId ? (
              // 会话区单独兜一层：消息渲染炸掉时侧栏/顶栏仍可用（评审 P2-6）
              <ErrorBoundary label={t("app.chatArea")} key={activeSessionId}>
                <ChatView sessionId={activeSessionId} />
              </ErrorBoundary>
            ) : (
              <EmptyHome />
            )}
          </div>
        </div>
        <WorkspacePanelFrame
          key={activeSessionId ?? "empty"}
          width={layout.plan}
          min={planMin}
          max={planMax}
          onChange={(plan) => setWidths((current) => ({ ...current, plan }))}
          onReset={() => setWidths((current) => ({ ...current, plan: DEFAULT_LAYOUT_WIDTHS.plan }))}
        />
        {forkDialogFor && <ForkDialog sourceId={forkDialogFor} onClose={() => setForkDialogFor(null)} />}
        {settingsOpen && (
          <SettingsPage
            key={settingsInstance}
            initialPage={settingsTarget}
            onClose={() => {
              setSettingsOpen(false);
              setSettingsTarget(undefined);
            }}
          />
        )}
        {searchOpen && <SearchPalette onClose={() => setSearchOpen(false)} />}
        {scheduleOpen && <SchedulePage onClose={() => setScheduleOpen(false)} />}
        {windowCloseOpen && <WindowCloseDialog onAction={resolveWindowClose} />}
        {workspaceImagePreview && (
          <ImageLightbox
            images={[workspaceImagePreview]}
            index={0}
            onClose={() => useStore.setState({ workspaceImagePreview: null })}
            onNavigate={() => {}}
          />
        )}
        <ToastRegion />
      </div>
    </ErrorBoundary>
  );
}

function EmptyHome() {
  const { t } = useTranslation("chat");
  const createSession = useStore((s) => s.createSession);
  const openProject = async () => {
    const dir = await window.spcode.pickDirectory();
    if (dir) await createSession("project", dir);
  };
  return (
    <div className="relative flex h-full items-center justify-center overflow-hidden bg-bg-main px-6 py-10">
      <div
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-1/2 h-[420px] w-[620px] -translate-x-1/2 -translate-y-1/2"
        style={{ background: "radial-gradient(closest-side, var(--color-accent-soft), transparent 72%)" }}
      />
      <div className="relative w-full max-w-[560px]">
        <div className="text-center">
          <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl border border-border bg-bg-elevated shadow-lg">
            <Icon name="zap" size={23} className="text-accent" strokeWidth={1.8} />
          </div>
          <h1 data-testid="brand" className="text-[24px] font-semibold tracking-tight text-text-primary">
            Spcode
          </h1>
          <p className="mt-2 text-[13px] leading-6 text-text-secondary">{t("home.tagline")}</p>
        </div>

        <div className="mt-8 grid gap-3 sm:grid-cols-2">
          <HomeAction
            icon="chat"
            title={t("home.newChat")}
            hint={t("home.chatHint")}
            onClick={() => void createSession("chat")}
          />
          <HomeAction
            icon="folder"
            title={t("home.newProject")}
            hint={t("home.projectHint")}
            onClick={() => void openProject()}
          />
        </div>
      </div>
    </div>
  );
}

function HomeAction({
  icon,
  title,
  hint,
  onClick,
}: {
  icon: "chat" | "folder";
  title: string;
  hint: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex min-h-[132px] flex-col rounded-2xl border border-border bg-bg-elevated/75 p-4 text-left shadow-sm transition-colors hover:border-border-strong hover:bg-bg-hover"
    >
      <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-accent-soft text-accent transition-colors group-hover:bg-accent group-hover:text-on-accent">
        <Icon name={icon} size={16} strokeWidth={1.8} />
      </span>
      <span className="mt-4 text-[14px] font-medium text-text-primary">{title}</span>
      <span className="mt-1 text-[12px] leading-5 text-text-tertiary">{hint}</span>
      <span className="mt-auto flex justify-end pt-3 text-text-tertiary transition-colors group-hover:text-accent">
        <Icon name="chevronRight" size={14} />
      </span>
    </button>
  );
}
