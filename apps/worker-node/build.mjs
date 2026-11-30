import { build } from "esbuild";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = dirname(fileURLToPath(import.meta.url));
await build({
  entryPoints: [resolve(root, "src/main.ts")],
  outfile: resolve(root, "dist/index.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: true,
  packages: "bundle",
  banner: { js: "import { createRequire as __spcodeCreateRequire } from 'node:module'; const require = __spcodeCreateRequire(import.meta.url);" },
});

// createDefaultWorkerRunner 的 here 解析到本包 dist：fork 入口 agent-runtime.mjs / fake-worker.mjs
// 必须随本包一起产出，否则独立 Worker 子进程启动即 MODULE_NOT_FOUND（code=1）。
for (const [entry, output] of [
  ["../../packages/agent-runtime/src/index.ts", "dist/agent-runtime.mjs"],
  ["../control-plane/src/fake-worker.ts", "dist/fake-worker.mjs"],
]) {
  await build({
    entryPoints: [resolve(root, entry)],
    outfile: resolve(root, output),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: true,
    packages: "bundle",
    banner: { js: "import { createRequire as __spcodeCreateRequire } from 'node:module'; const require = __spcodeCreateRequire(import.meta.url);" },
  });
}
