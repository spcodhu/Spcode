/** Chat-first 主界面：会话列表 + 消息/确认/产物 + Arco 执行轨迹抽屉。 */

import {
  Button,
  Card,
  Collapse,
  Drawer,
  Dropdown,
  Empty,
  Form,
  Input,
  List,
  Menu,
  Modal,
  Popconfirm,
  Select,
  Space,
  Tag,
  Typography,
  Upload,
} from "@arco-design/web-react";
import {
  IconArrowLeft,
  IconAttachment,
  IconDownload,
  IconMore,
  IconPlus,
  IconShareAlt,
  IconStop,
} from "@arco-design/web-react/icon";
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
  return <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${color}`} />;
}

function Sidebar() {
  const conversations = useStore((state) => state.conversations);
  const activeId = useStore((state) => state.activeId);
  const select = useStore((state) => state.select);
  const newConversation = useStore((state) => state.newConversation);
  const refreshList = useStore((state) => state.refreshList);
  const roles = useStore((state) => state.roles);
  const user = useStore((state) => state.user);
  const health = useStore((state) => state.health);
  const logout = useStore((state) => state.logout);
  const [query, setQuery] = useState("");

  return (
    <aside className="chat-sidebar flex shrink-0 flex-col border-r border-neutral-800 bg-neutral-900">
      <div className="flex items-center justify-between px-4 py-3">
        <Typography.Text className="font-semibold">Super Agent</Typography.Text>
        <Button
          data-testid="new-chat"
          type="primary"
          size="small"
          icon={<IconPlus />}
          onClick={() => void newConversation()}
        >
          新会话
        </Button>
      </div>
      <div className="px-3 pb-2">
        <Input
          data-testid="conv-search"
          placeholder="搜索会话"
          value={query}
          onChange={(value) => {
            setQuery(value);
            void refreshList(value || undefined);
          }}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2" data-testid="conv-list">
        <List
          bordered={false}
          split={false}
          dataSource={conversations}
          noDataElement={<Empty description="还没有会话" />}
          render={(conversation) => (
            <List.Item key={conversation.id} className="conversation-list-item">
              <Button
                type={activeId === conversation.id ? "secondary" : "text"}
                data-testid={`conv-item-${conversation.id}`}
                className="conversation-button"
                onClick={() => void select(conversation.id)}
              >
                <div className="flex w-full items-center gap-2">
                  <StatusDot status={conversation.status} />
                  <span className="truncate text-sm">{conversation.title}</span>
                </div>
                <div className="mt-1 flex w-full items-center gap-2 text-[11px] text-neutral-500">
                  <span>{SOURCE_LABEL[conversation.source] ?? conversation.source}</span>
                  {conversation.lastMessagePreview && (
                    <span className="truncate">{conversation.lastMessagePreview}</span>
                  )}
                </div>
              </Button>
            </List.Item>
          )}
        />
      </div>
      <div className="border-t border-neutral-800 p-3">
        <Dropdown
          trigger="click"
          position="top"
          droplist={
            <Menu
              onClickMenuItem={(key) => {
                if (key === "settings") location.hash = "#/settings/service";
                if (key === "logout") void logout();
              }}
            >
              {roles.includes("admin") && (
                <Menu.Item key="settings" data-testid="settings-link">
                  系统设置
                </Menu.Item>
              )}
              {health?.authMode === "account" && (
                <Menu.Item key="logout" data-testid="logout">
                  退出登录
                </Menu.Item>
              )}
            </Menu>
          }
        >
          <Button data-testid="user-menu" type="text" long icon={<IconMore />}>
            {user?.username ?? (health?.authMode === "device" ? "本机用户" : "账号")}
          </Button>
        </Dropdown>
      </div>
    </aside>
  );
}

function ConfirmationCard({ confirmation }: { confirmation: Confirmation }) {
  const decide = useStore((state) => state.decide);
  const [answer, setAnswer] = useState("");
  const payload = confirmation.payload;
  const command =
    payload.args && typeof payload.args === "object" && "command" in (payload.args as Record<string, unknown>)
      ? String((payload.args as Record<string, unknown>).command ?? "")
      : "";

  return (
    <Card
      data-testid={`confirmation-${confirmation.id}`}
      className="my-3 border-amber-700/50 bg-amber-950/30"
      title={confirmation.kind === "permission" ? "需要你的确认" : "需要补充信息"}
    >
      {confirmation.kind === "permission" ? (
        <>
          <Typography.Text className="text-amber-200">
            {payload.toolName ?? "操作"}（{payload.risk === "danger" ? "高风险" : "外向动作"}）
          </Typography.Text>
          {command && (
            <pre className="mt-3 overflow-x-auto rounded bg-neutral-900 p-3 text-xs text-neutral-300">{command}</pre>
          )}
          <Space className="mt-4">
            <Button
              data-testid="approve-button"
              status="success"
              type="primary"
              onClick={() => void decide(confirmation.id, true)}
            >
              同意执行
            </Button>
            <Button data-testid="deny-button" onClick={() => void decide(confirmation.id, false)}>
              拒绝
            </Button>
          </Space>
        </>
      ) : (
        <>
          <Typography.Paragraph>{payload.questions?.[0]?.question ?? "需要你补充信息"}</Typography.Paragraph>
          <Space wrap>
            {(payload.questions?.[0]?.options ?? []).map((option) => (
              <Button
                key={option}
                data-testid={`option-${option}`}
                onClick={() => void decide(confirmation.id, true, { "0": option })}
              >
                {option}
              </Button>
            ))}
          </Space>
          <div className="mt-3 flex gap-2">
            <Input
              data-testid="question-answer"
              placeholder="输入答案"
              value={answer}
              onChange={setAnswer}
              onPressEnter={() => answer.trim() && void decide(confirmation.id, true, { "0": answer })}
            />
            <Button
              data-testid="question-submit"
              type="primary"
              disabled={!answer.trim()}
              onClick={() => void decide(confirmation.id, true, { "0": answer })}
            >
              回答
            </Button>
          </div>
        </>
      )}
    </Card>
  );
}

function ArtifactChips({ artifactIds }: { artifactIds: string[] }) {
  const artifacts = useStore((state) => state.detail?.artifacts ?? []);
  const showToast = useStore((state) => state.showToast);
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
    <div className="my-2 grid gap-2 sm:grid-cols-2">
      {artifactIds.map((id) => {
        const artifact = artifacts.find((item) => item.id === id);
        if (!artifact) return null;
        return (
          <Card key={id} size="small" data-testid={`artifact-${id}`}>
            <div className="flex min-w-0 items-center gap-2">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm">{artifact.name}</div>
                <Typography.Text type="secondary" className="text-xs">
                  {(artifact.size / 1024).toFixed(1)} KB
                </Typography.Text>
              </div>
              <Button
                data-testid={`download-${id}`}
                href={client.artifactDownloadUrl(id)}
                type="text"
                icon={<IconDownload />}
                aria-label={`下载 ${artifact.name}`}
              >
                下载
              </Button>
              <Button
                data-testid={`share-${id}`}
                type="text"
                icon={<IconShareAlt />}
                onClick={() => void share(id)}
                aria-label={`分享 ${artifact.name}`}
              >
                分享
              </Button>
            </div>
          </Card>
        );
      })}
    </div>
  );
}

function MessageItem({ message }: { message: Message }) {
  if (message.role === "user") {
    return (
      <div className="mb-4 flex justify-end" data-testid={`message-${message.id}`}>
        <div className="max-w-[85%] rounded-2xl bg-blue-600 px-4 py-2.5 text-sm text-white">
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
    <div className="mb-4 max-w-[90%]" data-testid={`message-${message.id}`}>
      <div className="prose-invert rounded-2xl bg-neutral-800 px-4 py-2.5 text-sm text-neutral-100">
        <Markdown text={message.content.text ?? ""} themeBase="dark" />
      </div>
    </div>
  );
}

function LiveActivity({ live }: { live: LiveRun }) {
  return (
    <div className="mb-4 max-w-[90%]" data-testid="live-activity">
      {live.tools.length > 0 && (
        <Card size="small" className="mb-2">
          {live.tools.map((tool) => (
            <div key={tool.id} className="flex items-center gap-2 py-1 text-xs">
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
        </Card>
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
  const openTrace = useStore((state) => state.openTrace);
  const [spans, setSpans] = useState<TraceSpan[]>([]);
  useEffect(() => {
    void client
      .runTrace(conversationId, runId)
      .then((result) => setSpans(result.spans))
      .catch(() => setSpans([]));
  }, [conversationId, runId]);

  return (
    <Drawer
      visible
      width={480}
      title={`执行轨迹 · ${runId.slice(0, 12)}`}
      footer={null}
      onCancel={() => openTrace(null)}
      closable={false}
    >
      <div data-testid="trace-panel">
        <Button data-testid="trace-close" className="mb-3" onClick={() => openTrace(null)}>
          关闭
        </Button>
        {spans.length ? (
          <Collapse>
            {spans.map((span) => (
              <Collapse.Item
                key={span.spanId}
                name={span.spanId}
                header={
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      className={`text-[10px] ${span.level === "error" ? "text-red-400" : span.level === "warn" ? "text-amber-400" : "text-neutral-500"}`}
                    >
                      {new Date(span.ts).toLocaleTimeString()}
                    </span>
                    <span className="text-xs font-medium">{span.stage}</span>
                    <span className="truncate text-xs text-neutral-500">{span.event}</span>
                    {span.durationMs !== undefined && (
                      <span className="text-[10px] text-neutral-600">{span.durationMs}ms</span>
                    )}
                  </span>
                }
              >
                <pre className="overflow-x-auto rounded bg-neutral-950 p-2 text-[10px] text-neutral-400">
                  {JSON.stringify(span.data ?? {}, null, 2)}
                </pre>
              </Collapse.Item>
            ))}
          </Collapse>
        ) : (
          <Empty description="暂无轨迹" />
        )}
      </div>
    </Drawer>
  );
}

function Composer() {
  const send = useStore((state) => state.send);
  const stop = useStore((state) => state.stop);
  const detail = useStore((state) => state.detail);
  const models = useStore((state) => state.models);
  const patchConversation = useStore((state) => state.patchConversation);
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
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
        <Space wrap className="mb-2">
          {files.map((file, index) => (
            <Tag
              key={`${file.name}-${file.size}-${file.lastModified}`}
              closable
              onClose={() => setFiles(files.filter((_, i) => i !== index))}
            >
              📎 {file.name}
            </Tag>
          ))}
        </Space>
      )}
      <div className="flex items-end gap-2">
        <Upload
          data-testid="file-input"
          multiple
          autoUpload={false}
          showUploadList={false}
          fileList={files.map((file) => ({
            uid: `${file.name}-${file.size}-${file.lastModified}`,
            name: file.name,
            originFile: file,
            status: "init" as const,
          }))}
          onChange={(items) => setFiles(items.map((item) => item.originFile).filter((file): file is File => !!file))}
        >
          <Button data-testid="attach-button" icon={<IconAttachment />} aria-label="添加附件" />
        </Upload>
        <Input.TextArea
          data-testid="composer-input"
          autoSize={{ minRows: 2, maxRows: 6 }}
          className="flex-1"
          placeholder={
            detail?.pendingConfirmations.some((item) => item.kind === "question") ? "输入答案…" : "下达任务或继续对话…"
          }
          value={text}
          onChange={setText}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        {running ? (
          <Button
            data-testid="stop-button"
            type="primary"
            status="danger"
            icon={<IconStop />}
            onClick={() => void stop()}
          >
            停止
          </Button>
        ) : (
          <Button data-testid="send-button" type="primary" loading={busy} onClick={() => void submit()}>
            发送
          </Button>
        )}
      </div>
      {conversation && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Select
            data-testid="model-select"
            size="small"
            className="min-w-36"
            value={
              conversation.modelProvider && conversation.modelId
                ? `${conversation.modelProvider}/${conversation.modelId}`
                : ""
            }
            onChange={(value) => {
              const [provider, modelId] = String(value ?? "").split("/");
              void patchConversation(
                conversation.id,
                provider && modelId ? { modelProvider: provider, modelId } : { modelProvider: null, modelId: null },
              );
            }}
            options={[
              { value: "", label: "默认模型" },
              ...models.map((model) => ({ value: `${model.provider}/${model.modelId}`, label: model.displayName })),
            ]}
          />
          <Select
            data-testid="permission-select"
            size="small"
            className="min-w-44"
            value={conversation.permissionMode}
            onChange={(value) => void patchConversation(conversation.id, { permissionMode: String(value) })}
            options={[
              { value: "auto", label: "沙盒自动+外向确认" },
              { value: "never", label: "信任模式（全自动）" },
              { value: "ask", label: "全部确认" },
            ]}
          />
        </div>
      )}
    </div>
  );
}

function ConversationView() {
  const detail = useStore((state) => state.detail);
  const live = useStore((state) => state.live);
  const traceRunId = useStore((state) => state.traceRunId);
  const openTrace = useStore((state) => state.openTrace);
  const select = useStore((state) => state.select);
  const deleteConversation = useStore((state) => state.deleteConversation);
  const patchConversation = useStore((state) => state.patchConversation);
  const showToast = useStore((state) => state.showToast);
  const [repoVisible, setRepoVisible] = useState(false);
  const [repoUrl, setRepoUrl] = useState("");
  const [savingRepo, setSavingRepo] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const messageCount = detail?.messages.length ?? 0;
  const liveText = Object.values(live)
    .map((run) => run.text)
    .join("");

  useEffect(() => {
    if (messageCount >= 0 || liveText) bottomRef.current?.scrollIntoView({ block: "end" });
  }, [messageCount, liveText]);

  if (!detail) {
    return (
      <main className="chat-main flex min-w-0 flex-1 items-center justify-center">
        <Typography.Text type="secondary">加载中…</Typography.Text>
      </main>
    );
  }
  const conversation = detail.conversation;
  const activeLive = detail.activeRun ? live[detail.activeRun.id] : undefined;
  const latestRun = detail.runs[0];

  const saveRepo = async () => {
    setSavingRepo(true);
    try {
      await patchConversation(conversation.id, { repoUrl: repoUrl.trim() || null });
      setRepoVisible(false);
      showToast("仓库设置已保存");
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingRepo(false);
    }
  };

  return (
    <main className="chat-main relative flex min-w-0 flex-1 flex-col bg-neutral-950">
      <header className="conversation-header flex items-center gap-3 border-b border-neutral-800 px-4 py-2.5">
        <Button
          data-testid="mobile-conv-list"
          className="mobile-only"
          type="text"
          icon={<IconArrowLeft />}
          onClick={() => void select(null)}
        />
        <StatusDot status={conversation.status} />
        <div className="min-w-0 flex-1">
          <Typography.Title heading={6} data-testid="conv-title" ellipsis>
            {conversation.title}
          </Typography.Title>
          <Space size="small">
            <Tag size="small">{SOURCE_LABEL[conversation.source]}</Tag>
            {conversation.repoUrl && (
              <Typography.Text type="secondary" ellipsis className="max-w-64 text-xs">
                {conversation.repoUrl}
              </Typography.Text>
            )}
          </Space>
        </div>
        <Space className="conversation-actions">
          {latestRun && (
            <Button data-testid="trace-button" size="small" onClick={() => openTrace(latestRun.id)}>
              执行轨迹
            </Button>
          )}
          <Button
            data-testid="bind-repo"
            size="small"
            onClick={() => {
              setRepoUrl(conversation.repoUrl ?? "");
              setRepoVisible(true);
            }}
          >
            仓库
          </Button>
          <Popconfirm
            title="删除会话？"
            content="历史与产物保留在服务器数据目录。"
            onConfirm={async () => {
              await deleteConversation(conversation.id);
              showToast("会话已删除");
            }}
          >
            <Button data-testid="delete-conv" size="small" status="danger">
              删除
            </Button>
          </Popconfirm>
        </Space>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6">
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

      <Modal
        title="绑定 Git 仓库"
        visible={repoVisible}
        onCancel={() => setRepoVisible(false)}
        unmountOnExit
        footer={
          <Space>
            <Button onClick={() => setRepoVisible(false)}>取消</Button>
            <Button data-testid="save-repo" type="primary" loading={savingRepo} onClick={() => void saveRepo()}>
              保存
            </Button>
          </Space>
        }
      >
        <Form layout="vertical">
          <Form.Item label="仓库 URL" help="使用 HTTPS URL；留空可解除绑定。仓库会克隆到会话工作区。">
            <Input
              data-testid="repo-url-input"
              placeholder="https://github.com/owner/repo.git"
              value={repoUrl}
              onChange={setRepoUrl}
            />
          </Form.Item>
        </Form>
      </Modal>
    </main>
  );
}

export function ChatApp() {
  const activeId = useStore((state) => state.activeId);
  const newConversation = useStore((state) => state.newConversation);
  return (
    <div className={`chat-layout flex h-screen bg-neutral-950 text-neutral-100 ${activeId ? "has-active" : ""}`}>
      <Sidebar />
      {activeId ? (
        <ConversationView />
      ) : (
        <main className="chat-empty flex min-w-0 flex-1 flex-col items-center justify-center gap-4 px-6">
          <Empty description="你的数字员工已就绪" />
          <Typography.Paragraph type="secondary" className="max-w-md text-center">
            新建会话下达任务，或在飞书授权群 @ 机器人直接派活。执行过程、确认与产物都在这里。
          </Typography.Paragraph>
          <Button
            data-testid="empty-new-chat"
            type="primary"
            size="large"
            icon={<IconPlus />}
            onClick={() => void newConversation()}
          >
            新建会话
          </Button>
        </main>
      )}
    </div>
  );
}
