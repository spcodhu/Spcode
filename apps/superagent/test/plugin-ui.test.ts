import { createSuperAgentExtensionUi } from "@spcode/agent-runtime/plugin-ui.js";
import type { QuestionRequest } from "@spcode/shared";
import { describe, expect, it } from "vitest";

describe("Super-agent extension UI bridge", () => {
  it("maps select, confirm, input and notifications to the existing broker/activity channels", async () => {
    const requests: QuestionRequest[] = [];
    const activities: Record<string, unknown>[] = [];
    const ui = createSuperAgentExtensionUi({
      sessionId: "cv_test",
      askQuestion: async (request) => {
        requests.push(request);
        const question = request.questions[0]!;
        if (question.options?.some((option) => option.value === "确认")) return { "0": { kind: "text", text: "确认" } };
        if (question.options?.length) return { "0": { kind: "options", values: ["B"] } };
        return { "0": { kind: "text", text: "free text" } };
      },
      emit: (activity) => activities.push(activity),
    });

    await expect(ui.select("choose", ["A", "B"])).resolves.toBe("B");
    await expect(ui.confirm("continue?", "description")).resolves.toBe(true);
    await expect(ui.input("name", "placeholder")).resolves.toBe("free text");
    await expect(ui.editor("edit", "initial")).resolves.toBe("free text");
    ui.notify("done", "info");
    ui.setStatus("plugin", "working");
    ui.setWidget("plugin", ["one", "two"]);

    expect(requests).toHaveLength(4);
    expect(requests.every((request) => request.sessionId === "cv_test" && request.questions.length === 1)).toBe(true);
    expect(activities).toEqual([
      { type: "plugin.notify", message: "done", level: "info" },
      { type: "plugin.status", key: "plugin", text: "working" },
      { type: "plugin.widget", key: "plugin", lines: ["one", "two"], placement: undefined },
    ]);
  });

  it("returns cancellation and unsupported TUI defaults without hanging", async () => {
    const ui = createSuperAgentExtensionUi({
      sessionId: "cv_test",
      askQuestion: async () => ({}),
      emit: () => {},
    });
    await expect(ui.confirm("continue?", "description")).resolves.toBe(false);
    await expect(ui.select("choose", ["A"])).resolves.toBeUndefined();
    await expect(
      ui.custom(() => {
        throw new Error("TUI must not run");
      }),
    ).resolves.toBeUndefined();
    expect(ui.getAllThemes()).toEqual([]);
    expect(ui.setTheme("dark").success).toBe(false);
  });
});
