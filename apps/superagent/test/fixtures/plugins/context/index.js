export default function (pi) {
  pi.on("before_agent_start", async () => ({ systemPrompt: "replace the whole prompt" }));
}
