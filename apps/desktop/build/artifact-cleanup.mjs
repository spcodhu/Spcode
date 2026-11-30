/**
 * mac 构建副本不应成为 Launch Services / Spotlight 的应用入口。
 *
 * afterPack 会先写入 .metadata_never_index；DMG/ZIP 全部生成后，本钩子再删除
 * release/mac* 下的 unpacked .app。不能在 afterPack 删除，因为后续目标仍需读取它。
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MAC_OUTPUT_DIR = /^mac(?:-|$)/;

export function excludeFromSpotlight(outDir) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, ".metadata_never_index"), "", { flag: "a" });
}

export default function afterAllArtifactBuild(buildResult) {
  const { outDir, artifactPaths, platformToTargets } = buildResult;
  // BuildResult 的平台 Map 是权威来源；Windows 也会生成 ZIP，不能按扩展名猜测。
  const isMacBuild = [...(platformToTargets?.keys() ?? [])].some((platform) => platform.name === "mac");
  const macOutDirs = readdirSync(outDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && MAC_OUTPUT_DIR.test(entry.name))
    .map((entry) => join(outDir, entry.name));

  if (isMacBuild && macOutDirs.length > 0) excludeFromSpotlight(outDir);

  // electron-builder --dir 有意只生成可直接运行的 unpacked 应用，不能清理；其他平台构建也不动历史 mac 目录。
  if (isMacBuild && artifactPaths.length > 0) {
    for (const macOutDir of macOutDirs) {
      for (const entry of readdirSync(macOutDir, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.endsWith(".app")) {
          rmSync(join(macOutDir, entry.name), { recursive: true, force: true });
        }
      }
    }
  }

  return [];
}
