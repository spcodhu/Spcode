import { defaultProviders, type ExecutorProviderRuntimeConfig, HttpEffectExecutor } from "./remote.js";

const controlUrl = process.env.SPCODE_CONTROL_PLANE_URL ?? "http://127.0.0.1:47831";
const token = process.env.SPCODE_EXECUTOR_TOKEN;
if (!token) throw new Error("SPCODE_EXECUTOR_TOKEN 未配置");
const executorId = process.env.SPCODE_EXECUTOR_ID ?? `executor-${process.pid}`;
const runtimeConfig: ExecutorProviderRuntimeConfig = {};

async function refreshConfiguration(): Promise<void> {
  try {
    const headers = {
      Authorization: `Bearer ${token}`,
      "X-Spcode-Control-Client": "1",
      "X-Spcode-Executor-Id": executorId,
      "Content-Type": "application/json",
    };
    const response = await fetch(new URL("/api/v1/executor/config", controlUrl), { headers });
    if (!response.ok) throw new Error(`配置拉取失败：${response.status}`);
    const config = (await response.json()) as ExecutorProviderRuntimeConfig & { version: number };
    Object.assign(runtimeConfig, {
      nginxRoot: config.nginxRoot,
      deploymentRoot: config.deploymentRoot,
      cloudflareApiToken: config.cloudflareApiToken,
    });
    const ack = await fetch(new URL("/api/v1/executor/config/ack", controlUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ version: config.version }),
    });
    if (!ack.ok) throw new Error(`配置确认失败：${ack.status}`);
  } catch (error) {
    console.error("[executor] 配置同步失败，继续使用上一有效版本", error);
  }
}

const executor = new HttpEffectExecutor(
  controlUrl,
  token,
  executorId,
  defaultProviders(controlUrl, token, runtimeConfig),
  refreshConfiguration,
);
executor.start(Number(process.env.SPCODE_EXECUTOR_POLL_MS ?? 250));
process.on("SIGTERM", () => {
  executor.stop();
  process.exit(0);
});
process.on("SIGINT", () => {
  executor.stop();
  process.exit(0);
});
