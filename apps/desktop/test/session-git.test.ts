/**
 * session-git 单测（评审 R3-F2）：真实 git 仓库（临时目录）验证基线/改动判定/还原链路。
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  gitBaseline,
  gitDiff,
  gitProjectInfo,
  gitProjectSwitch,
  gitStashPush,
  gitStatusPorcelain,
  hasChanges,
  ProjectGitGuard,
} from "../src/main/session-git.js";

let dir = "";
let repo = "";
let repoReady = false;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "spcode-git-"));
  repo = join(dir, "repo");
  try {
    execFileSync("git", ["init", "--template=/dev/null", repo], { stdio: "pipe" });
    execFileSync("git", ["-C", repo, "config", "user.email", "t@t.t"], { stdio: "pipe" });
    execFileSync("git", ["-C", repo, "config", "user.name", "t"], { stdio: "pipe" });
    writeFileSync(join(repo, "a.txt"), "hello\n");
    execFileSync("git", ["-C", repo, "add", "."], { stdio: "pipe" });
    execFileSync("git", ["-C", repo, "commit", "-m", "init"], { stdio: "pipe" });
    repoReady = true;
  } catch (error) {
    // 嵌套沙盒环境会拒绝 git 写 .git/config；此时整套 git 集成测试不可能成立。
    if (!(error instanceof Error) || !/EPERM|operation not permitted/i.test(String(error))) throw error;
  }
});

beforeEach((context) => {
  if (!repoReady) context.skip();
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("session-git", () => {
  it("非 git 目录：baseline 与项目分支信息均返回 null", async () => {
    expect(await gitBaseline(join(dir, "not-a-repo"))).toBeNull();
    expect(await gitProjectInfo(join(dir, "not-a-repo"))).toBeNull();
  });

  it("基线 → 改动判定 → diff 内容 → stash 还原后工作区干净", async () => {
    const base = await gitBaseline(repo);
    expect(base).not.toBeNull();
    expect(base!.head).toMatch(/^[0-9a-f]{40}$/);

    // 干净时无变化
    const clean = await gitStatusPorcelain(repo);
    expect(hasChanges(base!, clean!)).toBe(false);

    // 制造改动：改已跟踪文件 + 新增未跟踪文件
    writeFileSync(join(repo, "a.txt"), "hello\nworld\n");
    writeFileSync(join(repo, "new.ts"), "export {};\n");
    const dirty = await gitStatusPorcelain(repo);
    expect(hasChanges(base!, dirty!)).toBe(true);

    const diff = await gitDiff(repo);
    expect(diff).not.toBeNull();
    expect(diff!.stat).toContain("a.txt");
    expect(diff!.patch).toContain("+world");
    expect(diff!.untracked).toContain("new.ts");

    // 还原 = stash push（含未跟踪）；还原后工作区与基线一致
    const out = await gitStashPush(repo, "spcode rewind: test");
    expect(out).toBeTruthy();
    const after = await gitStatusPorcelain(repo);
    expect(hasChanges(base!, after!)).toBe(false);

    // stash 可找回（可恢复性验证）
    const stashList = execFileSync("git", ["-C", repo, "stash", "list"], { encoding: "utf-8" });
    expect(stashList).toContain("spcode rewind");
  });

  it("枚举本地分支并真实切换，拒绝不在本地列表中的目标", async () => {
    const initial = await gitProjectInfo(repo);
    expect(initial).not.toBeNull();
    expect(initial!.currentBranch).toBeTruthy();
    expect(initial!.detached).toBe(false);

    execFileSync("git", ["-C", repo, "branch", "feature/project-bar"], { stdio: "pipe" });
    execFileSync("git", ["-C", repo, "branch", "release/project-bar"], { stdio: "pipe" });
    const listed = await gitProjectInfo(repo);
    expect(listed!.branches).toEqual(
      expect.arrayContaining([initial!.currentBranch, "feature/project-bar", "release/project-bar"]),
    );

    const switched = await gitProjectSwitch(repo, "feature/project-bar");
    expect(switched.currentBranch).toBe("feature/project-bar");
    expect(execFileSync("git", ["-C", repo, "branch", "--show-current"], { encoding: "utf-8" }).trim()).toBe(
      "feature/project-bar",
    );

    await expect(gitProjectSwitch(repo, "origin/not-local")).rejects.toThrow("Unknown local Git branch");
    expect((await gitProjectInfo(repo))!.currentBranch).toBe("feature/project-bar");
    await gitProjectSwitch(repo, initial!.currentBranch);
  });

  it("prompt 启动与项目分支切换在主进程门禁内互斥", async () => {
    const guard = new ProjectGitGuard();
    let finishSwitch!: (value: string) => void;
    const pendingSwitch = new Promise<string>((resolve) => {
      finishSwitch = resolve;
    });
    const switching = guard.switchProject(repo, [], () => pendingSwitch);
    expect(() => guard.beginPrompt("s1", repo)).toThrow(/切换/);
    finishSwitch("switched");
    await expect(switching).resolves.toBe("switched");

    guard.beginPrompt("s1", repo);
    let switchCalls = 0;
    const action = async () => {
      switchCalls++;
      return "switched";
    };
    await expect(guard.switchProject(repo, [{ id: "s1", cwd: repo }], action)).rejects.toThrow(/运行/);
    expect(switchCalls).toBe(0);

    guard.noteAgentStart("s1");
    guard.endPrompt("s1");
    await expect(guard.switchProject(repo, [{ id: "s1", cwd: repo }], action)).rejects.toThrow(/运行/);
    guard.noteAgentSettled("s1");
    await expect(guard.switchProject(repo, [{ id: "s1", cwd: repo }], action)).resolves.toBe("switched");
  });
});
