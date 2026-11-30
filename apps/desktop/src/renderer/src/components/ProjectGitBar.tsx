import { baseName, type ProjectGitInfo } from "@spcode/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "../store";
import { Icon } from "./Icon";

/** 输入框下方的项目上下文。普通目录只显示项目名；分支列表每次展开时重新读取。 */
export function ProjectGitBar({
  cwd,
  running,
  onSwitchingChange,
}: {
  cwd: string;
  running: boolean;
  onSwitchingChange: (switching: boolean) => void;
}) {
  const { t } = useTranslation("chat");
  const [info, setInfo] = useState<ProjectGitInfo | null>(null);
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const requestRef = useRef(0);
  const wasRunningRef = useRef(running);
  const switchingRef = useRef(false);

  const refresh = useCallback(async () => {
    if (switchingRef.current) return;
    const request = ++requestRef.current;
    try {
      const next = await window.spcode.projectGitInfo(cwd);
      if (!switchingRef.current && request === requestRef.current) setInfo(next);
    } catch {
      // Git 暂时不可用与“不是仓库”都只隐藏分支入口，项目名仍保持可用。
      if (!switchingRef.current && request === requestRef.current) setInfo(null);
    }
  }, [cwd]);

  useEffect(() => {
    void refresh();
    return () => {
      // 防止切换项目后，旧目录的迟到响应覆盖新项目状态。
      requestRef.current++;
    };
  }, [refresh]);

  useEffect(
    () => () => {
      switchingRef.current = false;
      onSwitchingChange(false);
    },
    [onSwitchingChange],
  );

  useEffect(() => {
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  useEffect(() => {
    const finished = wasRunningRef.current && !running;
    wasRunningRef.current = running;
    if (running) setOpen(false);
    // Agent 可能自行切分支；运行结束后校准一次真实 HEAD。
    if (finished) void refresh();
  }, [running, refresh]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const switchBranch = async (branch: string) => {
    if (switchingRef.current || running) return;
    if (!info?.detached && info?.currentBranch === branch) {
      setOpen(false);
      return;
    }
    // 同步使在途刷新失效并上抬门禁；React 尚未重渲染时也不能发送 prompt。
    const request = ++requestRef.current;
    switchingRef.current = true;
    onSwitchingChange(true);
    setSwitching(true);
    try {
      const next = await window.spcode.projectGitSwitch(cwd, branch);
      if (request === requestRef.current) {
        setInfo(next);
        setOpen(false);
      }
    } catch (error) {
      if (request === requestRef.current) {
        setOpen(false);
        useStore.setState({ lastError: t("git.switchFailed", { error: readableGitError(error) }) });
      }
    } finally {
      switchingRef.current = false;
      onSwitchingChange(false);
      setSwitching(false);
    }
  };

  return (
    <section
      className="mt-1.5 flex h-7 min-w-0 items-center gap-4 px-1 text-[12px] text-text-tertiary"
      data-testid="composer-project-context"
      aria-label={t("git.projectContext")}
    >
      <div className="flex min-w-0 items-center gap-1.5" title={cwd} data-testid="composer-project-name">
        <Icon name="folder" size={14} className="shrink-0" />
        <span className="max-w-64 truncate">{baseName(cwd) || cwd}</span>
      </div>

      {info && (
        <div ref={rootRef} className="relative min-w-0">
          <button
            ref={triggerRef}
            type="button"
            data-testid="composer-branch-trigger"
            aria-label={t("git.switchBranch")}
            aria-haspopup="menu"
            aria-expanded={open}
            disabled={running || switching}
            title={running ? t("git.runningHint") : t("git.switchBranch")}
            onClick={() => {
              const nextOpen = !open;
              setOpen(nextOpen);
              if (nextOpen) void refresh();
            }}
            className="flex max-w-64 items-center gap-1.5 rounded-md px-1.5 py-1 text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Icon name="branch" size={13} className="shrink-0" />
            <span className="truncate">
              {info.detached ? t("git.detached", { head: info.currentBranch }) : info.currentBranch}
            </span>
            <Icon
              name={switching ? "refresh" : "chevronDown"}
              size={11}
              className={`shrink-0 ${switching ? "animate-spin" : ""}`}
            />
          </button>

          {open && (
            <div
              role="menu"
              aria-label={t("git.localBranches")}
              data-testid="composer-branch-menu"
              className="absolute bottom-full left-0 z-30 mb-1 max-h-60 w-64 overflow-y-auto rounded-xl border border-border bg-bg-elevated p-1 shadow-xl"
            >
              {info.branches.length === 0 ? (
                <div className="px-3 py-2 text-[12px] text-text-tertiary">{t("git.noBranches")}</div>
              ) : (
                info.branches.map((branch) => {
                  const current = !info.detached && branch === info.currentBranch;
                  return (
                    <button
                      key={branch}
                      type="button"
                      role="menuitemradio"
                      aria-checked={current}
                      data-testid="composer-branch-option"
                      data-branch={branch}
                      disabled={switching}
                      onClick={() => void switchBranch(branch)}
                      className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12px] transition-colors disabled:opacity-50 ${
                        current
                          ? "bg-accent/10 text-accent"
                          : "text-text-secondary hover:bg-bg-hover hover:text-text-primary"
                      }`}
                    >
                      <span className="min-w-0 flex-1 truncate" title={branch}>
                        {branch}
                      </span>
                      {current && <Icon name="check" size={13} className="shrink-0" />}
                    </button>
                  );
                })
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function readableGitError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
}
