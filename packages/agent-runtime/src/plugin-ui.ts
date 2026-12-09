import { randomUUID } from "node:crypto";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { QuestionAnswers, QuestionRequest } from "@spcode/shared";

export interface PluginUiBridge {
  sessionId: string;
  askQuestion(request: QuestionRequest): Promise<QuestionAnswers>;
  emit(activity: Record<string, unknown>): void;
}

function answerText(answers: QuestionAnswers): string | undefined {
  const answer = answers["0"];
  if (answer?.kind === "text") return answer.text;
  if (answer?.kind === "options") return answer.values[0];
  return undefined;
}

/** Pi 扩展 UI → Super-agent Confirmation/activity；没有 TUI 的方法显式降级。 */
export function createSuperAgentExtensionUi(bridge: PluginUiBridge): ExtensionUIContext {
  const ask = async (question: string, options?: string[]): Promise<string | undefined> => {
    const request: QuestionRequest = {
      requestId: randomUUID(),
      sessionId: bridge.sessionId,
      questions: [
        {
          question,
          ...(options?.length ? { options: options.map((label) => ({ value: label, label })) } : {}),
        },
      ],
    };
    return answerText(await bridge.askQuestion(request));
  };
  const notifyActivity = (activity: Record<string, unknown>) => bridge.emit(activity);
  return {
    select: (title, options) => ask(title, options),
    confirm: async (title, message) => (await ask(`${title}\n${message}`, ["确认", "取消"])) === "确认",
    input: (title, placeholder) => ask(placeholder ? `${title}\n${placeholder}` : title),
    editor: (title, prefill) => ask(prefill ? `${title}\n（初始内容：\n${prefill}\n）` : title),
    notify: (message, type = "info") => notifyActivity({ type: "plugin.notify", message, level: type }),
    onTerminalInput: () => () => {},
    setStatus: (key, text) => notifyActivity({ type: "plugin.status", key, text }),
    setWorkingMessage: (message) => notifyActivity({ type: "plugin.status", key: "working", text: message }),
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: (key, content, options) =>
      notifyActivity({
        type: "plugin.widget",
        key,
        lines: typeof content === "function" ? undefined : content,
        placement: options?.placement,
      }),
    setFooter: () => {},
    setHeader: () => {},
    setTitle: (title) => notifyActivity({ type: "plugin.status", key: "title", text: title }),
    custom: async <T>() => undefined as T,
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
    getEditorComponent: () => undefined,
    theme: undefined as unknown as ExtensionUIContext["theme"],
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "Super-agent 不支持插件 TUI 主题" }),
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
  };
}
