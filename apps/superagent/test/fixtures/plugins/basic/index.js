import { Type } from "typebox";

export default function (pi) {
  pi.registerTool({
    name: "e2e_echo",
    label: "E2E Echo",
    description: "返回输入文本，不修改任何外部状态",
    parameters: Type.Object({ text: Type.String() }),
    async execute(_id, params) {
      return { content: [{ type: "text", text: params.text }], details: {} };
    },
  });
  pi.on("before_agent_start", async (event) => {
    event.systemPromptOptions.sections = {
      ...event.systemPromptOptions.sections,
      "plugin-spcode-e2e-plugin-demo": "E2E plugin context is additive.",
    };
  });
}
