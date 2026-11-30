import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CatalogProvider } from "@spcode/shared";
import { afterEach, describe, expect, it } from "vitest";
import { PiModelService } from "../src/model-service.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("控制面原生 Pi 模型服务", () => {
  it("无需桌面适配器即可读取目录并只写保存供应商密钥", async () => {
    const home = mkdtempSync(join(tmpdir(), "spcode-model-service-"));
    const service = new PiModelService(home, () => ({ modelCatalogAutoSync: false, modelPricing: {} }));
    cleanups.push(async () => {
      await service.close();
      rmSync(home, { recursive: true, force: true });
    });

    const initial = await service.execute<CatalogProvider[]>({ type: "models.catalog" });
    const deepseek = initial.find((provider) => provider.provider === "deepseek");
    expect(deepseek).toBeDefined();
    expect(Array.isArray(deepseek?.models)).toBe(true);
    expect(JSON.stringify(initial)).not.toContain("apiKey");

    await service.execute({
      type: "auth.setApiKey",
      payload: { provider: "deepseek", apiKey: "sk-control-plane-test" },
    });
    const configured = await service.execute<CatalogProvider[]>({ type: "models.catalog" });
    expect(configured.find((provider) => provider.provider === "deepseek")?.configured).toBe(true);
    const auth = readFileSync(join(home, "agent", "auth.json"), "utf8");
    expect(auth).toContain("sk-control-plane-test");
    expect(JSON.stringify(configured)).not.toContain("sk-control-plane-test");
    await expect(service.execute({ type: "session.create", payload: {} })).rejects.toThrow("未开放");
  });
});
