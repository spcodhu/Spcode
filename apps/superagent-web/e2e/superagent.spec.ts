import { readFileSync } from "node:fs";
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

async function newChatAndSend(page: Page, text: string): Promise<void> {
  await page.getByTestId("new-chat").click();
  await expect(page.getByTestId("composer-input")).toBeVisible();
  await page.getByTestId("composer-input").fill(text);
  await page.getByTestId("send-button").click();
}

test("对话 → 外向确认 → 批准 → 流式回复与产物下载", async ({ page }) => {
  await enter(page);
  await newChatAndSend(page, "写份报告并推送");
  // 确认卡（fake 注入 outward 权限请求）
  const confirmation = page.locator("[data-testid^='confirmation-']");
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText("git push origin main");
  await page.getByTestId("approve-button").click();
  // 助手回复 + 活动摘要 + 产物
  await expect(page.locator("[data-testid^='message-']").filter({ hasText: "好的，已完成。" }).first()).toBeVisible();
  const artifact = page.locator("[data-testid^='artifact-']");
  await expect(artifact).toBeVisible();
  await expect(artifact).toContainText("report.md");
  const href = await page.locator("[data-testid^='download-']").getAttribute("href");
  expect(href).toBeTruthy();
  const download = await page.request.get(href!);
  expect(download.status()).toBe(200);
  expect(await download.text()).toContain("E2E 报告");
  // 执行轨迹抽屉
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

test("系统设置：IM 白名单、trace 搜索、日志与账号创建", async ({ page }) => {
  await enter(page);
  await newChatAndSend(page, "搜索用任务");
  await expect(page.locator("[data-testid^='confirmation-']")).toBeVisible();
  await page.getByTestId("approve-button").click();
  await expect(page.locator("[data-testid^='message-']").filter({ hasText: "好的，已完成。" }).first()).toBeVisible();
  // 取会话 id
  const convItem = page.locator("[data-testid^='conv-item-']").first();
  const testId = (await convItem.getAttribute("data-testid")) ?? "";
  const conversationId = testId.replace("conv-item-", "");

  await page.getByTestId("settings-link").click();
  // IM 白名单保存
  await page.getByTestId("settings-tab-im").click();
  await page.getByTestId("allowed-chats").fill("oc_e2e");
  await page.getByTestId("authorized-operators").fill("ou_e2e");
  await page.getByTestId("save-allowlist").click();
  await expect(page.getByTestId("toast")).toContainText("白名单已保存");
  // 服务诊断：trace 搜索 + 日志
  await page.getByTestId("settings-tab-service").click();
  await expect(page.getByTestId("log-lines")).not.toBeEmpty();
  await page.getByTestId("trace-search-input").fill(conversationId);
  await page.getByTestId("trace-search-button").click();
  await expect(page.getByTestId("trace-results")).toContainText("run_");
  // 账号创建
  await page.getByTestId("settings-tab-accounts").click();
  await page.getByTestId("new-username").fill("e2e-operator");
  await page.getByTestId("create-user").click();
  await expect(page.getByTestId("toast")).toContainText("一次性密码");
  await expect(page.getByTestId("user-e2e-operator")).toBeVisible();
  // 返回对话
  await page.getByTestId("back-to-chat").click();
  await expect(page.getByTestId("conv-list")).toBeVisible();
});
