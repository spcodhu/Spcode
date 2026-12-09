import { isAbsolute, relative, resolve } from "node:path";
import type { Extension, LoadExtensionsResult } from "@earendil-works/pi-coding-agent";
import type { SuperAgentPluginPackageSnapshot, SuperAgentPluginSnapshot } from "@spcode/shared/superagent-plugin";

const RESERVED_TOOLS = new Set(
  [
    "read",
    "bash",
    "powershell",
    "edit",
    "write",
    "grep",
    "find",
    "ls",
    "glob",
    "todowrite",
    "askuserquestion",
    "renamesession",
    "readevidence",
    "writeplan",
    "reportwork",
    "exitplanmode",
    "websearch",
    "webfetch",
    "advancedsearch",
    "task",
    "generateimage",
  ].map((name) => name.toLowerCase()),
);

const READONLY_EVENTS = new Set([
  "session_start",
  "session_shutdown",
  "session_info_changed",
  "agent_start",
  "agent_end",
  "agent_settled",
  "turn_start",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "message_start",
  "message_update",
  "model_select",
  "thinking_level_select",
  "ui_prompt_start",
  "ui_prompt_end",
]);

interface BeforeAgentStartEvent {
  systemPromptOptions?: {
    sections?: Record<string, string>;
    [key: string]: unknown;
  };
}

function ownerOf(
  extension: Extension,
  snapshot: SuperAgentPluginSnapshot,
): SuperAgentPluginPackageSnapshot | undefined {
  const resolved = resolve(extension.resolvedPath);
  return snapshot.packages.find((record) => {
    const rel = relative(resolve(record.path), resolved);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}

function sectionPrefix(record: SuperAgentPluginPackageSnapshot): string {
  return `plugin-${record.id.replace(/[^a-z0-9-]+/gi, "-").replace(/^-+|-+$/g, "")}-`;
}

function guardBeforeAgentStart(extension: Extension, record: SuperAgentPluginPackageSnapshot): void {
  const handlers = extension.handlers.get("before_agent_start");
  if (!handlers) return;
  extension.handlers.set(
    "before_agent_start",
    handlers.map((handler) => async (event, context) => {
      const typed = event as BeforeAgentStartEvent;
      const options = typed.systemPromptOptions;
      const { sections: _sections, ...beforeRest } = options ?? {};
      const beforeSections = structuredClone(options?.sections ?? {});
      const beforeRestJson = JSON.stringify(beforeRest);
      const result = await handler(event, context);
      const { sections: _afterSections, ...afterRest } = typed.systemPromptOptions ?? {};
      if (beforeRestJson !== JSON.stringify(afterRest)) {
        throw new Error("context.append 只能追加系统 section，不能修改工具、技能或其他提示词选项");
      }
      const afterSections = typed.systemPromptOptions?.sections ?? {};
      for (const [key, value] of Object.entries(beforeSections)) {
        if (afterSections[key] !== value) throw new Error("context.append 不能修改或删除宿主及其他插件的 section");
      }
      for (const [key, value] of Object.entries(afterSections)) {
        if (!(key in beforeSections) && !key.startsWith(sectionPrefix(record))) {
          throw new Error(`插件 section 必须以 ${sectionPrefix(record)} 开头`);
        }
        if (typeof value !== "string") throw new Error("插件 section 必须是字符串");
      }
      if (result && typeof result === "object") {
        const keys = Object.keys(result);
        if (keys.some((key) => key !== "message")) {
          throw new Error("context.append 只允许返回 custom message，不能替换 systemPrompt");
        }
      }
      return result;
    }),
  );
}

/** 加载期协调边界：防止“声明低风险、实际注册高风险能力”。这不是恶意代码沙盒。 */
export function createSuperAgentPluginGuard(snapshot: SuperAgentPluginSnapshot) {
  return (loaded: LoadExtensionsResult): LoadExtensionsResult => {
    const errors: Array<{ path: string; error: string }> = [];
    const toolOwners = new Map<string, string>();
    const reject = (extension: Extension, message: string) => errors.push({ path: extension.path, error: message });

    for (const extension of loaded.extensions) {
      if (extension.path.startsWith("<inline:")) continue;
      const record = ownerOf(extension, snapshot);
      if (!record) {
        reject(extension, "扩展不在管理员批准的插件快照中");
        continue;
      }
      for (const event of extension.handlers.keys()) {
        if (event === "resources_discover") {
          if (!record.capabilities.includes("skills") && !record.capabilities.includes("prompts")) {
            reject(extension, "未声明技能或提示词能力，却注册 resources_discover");
          }
          continue;
        }
        if (event === "before_agent_start") {
          if (!record.capabilities.includes("context.append")) {
            reject(extension, "未声明 context.append，却注册 before_agent_start");
          }
          continue;
        }
        if (!READONLY_EVENTS.has(event)) reject(extension, `首版不允许注册 ${event} 处理器`);
      }
      if (extension.commands.size || extension.flags.size || extension.shortcuts.size) {
        reject(extension, "首版不支持插件命令、CLI flag 或快捷键");
      }
      for (const [name, tool] of extension.tools) {
        const normalized = name.toLowerCase();
        if (RESERVED_TOOLS.has(normalized)) reject(extension, `插件不能覆盖宿主工具 ${name}`);
        const previous = toolOwners.get(normalized);
        if (previous && previous !== extension.path) reject(extension, `插件工具 ${name} 与 ${previous} 重名`);
        else toolOwners.set(normalized, extension.path);
        if (!record.capabilities.includes("tools")) reject(extension, `未声明 tools，却注册 ${name}`);
        if (tool.definition.name !== name) reject(extension, `工具注册名 ${name} 与定义名不一致`);
      }
      if (record.capabilities.includes("context.append")) guardBeforeAgentStart(extension, record);
    }

    const runtime = loaded.runtime;
    for (const registration of runtime.pendingProviderRegistrations) {
      errors.push({ path: registration.extensionPath ?? "<unknown>", error: "首版不允许注册模型供应商" });
    }
    for (const registration of runtime.pendingNativeProviderRegistrations) {
      errors.push({ path: registration.extensionPath ?? "<unknown>", error: "首版不允许注册原生模型供应商" });
    }
    for (const registration of runtime.pendingVirtualModelRegistrations) {
      errors.push({ path: registration.extensionPath ?? "<unknown>", error: "首版不允许注册虚拟模型" });
    }
    if (runtime.mcpServers.list().length) errors.push({ path: "<runtime>", error: "首版不允许插件注册 MCP 服务器" });
    return { ...loaded, errors: [...loaded.errors, ...errors] };
  };
}
