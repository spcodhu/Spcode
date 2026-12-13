import { copyFileSync, realpathSync } from "node:fs";
import { build } from "esbuild";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));

// 飞书 SDK 单独打包为 CJS：生产包懒加载，避免 ESM 互操作问题（phase-2 已修坑）
await build({
  entryPoints: [resolve(root, "src/integrations/feishu/sdk-entry.ts")],
  outfile: resolve(root, "dist/lark-sdk/index.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  sourcemap: true,
  packages: "bundle",
});
copyFileSync(
  resolve(root, "node_modules/@larksuiteoapi/node-sdk/package.json"),
  resolve(root, "dist/lark-sdk/package.json"),
);

// pi 内 bundled jiti 运行时按 bundle 位置加载 ../dist/babel.cjs（esbuild 不打包该资产），
// 不补齐则 TS 插件加载必失败（plugin-runtime 单测依赖）。jiti 是 pi 的直接依赖，位于其 .pnpm 同级 node_modules。
const piDir = realpathSync(resolve(root, "node_modules/@earendil-works/pi-coding-agent"));
copyFileSync(join(dirname(dirname(piDir)), "jiti/dist/babel.cjs"), resolve(root, "dist/babel.cjs"));

const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: true,
  packages: "bundle",
  banner: {
    js: "import { createRequire as __spcodeCreateRequire } from 'node:module'; const require = __spcodeCreateRequire(import.meta.url);",
  },
};

for (const [entry, output] of [
  ["src/index.ts", "dist/index.mjs"],
  ["src/account-admin.ts", "dist/account-admin.mjs"],
  ["../../packages/agent-runtime/src/index.ts", "dist/agent-runtime.mjs"],
]) {
  await build({
    ...common,
    entryPoints: [resolve(root, entry)],
    outfile: resolve(root, output),
  });
}