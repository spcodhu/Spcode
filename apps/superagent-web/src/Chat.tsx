/**
 * Chat-first 主界面：会话列表 + 聊天区（流式/活动/确认/产物）+ 执行轨迹抽屉。
 */

import type { Confirmation, Message, TraceSpan } from "@spcode/shared/superagent";
import { Markdown } from "@spcode/ui";
import { useEffect, useRef, useState } from "react";
import { client } from "./api";
import { type LiveRun, useStore } from "./store";

const SOURCE_LABEL: Record<string, string> = {
  web: "Web",
  feishu_group: "飞书群",
  feishu_p2p: "飞书私聊",
};

function StatusDot({ status }: { status: string }) {
  const color =
    status === "running" ? "bg-green-400 animate-pulse" : status === "waiting" ? "bg-amber-400" : "bg-neutral-600";
  return <span className={`inline-block h-2 w-2 rounded-full ${color}`} />;
}

function Sidebar() {
  const conversations = useStore((s) => s.conversations);
  const activeId = useStore((s) => s.activeId);
  const select = useStore((s) => s.select);
  const newConversation = useStore((s) => s.newConversation);
  const refreshList = useStore((s) => s.refreshList);
  const roles = useStore((s) => s.roles);
  const user = useStore((s) => s.user);
  const health = useStore((s) => s.health);
  const logout = useStore((s) => s.logout);
  const [query, setQuery] = useState("");

  return (
    <aside className="flex w-72 shrink-0 flex-col border-r border-neutral-800 bg-neutral-900">
      <div className="flex items-center justify-between px-4 py-3">
        <span className="text-sm font-semibold text-neutral-100">Super Agent</span>
        <button
          type="button"
          data-testid="new-chat"
          onClick={() => void newConversation()}
          className="rounded-lg bg-blue-600 px-3 py-1 text-xs font-medium text-white hover:bg-blue-500"
        >
          新会话
        </button>
      </div>
      <div className="px-3 pb-2">
        <input
          data-testid="conv-search"
          className="w-full rounded-lg border border-neutral-800 bg-neutral-800 px-3 py-1.5 text-xs text-neutral-200"
          placeholder="搜索会话"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            void refreshList(event.target.value || undefined);
          }}
        />
      </div>
      <nav className="flex-1 overflow-y-auto px-2" data-testid="conv-list">
        {conversations.map((conversation) => (
          <button
            type="button"
            key={conversation.id}
            data-testid={`conv-item-${conversation.id}`}
            onClick={() => void select(conversation.id)}
            className={`mb-1 w-full rounded-lg px-3 py-2 text-left ${
              activeId === conversation.id ? "bg-neutral-800" : "hover:bg-neutral-800/50"
            }`}
          >
            <div className="flex items-center gap-2">
              <StatusDot status={conversation.status} />
              <span className="truncate text-sm text-neutral-200">{conversation.title}</span>
            </div>
            <div className="mt-0.5 flex items-center gap-2 text-[11px] text-neutral-500">
              <span>{SOURCE_LABEL[conversation.source] ?? conversation.source}</span>
              {conversation.lastMessagePreview && <span className="truncate">{conversation.lastMessagePreview}</span>}
            </div>
          </button>
        ))}
        {conversations.length === 0 && <p className="px-3 py-6 text-center text-xs text-neutral-600">还没有会话</p>}
      </nav>
      <div className="border-t border-neutral-800 px-3 py-2">
        {roles.includes("admin") && (
          <a
            data-testid="settings-link"
            href="#/settings/service"
            className="mb-1 block rounded-lg px-2 py-1.5 text-xs text-neutral-400 hover:bg-neutral-800"
          >
            系统设置
          </a>
        )}
        <div className="flex items-center justify-between px-2 py-1">
          <span className="text-xs text-neutral-500">
            {user?.username ?? (health?.authMode === "device" ? "本机用户" : "")}
          </span>
          {health?.authMode === "account" && (
            <button
              type="button"
              data-testid="logout"
              onClick={() => void logout()}
              className="text-xs text-neutral-500 hover:text-neutral-300"
            >
              退出
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}

function ConfirmationCard({ confirmation }: { confirmation: Confirmation }) {
  const decide = useStore((s) => s.decide);
  const [answer, setAnswer] = useState("");
  const payload = confirmation.payload;
  const command =
    payload.args && typeof payload.args === "object" && "command" in (payload.args as Record<string, unknown>)
      ? String((payload.args as Record<string, unknown>).command ?? "")
      : "";
  return (
    <div
      data-testid={`confirmation-${confirmation.id}`}
      className="my-3 rounded-xl border border-amber-700/50 bg-amber-950/30 p-4"
    >
      {confirmation.kind === "permission" ? (
        <>
          <p className="text-sm font-medium text-amber-200">
            需要确认：{payload.toolName ?? "操作"}（{payload.risk === "danger" ? "高风险" : "外向动作"}）
          </p>
          {command && (
            <pre className="mt-2 overflow-x-auto rounded bg-neutral-900 p-2 text-xs text-neutral-300">{command}</pre>
          )}
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              data-testid="approve-button"
              onClick={() => void decide(confirmation.id, true)}
              className="rounded-lg bg-green-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-green-500"
            >
              同意执行
            </button>
            <button
              type="button"
              data-testid="deny-button"
              onClick={() => void decide(confirmation.id, false)}
              className="rounded-lg bg-neutral-700 px-4 py-1.5 text-xs font-medium text-white hover:bg-neutral-600"
            >
              拒绝
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="text-sm font-medium text-blue-200">{payload.questions?.[0]?.question ?? "需要你补充信息"}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {(payload.questions?.[0]?.options ?? []).map((option) => (
              <button
                type="button"
                key={option}
                data-testid={`option-${option}`}
                onClick={() => void decide(confirmation.id, true, { "0": option })}
                className="rounded-lg border border-neutral-600 px-3 py-1 text-xs text-neutral-200 hover:bg-neutral-800"
              >
                {option}
              </button>
            ))}
          </div>
          <div className="mt-2 flex gap-2">
            <input
              data-testid="question-answer"
              className="flex-1 rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-1.5 text-xs text-neutral-200"
              placeholder="输入答案"
              value={answer}
              onChange={(event) => setAnswer(event.target.value)}
            />
            <button
              type="button"
              data-testid="question-submit"
              onClick={() => answer.trim() && void decide(confirmation.id, true, { "0": answer })}
              className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs text-white"
            >
              回答
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function ArtifactChips({ artifactIds }: { artifactIds: string[] }) {
  const artifacts = useStore((s) => s.detail?.artifacts ?? []);
  const showToast = useStore((s) => s.showToast);
  const share = async (id: string) => {
    try {
      const link = await client.shareArtifact(id);
      await navigator.clipboard.writeText(link.url);
      showToast("分享链接已复制（默认 24 小时有效）");
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <div className="my-2 flex flex-wrap gap-2">
      {artifactIds.map((id) => {
        const artifact = artifacts.find((item) => item.id === id);
        if (!artifact) return null;
        return (
          <div
            key={id}
            data-testid={`artifact-${id}`}
            className="flex items-center gap-2 rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-1.5"
          >
            <span className="text-xs text-neutral-200">{artifact.name}</span>
            <span className="text-[10px] text-neutral-500">{(artifact.size / 1024).toFixed(1)}KB</span>
            <a
              data-testid={`download-${id}`}
              href={client.artifactDownloadUrl(id)}
              className="text-xs text-blue-400 hover:underline"
            >
              下载
            </a>
            <button
              type="button"
              data-testid={`share-${id}`}
              onClick={() => void share(id)}
              className="text-xs text-blue-400 hover:underline"
            >
              分享
            </button>
          </div>
        );
      })}
    </div>
  );
}

function MessageItem({ message }: { message: Message }) {
  if (message.role === "user") {
    return (
      <div className="mb-4 flex justify-end" data-testid={`message-${message.id}`}>
        <div className="max-w-[80%] rounded-2xl bg-blue-600 px-4 py-2.5 text-sm text-white">
          <p className="whitespace-pre-wrap">{message.content.text}</p>
          {message.content.attachments?.map((attachment) => (
            <span key={attachment.url} className="mt-1 block text-[11px] text-blue-200">
              📎 {attachment.name}
            </span>
          ))}
        </div>
      </div>
    );
  }
  if (message.kind === "activity") {
    return (
      <div className="mb-2 text-[11px] text-neutral-500" data-testid={`message-${message.id}`}>
        🔧 {message.content.activity?.summary} · {((message.content.activity?.durationMs ?? 0) / 1000).toFixed(1)}s
      </div>
    );
  }
  if (message.kind === "artifact") {
    return (
      <div data-testid={`message-${message.id}`}>
        <ArtifactChips artifactIds={message.content.artifactIds ?? []} />
      </div>
    );
  }
  if (message.role === "notice") {
    return (
      <div className="mb-3 text-xs italic text-neutral-500" data-testid={`message-${message.id}`}>
        {message.content.text}
      </div>
    );
  }
  return (
    <div className="mb-4 max-w-[85%]" data-testid={`message-${message.id}`}>
      <div className="prose-invert rounded-2xl bg-neutral-800 px-4 py-2.5 text-sm text-neutral-100">
        <Markdown text={message.content.text ?? ""} themeBase="dark" />
      </div>
    </div>
  );
}

function LiveActivity({ live }: { live: LiveRun }) {
  return (
    <div className="mb-4 max-w-[85%]" data-testid="live-activity">
      {live.tools.length > 0 && (
        <div className="mb-2 space-y-1 rounded-xl border border-neutral-800 bg-neutral-900 p-3">
          {live.tools.map((tool) => (
            <div key={tool.id} className="flex items-center gap-2 text-xs">
              <span
                className={
                  tool.status === "running"
                    ? "text-green-400"
                    : tool.status === "error"
                      ? "text-red-400"
                      : "text-neutral-500"
                }
              >
                {tool.status === "running" ? "●" : tool.status === "error" ? "✗" : "✓"}
              </span>
              <span className="font-medium text-neutral-300">{tool.name}</span>
              <span className="truncate text-neutral-500">{tool.summary}</span>
            </div>
          ))}
        </div>
      )}
      {live.text && (
        <div className="rounded-2xl bg-neutral-800 px-4 py-2.5 text-sm text-neutral-100">
          <Markdown text={live.text} themeBase="dark" />
          <span className="animate-pulse">▍</span>
        </div>
      )}
    </div>
  );
}

function TraceDrawer({ conversationId, runId }: { conversationId: string; runId: string }) {
  const openTrace = useStore((s) => s.openTrace);
  const [spans, setSpans] = useState<TraceSpan[]>([]);
  const [expanded, setExpanded] = useState<string | null>(null);
  useEffect(() => {
    void client
      .runTrace(conversationId, runId)
      .then((result) => setSpans(result.spans))
      .catch(() => setSpans([]));
  }, [conversationId, runId]);
  return (
    <div
      className="fixed inset-y-0 right-0 z-40 w-[480px] overflow-y-auto border-l border-neutral-800 bg-neutral-900 p-4"
      data-testid="trace-panel"
    >
      <div className="mb-3 flex items-center justify-between">
        <h3 className="text-sm font-semibold text-neutral-100">执行轨迹 · {runId.slice(0, 12)}</h3>
        <button
          type="button"
          data-testid="trace-close"
          onClick={() => openTrace(null)}
          className="text-xs text-neutral-500 hover:text-neutral-300"
        >
          关闭
        </button>
      </div>
      <div className="space-y-1">
        {spans.map((span) => (
          <div key={span.spanId} className="rounded-lg border border-neutral-800 bg-neutral-950 px-3 py-1.5">
            <button
              type="button"
              className="flex w-full items-center gap-2 text-left"
              onClick={() => setExpanded(expanded === span.spanId ? null : span.spanId)}
            >
              <span
                className={`text-[10px] ${span.level === "error" ? "text-red-400" : span.level === "warn" ? "text-amber-400" : "text-neutral-500"}`}
              >
                {new Date(span.ts).toLocaleTimeString()}
              </span>
              <span className="text-xs font-medium text-neutral-300">{span.stage}</span>
              <span className="truncate text-xs text-neutral-500">{span.event}</span>
              {span.durationMs !== undefined && (
                <span className="ml-auto text-[10px] text-neutral-600">{span.durationMs}ms</span>
              )}
            </button>
            {expanded === span.spanId && span.data && (
              <pre className="mt-1 overflow-x-auto rounded bg-neutral-900 p-2 text-[10px] text-neutral-400">
                {JSON.stringify(span.data, null, 2)}
              </pre>
            )}
          </div>
        ))}
        {spans.length === 0 && <p className="text-xs text-neutral-600">暂无轨迹</p>}
      </div>
    </div>
  );
}

function Composer() {
  const send = useStore((s) => s.send);
  const stop = useStore((s) => s.stop);
  const detail = useStore((s) => s.detail);
  const models = useStore((s) => s.models);
  const patchConversation = useStore((s) => s.patchConversation);
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const running = !!detail?.activeRun && detail.activeRun.status !== "queued";
  const conversation = detail?.conversation;

  const submit = async () => {
    if ((!text.trim() && !files.length) || busy) return;
    setBusy(true);
    try {
      await send(text, files);
      setText("");
      setFiles([]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border-t border-neutral-800 bg-neutral-900 p-3">
      {files.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-2">
          {files.map((file, index) => (
            <span
              key={`${file.name}-${file.size}`}
              className="rounded bg-neutral-800 px-2 py-1 text-[11px] text-neutral-300"
            >
              📎 {file.name}
              <button
                type="button"
                className="ml-1 text-neutral-500"
                onClick={() => setFiles(files.filter((_, i) => i !== index))}
              >
                ✕
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="flex items-end gap-2">
        <button
          type="button"
          data-testid="attach-button"
          onClick={() => fileRef.current?.click()}
          className="rounded-lg border border-neutral-700 px-3 py-2 text-sm text-neutral-400 hover:bg-neutral-800"
        >
          📎
        </button>
        <input
          ref={fileRef}
          type="file"
          multiple
          className="hidden"
          data-testid="file-input"
          onChange={(event) => setFiles([...files, ...Array.from(event.target.files ?? [])])}
        />
        <textarea
          data-testid="composer-input"
          rows={2}
          className="flex-1 resize-none rounded-xl border border-neutral-700 bg-neutral-800 px-3 py-2 text-sm text-neutral-100"
          placeholder={
            detail?.pendingConfirmations.some((c) => c.kind === "question") ? "输入答案…" : "下达任务或继续对话…"
          }
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        {running ? (
          <button
            type="button"
            data-testid="stop-button"
            onClick={() => void stop()}
            className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-500"
          >
            停止
          </button>
        ) : (
          <button
            type="button"
            data-testid="send-button"
            disabled={busy}
            onClick={() => void submit()}
            className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50"
          >
            发送
          </button>
        )}
      </div>
      {conversation && (
        <div className="mt-2 flex items-center gap-3 text-[11px] text-neutral-500">
          <select
            data-testid="model-select"
            className="rounded border border-neutral-700 bg-neutral-800 px-2 py-1 text-[11px] text-neutral-300"
            value={
              conversation.modelProvider && conversation.modelId
                ? `${conversation.modelProvider}/${conversation.modelId}`
                : ""
            }
            onChange={(event) => {
              const [provider, modelId] = event.target.value.split("/");
              void patchConversation(
                conversation.id,
                provider && modelId ? { modelProvider: provider, modelId } : { modelProvider: null, modelId: null },
              );
            }}
          >
            <option value="">默认模型</option>
            {models.map((model) => (
              <option key={`${model.provider}/${model.modelId}`} value={`${model.provider}/${model.modelId}`}>
                {model.displayName}
              </option>
            ))}
          </select>
          <select
            data-testid="permission-select"
            className="rounded border border-neutral-700 bg-neutral-800 px-2 py-1 text-[11px] text-neutral-300"
            value={conversation.permissionMode}
            onChange={(event) => void patchConversation(conversation.id, { permissionMode: event.target.value })}
          >
            <option value="auto">沙盒自动+外向确认</option>
            <option value="never">信任模式（全自动）</option>
            <option value="ask">全部确认</option>
          </select>
        </div>
      )}
    </div>
  );
}

function ConversationView() {
  const detail = useStore((s) => s.detail);
  const live = useStore((s) => s.live);
  const traceRunId = useStore((s) => s.traceRunId);
  const openTrace = useStore((s) => s.openTrace);
  const deleteConversation = useStore((s) => s.deleteConversation);
  const patchConversation = useStore((s) => s.patchConversation);
  const showToast = useStore((s) => s.showToast);
  const bottomRef = useRef<HTMLDivElement>(null);
  const _messageCount = detail?.messages.length ?? 0;
  const _liveText = Object.values(live)
    .map((run) => run.text)
    .join("");

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, []);

  if (!detail) return <div className="flex flex-1 items-center justify-center text-sm text-neutral-600">加载中…</div>;
  const conversation = detail.conversation;
  const activeLive = detail.activeRun ? live[detail.activeRun.id] : undefined;
  const latestRun = detail.runs[0];

  return (
    <main className="relative flex min-w-0 flex-1 flex-col bg-neutral-950">
      <header className="flex items-center gap-3 border-b border-neutral-800 px-4 py-2.5">
        <StatusDot status={conversation.status} />
        <h2 className="truncate text-sm font-medium text-neutral-100" data-testid="conv-title">
          {conversation.title}
        </h2>
        <span className="text-[11px] text-neutral-500">{SOURCE_LABEL[conversation.source]}</span>
        {conversation.repoUrl && <span className="truncate text-[11px] text-neutral-600">{conversation.repoUrl}</span>}
        <div className="ml-auto flex items-center gap-2">
          {latestRun && (
            <button
              type="button"
              data-testid="trace-button"
              onClick={() => openTrace(latestRun.id)}
              className="rounded-lg border border-neutral-700 px-2 py-1 text-[11px] text-neutral-400 hover:bg-neutral-800"
            >
              执行轨迹
            </button>
          )}
          <button
            type="button"
            data-testid="bind-repo"
            onClick={() => {
              const url = window.prompt("绑定 Git 仓库 URL（https，克隆到会话工作区）", conversation.repoUrl ?? "");
              if (url !== null) void patchConversation(conversation.id, { repoUrl: url || null });
            }}
            className="rounded-lg border border-neutral-700 px-2 py-1 text-[11px] text-neutral-400 hover:bg-neutral-800"
          >
            仓库
          </button>
          <button
            type="button"
            data-testid="delete-conv"
            onClick={() => {
              if (window.confirm("删除会话？历史与产物保留在服务器数据目录。")) {
                void deleteConversation(conversation.id).then(() => showToast("会话已删除"));
              }
            }}
            className="rounded-lg border border-neutral-700 px-2 py-1 text-[11px] text-red-400 hover:bg-neutral-800"
          >
            删除
          </button>
        </div>
      </header>
      <div className="flex-1 overflow-y-auto px-6 py-4">
        <div className="mx-auto max-w-3xl">
          {detail.messages.map((message) => (
            <MessageItem key={message.id} message={message} />
          ))}
          {activeLive && <LiveActivity live={activeLive} />}
          {detail.pendingConfirmations.map((confirmation) => (
            <ConfirmationCard key={confirmation.id} confirmation={confirmation} />
          ))}
          <div ref={bottomRef} />
        </div>
      </div>
      <Composer />
      {traceRunId && <TraceDrawer conversationId={conversation.id} runId={traceRunId} />}
    </main>
  );
}

export function ChatApp() {
  const activeId = useStore((s) => s.activeId);
  const newConversation = useStore((s) => s.newConversation);
  return (
    <div className="flex h-screen bg-neutral-950 text-neutral-100">
      <Sidebar />
      {activeId ? (
        <ConversationView />
      ) : (
        <main className="flex flex-1 flex-col items-center justify-center gap-4">
          <p className="text-lg text-neutral-400">你的数字员工已就绪</p>
          <p className="max-w-md text-center text-sm text-neutral-600">
            新建会话下达任务，或在飞书授权群 @ 机器人直接派活。执行过程、确认与产物都在这里。
          </p>
          <button
            type="button"
            data-testid="empty-new-chat"
            onClick={() => void newConversation()}
            className="rounded-lg bg-blue-600 px-5 py-2 text-sm font-medium text-white hover:bg-blue-500"
          >
            新建会话
          </button>
        </main>
      )}
    </div>
  );
}
