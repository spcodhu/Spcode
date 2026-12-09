import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { SuperAgentPluginManifest } from "@spcode/shared/superagent-plugin";

const execFileAsync = promisify(execFile);
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export interface InstalledPluginPackage {
  path: string;
  digest: string;
  manifest: SuperAgentPluginManifest;
}

interface PreparedPackage {
  sourceDir: string;
  cleanup: () => void;
}

function run(command: string, args: string[], cwd: string): Promise<unknown> {
  return execFileAsync(command, args, {
    cwd,
    timeout: 120_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, npm_config_audit: "false", npm_config_fund: "false" },
  });
}

function readManifest(sourceDir: string): SuperAgentPluginManifest {
  const file = join(sourceDir, "package.json");
  if (!existsSync(file)) throw new Error("插件包缺少 package.json");
  const manifest = JSON.parse(readFileSync(file, "utf8")) as SuperAgentPluginManifest;
  if (!manifest.name?.trim() || !SEMVER.test(manifest.version ?? "")) {
    throw new Error("插件 package.json 必须包含有效 name 和精确 SemVer version");
  }
  return manifest;
}

function digestPackage(sourceDir: string): string {
  const hash = createHash("sha256");
  const visit = (relative: string) => {
    const absolute = join(sourceDir, relative);
    for (const entry of readdirSync(absolute, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const child = relative ? join(relative, entry.name) : entry.name;
      if (entry.isDirectory()) visit(child);
      else if (entry.isFile()) {
        hash.update(child.replaceAll("\\", "/"));
        hash.update(readFileSync(join(sourceDir, child)));
      }
    }
  };
  visit("");
  return hash.digest("hex");
}

function safeSegment(value: string): string {
  const normalized = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return normalized || "plugin";
}

async function prepare(source: string, stagingRoot: string): Promise<PreparedPackage> {
  const work = join(stagingRoot, "work");
  mkdirSync(work, { recursive: true });
  const cleanup = () => rmSync(stagingRoot, { recursive: true, force: true });
  if (source.startsWith("npm:")) {
    const spec = source.slice(4).trim();
    const match = /^(?:@[^/]+\/[^@/]+|[^@/]+)@([^@/]+)$/.exec(spec);
    if (!match || !SEMVER.test(match[1] ?? "")) {
      throw new Error("npm 插件必须使用 npm:<name>@<精确SemVer>，禁止 latest、范围和浮动标签");
    }
    await run(
      "npm",
      ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--legacy-peer-deps", "--prefix", work, spec],
      work,
    );
    const packageName = spec.slice(0, spec.lastIndexOf("@"));
    return { sourceDir: join(work, "node_modules", ...packageName.split("/")), cleanup };
  }
  if (source.startsWith("git:")) {
    const match = /^git:(https:\/\/[^\s#]+)#([0-9a-fA-F]{40})$/.exec(source);
    if (!match) throw new Error("Git 插件必须使用 git:https://...#<40位完整commit>");
    const [, repository, commit] = match;
    const repositoryUrl = new URL(repository!);
    if (repositoryUrl.username || repositoryUrl.password) throw new Error("Git URL 不得包含用户名或密码");
    await run("git", ["clone", "--no-checkout", repository!, work], stagingRoot);
    await run("git", ["-C", work, "checkout", "--detach", commit!], stagingRoot);
    if (Object.keys(readManifest(work).dependencies ?? {}).length) {
      await run(
        "npm",
        ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--legacy-peer-deps"],
        work,
      );
    }
    return { sourceDir: work, cleanup };
  }

  const sourcePath = resolve(source.startsWith("file:") ? source.slice(5) : source);
  if (!existsSync(sourcePath) || !statSync(sourcePath).isDirectory()) {
    throw new Error(`本地插件目录不存在：${sourcePath}`);
  }
  if (sourcePath === resolve(stagingRoot) || stagingRoot.startsWith(`${sourcePath}/`)) {
    throw new Error("插件安装目录不能位于源插件目录内部");
  }
  cpSync(sourcePath, work, {
    recursive: true,
    filter: (path) => ![".git", "node_modules"].includes(basename(path)),
  });
  const manifest = readManifest(work);
  if (Object.keys(manifest.dependencies ?? {}).length) {
    await run(
      "npm",
      ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--legacy-peer-deps"],
      work,
    );
  }
  return { sourceDir: work, cleanup };
}

/** 安装到不可变版本目录；任何网络/校验失败都清理 staging，不影响当前启用版本。 */
export async function installPluginPackage(source: string, pluginsDir: string): Promise<InstalledPluginPackage> {
  const normalized = source.trim();
  if (!normalized) throw new Error("插件来源不能为空");
  const stagingRoot = join(pluginsDir, ".staging", randomUUID());
  mkdirSync(stagingRoot, { recursive: true });
  let prepared: PreparedPackage | null = null;
  try {
    prepared = await prepare(normalized, stagingRoot);
    if (!existsSync(prepared.sourceDir) || !statSync(prepared.sourceDir).isDirectory()) {
      throw new Error("插件包入口目录不存在");
    }
    const manifest = readManifest(prepared.sourceDir);
    const digest = digestPackage(prepared.sourceDir);
    const finalDir = join(
      pluginsDir,
      "packages",
      `${safeSegment(manifest.name)}-${safeSegment(manifest.version)}-${digest.slice(0, 16)}`,
    );
    if (!existsSync(finalDir)) {
      mkdirSync(join(pluginsDir, "packages"), { recursive: true });
      renameSync(prepared.sourceDir, finalDir);
    }
    prepared.cleanup();
    return { path: finalDir, digest, manifest };
  } catch (error) {
    prepared?.cleanup();
    rmSync(stagingRoot, { recursive: true, force: true });
    throw error;
  }
}

/** 测试与诊断用：不执行安装，只读取并计算本地包身份。 */
export function inspectLocalPlugin(sourceDir: string): InstalledPluginPackage {
  return { path: resolve(sourceDir), digest: digestPackage(sourceDir), manifest: readManifest(sourceDir) };
}

export function defaultPluginsDir(baseDir: string): string {
  return join(baseDir, "plugins");
}
