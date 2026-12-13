/** 与桌面端一致的 Agent 工作台：会话侧栏 + 48px 顶栏 + 消息工作区 + 底部输入卡片。 */

import {
  Button,
  Card,
  Collapse,
  Drawer,
  Dropdown,
  Form,
  Input,
  Menu,
  Modal,
  Popconfirm,
  Select,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
  Upload,
} from "@arco-design/web-react";
import {
  IconArrowLeft,
  IconArrowUp,
  IconAttachment,
  IconClose,
  IconDelete,
  IconDown,
  IconDownload,
  IconExclamationCircleFill,
  IconFolder,
  IconMenuFold,
  IconMenuUnfold,
  IconMore,
  IconPlus,
  IconSearch,
  IconSettings,
  IconShareAlt,
  IconStop,
} from "@arco-design/web-react/icon";
import type { RunProcessSegment } from "@spcode/shared";
import type { Confirmation, Message, TraceSpan } from "@spcode/shared/superagent";
import { Markdown, RunActivityTimeline } from "@spcode/ui";
import { useEffect, useRef, useState } from "react";
import { client } from "./api";
import { type LiveRun, useStore } from "./store";
import { ThemeToggle, useTheme } from "./theme";

const SOURCE_LABEL: Record<string, string> = {
  web: "Web",
  feishu_group: "飞书群",
  feishu_p2p: "飞书私聊",
};

function StatusDot({ status }: { status: string }) {
  return <span className={`status-dot ${status === "running" ? "running" : status === "waiting" ? "waiting" : ""}`} />;
}

function relativeTime(timestamp: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return "刚刚";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} 小时前`;
  if (seconds < 7 * 86_400) return `${Math.floor(seconds / 86_400)} 天前`;
  return new Date(timestamp).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

function Brand() {
  return (
    <div className="brand">
      <span className="brand-mark">S</span>
      <span className="brand-name">Super Agent</span>
    </div>
  );
}

function UserMenu() {
  const roles = useStore((state) => state.roles);
  const user = useStore((state) => state.user);
  const health = useStore((state) => state.health);
  const logout = useStore((state) => state.logout);
  const name = user?.username ?? (health?.authMode === "device" ? "本机用户" : "账号");
  return (
    <Dropdown
      trigger="click"
      position="br"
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
      <Button data-testid="user-menu" type="text" className="topbar-user-menu">
        <span className="user-avatar">{name.slice(0, 1).toUpperCase()}</span>
        <span className="topbar-user-name">{name}</span>
        <IconDown />
      </Button>
    </Dropdown>
  );
}

function Sidebar() {
  const conversations = useStore((state) => state.conversations);
  const activeId = useStore((state) => state.activeId);
  const select = useStore((state) => state.select);
  const newConversation = useStore((state) => state.newConversation);
  const refreshList = useStore((state) => state.refreshList);
  const deleteConversation = useStore((state) => state.deleteConversation);
  const showToast = useStore((state) => state.showToast);
  const roles = useStore((state) => state.roles);
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem("spcode.superagent.sidebar.collapsed") === "1";
    } catch {
      return false;
    }
  });
  const toggleCollapsed = () => {
    setCollapsed((current) => {
      const next = !current;
      try {
        localStorage.setItem("spcode.superagent.sidebar.collapsed", next ? "1" : "0");
      } catch {
        // 存储不可用时保持当前会话内状态。
      }
      return next;
    });
  };

  return (
    <aside className={`chat-sidebar ${collapsed ? "collapsed" : ""}`}>
      <div className="sidebar-topbar">
        <Brand />
        <Tooltip content={collapsed ? "展开侧栏" : "收起侧栏"}>
          <Button
            data-testid="sidebar-collapse"
            type="text"
            icon={collapsed ? <IconMenuUnfold /> : <IconMenuFold />}
            aria-label={collapsed ? "展开侧栏" : "收起侧栏"}
            onClick={toggleCollapsed}
          />
        </Tooltip>
      </div>
      <div className="sidebar-primary-actions">
        <Tooltip content="新建会话">
          <Button data-testid="new-chat" type="primary" icon={<IconPlus />} onClick={() => void newConversation()}>
            <span className="sidebar-action-label">新建会话</span>
          </Button>
        </Tooltip>
        {roles.includes("admin") && (
          <Tooltip content="系统设置">
            <Button
              data-testid="settings-shortcut"
              className="sidebar-settings-button"
              icon={<IconSettings />}
              aria-label="系统设置"
              onClick={() => {
                location.hash = "#/settings/service";
              }}
            />
          </Tooltip>
        )}
      </div>
      <div className="sidebar-search">
        <Input
          data-testid="conv-search"
          prefix={<IconSearch />}
          placeholder="搜索会话"
          value={query}
          onChange={(value) => {
            setQuery(value);
            void refreshList(value || undefined);
          }}
        />
      </div>
      <div className="sidebar-section-title">
        <span>最近会话</span>
        <span>{conversations.length}</span>
      </div>
      <div className="sidebar-conversations" data-testid="conv-list">
        {conversations.map((conversation) => {
          const preview = conversation.lastMessagePreview ?? "";
          const failed = /fail|error/i.test(conversation.status) || /失败|错误|No API key/i.test(preview);
          return (
            // biome-ignore lint/a11y/useSemanticElements: 行内含嵌套按钮（菜单触发器），原生 button 不能嵌套交互元素；role+键盘事件补齐可访问性
            <div
              key={conversation.id}
              role="button"
              tabIndex={0}
              data-testid={`conv-item-${conversation.id}`}
              className={`conversation-button ${activeId === conversation.id ? "active" : ""}`}
              title={preview ? `${conversation.title}\n${preview}` : conversation.title}
              onClick={() => void select(conversation.id)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  void select(conversation.id);
                }
              }}
            >
              <span className="conversation-glyph">{conversation.title.trim().slice(0, 1) || "新"}</span>
              <span className="conversation-copy">
                <span className="conversation-main-line">
                  <StatusDot status={conversation.status} />
                  <span className="conversation-title">{conversation.title}</span>
                  <span className="conversation-time">{relativeTime(conversation.lastActiveAt)}</span>
                </span>
                <span className="conversation-preview">
                  <span>{SOURCE_LABEL[conversation.source] ?? conversation.source}</span>
                  {!failed && preview ? <span className="conversation-preview-text">{` · ${preview}`}</span> : null}
                  {failed && (
                    <span className="conversation-error" title={preview} role="img" aria-label="执行失败">
                      <IconExclamationCircleFill />
                    </span>
                  )}
                </span>
              </span>
              {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: 事件隔离容器，阻止冒泡到行点击，本身不是控件 */}
              <span className="conversation-actions" onClick={(event) => event.stopPropagation()}>
                <Dropdown
                  trigger="click"
                  position="br"
                  droplist={
                    <Menu
                      onClickMenuItem={(key) => {
                        if (key !== "delete") return;
                        Modal.confirm({
                          title: "删除会话？",
                          content: `「${conversation.title}」将被删除；历史与产物保留在服务器数据目录。`,
                          okText: "删除",
                          cancelText: "取消",
                          okButtonProps: { status: "danger" },
                          onOk: async () => {
                            await deleteConversation(conversation.id);
                            showToast("会话已删除");
                          },
                        });
                      }}
                    >
                      <Menu.Item key="delete" data-testid={`conv-delete-${conversation.id}`}>
                        <span className="conversation-menu-delete">
                          <IconDelete /> 删除会话
                        </span>
                      </Menu.Item>
                    </Menu>
                  }
                >
                  <button
                    type="button"
                    className="conversation-menu-trigger"
                    data-testid={`conv-menu-${conversation.id}`}
                    aria-label={`会话操作：${conversation.title}`}
                  >
                    <IconMore />
                  </button>
                </Dropdown>
              </span>
            </div>
          );
        })}
        {!conversations.length && (
          <div className="sidebar-empty">
            <span>还没有会话</span>
            <small>从下方新建一个任务</small>
          </div>
        )}
      </div>
    </aside>
  );
}

function WorkspaceTopbar({ title = "Agent 工作台" }: { title?: string }) {
  return (
    <header className="workspace-topbar">
      <div className="workspace-breadcrumb">
        <span>{title}</span>
      </div>
      <div className="topbar-actions">
        <ThemeToggle />
        <UserMenu />
      </div>
    </header>
  );
}

function EmptyWorkspace({ onCreate }: { onCreate: () => void }) {
  return (
    <main className="workspace-main">
      <WorkspaceTopbar />
      <div className="empty-workspace">
        <div className="empty-hero">
          <div className="empty-logo">S</div>
          <h1>今天想处理什么？</h1>
          <p>直接描述目标，Super Agent 会执行任务、请求必要确认并交付结果。</p>
          <Button data-testid="empty-new-chat" type="primary" size="large" icon={<IconPlus />} onClick={onCreate}>
            新建会话
          </Button>
        </div>
        <div className="empty-capabilities">
          <div>
            <strong>调研与写作</strong>
            <span>整理资料、生成报告与方案</span>
          </div>
          <div>
            <strong>代码与文件</strong>
            <span>处理仓库、脚本和交付产物</span>
          </div>
          <div>
            <strong>飞书协作</strong>
            <span>在授权群或私聊中直接派活</span>
          </div>
        </div>
      </div>
    </main>
  );
}

function EmptyConversation() {
  return (
    <div className="empty-conversation">
      <div className="empty-logo">S</div>
      <h1>开始一个新任务</h1>
      <p>在下方输入目标。Enter 发送，Shift + Enter 换行。</p>
    </div>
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
      className={`confirmation-card ${confirmation.kind === "question" ? "question" : ""}`}
      title={confirmation.kind === "permission" ? "需要你的确认" : "需要补充信息"}
    >
      {confirmation.kind === "permission" ? (
        <>
          <div className="confirmation-summary">
            <strong>{payload.toolName ?? "操作"}</strong>
            <Tag color={payload.risk === "danger" ? "red" : "gold"}>
              {payload.risk === "danger" ? "高风险" : "外向动作"}
            </Tag>
          </div>
          {command && <pre className="command-block">{command}</pre>}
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
    <div className="artifact-list">
      {artifactIds.map((id) => {
        const artifact = artifacts.find((item) => item.id === id);
        if (!artifact) return null;
        return (
          <div key={id} className="artifact-row" data-testid={`artifact-${id}`}>
            <span className="artifact-icon">
              <IconFolder />
            </span>
            <div className="artifact-copy">
              <strong>{artifact.name}</strong>
              <span>{(artifact.size / 1024).toFixed(1)} KB</span>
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
        );
      })}
    </div>
  );
}

function MessageItem({
  message,
  process,
}: {
  message: Message;
  process?: { segments: RunProcessSegment[]; startedAt?: number };
}) {
  const { theme } = useTheme();
  if (message.role === "user") {
    return (
      <div className="message-row user" data-testid={`message-${message.id}`}>
        <div className="user-bubble">
          <p>{message.content.text}</p>
          {message.content.attachments?.map((attachment) =>
            attachment.mimeType.startsWith("image/") && attachment.url ? (
              <a
                key={attachment.url}
                href={attachment.url}
                target="_blank"
                rel="noreferrer"
                className="message-attachment-image"
                aria-label={`查看图片 ${attachment.name}`}
              >
                <img src={attachment.url} alt={attachment.name} loading="lazy" />
              </a>
            ) : (
              <span key={attachment.url ?? attachment.name} className="message-attachment">
                📎 {attachment.name}
              </span>
            ),
          )}
        </div>
      </div>
    );
  }
  if (message.kind === "activity") {
    return (
      <div className="activity-line" data-testid={`message-${message.id}`}>
        <span>⚙</span>
        <span>{message.content.activity?.summary}</span>
        <span>{((message.content.activity?.durationMs ?? 0) / 1000).toFixed(1)}s</span>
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
    const failed = /失败|错误|中断/.test(message.content.text ?? "");
    return (
      <div className={`notice-message ${failed ? "error" : ""}`} data-testid={`message-${message.id}`}>
        {message.content.text}
      </div>
    );
  }
  return (
    <div className="assistant-message" data-testid={`message-${message.id}`}>
      <span className="assistant-avatar">S</span>
      <div className="assistant-content">
        {process?.segments.length ? (
          <RunActivityTimeline
            segments={process.segments}
            active={false}
            startedAt={process.startedAt}
            themeBase={theme}
          />
        ) : (
          <Markdown text={message.content.text ?? ""} themeBase={theme} />
        )}
      </div>
    </div>
  );
}

function LiveActivity({ live }: { live: LiveRun }) {
  const { theme } = useTheme();
  return (
    <div className="live-activity" data-testid="live-activity">
      <RunActivityTimeline
        segments={live.segments}
        active
        progressSegment={live.segments[live.segments.length - 1]}
        startedAt={live.startedAt}
        themeBase={theme}
      />
      {live.notices.map((notice) => (
        <div key={notice.id} className={`plugin-notice ${notice.level ?? "info"}`} data-testid="plugin-notice">
          {notice.text}
        </div>
      ))}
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
      width={520}
      title={
        <span className="drawer-title">
          执行轨迹 <code>{runId.slice(0, 16)}</code>
        </span>
      }
      footer={null}
      onCancel={() => openTrace(null)}
      closeIcon={<IconClose data-testid="trace-close" aria-label="关闭执行轨迹" />}
    >
      <div data-testid="trace-panel" className="trace-panel">
        {spans.length ? (
          <Collapse>
            {spans.map((span) => (
              <Collapse.Item
                key={span.spanId}
                name={span.spanId}
                header={
                  <span className="trace-row">
                    <time>{new Date(span.ts).toLocaleTimeString()}</time>
                    <strong>{span.stage}</strong>
                    <span>{span.event}</span>
                    {span.durationMs !== undefined && <small>{span.durationMs}ms</small>}
                  </span>
                }
              >
                <pre className="trace-data">{JSON.stringify(span.data ?? {}, null, 2)}</pre>
              </Collapse.Item>
            ))}
          </Collapse>
        ) : (
          <div className="empty-inline">暂无轨迹</div>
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
  const showToast = useStore((state) => state.showToast);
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
    <div className="composer-shell">
      <div className="composer-card">
        {files.length > 0 && (
          <div className="composer-files">
            {files.map((file, index) => (
              <Tag
                key={`${file.name}-${file.size}-${file.lastModified}`}
                closable
                onClose={() => setFiles(files.filter((_, i) => i !== index))}
              >
                📎 {file.name}
              </Tag>
            ))}
          </div>
        )}
        <Input.TextArea
          data-testid="composer-input"
          autoSize={{ minRows: 2, maxRows: 6 }}
          className="composer-input"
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
        <div className="composer-toolbar">
          <div className="composer-secondary-actions">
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
              onChange={(items) =>
                setFiles(items.map((item) => item.originFile).filter((file): file is File => !!file))
              }
            >
              <Button data-testid="attach-button" type="text" icon={<IconAttachment />} aria-label="添加附件" />
            </Upload>
            {conversation && (
              <>
                <Select
                  data-testid="permission-select"
                  size="small"
                  className="composer-select"
                  value={conversation.permissionMode}
                  triggerProps={{ popupStyle: { minWidth: 240 } }}
                  onChange={(value) => void patchConversation(conversation.id, { permissionMode: String(value) })}
                  options={[
                    { value: "auto", label: "沙盒自动 + 外向确认" },
                    { value: "never", label: "信任模式" },
                    { value: "ask", label: "全部确认" },
                  ]}
                />
                <Select
                  data-testid="model-select"
                  size="small"
                  className="composer-select model"
                  value={
                    conversation.modelProvider && conversation.modelId
                      ? `${conversation.modelProvider}/${conversation.modelId}`
                      : ""
                  }
                  showSearch
                  triggerProps={{ popupStyle: { minWidth: 360, maxWidth: 520 } }}
                  renderFormat={(option) => {
                    const raw = String((option as { value?: unknown } | null)?.value ?? "");
                    const found = models.find((model) => `${model.provider}/${model.modelId}` === raw);
                    return found ? found.displayName : "默认模型";
                  }}
                  onChange={(value) => {
                    const raw = String(value ?? "");
                    const separator = raw.indexOf("/");
                    const provider = separator > 0 ? raw.slice(0, separator) : "";
                    const modelId = separator > 0 ? raw.slice(separator + 1) : "";
                    void patchConversation(
                      conversation.id,
                      provider && modelId
                        ? { modelProvider: provider, modelId }
                        : { modelProvider: null, modelId: null },
                    ).catch((error) => showToast(error instanceof Error ? error.message : String(error)));
                  }}
                  options={[
                    { value: "", label: "默认模型" },
                    ...models.map((model) => ({
                      value: `${model.provider}/${model.modelId}`,
                      label: `${model.provider} · ${model.displayName}（${model.modelId}）`,
                    })),
                  ]}
                />
              </>
            )}
          </div>
          <div className="composer-primary-actions">
            {running ? (
              <Button
                data-testid="stop-button"
                shape="round"
                status="danger"
                icon={<IconStop />}
                aria-label="停止"
                onClick={() => void stop()}
              />
            ) : (
              <Button
                data-testid="send-button"
                className="composer-send"
                shape="round"
                type="primary"
                loading={busy}
                icon={<IconArrowUp />}
                aria-label="发送"
                onClick={() => void submit()}
              />
            )}
          </div>
        </div>
      </div>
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
    .map((run) => run.segments.flatMap((s) => (s.kind === "text" ? [s.text] : [])).join(""))
    .join("");

  useEffect(() => {
    if (messageCount >= 0 || liveText) bottomRef.current?.scrollIntoView({ block: "end" });
  }, [messageCount, liveText]);

  if (!detail) {
    return (
      <main className="workspace-main">
        <WorkspaceTopbar title="加载会话" />
        <div className="empty-inline" data-testid="detail-loading">
          <Spin tip="加载会话中…" />
        </div>
      </main>
    );
  }
  const conversation = detail.conversation;
  const activeLive = detail.activeRun ? live[detail.activeRun.id] : undefined;
  const latestRun = detail.runs[0];
  // 历史轮次过程：activity.segments 与 assistant 正文按 runId 配对，复用桌面端时间线回放
  const processByRun = new Map<string, { segments: RunProcessSegment[]; startedAt?: number }>();
  for (const message of detail.messages) {
    const segments = message.content.activity?.segments;
    if (message.kind === "activity" && message.runId && segments?.length) {
      processByRun.set(message.runId, {
        segments,
        startedAt: detail.runs.find((r) => r.id === message.runId)?.startedAt ?? undefined,
      });
    }
  }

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
    <main className="workspace-main">
      <header className="workspace-topbar">
        <Button
          data-testid="mobile-conv-list"
          className="mobile-only"
          type="text"
          icon={<IconArrowLeft />}
          onClick={() => void select(null)}
        />
        <div className="workspace-breadcrumb">
          <span>{SOURCE_LABEL[conversation.source] ?? conversation.source}</span>
          <span className="breadcrumb-separator">/</span>
          <strong data-testid="conv-title">{conversation.title}</strong>
          <StatusDot status={conversation.status} />
        </div>
        <div className="topbar-actions">
          {latestRun && (
            <Tooltip content="执行轨迹">
              <Button
                data-testid="trace-button"
                type="text"
                icon={<IconSearch />}
                aria-label="执行轨迹"
                onClick={() => openTrace(latestRun.id)}
              />
            </Tooltip>
          )}
          <Tooltip content="绑定仓库">
            <Button
              data-testid="bind-repo"
              type="text"
              icon={<IconFolder />}
              aria-label="绑定仓库"
              onClick={() => {
                setRepoUrl(conversation.repoUrl ?? "");
                setRepoVisible(true);
              }}
            />
          </Tooltip>
          <Popconfirm
            title="删除会话？"
            content="历史与产物保留在服务器数据目录。"
            onConfirm={async () => {
              await deleteConversation(conversation.id);
              showToast("会话已删除");
            }}
          >
            <Tooltip content="删除会话">
              <Button
                data-testid="delete-conv"
                type="text"
                status="danger"
                icon={<IconDelete />}
                aria-label="删除会话"
              />
            </Tooltip>
          </Popconfirm>
          <ThemeToggle />
          <UserMenu />
        </div>
      </header>
      {conversation.repoUrl && (
        <div className="repo-strip">
          <IconFolder />
          <span>{conversation.repoUrl}</span>
        </div>
      )}
      <div className="messages-scroll">
        <div className="messages-content">
          {!detail.messages.length && !activeLive && <EmptyConversation />}
          {detail.messages.map((message) => {
            if (message.kind === "activity" && message.runId && processByRun.has(message.runId)) return null;
            return (
              <MessageItem
                key={message.id}
                message={message}
                process={message.role === "assistant" && message.runId ? processByRun.get(message.runId) : undefined}
              />
            );
          })}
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
    <div className={`chat-layout ${activeId ? "has-active" : ""}`}>
      <Sidebar />
      {activeId ? <ConversationView /> : <EmptyWorkspace onCreate={() => void newConversation()} />}
    </div>
  );
}
