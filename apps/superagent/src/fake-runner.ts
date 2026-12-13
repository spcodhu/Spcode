/**
 * 确定性会话运行器（测试与 E2E fake 模式共用）。
 * 不 fork 真实进程，按脚本发射 pi 事件；可注入权限请求、提问、崩溃与失败。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HostEvent, ModelRef, QuestionAnswers } from "@spcode/shared";
import type {
  ImageAttachment,
  SessionHandle,
  SessionHandlers,
  SessionRunner,
  SessionStartInput,
} from "./session-runner.js";

export interface FakeScript {
  /** prompt 期间发射的 pi 事件（session.event 的 event 部分） */
  events?: Array<Record<string, unknown>>;
  finalText?: string;
  permissionRequest?: { requestId: string; toolName?: string; risk?: string; args?: unknown };
  /** 模拟 runtime 侧结清（超时/abort）：发 permission.request 后立即 permission.resolved，不等控制面裁决 */
  runtimeSettlesPermission?: boolean;
  questionRequest?: { requestId: string; questions: Array<{ id: string; question: string; options?: string[] }> };
  failPrompt?: string;
  /** 按 provider/modelId 指定首次 prompt 失败（驱动运行期回退链）；setModel 后键变化即恢复 */
  failPromptForModel?: Record<string, string>;
  /** compact 失败（驱动压缩降级不阻塞测试） */
  failCompact?: string;
  crashOnPrompt?: boolean;
  renameTo?: string;
  usage?: { inputTokens: number; outputTokens: number; costUsd: number };
  /** prompt 时写入工作区 outbox/ 的交付文件（E2E 产物链路） */
  outboxFiles?: Record<string, string>;
}

export interface FakeHandleRecord {
  input: SessionStartInput;
  prompts: Array<{ text: string; images?: ImageAttachment[] }>;
  modelChanges: ModelRef[];
  compactions: Array<{ customInstructions?: string }>;
  permissionReplies: Array<{ requestId: string; approved: boolean }>;
  questionReplies: Array<{ requestId: string; answers: QuestionAnswers }>;
  aborted: number;
  shutdowns: number;
  alive: boolean;
}

export class FakeSessionRunner implements SessionRunner {
  readonly records: FakeHandleRecord[] = [];
  /** 按会话 id 指定脚本；未命中用 defaultScript */
  readonly scripts = new Map<string, FakeScript>();

  constructor(
    private readonly defaultScript: FakeScript = {
      finalText: "好的，已完成。",
      events: [
        { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "echo hi" } },
        {
          type: "tool_execution_end",
          toolCallId: "t1",
          toolName: "bash",
          result: { content: [{ type: "text", text: "hi" }] },
          isError: false,
        },
      ],
    },
  ) {}

  async start(input: SessionStartInput, handlers: SessionHandlers): Promise<SessionHandle> {
    const record: FakeHandleRecord = {
      input,
      prompts: [],
      modelChanges: [],
      compactions: [],
      permissionReplies: [],
      questionReplies: [],
      aborted: 0,
      shutdowns: 0,
      alive: true,
    };
    this.records.push(record);
    let pendingPermission: { requestId: string; resolve: (approved: boolean) => void } | null = null;
    let pendingQuestion: { requestId: string; resolve: (answers: QuestionAnswers) => void } | null = null;
    let sessionFile = input.sessionFile ?? `/fake/sessions/${input.conversationId}.jsonl`;

    const emit = (event: HostEvent) => handlers.onEvent(event);
    const emitPi = (event: Record<string, unknown>) =>
      emit({ type: "session.event", sessionId: input.conversationId, event } as HostEvent);

    const handle: SessionHandle = {
      pid: 10_000 + this.records.length,
      sessionFile: () => sessionFile,
      isAlive: () => record.alive,
      prompt: async (text, images) => {
        const script = this.scripts.get(input.conversationId) ?? this.defaultScript;
        record.prompts.push({ text, ...(images ? { images } : {}) });
        if (!record.alive) throw new Error("会话子进程已结束");
        if (script.crashOnPrompt) {
          record.alive = false;
          handlers.onExit({ code: 1, signal: null, unexpected: true });
          throw new Error("会话子进程退出：code=1 signal=null\nfake crash");
        }
        if (script.failPrompt) {
          emit({ type: "host.error", message: script.failPrompt });
          throw new Error(script.failPrompt);
        }
        const modelKey = record.input.model ? `${record.input.model.provider}/${record.input.model.modelId}` : "";
        const modelFail = script.failPromptForModel?.[modelKey];
        if (modelFail) {
          emit({ type: "host.error", message: modelFail });
          throw new Error(modelFail);
        }
        if (script.renameTo) {
          emit({ type: "session.renamed", sessionId: input.conversationId, title: script.renameTo });
        }
        if (script.outboxFiles) {
          const outbox = join(input.workspacePath, "outbox");
          mkdirSync(outbox, { recursive: true });
          for (const [name, content] of Object.entries(script.outboxFiles)) writeFileSync(join(outbox, name), content);
        }
        for (const event of script.events ?? []) emitPi(event);
        if (script.permissionRequest) {
          const request = script.permissionRequest;
          const decision = new Promise<boolean>((resolve) => {
            pendingPermission = { requestId: request.requestId, resolve };
          });
          emit({
            type: "permission.request",
            request: {
              requestId: request.requestId,
              sessionId: input.conversationId,
              toolName: request.toolName ?? "bash",
              args: request.args ?? { command: "git push" },
              risk: (request.risk ?? "outward") as "outward",
            },
          } as HostEvent);
          let approved: boolean;
          if (script.runtimeSettlesPermission) {
            pendingPermission = null;
            approved = false;
            emit({
              type: "permission.resolved",
              requestId: request.requestId,
              approved: false,
              by: "local",
            } as HostEvent);
          } else {
            approved = await decision;
          }
          emitPi({ type: "permission_resolved", requestId: request.requestId, approved });
        }
        if (script.questionRequest) {
          const request = script.questionRequest;
          const answers = new Promise<QuestionAnswers>((resolve) => {
            pendingQuestion = { requestId: request.requestId, resolve };
          });
          emit({
            type: "question.request",
            request: {
              requestId: request.requestId,
              sessionId: input.conversationId,
              questions: request.questions.map((question) => ({
                question: question.question,
                ...(question.options ? { options: question.options.map((label) => ({ label })) } : {}),
              })),
            },
          } as unknown as HostEvent);
          await answers;
        }
        if (script.finalText) {
          emitPi({
            type: "message_end",
            message: {
              role: "assistant",
              content: [{ type: "text", text: script.finalText }],
              stopReason: "stop",
            },
          });
        }
        if (script.usage) {
          emit({
            type: "session.usage",
            sessionId: input.conversationId,
            usage: {
              input: script.usage.inputTokens,
              output: script.usage.outputTokens,
              cacheRead: 0,
              cacheWrite: 0,
              costInput: 0,
              costOutput: 0,
              costCacheRead: 0,
              costCacheWrite: 0,
              costTotal: script.usage.costUsd,
              sessionId: input.conversationId,
              model: input.model ?? { provider: "fake", modelId: "fake-model" },
              timestamp: Date.now(),
            },
          } as unknown as HostEvent);
        }
        emitPi({ type: "agent_settled" });
        sessionFile = `/fake/sessions/${input.conversationId}.jsonl`;
      },
      setModel: async (model) => {
        if (!record.alive) throw new Error("会话子进程已结束");
        record.modelChanges.push(model);
        record.input = { ...record.input, model };
      },
      compact: async (customInstructions) => {
        if (!record.alive) throw new Error("会话子进程已结束");
        const script = this.scripts.get(input.conversationId) ?? this.defaultScript;
        record.compactions.push({ ...(customInstructions ? { customInstructions } : {}) });
        if (script.failCompact) throw new Error(script.failCompact);
        return { tokensBefore: 1000, estimatedTokensAfter: 200 };
      },
      replyPermission: (requestId, approved) => {
        record.permissionReplies.push({ requestId, approved });
        if (pendingPermission?.requestId === requestId) {
          pendingPermission.resolve(approved);
          pendingPermission = null;
        }
      },
      replyQuestion: (requestId, answers) => {
        record.questionReplies.push({ requestId, answers });
        if (pendingQuestion?.requestId === requestId) {
          pendingQuestion.resolve(answers);
          pendingQuestion = null;
        }
      },
      abort: async () => {
        record.aborted += 1;
        emitPi({ type: "agent_settled" });
      },
      shutdown: async () => {
        record.shutdowns += 1;
        record.alive = false;
        handlers.onExit({ code: 0, signal: null, unexpected: false });
      },
    };
    return handle;
  }
}
