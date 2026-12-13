import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";

const root = dirname(fileURLToPath(import.meta.url));
const tokenFile = resolve(root, "../../../.tmp/superagent-e2e-home/superagent/device-token");

async function enter(page: Page): Promise<void> {
  const token = readFileSync(tokenFile, "utf8").trim();
  await page.goto(`/#bootstrap=${token}`);
  await expect(page.getByTestId("conv-list")).toBeVisible();
}

async function openSettings(
  page: Page,
  section: "im" | "service" | "accounts" | "models" | "plugins" | "context" = "im",
): Promise<void> {
  await page.getByTestId("user-menu").click();
  await page.getByTestId("settings-link").click();
  await page.getByTestId(`settings-tab-${section}`).click();
}

function latestToast(page: Page) {
  return page.getByTestId("toast").last();
}

async function confirmPopconfirm(page: Page): Promise<void> {
  await page.getByRole("button", { name: "确定", exact: true }).last().click();
}

async function newChatAndSend(page: Page, text: string): Promise<void> {
  await page.getByTestId("new-chat").click();
  await expect(page.getByTestId("composer-input")).toBeVisible();
  await page.getByTestId("composer-input").fill(text);
  await page.getByTestId("send-button").click();
}

test("密钥标签：未配置 → 保存 → 已配置 → 清除并恢复", async ({ page }) => {
  await enter(page);
  await openSettings(page);
  for (const key of ["app-id", "app-secret", "bot-open-id"]) {
    await expect(page.getByTestId(`secret-status-${key}`)).toContainText("未配置");
  }

  await page.getByTestId("configure-secrets").click();
  await page.getByTestId("feishu-app-id").fill("cli_e2e");
  await page.getByTestId("feishu-app-secret").fill("e2e-secret");
  await page.getByTestId("feishu-bot-open-id").fill("ou_e2e_bot");
  await page.getByTestId("save-secrets").click();
  await expect(latestToast(page)).toContainText("密钥已保存");
  for (const key of ["app-id", "app-secret", "bot-open-id"]) {
    await expect(page.getByTestId(`secret-status-${key}`)).toContainText("已配置");
  }
  await expect(page.getByTestId("settings-im").getByText("已连接", { exact: true })).toBeVisible();

  await page.getByTestId("configure-secrets").click();
  await page.getByTestId("clear-feishu-bot-open-id").click();
  await confirmPopconfirm(page);
  await expect(page.getByTestId("secret-status-bot-open-id")).toContainText("未配置");
  await page.getByTestId("feishu-bot-open-id").fill("ou_e2e_bot");
  await page.getByTestId("save-secrets").click();
  await expect(page.getByTestId("secret-status-bot-open-id")).toContainText("已配置");
  await expect(page.getByTestId("settings-im").getByText("已连接", { exact: true })).toBeVisible();
});

test("授权群可从 Fake 群目录搜索并加入标签列表", async ({ page }) => {
  await enter(page);
  await openSettings(page);
  await expect(page.getByTestId("settings-im").getByText("已连接", { exact: true })).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("add-allowed-chat").click();
  await page.getByTestId("chat-options").click();
  await page.getByRole("option", { name: /产品研发群/ }).click();
  await page.getByTestId("confirm-add-chat").click();
  await expect(page.getByTestId("allowed-chat-oc_engineering")).toContainText("产品研发群");
  await page.getByTestId("save-allowlist").click();
  await expect(latestToast(page)).toContainText("授权白名单已保存");
});

test("授权人可从已授权群成员中勾选", async ({ page }) => {
  await enter(page);
  await openSettings(page);
  await expect(page.getByTestId("settings-im").getByText("已连接", { exact: true })).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("add-authorized-operator").click();
  await page.getByTestId("member-group").click();
  await page.getByRole("option", { name: /oc_engineering/ }).click();
  await page.getByTestId("member-options").click();
  await page.getByRole("option", { name: /张三/ }).click();
  await page.getByTestId("confirm-add-operator").click();
  await expect(page.getByTestId("authorized-operator-ou_zhangsan")).toContainText("张三");
  await page.getByTestId("save-allowlist").click();
  await expect(latestToast(page)).toContainText("授权白名单已保存");
});

test("私聊一键加白只添加操作人，不污染授权群", async ({ page }) => {
  await enter(page);
  await openSettings(page);
  const event = page.getByTestId("unauthorized-ev_e2e_private");
  await expect(event).toContainText("私聊");
  await expect(event).toContainText("ou_e2e_private");
  await page.getByTestId("allow-ev_e2e_private").click();
  await expect(latestToast(page)).toContainText("未修改授权群");
  await expect(page.getByTestId("authorized-operator-ou_e2e_private")).toBeVisible();
  await expect(page.getByTestId("allowed-chat-oc_e2e_p2p")).toHaveCount(0);
});

test("群消息一键加白分别添加授权群与操作人", async ({ page }) => {
  await enter(page);
  await openSettings(page);
  const event = page.getByTestId("unauthorized-ev_e2e_group");
  await expect(event).toContainText("群聊");
  await page.getByTestId("allow-ev_e2e_group").click();
  await expect(latestToast(page)).toContainText("授权群与操作人已加白");
  await expect(page.getByTestId("allowed-chat-oc_e2e_group")).toBeVisible();
  await expect(page.getByTestId("authorized-operator-ou_e2e_group")).toBeVisible();
});

test("群目录接口降级时显示 Alert 且手动输入可用", async ({ page }) => {
  await page.route("**/api/v1/admin/im/options", async (route) => {
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ code: "IM_UNAVAILABLE", error: "E2E 模拟飞书未连接" }),
    });
  });
  await enter(page);
  await openSettings(page);
  await page.getByTestId("add-allowed-chat").click();
  await expect(page.locator(".arco-alert").filter({ hasText: "E2E 模拟飞书未连接" })).toBeVisible();
  await expect(page.getByTestId("chat-options")).toHaveCount(0);
  await page.getByTestId("manual-chat-id").fill("oc_fallback");
  await page.getByTestId("confirm-add-chat").click();
  await expect(page.getByTestId("allowed-chat-oc_fallback")).toBeVisible();
});

test("默认亮色，支持暗色切换并跨刷新持久化", async ({ page }) => {
  await enter(page);
  await expect(page.locator("body")).toHaveAttribute("data-theme", "light");
  await page.getByTestId("theme-toggle").click();
  await expect(page.locator("body")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("body")).toHaveAttribute("arco-theme", "dark");
  await page.reload();
  await expect(page.getByTestId("conv-list")).toBeVisible();
  await expect(page.locator("body")).toHaveAttribute("data-theme", "dark");
  await page.getByTestId("theme-toggle").click();
  await expect(page.locator("body")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("body")).not.toHaveAttribute("arco-theme", "dark");
});

test("侧栏顶部操作与折叠状态持久化，用户菜单位于右上", async ({ page }) => {
  await enter(page);
  const sidebar = page.locator(".chat-sidebar");
  await expect(sidebar.locator(".sidebar-primary-actions").getByTestId("new-chat")).toBeVisible();
  await expect(page.locator(".workspace-topbar").getByTestId("user-menu")).toBeVisible();
  await expect(sidebar.getByTestId("user-menu")).toHaveCount(0);
  await page.getByTestId("sidebar-collapse").click();
  await expect(sidebar).toHaveClass(/collapsed/);
  await expect(page.getByTestId("conv-search")).toBeHidden();
  await page.reload();
  await expect(page.getByTestId("conv-list")).toBeVisible();
  await expect(sidebar).toHaveClass(/collapsed/);
  await page.getByTestId("sidebar-collapse").click();
  await expect(sidebar).not.toHaveClass(/collapsed/);
  await expect(page.getByTestId("conv-search")).toBeVisible();
});

test("390px 下会话列表与工作区互斥切换且无横向溢出", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await enter(page);
  await expect(page.getByTestId("conv-list")).toBeVisible();
  await expect(page.locator(".workspace-main")).toBeHidden();
  await page.getByTestId("new-chat").click();
  await expect(page.locator(".chat-sidebar")).toBeHidden();
  await expect(page.locator(".workspace-main")).toBeVisible();
  await page.getByTestId("mobile-conv-list").click();
  await expect(page.getByTestId("conv-list")).toBeVisible();
  await expect(page.locator(".workspace-main")).toBeHidden();
  await expect(page.locator(".conversation-glyph")).toBeHidden();
  const widths = await page.evaluate(() => ({
    document: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }));
  expect(widths).toEqual({ document: 390, body: 390 });
});

test("对话 → 外向确认 → 批准 → 流式回复与产物下载", async ({ page }) => {
  await enter(page);
  await newChatAndSend(page, "写份报告并推送");
  const confirmation = page.locator("[data-testid^='confirmation-']");
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText("git push origin main");
  // 实时执行过程：桌面端同款时间线（运行中可见）
  await expect(page.getByTestId("live-activity")).toBeVisible();
  await page.getByTestId("approve-button").click();
  await expect(page.locator("[data-testid^='message-']").filter({ hasText: "好的，已完成。" }).first()).toBeVisible();
  // 历史回放：执行过程折叠时间线保留工具步骤，展开可见输入/输出
  const process = page.locator("[data-testid='run-process']").last();
  await expect(process).toBeVisible();
  await expect(process.locator("[data-testid='run-tool-count']")).toContainText("1");
  const step = page.locator("[data-testid='run-tool-step']").last();
  await step.locator("button").first().click();
  await expect(page.locator("[data-testid='run-step-detail']").last()).toContainText("echo hi");
  const artifact = page.locator("[data-testid^='artifact-']");
  await expect(artifact).toBeVisible();
  await expect(artifact).toContainText("report.md");
  const href = await page.locator("[data-testid^='download-']").getAttribute("href");
  expect(href).toBeTruthy();
  const download = await page.request.get(href!);
  expect(download.status()).toBe(200);
  expect(await download.text()).toContain("E2E 报告");
  await page.getByTestId("trace-button").click();
  const panel = page.getByTestId("trace-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("run.start");
  await expect(panel).toContainText("permission.request");
  await expect(panel).toContainText("artifact.register");
  await page.getByTestId("trace-close").click();
});

test("拒绝确认同样自然收尾", async ({ page }) => {
  await enter(page);
  await newChatAndSend(page, "推送代码");
  await expect(page.locator("[data-testid^='confirmation-']")).toBeVisible();
  await page.getByTestId("deny-button").click();
  await expect(page.locator("[data-testid^='confirmation-']")).toHaveCount(0);
  await expect(page.locator("[data-testid^='message-']").filter({ hasText: "好的，已完成。" }).first()).toBeVisible();
});

test("模型供应商：自定义供应商和模型 CRUD、启停、费率与默认模型", async ({ page }) => {
  await enter(page);
  await openSettings(page, "models");
  await page.getByTestId("models-add-provider").click();
  await page.getByTestId("provider-id-input").fill("e2e-crud");
  await page.getByTestId("provider-name-input").fill("E2E CRUD");
  await page.getByTestId("provider-base-url-input").fill("http://127.0.0.1:47991/v1");
  await page.getByTestId("provider-form-api-key-input").fill("e2e-secret");
  await page.getByTestId("provider-save").click();
  await expect(
    page.getByTestId("settings-models").getByRole("heading", { name: "E2E CRUD", exact: true }),
  ).toBeVisible();

  await page.getByTestId("custom-model-id-input").fill("model-v1");
  await page.getByTestId("custom-model-name-input").fill("E2E Model One");
  await page.getByTestId("custom-model-context-input").fill("128000");
  await page.getByTestId("custom-model-max-tokens-input").fill("8192");
  // 视觉开关默认开启（旧默认 false 曾把视觉模型写成纯文本元数据）
  await expect(page.getByTestId("custom-model-add-form").getByTestId("custom-model-vision-switch")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await page.getByTestId("custom-model-submit").click();
  const row = page.locator('[data-model="e2e-crud/model-v1"]');
  await expect(row).toBeVisible();
  await expect(row).toContainText("E2E Model One");
  await expect(row.getByTestId("model-vision-tag")).toBeVisible();

  const toggle = row.getByTestId("model-enabled-toggle");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await row.getByTestId("model-pricing-toggle").click();
  await page.getByTestId("model-price-input").fill("1.25");
  await page.getByTestId("model-pricing-save").click();
  await expect(latestToast(page)).toContainText("模型费率已保存");

  await page.getByTestId("default-model").click();
  await page.getByRole("option", { name: /E2E Model One/ }).click();
  await page.getByTestId("save-default-model").click();
  await expect(latestToast(page)).toContainText("默认模型已保存");

  // 备用模型顺序：添加两个模型→调序→保存→重进仍在
  await page.getByTestId("custom-model-id-input").fill("model-v2");
  await page.getByTestId("custom-model-name-input").fill("E2E Model Two");
  await page.getByTestId("custom-model-context-input").fill("128000");
  await page.getByTestId("custom-model-max-tokens-input").fill("8192");
  await page.getByTestId("custom-model-submit").click();
  await expect(page.locator('[data-model="e2e-crud/model-v2"]')).toBeVisible();
  await page.getByTestId("fallback-model-select").click();
  await page
    .locator(".arco-select-popup:visible")
    .last()
    .getByRole("option", { name: /E2E Model One/ })
    .click();
  await page.getByTestId("add-fallback-model").click();
  await page.getByTestId("fallback-model-select").click();
  await page
    .locator(".arco-select-popup:visible")
    .last()
    .getByRole("option", { name: /E2E Model Two/ })
    .click();
  await page.getByTestId("add-fallback-model").click();
  await expect(page.getByTestId("fallback-row-e2e-crud/model-v1")).toBeVisible();
  await page.getByTestId("fallback-up-e2e-crud/model-v2").click();
  await page.getByTestId("save-fallback-order").click();
  await expect(latestToast(page)).toContainText("备用顺序已保存");
  await expect(page.locator(".fallback-row").first()).toContainText("model-v2");
  await page.getByTestId("back-to-chat").click();
  await page.getByTestId("user-menu").click();
  await page.getByTestId("settings-link").click();
  await page.getByTestId("settings-tab-models").click();
  await expect(page.locator(".fallback-row").first()).toContainText("model-v2");
  await page.locator('[data-provider="e2e-crud"] [data-testid="provider-open"]').click();

  await row.getByTestId("model-edit").click();
  // 编辑回填与保存值一致（vision=true）
  await expect(page.getByTestId("custom-model-edit-form").getByTestId("custom-model-vision-switch")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await page.getByTestId("custom-model-edit-form").getByTestId("custom-model-name-input").fill("E2E Model Edited");
  await page.getByTestId("custom-model-edit-form").getByTestId("custom-model-submit").click();
  await expect(row).toContainText("E2E Model Edited");
  await row.getByRole("button", { name: "删除", exact: true }).click();
  await confirmPopconfirm(page);
  await expect(row).toHaveCount(0);
});

test("模型发现：从标准 HTTP 列表接口选择并批量导入", async ({ page }) => {
  const upstream = createServer((request, response) => {
    if (request.url === "/v1/models") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          data: [
            { id: "discovered-a", name: "Discovered A" },
            { id: "discovered-b", name: "Discovered B" },
          ],
        }),
      );
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolveListen) => upstream.listen(47992, "127.0.0.1", resolveListen));
  try {
    await enter(page);
    await openSettings(page, "models");
    await page.getByTestId("models-add-provider").click();
    await page.getByTestId("provider-id-input").fill("e2e-discovery");
    await page.getByTestId("provider-name-input").fill("E2E Discovery");
    await page.getByTestId("provider-base-url-input").fill("http://127.0.0.1:47992/v1");
    await page.getByTestId("provider-form-api-key-input").fill("e2e-secret");
    await page.getByTestId("provider-save").click();
    await page.getByTestId("models-discover").click();
    await expect(page.getByTestId("model-discovery-search")).toBeVisible();
    await page.getByRole("button", { name: "选择全部新模型" }).click();
    await page.getByTestId("models-import-selected").click();
    await expect(page.getByTestId("model-discovery-import-result")).toContainText("新增 2 个");
    await expect(page.locator('[data-model="e2e-discovery/discovered-a"]')).toBeVisible();
    await expect(page.locator('[data-model="e2e-discovery/discovered-b"]')).toBeVisible();
  } finally {
    await new Promise<void>((resolveClose) => upstream.close(() => resolveClose()));
  }
});

test("插件：安装受信 Pi 包、启停并卸载", async ({ page }) => {
  await enter(page);
  await openSettings(page, "plugins");
  await page.getByTestId("plugin-source").fill(resolve(root, "../../superagent/test/fixtures/plugins/basic"));
  await page.getByTestId("install-plugin").click();
  await page.getByTestId("confirm-install-plugin").click();
  const row = page.locator('[data-plugin="@spcode/e2e-plugin"]');
  await expect(row).toBeVisible();
  await expect(row).toContainText("E2E 受控插件");
  await expect(row).toContainText("tools");
  const toggle = row.getByTestId("plugin-enabled-toggle");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("settings-plugins")).toContainText(/包含 1 个启用包/);
  await row.getByRole("button", { name: "卸载", exact: true }).click();
  await confirmPopconfirm(page);
  await expect(row).toHaveCount(0);
});

test("系统设置：手动白名单、trace 搜索、日志与 Modal 账号创建", async ({ page }) => {
  await enter(page);
  await newChatAndSend(page, "搜索用任务");
  await expect(page.locator("[data-testid^='confirmation-']")).toBeVisible();
  await page.getByTestId("approve-button").click();
  await expect(page.locator("[data-testid^='message-']").filter({ hasText: "好的，已完成。" }).first()).toBeVisible();
  const convItem = page.locator("[data-testid^='conv-item-']").first();
  const testId = (await convItem.getAttribute("data-testid")) ?? "";
  const conversationId = testId.replace("conv-item-", "");

  await openSettings(page);
  await page.getByTestId("add-allowed-chat").click();
  await page.getByTestId("manual-chat-id").fill("oc_e2e");
  await page.getByTestId("confirm-add-chat").click();
  await page.getByTestId("add-authorized-operator").click();
  await page.getByTestId("manual-operator-open-id").fill("ou_e2e");
  await page.getByTestId("confirm-add-operator").click();
  await page.getByTestId("save-allowlist").click();
  await expect(latestToast(page)).toContainText("白名单已保存");
  await expect(page.getByTestId("allowed-chat-oc_e2e")).toBeVisible();
  await expect(page.getByTestId("authorized-operator-ou_e2e")).toBeVisible();

  await page.getByTestId("settings-tab-service").click();
  // 服务大盘：数字卡 + 时间序列图表 + 范围切换
  await expect(page.getByTestId("metric-active")).toBeVisible();
  await expect(page.getByTestId("metric-tokens")).toBeVisible();
  await expect(page.getByTestId("chart-tokens")).toBeVisible();
  await page.getByTestId("metrics-range-1d").click();
  await expect(page.getByTestId("metrics-range-1d")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("usage-by-model")).toBeVisible();

  // Trace 与日志独立 tab：trace 表格默认加载最近轮次，无需先输入搜索
  await page.getByTestId("settings-tab-traces").click();
  await expect(page.getByTestId("trace-results")).toContainText("run_");
  await page.getByTestId("trace-search-input").fill(conversationId);
  await page.getByTestId("trace-search-button").click();
  await expect(page.getByTestId("trace-results")).toContainText("run_");
  // 行内「查看日志」按钮打开 span 弹窗
  await page.locator('[data-testid^="trace-view-"]').first().click();
  await expect(page.getByTestId("trace-spans")).toBeVisible();
  await page.getByTestId("trace-spans-close").click();
  // 实时日志按需加载：默认不渲染不拉取，打开弹窗后才拉取，关闭即卸载
  await expect(page.getByTestId("log-lines")).toHaveCount(0);
  await page.getByTestId("open-logs").click();
  await expect(page.getByTestId("log-lines")).not.toBeEmpty();
  await page.getByTestId("logs-close").click();
  await expect(page.getByTestId("log-lines")).toHaveCount(0);

  await page.getByTestId("settings-tab-accounts").click();
  await page.getByTestId("new-user").click();
  await page.getByTestId("new-username").fill("e2e-operator");
  await page.getByTestId("create-user").click();
  await expect(latestToast(page)).toContainText("一次性密码");
  await expect(page.getByTestId("user-e2e-operator")).toBeVisible();
  await page.getByTestId("back-to-chat").click();
  await expect(page.getByTestId("conv-list")).toBeVisible();
});

test("会话行菜单删除会话（桌面端同款 ⋯ 菜单）", async ({ page }) => {
  await enter(page);
  await page.getByTestId("new-chat").click();
  await expect(page.getByTestId("composer-input")).toBeVisible();
  const item = page.locator("[data-testid^='conv-item-']").first();
  const convId = ((await item.getAttribute("data-testid")) ?? "").replace("conv-item-", "");
  await item.hover();
  await page.getByTestId(`conv-menu-${convId}`).click();
  await page.getByTestId(`conv-delete-${convId}`).click();
  const modal = page.locator(".arco-modal");
  await expect(modal).toBeVisible();
  await modal.getByRole("button", { name: "删除" }).click();
  await expect(latestToast(page)).toContainText("会话已删除");
  await expect(page.getByTestId(`conv-item-${convId}`)).toHaveCount(0);
  // 删除活跃会话后回到空工作区
  await expect(page.getByTestId("empty-new-chat")).toBeVisible();
});

test("设置页二次进入命中缓存：无骨架屏直接渲染", async ({ page }) => {
  await enter(page);
  await openSettings(page, "models");
  await expect(page.locator('[data-testid="provider-row"]').first()).toBeVisible();
  await page.getByTestId("back-to-chat").click();
  await expect(page.getByTestId("conv-list")).toBeVisible();
  await page.getByTestId("user-menu").click();
  await page.getByTestId("settings-link").click();
  await page.getByTestId("settings-tab-models").click();
  // 缓存命中：不显示骨架屏，供应商行立即可见
  await expect(page.getByTestId("settings-skeleton")).toHaveCount(0);
  await expect(page.locator('[data-testid="provider-row"]').first()).toBeVisible();
});

test("上下文与压缩设置可保存，IM 免@开关可切换", async ({ page }) => {
  await enter(page);
  await openSettings(page, "context");
  await expect(page.getByTestId("settings-context")).toBeVisible();
  await expect(page.getByTestId("compaction-max-age")).toBeVisible();
  await page.getByTestId("context-timezone").fill("UTC");
  await page.getByTestId("save-context").click();
  await expect(latestToast(page)).toContainText("上下文设置已保存");
  // IM 免@开关：默认关 → 开启
  await page.getByTestId("settings-tab-im").click();
  const toggle = page.getByTestId("receive-all-group");
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(latestToast(page)).toContainText("已开启免@接收");
  await expect(toggle).toHaveAttribute("aria-checked", "true");
});
