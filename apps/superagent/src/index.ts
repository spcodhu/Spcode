/**
 * Super Agent V2 组合根：单 Node 服务，无 Electron 依赖。
 *
 * 数据目录：<SPCODE_HOME>/superagent/（Docker 为 /data/superagent）
 *   superagent.sqlite / config.json / config-encryption-key / device-token
 *   agent/（模型凭据 auth.json，子进程共享）/ SOUL.md（数字员工 persona）
 *   workspaces/<会话>/ / traces/ / logs/
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { filterEnabledModels, type ModelInfo, type ModelRef } from "@spcode/shared";
import { installConsoleBridge, LogSink, setDefaultLogSink } from "@spcode/shared/logger";
import { resolveSpcodeHome } from "@spcode/shared/node";
import { firstAvailableModel } from "@spcode/superagent";
import { AccountAuthService, migrateAccountSchema } from "./account-auth.js";
import { AuthService, ensureDeviceToken } from "./auth.js";
import { ConfigStore } from "./config.js";
import { ConfigCenter } from "./config-center.js";
import { ConversationService } from "./conversations.js";
import { FakeSessionRunner } from "./fake-runner.js";
import { ImGateway } from "./im-gateway.js";
import type { FeishuInboundMessage } from "./integrations/feishu/api.js";
import { FakeFeishu } from "./integrations/feishu/fake-api.js";
import { PiModelService } from "./model-service.js";
import { PluginManager } from "./plugin-manager.js";
import { SuperAgentServer } from "./server.js";
import { NodeSessionRunner } from "./session-runner.js";
import { SuperAgentStore } from "./store.js";
import { TraceRecorder } from "./trace.js";

const here = dirname(fileURLToPath(import.meta.url));
const VERSION = "2.0.0-alpha";

const PERSONA = `# SOUL.md — Super Agent 数字员工

你是部署在用户服务器上的通用数字员工，通过 Web 控制台和飞书与同事协作。

- 像一个人那样交流：先理解需求，必要时简短澄清，然后动手完成，最后给出清晰结果。
- 交付约定：凡是要交给用户的文件（报告、图片、补丁、数据包），一律写入当前工作区的 outbox/ 目录；
  系统会在轮次结束时自动登记为产物并发送给用户。不要把交付文件散落在其他目录。
- 上传文件在 uploads/ 目录；绑定的代码仓库克隆在工作区子目录。
- 简洁克制：普通聊天直接回复；执行任务的过程性细节留给 Web，IM 端只呈现受理与结果。
- 安全：密钥与凭据绝不写入回复、日志或产物；push、发布、陌生外网访问等外向动作会经用户确认后再执行。
- 语言：跟随用户语言，默认简体中文。
`;

function envList(value: string | undefined): string[] {
  return [
    ...new Set(
      (value ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

async function main(): Promise<void> {
  const baseDir = join(resolveSpcodeHome(), "superagent");
  mkdirSync(baseDir, { recursive: true });

  const logSink = new LogSink({
    file: join(baseDir, "logs", "superagent.log"),
    fileMaxBytes: 32 * 1024 * 1024,
    ringSize: 2000,
  });
  setDefaultLogSink(logSink);
  installConsoleBridge("superagent");

  const store = new SuperAgentStore(join(baseDir, "superagent.sqlite"));
  migrateAccountSchema(store.db);
  const config = new ConfigStore(baseDir);
  const configCenter = new ConfigCenter(store.db, baseDir, config);
  const accounts = new AccountAuthService(store.db);
  const initialAdmin = await accounts.initialize();

  const publicUrl = config.get().publicUrl;
  const publicMode = !!publicUrl;
  const deviceToken = publicMode ? null : ensureDeviceToken(baseDir);
  const deviceAuth = deviceToken ? new AuthService(store.db, deviceToken) : null;

  const models = new PiModelService(baseDir, () => {
    const current = config.get();
    return { modelCatalogAutoSync: current.modelCatalogAutoSync, modelPricing: current.modelPricing };
  });
  const trace = new TraceRecorder({ dir: join(baseDir, "traces"), fullText: config.get().traceFullText });
  const runner =
    process.env.SPCODE_SUPERAGENT_FAKE_RUNNER === "1"
      ? new FakeSessionRunner({
          finalText: "好的，已完成。",
          events: [
            { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "echo hi" } },
            {
              type: "tool_execution_end",
              toolCallId: "t1",
              toolName: "bash",
              result: { content: [{ type: "text", text: "hi" }] },
              isError: false,
            },
          ],
          ...(process.env.SPCODE_FAKE_PERMISSION === "1"
            ? {
                permissionRequest: {
                  requestId: "req_e2e",
                  toolName: "bash",
                  risk: "outward",
                  args: { command: "git push origin main" },
                },
              }
            : {}),
          ...(process.env.SPCODE_FAKE_OUTBOX === "1" ? { outboxFiles: { "report.md": "# E2E 报告\n内容" } } : {}),
        })
      : new NodeSessionRunner();

  // persona：子进程 SPCODE_HOME=baseDir，MemoryStore 读取本文件
  const personaFile = join(baseDir, "SOUL.md");
  if (!existsSync(personaFile)) writeFileSync(personaFile, PERSONA, "utf8");

  let server: SuperAgentServer;
  let gateway: ImGateway;
  let service: ConversationService;
  const plugins = new PluginManager({
    baseDir,
    store,
    onChange: () => service.notePluginConfigChanged(),
  });
  const fakeFeishu = process.env.SPCODE_FAKE_FEISHU === "1" ? new FakeFeishu() : null;
  service = new ConversationService({
    store,
    trace,
    config: () => config.get(),
    dataDir: baseDir,
    runner,
    plugins: () => plugins.snapshot(),
    onPluginDiagnostic: (error) => {
      const record = plugins.list().find((candidate) => error.extensionPath.startsWith(candidate.path));
      if (record) plugins.reportError(record.id, error.error);
    },
    resolveModel: async (requested, explicit) => {
      const current = config.get();
      const available = filterEnabledModels(
        await models.execute<ModelInfo[]>({ type: "models.list" }),
        current.disabledProviders,
        current.disabledModels,
      );
      const candidate = requested ?? current.defaultModel;
      const match = candidate
        ? available.find((model) => model.provider === candidate.provider && model.modelId === candidate.modelId)
        : undefined;
      if (match) return { provider: match.provider, modelId: match.modelId } satisfies ModelRef;
      if (explicit) throw new Error("所选模型不存在、未配置密钥或已停用，请重新选择");
      // 默认模型不可用：先按配置的备用顺序选，再兕底目录首个可用模型
      const ordered = firstAvailableModel(current.modelFallbackOrder, available);
      const fallback = ordered ?? available[0];
      return fallback ? { provider: fallback.provider, modelId: fallback.modelId } : null;
    },
    listAvailableModels: async () => {
      const current = config.get();
      const available = filterEnabledModels(
        await models.execute<ModelInfo[]>({ type: "models.list" }),
        current.disabledProviders,
        current.disabledModels,
      );
      return available.map((model) => ({ provider: model.provider, modelId: model.modelId, vision: model.vision }));
    },
    emit: (event) => server.broadcast(event),
    getGithubToken: () => configCenter.getSecret("SPCODE_GITHUB_TOKEN"),
    hooks: {
      onToolCallStarted: (run, conversation) => gateway?.sendTaskAccepted(run.id, conversation),
      onConfirmationCreated: (confirmation, conversation) => gateway?.sendConfirmationCard(confirmation, conversation),
      onConfirmationResolved: (confirmation, conversation) =>
        gateway?.updateConfirmationCard(confirmation, conversation),
      onRunFinished: (run, conversation, outcome) => gateway?.sendResult(run, conversation, outcome),
    },
  });

  gateway = new ImGateway({
    store,
    trace,
    service,
    config: () => config.get(),
    configCenter,
    ...(fakeFeishu ? { apiFactory: async () => fakeFeishu } : {}),
  });

  server = new SuperAgentServer({
    store,
    service,
    trace,
    config,
    configCenter,
    accounts,
    deviceAuth,
    models,
    plugins,
    logSink,
    workbenchDir: process.env.SPCODE_WORKBENCH_DIR ?? resolve(here, "../../superagent-web/dist"),
    dataDir: baseDir,
    public: publicMode
      ? {
          publicUrl,
          trustedHosts: envList(process.env.SPCODE_TRUSTED_HOSTS),
          trustedOrigins: envList(process.env.SPCODE_TRUSTED_ORIGINS),
          trustProxy: process.env.SPCODE_TRUST_PROXY !== "0",
          requireTls: process.env.SPCODE_REQUIRE_TLS !== "0",
          allowInsecureForTest: process.env.SPCODE_ALLOW_INSECURE_PUBLIC === "1",
          rateLimitPerMinute: Number(process.env.SPCODE_RATE_LIMIT_PER_MINUTE ?? 240),
        }
      : undefined,
    version: VERSION,
    im: {
      status: () => gateway.status(),
      test: (chatId) => gateway.test(chatId),
      listChats: () => gateway.listChats(),
      listChatMembers: (chatId) => gateway.listChatMembers(chatId),
      reload: () => gateway.reload(),
    },
    requestRestart: () => {
      console.info("[superagent] 管理端请求重启，专用退出码 75 触发进程管理器重建");
      process.exit(75);
    },
  });

  // 重启恢复：在途轮次 interrupted、pending 确认过期、SENDING→UNKNOWN；queued 继续派发
  service.recoverAfterRestart();
  // trace 保留期清理（启动时一次）
  const retentionMs = config.get().traceRetentionDays * 86_400_000;
  for (const runId of store.pruneTraceIndex(Date.now() - retentionMs)) trace.removeTrace(runId);

  // 服务大盘：每分钟采样服务状态（执行中/排队/子进程/积压），供时间序列图表；
  // 细粒度 token 流水与采样随 trace 保留期清理（启动一次 + 每日一次）。
  const sampleService = (): void => {
    const health = service.health();
    store.addServiceSample({
      ts: Date.now(),
      activeRuns: Number(health.activeRuns ?? 0),
      queuedRuns: Number(health.queuedRuns ?? 0),
      children: Number(health.children ?? 0),
      outboxBacklog: Number(health.outboxBacklog ?? 0),
    });
  };
  sampleService();
  const sampleTimer = setInterval(sampleService, 60_000);
  const pruneMetrics = (): void => {
    store.pruneMetrics(Date.now() - config.get().traceRetentionDays * 86_400_000);
  };
  pruneMetrics();
  const pruneTimer = setInterval(pruneMetrics, 24 * 3_600_000);

  const { host, port } = await server.start();
  await gateway.start().catch((error) => {
    console.error(`[feishu] 启动失败（不影响 Web）：${error instanceof Error ? error.message : String(error)}`);
  });
  if (fakeFeishu) {
    const fixtures: FeishuInboundMessage[] = [
      {
        eventId: "ev_e2e_private",
        messageId: "om_e2e_private",
        chatId: "oc_e2e_p2p",
        chatType: "p2p",
        operatorOpenId: "ou_e2e_private",
        text: "请帮我处理一个私聊任务",
        mentions: [],
        fromBot: false,
      },
      {
        eventId: "ev_e2e_group",
        messageId: "om_e2e_group",
        chatId: "oc_e2e_group",
        chatType: "group",
        operatorOpenId: "ou_e2e_group",
        text: "请帮我处理一个群任务",
        mentions: [],
        fromBot: false,
      },
    ];
    for (const message of fixtures) {
      if (gateway.status().connected) await fakeFeishu.emitMessage(message);
      else {
        store.insertImEvent({
          ...message,
          authorized: false,
          snippet: message.text,
          receivedAt: Date.now(),
        });
      }
    }
  }
  const localUrl = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`;
  console.info("┌──────────────────────────────────────────────────────────────");
  console.info(`│ Super Agent V2 已就绪（${VERSION}）`);
  console.info(`│ 访问地址：${publicMode ? publicUrl : `${localUrl}/#bootstrap=${deviceToken}`}`);
  if (initialAdmin) {
    console.info(`│ 管理员账号：${initialAdmin.username}`);
    console.info(`│ 初始密码：${initialAdmin.password}${initialAdmin.generated ? "（随机生成，仅本次显示）" : ""}`);
    console.info("│ 首次登录必须修改密码；忘记密码：node account-admin.mjs reset-admin");
  }
  console.info(`│ 数据目录：${baseDir}`);
  console.info("│ 下一步：登录后在系统设置配置模型供应商与飞书集成");
  console.info("└──────────────────────────────────────────────────────────────");

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[superagent] 收到 ${signal}，优雅关机`);
    clearInterval(sampleTimer);
    clearInterval(pruneTimer);
    await server.stop().catch(() => {});
    await gateway.stop().catch(() => {});
    await service.dispose().catch(() => {});
    await models.close().catch(() => {});
    store.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((error) => {
  console.error(`[superagent] 启动失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  process.exit(1);
});
