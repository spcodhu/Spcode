import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import afterAllArtifactBuild, { excludeFromSpotlight } from "../build/artifact-cleanup.mjs";

const directories: string[] = [];

function fixture() {
  const outDir = mkdtempSync(join(tmpdir(), "spcode-package-artifacts-"));
  directories.push(outDir);
  return outDir;
}

function fakeApp(outDir: string, platformDir: string, productName = "Spcode") {
  const appPath = join(outDir, platformDir, `${productName}.app`);
  mkdirSync(join(appPath, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(appPath, "Contents", "MacOS", productName), "binary");
  return appPath;
}

function platformToTargets(name: string) {
  return new Map([[{ name }, new Map()]]);
}

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("桌面构建产物清理", () => {
  it("在输出根目录写入 Spotlight 排除标记", () => {
    const outDir = fixture();

    excludeFromSpotlight(outDir);

    expect(existsSync(join(outDir, ".metadata_never_index"))).toBe(true);
  });

  it("安装包生成后删除 mac unpacked 应用，保留发布产物和其他平台目录", async () => {
    const outDir = fixture();
    const x64App = fakeApp(outDir, "mac");
    const arm64App = fakeApp(outDir, "mac-arm64");
    const windowsBinary = join(outDir, "win-unpacked", "Spcod.exe");
    mkdirSync(join(outDir, "win-unpacked"), { recursive: true });
    writeFileSync(windowsBinary, "binary");
    const dmg = join(outDir, "Spcode.dmg");
    const zip = join(outDir, "Spcode.zip");
    writeFileSync(dmg, "dmg");
    writeFileSync(zip, "zip");

    await afterAllArtifactBuild({ outDir, artifactPaths: [dmg, zip], platformToTargets: platformToTargets("mac") });

    expect(existsSync(x64App)).toBe(false);
    expect(existsSync(arm64App)).toBe(false);
    expect(existsSync(dmg)).toBe(true);
    expect(existsSync(zip)).toBe(true);
    expect(existsSync(windowsBinary)).toBe(true);
    expect(existsSync(join(outDir, ".metadata_never_index"))).toBe(true);
  });

  it("--dir 没有安装产物时保留调试应用，仅排除 Spotlight 索引", async () => {
    const outDir = fixture();
    const appPath = fakeApp(outDir, "mac-arm64");

    await afterAllArtifactBuild({ outDir, artifactPaths: [], platformToTargets: platformToTargets("mac") });

    expect(existsSync(appPath)).toBe(true);
    expect(existsSync(join(outDir, ".metadata_never_index"))).toBe(true);
  });

  it("非 mac 构建保留输出目录中已有的 mac 调试应用", async () => {
    const outDir = fixture();
    const appPath = fakeApp(outDir, "mac-arm64");
    const windowsInstaller = join(outDir, "Spcode-Setup.exe");
    writeFileSync(windowsInstaller, "exe");

    await afterAllArtifactBuild({
      outDir,
      artifactPaths: [windowsInstaller],
      platformToTargets: platformToTargets("windows"),
    });

    expect(existsSync(appPath)).toBe(true);
    expect(existsSync(windowsInstaller)).toBe(true);
  });

  it("electron-builder 同时接入索引排除与打包后清理钩子", () => {
    const config = readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8");

    expect(config).toMatch(/^afterPack: "\.\/build\/afterPack\.mjs"$/m);
    expect(config).toMatch(/^afterAllArtifactBuild: "\.\/build\/artifact-cleanup\.mjs"$/m);
  });
});
