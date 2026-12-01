import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * 从计划 Markdown 中提取某个章节的内容行（列表项/命令）。
 * 模型不会严格按模板写标题，这里从宽匹配：
 * - 标题层级 ## ~ ###### 均可；
 * - 标题文本命中任一关键词即可（中文子串匹配，英文按词边界，避免 latest 误中 test）；
 * - 标题尾部的冒号/括号注释不影响匹配；
 * - 多个关键词按顺序优先，先命中且非空的章节胜出。
 */
export function parsePlanSection(content: string, keywords: string[]): string[] {
  const lines = content.split(/\r?\n/);
  for (const keyword of keywords) {
    const matcher = headingMatcher(keyword);
    for (let start = 0; start < lines.length; start++) {
      const heading = /^#{2,6}\s+(.+?)\s*$/.exec(lines[start]!.trim())?.[1];
      if (!heading || !matcher(heading)) continue;
      const items: string[] = [];
      for (const line of lines.slice(start + 1)) {
        if (/^#{1,6}\s+/.test(line)) break;
        const raw = line.trim();
        if (!raw || raw.startsWith("```")) continue;
        const value = raw
          .replace(/^(?:[-*+] |\d+[.、)]\s*)/, "")
          .replace(/^`|`$/g, "")
          .trim();
        if (value) items.push(value);
      }
      if (items.length > 0) return items;
    }
  }
  return [];
}

function headingMatcher(keyword: string): (heading: string) => boolean {
  const normalized = keyword.toLowerCase();
  if (/^[a-z]/.test(normalized)) {
    const pattern = new RegExp(`(^|[^a-z])${normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z]|$)`);
    return (heading) =>
      pattern.test(
        heading
          .replace(/[:：].*$/, "")
          .trim()
          .toLowerCase(),
      );
  }
  return (heading) =>
    heading
      .replace(/[:：].*$/, "")
      .trim()
      .toLowerCase()
      .includes(normalized);
}

/** 计划里验证命令章节的关键词，按精确到宽泛排序。 */
export const PLAN_VERIFICATION_HEADINGS = [
  "验证命令",
  "Verification Commands",
  "Verification",
  "验证",
  "测试命令",
  "测试",
  "Test",
];

/** 计划里拟改范围章节的关键词。 */
export const PLAN_SCOPE_HEADINGS = ["拟改范围", "Change Scope", "Scope", "变更范围"];

/**
 * 计划未声明验证命令时的兜底（前期权限从宽，不因模板问题卡死任务）：
 * - 工作区是 Node 项目：跑 pnpm 三件套，脚本不存在自动跳过；
 * - 其他仓库：git diff --check 校验补丁本身（空白错误/冲突标记），任何仓库可跑。
 */
export function defaultVerificationCommands(worktreePath?: string): string[] {
  if (worktreePath && existsSync(join(worktreePath, "package.json"))) {
    return ["pnpm run --if-present lint", "pnpm run --if-present typecheck", "pnpm run --if-present test"];
  }
  return ["git diff --check"];
}
