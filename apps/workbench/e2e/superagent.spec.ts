import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { ControlPlane } from "../../control-plane/src/server.js";
import { FakeGitHub } from "../../control-plane/src/sources/github.js";
import { NodeWorkerRunner } from "../../control-plane/src/worker-runner.js";

const root = dirname(fileURLToPath(import.meta.url));

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("无法分配工作台测试端口");
  const { port } = address;
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  return port;
}

test("浏览器与 SQLite 控制面完成创建、计划审批与刷新恢复", async ({ page }) => {
  const home = mkdtempSync(join(tmpdir(), "spcode-workbench-e2e-"));
  const plane = new ControlPlane({
    baseDir: home,
    workbenchDir: resolve(root, "../dist"),
    port: 0,
  });
  const { port, deviceToken } = await plane.start();
  const errors: string[] = [];
  const desktopInvocations: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (response) => {
    if (response.url().includes("/api/v1/desktop/invoke")) desktopInvocations.push(response.url());
  });
  await page.addInitScript(() => {
    Object.defineProperty(window.crypto, "randomUUID", { value: undefined, configurable: true });
  });
  try {
    await page.goto(`http://127.0.0.1:${port}/?view=superagent#bootstrap=${deviceToken}`);
    await expect(page.getByTestId("superagent-page")).toBeVisible();
    await expect(page.getByTestId("create-workitem")).toBeVisible();
    await expect(page).toHaveURL(/^(?!.*bootstrap=)/);

    await page.getByLabel("标题", { exact: true }).fill("浏览器持久化验收");
    await page.getByLabel("需求", { exact: true }).fill("创建计划、批准并验证刷新恢复");
    await page.getByTestId("create-workitem").click();
    await expect(page.getByText("浏览器持久化验收", { exact: true }).last()).toBeVisible();

    await page.getByLabel("计划内容", { exact: true }).fill("# 目标\n\n验证统一工作台。\n\n# 验证\n\npnpm test");
    await page.getByLabel("baseSha", { exact: true }).fill("a8ad263");
    await page.getByTestId("submit-plan").click();
    await expect(page.getByTestId("approve-plan")).toBeVisible();
    await page.getByTestId("approve-plan").click();
    await expect(page.getByText("已排队", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("执行事实已落库。", { exact: true })).toBeVisible();

    await page.reload();
    await expect(page.getByText("浏览器持久化验收", { exact: true }).last()).toBeVisible();
    await expect(page.getByText("已排队", { exact: true }).first()).toBeVisible();
    expect(errors).toEqual([]);
    expect(desktopInvocations).toEqual([]);
  } finally {
    await plane.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("计划任务可驳回、删除，手动计划可一步批准", async ({ page }) => {
  const home = mkdtempSync(join(tmpdir(), "spcode-workbench-actions-"));
  const plane = new ControlPlane({ baseDir: home, workbenchDir: resolve(root, "../dist"), port: 0 });
  const { port, deviceToken } = await plane.start();
  try {
    await page.goto(`http://127.0.0.1:${port}/?view=superagent#bootstrap=${deviceToken}`);
    await expect(page.getByTestId("superagent-sidebar")).toBeVisible();
    await expect(page.locator(".sa-tabs")).toHaveCount(0);
    const createTask = async (title: string) => {
      await page.getByLabel("标题", { exact: true }).fill(title);
      await page.getByLabel("需求", { exact: true }).fill(`${title} 的需求`);
      await page.getByTestId("create-workitem").click();
      await expect(page.locator(".sa-workitem").filter({ hasText: title })).toBeVisible();
    };
    const fillPlan = async () => {
      await page.getByLabel("计划内容", { exact: true }).fill("# 目标\n\n验证任务操作。\n\n## 验证命令\npnpm test");
      await page.getByLabel("baseSha", { exact: true }).fill("a8ad263");
    };

    await createTask("计划中清理");
    await page.getByTestId("reject-planning-workitem").click();
    await expect(page.getByText("已取消", { exact: true }).first()).toBeVisible();
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByTestId("delete-workitem").click();
    await expect(page.getByText("计划中清理", { exact: true })).toHaveCount(0);

    await createTask("计划中直接删除");
    const directCard = page.locator(".sa-workitem").filter({ hasText: "计划中直接删除" });
    page.once("dialog", (dialog) => void dialog.accept());
    await directCard.locator('[data-testid^="delete-workitem-"]').click();
    await expect(page.getByText("计划中直接删除", { exact: true })).toHaveCount(0);

    await createTask("一步批准");
    await fillPlan();
    await page.getByTestId("submit-and-approve-plan").click();
    await expect(
      page.locator(".sa-workitem").filter({ hasText: "一步批准" }).getByText("已排队", { exact: true }),
    ).toBeVisible();

    await createTask("快捷驳回");
    await fillPlan();
    await page.getByTestId("submit-plan").click();
    const rejectedCard = page.locator(".sa-workitem").filter({ hasText: "快捷驳回" });
    await rejectedCard.getByRole("button", { name: "驳回任务", exact: true }).click();
    await expect(rejectedCard.getByText("已取消", { exact: true })).toBeVisible();

    await createTask("快捷批准");
    await fillPlan();
    await page.getByTestId("submit-plan").click();
    const approvedCard = page.locator(".sa-workitem").filter({ hasText: "快捷批准" });
    await approvedCard.getByRole("button", { name: "批准计划", exact: true }).click();
    await expect(approvedCard.getByText("已排队", { exact: true })).toBeVisible();
  } finally {
    await plane.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("真实 UI 完成自动 Worker、Artifact、Issue 摘要与设置闭环", async ({ page }) => {
  const home = mkdtempSync(join(tmpdir(), "spcode-workbench-full-"));
  const repo = join(home, "repo");
  execFileSync("git", ["init", repo]);
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "base\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
  const github = new FakeGitHub([
    {
      id: "issue-7",
      number: 7,
      title: "浏览器 Issue 验收",
      body: "从摘要生成 Trigger",
      author: "octocat",
      labels: ["agent"],
      url: "https://github.com/owner/repo/issues/7",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      contentHash: "v1",
    },
  ]);
  const plane = new ControlPlane({
    baseDir: home,
    spcodeHome: home,
    workbenchDir: resolve(root, "../dist"),
    port: 0,
    superAgentEnabled: true,
    resolveRepoPath: () => repo,
    localWorkerEnabled: true,
    workerRunner: new NodeWorkerRunner(home, resolve(root, "../../control-plane/src/fake-worker.ts"), {
      SPCODE_HOME: home,
    }),
    workerPollMs: 20,
    githubConnector: github,
    digestChatId: "chat-1",
    digestSchedulerEnabled: false,
  });
  const { port, deviceToken } = await plane.start();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await page.goto(`http://127.0.0.1:${port}/?view=superagent#bootstrap=${deviceToken}`);
    await page.getByLabel("标题", { exact: true }).fill("自动 Worker 验收");
    await page.getByLabel("需求", { exact: true }).fill("自动计划、执行并保存产物");
    await page.getByTestId("create-workitem").click();
    await expect(page.getByTestId("approve-plan")).toBeVisible();
    await page.getByTestId("approve-plan").click();
    await expect(page.getByText("执行结果", { exact: true })).toBeVisible();
    await expect(page.getByText("下载 diff", { exact: true })).toBeVisible();
    const diffHref = await page.getByText("下载 diff", { exact: true }).getAttribute("href");
    expect(diffHref).toBeTruthy();
    const diffResponse = await page.request.get(new URL(diffHref!, page.url()).href);
    expect(diffResponse.status()).toBe(200);
    expect(await diffResponse.text()).toContain("superagent-result.md");
    await expect(page.getByText("下载完整计划", { exact: true })).toBeVisible();

    await page.getByTestId("superagent-tab-digest").click();
    await page.getByTestId("run-digest").click();
    await expect(page.getByTestId("approve-issue-7")).toBeVisible();
    await page.getByTestId("approve-issue-7").click();
    await page.getByTestId("superagent-tab-work").click();
    await page.getByRole("button", { name: /Issue #7 浏览器 Issue 验收/ }).click();
    await expect(page.getByTestId("approve-plan")).toBeVisible();
    await page.getByTestId("approve-plan").click();
    await expect(page.getByText("执行结果", { exact: true })).toBeVisible();

    await page.getByTestId("superagent-tab-settings").click();
    const concurrency = page.getByLabel("Worker 全局并发（1–8）", { exact: true });
    await concurrency.fill("1");
    await page.getByTestId("add-repository").click();
    const repository = page.getByTestId("repository-card").last();
    await repository.getByLabel("仓库 owner/repo", { exact: true }).fill("owner/second");
    await repository.getByLabel("本地只读来源路径（可选）", { exact: true }).fill("/tmp/second");
    await repository.getByLabel("默认分支", { exact: true }).fill("main");
    await page.getByTestId("save-superagent-config").click();
    await expect(concurrency).toHaveValue("1");
    await page.reload();
    await page.getByTestId("superagent-tab-settings").click();
    await expect(page.getByLabel("Worker 全局并发（1–8）", { exact: true })).toHaveValue("1");
    await expect(page.getByTestId("repository-card").getByLabel("仓库 owner/repo", { exact: true })).toHaveValue(
      "owner/second",
    );
    expect(errors).toEqual([]);
  } finally {
    await plane.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("公网内置账号首次登录强制改密，刷新和旧密码均不能绕过", async ({ page }) => {
  const home = mkdtempSync(join(tmpdir(), "spcode-account-e2e-"));
  const port = await availablePort();
  const publicUrl = `http://127.0.0.1:${port}`;
  const initialPassword = "Initial-admin-12345";
  const nextPassword = "New-super-admin-67890";
  const plane = new ControlPlane({
    baseDir: home,
    workbenchDir: resolve(root, "../dist"),
    port,
    public: {
      publicUrl,
      trustedHosts: [`127.0.0.1:${port}`],
      trustedOrigins: [publicUrl],
      requireTls: false,
      allowInsecureForTest: true,
    },
    initialAdminPassword: initialPassword,
    spcodeHome: home,
    watchdogEnabled: false,
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await plane.start();
    await page.goto(`${publicUrl}/?view=superagent`);
    await expect(page.getByTestId("account-access")).toBeVisible();
    await page.getByTestId("account-username").fill("admin");
    await page.getByTestId("account-password").fill(initialPassword);
    await page.getByTestId("account-login-submit").click();
    await expect(page.getByTestId("new-password")).toBeVisible();

    await page.reload();
    await expect(page.getByTestId("new-password")).toBeVisible();
    await page.getByTestId("current-password").fill(initialPassword);
    await page.getByTestId("new-password").fill(nextPassword);
    await page.getByTestId("confirm-password").fill(nextPassword);
    await page.getByTestId("change-password-submit").click();
    await expect(page.getByTestId("superagent-page")).toBeVisible();

    await page.context().clearCookies();
    await page.reload();
    await page.getByTestId("account-username").fill("admin");
    await page.getByTestId("account-password").fill(initialPassword);
    await page.getByTestId("account-login-submit").click();
    await expect(page.getByTestId("account-access").getByRole("alert")).toContainText("账号或密码错误");
    await page.getByTestId("account-password").fill(nextPassword);
    await page.getByTestId("account-login-submit").click();
    await expect(page.getByTestId("superagent-page")).toBeVisible();

    await page.getByTestId("superagent-tab-accounts").click();
    await page.getByTestId("new-user-username").fill("viewer");
    await page.getByTestId("create-user").click();
    await expect(page.getByTestId("temporary-password")).toBeVisible();
    await expect(page.getByTestId("user-row-viewer")).toBeVisible();
    await page.getByTestId("toggle-user-viewer").click();
    await expect
      .poll(async () => {
        const response = await page.request.get(`${publicUrl}/api/v1/admin/users`);
        const body = await response.json();
        return body.users.find((user: { username: string }) => user.username === "viewer")?.status;
      })
      .toBe("DISABLED");

    const runtime = JSON.parse(readFileSync(join(home, "runtime.json"), "utf8")) as { serviceToken: string };
    const serviceHeaders = {
      Authorization: `Bearer ${runtime.serviceToken}`,
      Origin: publicUrl,
      "X-Spcode-Control-Client": "1",
      "Content-Type": "application/json",
    };
    const pairedResponse = await page.request.post(`${publicUrl}/api/v1/worker-nodes/pair`, {
      headers: serviceHeaders,
      data: {
        name: "stale-worker",
        protocolVersion: 1,
        capabilities: { platform: "darwin", hostname: "local", capacity: 1, repos: [], models: [] },
      },
    });
    expect(pairedResponse.ok()).toBe(true);
    const staleWorker = await pairedResponse.json();

    await page.getByTestId("superagent-tab-operations").click();
    await expect(page.getByTestId("worker-management")).toBeVisible();
    await expect(page.getByTestId("toggle-built-in-worker")).toBeVisible();
    const configResponse = await page.request.get(`${publicUrl}/api/v1/superagent/config`);
    expect((await configResponse.json()).localWorkerEnabled).toBe(false);
    await page.getByTestId("worker-mode-remote-cluster").click();
    await page.getByTestId("worker-mode-remote-single").click();
    await page.getByTestId("worker-node-name").fill("worker-e2e");
    await page.getByTestId("worker-node-capacity").fill("1");
    await page.getByTestId("create-worker-pairing").click();
    await expect(page.getByTestId("worker-pairing-guide")).toBeVisible();
    await expect(page.getByTestId("worker-pairing-command")).toContainText("SPCODE_WORKER_NODE_NAME=worker-e2e");
    await expect(page.getByTestId("worker-pairing-command")).toContainText("SPCODE_WORKER_REPO_PATH=$PWD");
    await page.getByTestId("worker-mode-mixed-single").click();
    await expect(page.getByTestId("worker-pairing-guide")).toBeVisible();
    await page.getByTestId("worker-mode-mixed-cluster").click();
    await expect(page.getByTestId("worker-pairing-guide")).toBeVisible();

    const staleCard = page.locator(`[data-worker-id="${staleWorker.nodeId}"]`);
    await expect(staleCard).toBeVisible();
    await staleCard.getByRole("button", { name: "编辑", exact: true }).click();
    await page.getByTestId("worker-edit-name").fill("stale-renamed");
    await page.getByTestId("worker-edit-owner").fill("team-a");
    await page.getByTestId("save-worker-metadata").click();
    await expect(page.getByTestId(`worker-owner-${staleWorker.nodeId}`)).toHaveText("Owner：team-a");
    await expect(staleCard).toContainText("stale-renamed");

    const revokeResponse = await page.request.post(`${publicUrl}/api/v1/worker-nodes/revoke`, {
      headers: serviceHeaders,
      data: { nodeId: staleWorker.nodeId },
    });
    expect(revokeResponse.ok()).toBe(true);
    await page.getByTestId("superagent-operations").getByRole("button", { name: "刷新", exact: true }).click();
    await expect(staleCard).toContainText("REVOKED");
    page.once("dialog", (dialog) => void dialog.accept());
    await staleCard.getByRole("button", { name: "删除", exact: true }).click();
    await expect(page.locator(`[data-worker-id="${staleWorker.nodeId}"]`)).toHaveCount(0);

    const syncDisabled = await page.request.post(`${publicUrl}/api/v1/superagent/commands`, {
      headers: { "X-Spcode-Control-Client": "1" },
      data: { type: "config.update", patch: { modelCatalogAutoSync: false } },
    });
    expect(syncDisabled.ok()).toBe(true);
    await page.getByTestId("superagent-tab-settings").click();
    await expect(page.getByTestId("superagent-settings-center")).toBeVisible();
    await page.getByTestId("superagent-settings-service").click();
    await expect(page.getByTestId("restart-control-plane")).toBeVisible();
    await page.getByTestId("superagent-settings-integrations").click();
    await expect(page.getByTestId("integration-settings")).toBeVisible();
    await page.getByTestId("github-token").fill("github-e2e-secret");
    await page.getByText("高级执行与网络配置", { exact: true }).click();
    await page.getByTestId("nginx-root").fill("/tmp/nginx-e2e");
    await page.getByTestId("save-integrations").click();
    await expect(page.getByTestId("integration-settings").getByRole("status")).toBeVisible();
    const integrationConfig = await page.request.get(`${publicUrl}/api/v1/superagent/config`);
    const integrationBody = await integrationConfig.json();
    expect(integrationBody.nginxRoot).toBe("/tmp/nginx-e2e");
    expect(integrationBody.credentials.github).toBe(true);
    expect(integrationBody.providerConfig.version).toBe(1);
    expect(JSON.stringify(integrationBody)).not.toContain("github-e2e-secret");

    await page.getByTestId("superagent-settings-models").click();
    await expect(page.getByTestId("superagent-model-settings")).toBeVisible();
    const deepseek = page.locator('[data-testid="provider-row"][data-provider="deepseek"]');
    await expect(deepseek).toBeVisible();
    await expect(page.getByTestId("superagent-default-model")).toBeDisabled();
    await expect(page.getByText(/跟随 Worker/)).toHaveCount(0);
    await deepseek.getByTestId("provider-open").click();
    await page.getByTestId("provider-api-key").fill("sk-workbench-e2e-only");
    await page.getByTestId("save-provider-key").click();
    await page.getByTestId("custom-model-id-input").fill("deepseek-chat");
    await page.getByTestId("custom-model-name-input").fill("DeepSeek Chat");
    await page.getByTestId("custom-model-context-input").fill("64000");
    await page.getByTestId("custom-model-submit").click();
    await expect(page.getByTestId("superagent-default-model")).toBeEnabled();
    await expect(page.getByTestId("superagent-default-model")).toHaveAttribute("data-value", "");
    await page.getByTestId("superagent-default-model").click();
    await page.locator('[role="option"][data-value="deepseek/deepseek-chat"]').click();
    await expect(page.getByTestId("superagent-default-model")).toHaveAttribute("data-value", "deepseek/deepseek-chat");
    await page.reload();
    await page.getByTestId("superagent-tab-settings").click();
    await page.getByTestId("superagent-settings-models").click();
    await expect(page.getByTestId("superagent-default-model")).toHaveAttribute("data-value", "deepseek/deepseek-chat");
    const persistedConfig = await (await page.request.get(`${publicUrl}/api/v1/superagent/config`)).json();
    expect(persistedConfig.modelCatalogAutoSync).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await plane.close();
    rmSync(home, { recursive: true, force: true });
  }
});
