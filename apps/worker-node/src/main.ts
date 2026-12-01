import { join } from "node:path";
import { getLogger, installConsoleBridge, type LogEntry, LogSink, setDefaultLogSink } from "@spcode/shared/logger";
import { resolveSpcodeHome } from "@spcode/shared/node";
import { WorkerNodeApp } from "./node.js";

const controlUrl = process.env.SPCODE_CONTROL_PLANE_URL ?? "http://127.0.0.1:47831";
const dataDir = process.env.SPCODE_WORKER_NODE_DATA_DIR ?? `${process.env.HOME}/.spcode/worker-node`;
const nodeName = process.env.SPCODE_WORKER_NODE_NAME ?? `worker-${process.pid}`;

/**
 * 日志输出：terminal（默认，直接在终端看）/ file / both。
 * 文件缺省 <dataDir>/logs/worker-node.log，可用 SPCODE_WORKER_LOG_FILE 覆盖。
 */
const logOutput = (process.env.SPCODE_WORKER_LOG_OUTPUT ?? "terminal").trim().toLowerCase();
if (!["terminal", "file", "both"].includes(logOutput)) {
  throw new Error(`SPCODE_WORKER_LOG_OUTPUT 无效：${logOutput}（可选 terminal/file/both）`);
}
const logLevel = (process.env.SPCODE_WORKER_LOG_LEVEL ?? "info").trim().toLowerCase();
if (!["debug", "info", "warn", "error"].includes(logLevel)) {
  throw new Error(`SPCODE_WORKER_LOG_LEVEL 无效：${logLevel}（可选 debug/info/warn/error）`);
}
const logFile =
  logOutput === "terminal"
    ? undefined
    : (process.env.SPCODE_WORKER_LOG_FILE ?? join(dataDir, "logs", "worker-node.log"));

// 本机全部日志（含执行子进程逐行输出）批量回传控制面，管理端可实时查看；
// forwarder 在 WorkerNodeApp 创建后绑定，启动前的几行只在本地输出，可接受。
let pushLog: ((entry: LogEntry) => void) | null = null;
const sink = new LogSink({
  terminal: logOutput !== "file",
  ...(logFile ? { file: logFile } : {}),
  minLevel: logLevel as "debug" | "info" | "warn" | "error",
  ringSize: 1000,
  onEntry: (entry) => pushLog?.(entry),
});
setDefaultLogSink(sink);
installConsoleBridge("worker-node");

const logger = getLogger("worker-node");
logger.info(
  `启动 name=${nodeName} control=${controlUrl} dataDir=${dataDir} log=${logOutput}${logFile ? ` file=${logFile}` : ""} level=${logLevel}`,
);

const app = new WorkerNodeApp({
  controlUrl,
  name: nodeName,
  dataDir,
  pairToken: process.env.SPCODE_WORKER_PAIR_TOKEN,
  nodeId: process.env.SPCODE_WORKER_NODE_ID,
  nodeToken: process.env.SPCODE_WORKER_NODE_TOKEN,
  capacity: Number(process.env.SPCODE_WORKER_NODE_CAPACITY ?? 1),
  pollMs: Number(process.env.SPCODE_WORKER_NODE_POLL_MS ?? 250),
  repoSource: (repo) => process.env.SPCODE_WORKER_REPO_PATH ?? `https://github.com/${repo}.git`,
  // 执行子进程缺省复用本机 ~/.spcode 的模型供应商凭据（与控制面内置 Worker 同口径），
  // 远端机器可用 SPCODE_WORKER_NODE_HOME 指向独立配置目录。
  homeDir: process.env.SPCODE_WORKER_NODE_HOME ?? resolveSpcodeHome(),
});
pushLog = app.createLogForwarder();

await app.start();
logger.info(`已连接到控制面 ${controlUrl}`);
process.on("SIGTERM", () => void app.stop().then(() => process.exit(0)));
process.on("SIGINT", () => void app.stop().then(() => process.exit(0)));
