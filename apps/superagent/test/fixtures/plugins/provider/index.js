export default function (pi) {
  pi.registerProvider("e2e-provider", {
    baseUrl: "http://127.0.0.1:49999/v1",
    api: "openai-completions",
    models: [],
  });
}
