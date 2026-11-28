/** @vitest-environment jsdom */
import type { ProjectGitInfo } from "@spcode/shared";
import { i18n, setLocale } from "@spcode/shared/i18n";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectGitBar } from "../src/renderer/src/components/ProjectGitBar.js";
import { useStore } from "../src/renderer/src/store.js";

const CWD = "/tmp/spcode-project";
const MAIN: ProjectGitInfo = {
  currentBranch: "main",
  branches: ["feature/project-bar", "main"],
  detached: false,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

let root: Root;
let container: HTMLDivElement;
let projectGitInfo: ReturnType<typeof vi.fn>;
let projectGitSwitch: ReturnType<typeof vi.fn>;
let onSwitchingChange: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("zh-CN");
  useStore.setState({ lastError: null, notice: null });
  projectGitInfo = vi.fn(async () => MAIN);
  projectGitSwitch = vi.fn(async (_cwd: string, branch: string) => ({ ...MAIN, currentBranch: branch }));
  onSwitchingChange = vi.fn();
  Object.defineProperty(window, "spcode", {
    configurable: true,
    value: { projectGitInfo, projectGitSwitch },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(window, "spcode");
  vi.unstubAllGlobals();
  setLocale("zh-CN");
});

async function render(running = false) {
  await act(async () =>
    root.render(
      createElement(I18nextProvider, { i18n }, createElement(ProjectGitBar, { cwd: CWD, running, onSwitchingChange })),
    ),
  );
}

function element<T extends HTMLElement = HTMLButtonElement>(testId: string): T {
  const found = container.querySelector<T>(`[data-testid="${testId}"]`);
  expect(found).not.toBeNull();
  return found!;
}

async function click(target: HTMLElement) {
  await act(async () => target.click());
}

async function openBranches() {
  await click(element("composer-branch-trigger"));
}

describe("输入框项目与 Git 分支栏", () => {
  it("非 Git 项目保留项目名但不渲染分支入口", async () => {
    projectGitInfo.mockResolvedValueOnce(null);
    await render();
    expect(element("composer-project-name").textContent).toBe("spcode-project");
    expect(container.querySelector('[data-testid="composer-branch-trigger"]')).toBeNull();
    expect(projectGitInfo).toHaveBeenCalledWith(CWD);
  });

  it("展开时刷新本地分支，点击后真实调用切换并更新当前分支", async () => {
    await render();
    expect(projectGitInfo).toHaveBeenCalledTimes(1);
    await openBranches();
    expect(projectGitInfo).toHaveBeenCalledTimes(2);
    const options = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="composer-branch-option"]')];
    expect(options.map((option) => option.dataset.branch)).toEqual(["feature/project-bar", "main"]);
    expect(options.find((option) => option.dataset.branch === "main")?.getAttribute("aria-checked")).toBe("true");

    const target = options.find((option) => option.dataset.branch === "feature/project-bar")!;
    await click(target);
    expect(projectGitSwitch).toHaveBeenCalledWith(CWD, "feature/project-bar");
    expect(element("composer-branch-trigger").textContent).toContain("feature/project-bar");
    expect(container.querySelector('[data-testid="composer-branch-menu"]')).toBeNull();
  });

  it("切换失败保留原分支，并显示 Git 返回的真实原因", async () => {
    projectGitSwitch.mockRejectedValueOnce(new Error("Your local changes would be overwritten"));
    await render();
    await openBranches();
    await click(container.querySelector<HTMLElement>('[data-branch="feature/project-bar"]')!);
    expect(element("composer-branch-trigger").textContent).toContain("main");
    expect(useStore.getState().lastError).toContain("分支切换失败");
    expect(useStore.getState().lastError).toContain("Your local changes would be overwritten");
  });

  it("切换完成后忽略较早发起、较晚返回的刷新", async () => {
    const staleRefresh = deferred<ProjectGitInfo>();
    const switchRequest = deferred<ProjectGitInfo>();
    await render();
    projectGitInfo.mockImplementationOnce(() => staleRefresh.promise);
    await openBranches();
    projectGitSwitch.mockReturnValueOnce(switchRequest.promise);
    await click(container.querySelector<HTMLElement>('[data-branch="feature/project-bar"]')!);

    await act(async () => {
      switchRequest.resolve({ ...MAIN, currentBranch: "feature/project-bar" });
      await switchRequest.promise;
    });
    expect(element("composer-branch-trigger").textContent).toContain("feature/project-bar");

    await act(async () => {
      staleRefresh.resolve(MAIN);
      await staleRefresh.promise;
    });
    expect(element("composer-branch-trigger").textContent).toContain("feature/project-bar");
    expect(onSwitchingChange).toHaveBeenCalledWith(true);
    expect(onSwitchingChange).toHaveBeenLastCalledWith(false);
  });

  it("会话运行中禁用入口，结束后自动刷新分支状态", async () => {
    await render(true);
    expect(element("composer-branch-trigger").disabled).toBe(true);
    expect(element("composer-branch-trigger").title).toContain("运行结束");
    expect(container.querySelector('[data-testid="composer-branch-menu"]')).toBeNull();

    await render(false);
    expect(element("composer-branch-trigger").disabled).toBe(false);
    expect(projectGitInfo).toHaveBeenCalledTimes(2);
  });
});
