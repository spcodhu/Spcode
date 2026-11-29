import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, statfsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SuperAgentConfig } from "@spcode/shared/superagent";

export interface WorkerPreflightCheck {
  key: string;
  ok: boolean;
  message: string;
}

export interface WorkerPreflightResult {
  ok: boolean;
  checks: WorkerPreflightCheck[];
}

export function checkBuiltInWorker(
  baseDir: string,
  spcodeHome: string,
  config: SuperAgentConfig,
): WorkerPreflightResult {
  const checks: WorkerPreflightCheck[] = [];
  const add = (key: string, ok: boolean, message: string) => checks.push({ key, ok, message });
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  add("node", major > 22 || (major === 22 && minor >= 19), `需要 Node.js >=22.19，当前 ${process.versions.node}`);
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    add("git", true, "Git 可用");
  } catch {
    add("git", false, "未找到可用的 Git");
  }
  try {
    accessSync(baseDir, constants.W_OK);
    add("dataDir", true, `数据目录可写：${baseDir}`);
  } catch {
    add("dataDir", false, `数据目录不可写：${baseDir}`);
  }
  try {
    const stats = statfsSync(baseDir);
    const free = Number(stats.bavail) * Number(stats.bsize);
    add("disk", free >= 512 * 1024 * 1024, `可用磁盘 ${Math.floor(free / 1024 / 1024)} MiB，建议至少 512 MiB`);
  } catch {
    add("disk", false, "无法读取数据目录磁盘空间");
  }
  const dist = resolve(dirname(fileURLToPath(import.meta.url)), "../dist");
  const runtimeReady = ["agent-runtime.mjs", "fake-worker.mjs"].some((file) => existsSync(join(dist, file)));
  add("runtime", runtimeReady, "缺少 agent-runtime.mjs；请先构建控制面与 Worker Runtime");
  const repoPaths = [
    ...config.repositories.map((repo) => repo.localPath).filter(Boolean),
    process.env.SPCODE_SUPERAGENT_REPO_PATH?.trim() ?? "",
  ].filter(Boolean);
  add("repository", repoPaths.length > 0, "至少配置一个本地只读仓库来源，Worker 不应意外从公网克隆");
  for (const path of repoPaths)
    add(`repository:${path}`, existsSync(path), `仓库来源${existsSync(path) ? "可用" : "不存在"}：${path}`);
  const modelReady = process.env.SPCODE_SUPERAGENT_FAKE_WORKER === "1" || existsSync(join(spcodeHome, "auth.json"));
  add("model", modelReady, "未找到本机模型 Profile（auth.json）；模型认证只保留在 Worker 所在机器");
  return { ok: checks.every((check) => check.ok), checks };
}
