/**
 * 会话子进程环境白名单（参考 phase-2 workerEnvironment 的全部已修坑）。
 *
 * - 飞书/GitHub 密钥与任意应用密钥明确不下发子进程；模型凭据经 SPCODE_HOME/agent/auth.json 共享。
 * - 代理变量透传（沙盒上游代理与模型请求都依赖）。
 * - Kimi 宿主 node shim：透传运行时变量并把真实 node 目录前置 PATH（否则验证命令 exit 127）。
 * - Electron 宿主拉起的子进程补回 ELECTRON_RUN_AS_NODE（纯 Node 服务下无副作用）。
 */

import { dirname } from "node:path";

const ALLOWED_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SYSTEMROOT",
  "COMSPEC",
  "LANG",
  "LC_ALL",
  "TERM",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  "KIMI_DESKTOP_RUNTIME_NODE",
  "KIMI_DESKTOP_PROCESS_RUNNER",
]);

export function sessionEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { CI: "1", GIT_TERMINAL_PROMPT: "0" };
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      ALLOWED_KEYS.has(key) ||
      /^(?:npm_config_cache|XDG_CACHE_HOME)$/.test(key) ||
      key === "SPCODE_HOME" ||
      key === "SPCODE_I18N_PROFILE" ||
      /^(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE|DEEPSEEK|MOONSHOT|QWEN|DASHSCOPE|ZAI|AWS|AZURE)_/.test(key)
    ) {
      env[key] = value;
    }
  }
  const runtimeNode = process.env.KIMI_DESKTOP_RUNTIME_NODE;
  if (runtimeNode) {
    const separator = process.platform === "win32" ? ";" : ":";
    env.PATH = `${dirname(runtimeNode)}${separator}${env.PATH ?? ""}`;
  }
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  return { ...env, ...extra };
}
