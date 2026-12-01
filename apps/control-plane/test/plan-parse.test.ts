import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultVerificationCommands,
  PLAN_SCOPE_HEADINGS,
  PLAN_VERIFICATION_HEADINGS,
  parsePlanSection,
} from "../src/plan-parse.js";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("parsePlanSection", () => {
  it("提取标准二级标题下的列表项", () => {
    const plan = [
      "# 计划",
      "",
      "## 验证命令",
      "",
      "- pnpm lint",
      "- `pnpm test`",
      "",
      "## 拟改范围",
      "",
      "- src/",
    ].join("\n");
    expect(parsePlanSection(plan, PLAN_VERIFICATION_HEADINGS)).toEqual(["pnpm lint", "pnpm test"]);
    expect(parsePlanSection(plan, PLAN_SCOPE_HEADINGS)).toEqual(["src/"]);
  });

  it("从宽匹配：三级标题、尾部冒号、宽泛关键词都能命中", () => {
    const plan = ["### 验证命令：", "", "1. pnpm build", "2、pnpm test"].join("\n");
    expect(parsePlanSection(plan, PLAN_VERIFICATION_HEADINGS)).toEqual(["pnpm build", "pnpm test"]);
    const loose = ["## 验证", "", "make test"].join("\n");
    expect(parsePlanSection(loose, PLAN_VERIFICATION_HEADINGS)).toEqual(["make test"]);
  });

  it("英文标题按词边界匹配，latest 不会误中 test", () => {
    const plan = ["## Latest changes", "", "- something", "", "## Verification", "", "- pnpm test"].join("\n");
    expect(parsePlanSection(plan, PLAN_VERIFICATION_HEADINGS)).toEqual(["pnpm test"]);
  });

  it("代码块内的命令行正常提取，围栏行本身被剔除", () => {
    const plan = ["## 验证命令", "", "```bash", "pnpm lint", "pnpm test", "```", "", "## 其他", ""].join("\n");
    expect(parsePlanSection(plan, PLAN_VERIFICATION_HEADINGS)).toEqual(["pnpm lint", "pnpm test"]);
  });

  it("精确关键词的章节为空时继续尝试宽泛关键词", () => {
    const plan = ["## 验证命令", "", "## 验证", "", "- pnpm test"].join("\n");
    expect(parsePlanSection(plan, PLAN_VERIFICATION_HEADINGS)).toEqual(["pnpm test"]);
  });

  it("完全没有匹配章节时返回空数组", () => {
    expect(parsePlanSection("# 只有标题\n\n一些正文", PLAN_VERIFICATION_HEADINGS)).toEqual([]);
  });
});

describe("defaultVerificationCommands", () => {
  it("Node 项目默认跑 pnpm 三件套（脚本缺失自动跳过）", () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-parse-"));
    tmpDirs.push(dir);
    writeFileSync(join(dir, "package.json"), "{}");
    expect(defaultVerificationCommands(dir)).toEqual([
      "pnpm run --if-present lint",
      "pnpm run --if-present typecheck",
      "pnpm run --if-present test",
    ]);
  });

  it("非 Node 项目或路径未知时退回 git diff --check", () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-parse-"));
    tmpDirs.push(dir);
    expect(defaultVerificationCommands(dir)).toEqual(["git diff --check"]);
    expect(defaultVerificationCommands()).toEqual(["git diff --check"]);
  });
});
