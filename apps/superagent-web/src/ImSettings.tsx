import {
  Alert,
  Badge,
  Button,
  Collapse,
  Empty,
  Form,
  Input,
  List,
  Modal,
  Popconfirm,
  Select,
  Space,
  Switch,
  Tag,
  Tooltip,
  Typography,
} from "@arco-design/web-react";
import { IconClose, IconInfo, IconPlus, IconRefresh } from "@arco-design/web-react/icon";
import { ControlApiError, type ImChatMember, type ImChatOption } from "@spcode/shared/control-client";
import { type ReactElement, useCallback, useEffect, useMemo, useState } from "react";
import { client } from "./api";
import { readCache, refreshCache, SETTINGS_KEYS } from "./settings-cache";
import { SettingsPageHeader, SettingsPanel, SettingsSkeleton } from "./settings-ui";
import { useStore } from "./store";

const CHAT_ID = /^oc_[A-Za-z0-9_-]+$/;
const OPEN_ID = /^ou_[A-Za-z0-9_-]+$/;

type ImStatus = Awaited<ReturnType<typeof client.adminImStatus>>;
type UnauthorizedEvent = ImStatus["recentUnauthorized"][number];
type SecretKey = "SPCODE_FEISHU_APP_ID" | "SPCODE_FEISHU_APP_SECRET" | "SPCODE_FEISHU_BOT_OPEN_ID";

/** 缓存载荷：连接状态 + 密钥配置标记 + 免@开关；白名单从 status 派生。 */
interface ImCache {
  status: ImStatus;
  credentials: Record<string, boolean>;
  receiveAllGroupMessages: boolean;
}

function errorMessage(error: unknown): string {
  if (error instanceof ControlApiError && error.code === "SCOPE_MISSING") {
    return `飞书缺少所需权限（scope）：${error.message}`;
  }
  if (error instanceof ControlApiError && error.code === "IM_UNAVAILABLE") {
    return `飞书群目录暂不可用：${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

function unique(items: string[]): string[] {
  return [...new Set(items)];
}

export function ImSection() {
  const showToast = useStore((state) => state.showToast);
  // 有缓存时首帧直接渲染缓存内容，后台刷新回填；无缓存才显示骨架屏
  const cached = readCache<ImCache>(SETTINGS_KEYS.im);
  const [status, setStatus] = useState<ImStatus | null>(cached?.status ?? null);
  const [credentials, setCredentials] = useState<Record<string, boolean>>(cached?.credentials ?? {});
  const [allowedChats, setAllowedChats] = useState<string[]>(cached?.status.allowedChats ?? []);
  const [authorizedOperators, setAuthorizedOperators] = useState<string[]>(cached?.status.authorizedOperators ?? []);
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(!cached);
  const [savingAllowlist, setSavingAllowlist] = useState(false);
  const [receiveAll, setReceiveAll] = useState(cached?.receiveAllGroupMessages ?? false);
  const [savingReceiveAll, setSavingReceiveAll] = useState(false);
  const [chatNames, setChatNames] = useState<Record<string, string>>({});
  const [operatorNames, setOperatorNames] = useState<Record<string, string>>({});
  const [resolvedEvents, setResolvedEvents] = useState<Set<string>>(new Set());

  const [secretVisible, setSecretVisible] = useState(false);
  const [secretValues, setSecretValues] = useState({ appId: "", appSecret: "", botOpenId: "" });
  const [savingSecrets, setSavingSecrets] = useState(false);

  const [testVisible, setTestVisible] = useState(false);
  const [testChatId, setTestChatId] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const [chatVisible, setChatVisible] = useState(false);
  const [chatOptions, setChatOptions] = useState<ImChatOption[]>([]);
  const [selectedChats, setSelectedChats] = useState<string[]>([]);
  const [manualChat, setManualChat] = useState("");
  const [chatError, setChatError] = useState("");
  const [chatFormError, setChatFormError] = useState("");

  const [operatorVisible, setOperatorVisible] = useState(false);
  const [memberGroup, setMemberGroup] = useState("");
  const [members, setMembers] = useState<ImChatMember[]>([]);
  const [selectedOperators, setSelectedOperators] = useState<string[]>([]);
  const [manualOperator, setManualOperator] = useState("");
  const [operatorError, setOperatorError] = useState("");
  const [operatorFormError, setOperatorFormError] = useState("");

  const load = useCallback(async () => {
    try {
      const data = await refreshCache(SETTINGS_KEYS.im, async () => {
        const [nextStatus, config] = await Promise.all([client.adminImStatus(), client.adminConfig()]);
        return {
          status: nextStatus,
          credentials: config.credentials,
          receiveAllGroupMessages: config.receiveAllGroupMessages,
        };
      });
      setStatus(data.status);
      setAllowedChats(data.status.allowedChats ?? []);
      setAuthorizedOperators(data.status.authorizedOperators ?? []);
      setCredentials(data.credentials);
      setReceiveAll(data.receiveAllGroupMessages);
      setLoadError("");
    } catch (error) {
      setLoadError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const enabled = !!status?.enabled;
  const connected = !!status?.connected;
  useEffect(() => {
    if (!enabled || connected) return;
    const timer = setInterval(() => {
      void client
        .adminImStatus()
        .then(setStatus)
        .catch(() => {});
    }, 1000);
    return () => clearInterval(timer);
  }, [connected, enabled]);

  useEffect(() => {
    if (!connected) return;
    let active = true;
    void client
      .adminImOptions()
      .then((result) => {
        if (!active) return;
        setChatOptions(result.chats);
        setChatNames((current) => ({
          ...current,
          ...Object.fromEntries(result.chats.map((chat) => [chat.chatId, chat.name])),
        }));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [connected]);

  const persistAllowlist = useCallback(
    async (chats: string[], operators: string[], message = "授权白名单已保存") => {
      setSavingAllowlist(true);
      try {
        await client.adminPutConfig({ allowedChats: unique(chats), authorizedOperators: unique(operators) });
        showToast(message);
        await load();
      } catch (error) {
        showToast(errorMessage(error));
      } finally {
        setSavingAllowlist(false);
      }
    },
    [load, showToast],
  );

  const toggleReceiveAll = useCallback(
    async (value: boolean) => {
      setSavingReceiveAll(true);
      try {
        await client.adminPutConfig({ receiveAllGroupMessages: value });
        setReceiveAll(value);
        showToast(value ? "已开启免@接收（需飞书敏感权限生效）" : "已关闭免@接收");
        await load();
      } catch (error) {
        showToast(errorMessage(error));
      } finally {
        setSavingReceiveAll(false);
      }
    },
    [load, showToast],
  );

  const saveSecrets = async () => {
    const patch: Partial<Record<SecretKey, { value: string }>> = {};
    if (secretValues.appId.trim()) patch.SPCODE_FEISHU_APP_ID = { value: secretValues.appId.trim() };
    if (secretValues.appSecret.trim()) patch.SPCODE_FEISHU_APP_SECRET = { value: secretValues.appSecret.trim() };
    if (secretValues.botOpenId.trim()) patch.SPCODE_FEISHU_BOT_OPEN_ID = { value: secretValues.botOpenId.trim() };
    if (!Object.keys(patch).length) {
      showToast("没有需要保存的密钥；留空会保留原值");
      return;
    }
    setSavingSecrets(true);
    try {
      await client.adminSecrets(patch);
      setSecretValues({ appId: "", appSecret: "", botOpenId: "" });
      setSecretVisible(false);
      showToast("密钥已保存（只写不回显）");
      await load();
    } catch (error) {
      showToast(errorMessage(error));
    } finally {
      setSavingSecrets(false);
    }
  };

  const clearSecret = async (key: SecretKey) => {
    try {
      await client.adminSecrets({ [key]: { clear: true } });
      showToast("密钥已清除");
      await load();
    } catch (error) {
      showToast(errorMessage(error));
    }
  };

  const sendTest = async () => {
    const chatId = testChatId.trim();
    if (!CHAT_ID.test(chatId)) {
      setTestResult({ ok: false, text: "请输入合法的群 chatId（oc_...）" });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const result = await client.adminImTest(chatId);
      setTestResult({
        ok: result.ok,
        text: result.ok
          ? `测试消息已发送${result.messageId ? `：${result.messageId}` : ""}`
          : `发送失败：${result.error}`,
      });
    } catch (error) {
      setTestResult({ ok: false, text: errorMessage(error) });
    } finally {
      setTesting(false);
    }
  };

  const loadChatOptions = async () => {
    setChatError("");
    try {
      const result = await client.adminImOptions();
      setChatOptions(result.chats);
      setChatNames((current) => ({
        ...current,
        ...Object.fromEntries(result.chats.map((chat) => [chat.chatId, chat.name])),
      }));
    } catch (error) {
      setChatOptions([]);
      setChatError(errorMessage(error));
    }
  };

  const openChatModal = () => {
    setSelectedChats([]);
    setManualChat("");
    setChatFormError("");
    setChatVisible(true);
    void loadChatOptions();
  };

  useEffect(() => {
    if (!operatorVisible || !memberGroup) return;
    let active = true;
    setMembers([]);
    setOperatorError("");
    void client
      .adminImChatMembers(memberGroup)
      .then((result) => {
        if (!active) return;
        setMembers(result.members);
        setOperatorNames((current) => ({
          ...current,
          ...Object.fromEntries(result.members.map((member) => [member.openId, member.name])),
        }));
      })
      .catch((error) => {
        if (active) setOperatorError(errorMessage(error));
      });
    return () => {
      active = false;
    };
  }, [memberGroup, operatorVisible]);

  const openOperatorModal = () => {
    setSelectedOperators([]);
    setManualOperator("");
    setOperatorFormError("");
    setMemberGroup(allowedChats[0] ?? "");
    setOperatorVisible(true);
  };

  const addChats = () => {
    const manual = manualChat.trim();
    if (manual && !CHAT_ID.test(manual)) {
      setChatFormError("手动输入的 chatId 格式不正确，应以 oc_ 开头");
      return;
    }
    const additions = unique([...selectedChats, ...(manual ? [manual] : [])]);
    if (!additions.length) {
      setChatFormError("请选择群或手动输入一个 chatId");
      return;
    }
    setAllowedChats((current) => unique([...current, ...additions]));
    setChatVisible(false);
    showToast("已加入授权群列表，点击“保存白名单”后生效");
  };

  const addOperators = () => {
    const manual = manualOperator.trim();
    if (manual && !OPEN_ID.test(manual)) {
      setOperatorFormError("手动输入的 openId 格式不正确，应以 ou_ 开头");
      return;
    }
    const additions = unique([...selectedOperators, ...(manual ? [manual] : [])]);
    if (!additions.length) {
      setOperatorFormError("请选择成员或手动输入一个 openId");
      return;
    }
    setAuthorizedOperators((current) => unique([...current, ...additions]));
    setOperatorVisible(false);
    showToast("已加入授权操作人列表，点击“保存白名单”后生效");
  };

  const allowOne = async (event: UnauthorizedEvent) => {
    const nextChats = event.chatType === "group" ? unique([...allowedChats, event.chatId]) : [...allowedChats];
    const nextOperators = unique([...authorizedOperators, event.operatorOpenId]);
    await persistAllowlist(
      nextChats,
      nextOperators,
      event.chatType === "p2p" ? "私聊操作人已加白（未修改授权群）" : "授权群与操作人已加白",
    );
    setResolvedEvents((current) => new Set([...current, event.eventId]));
  };

  const secretCards = [
    { key: "app-id", label: "App ID", configured: !!credentials.feishu },
    { key: "app-secret", label: "App Secret", configured: !!credentials.feishu },
    { key: "bot-open-id", label: "Bot Open ID", configured: !!credentials.botIdentity },
  ];
  const unauthorized = useMemo(
    () => (status?.recentUnauthorized ?? []).filter((event) => !resolvedEvents.has(event.eventId)),
    [resolvedEvents, status?.recentUnauthorized],
  );

  return (
    <div data-testid="settings-im">
      <SettingsPageHeader
        title="IM 集成"
        description="管理飞书连接、应用密钥和群聊/私聊授权。接口异常时仍可手动配置。"
        actions={
          <Button
            data-testid="im-test"
            onClick={() => {
              setTestResult(null);
              setTestVisible(true);
            }}
          >
            发送测试消息
          </Button>
        }
      />
      {loadError && (
        <Alert type="error" content={loadError} action={<Button onClick={() => void load()}>重试</Button>} />
      )}

      {loading ? (
        <SettingsSkeleton />
      ) : (
        <>
          <SettingsPanel title="连接状态" description="飞书长连接与授权配置">
            <div className="connection-bar">
              <Badge
                status={status?.connected ? "success" : status?.enabled ? "warning" : "default"}
                text={status?.connected ? "已连接" : status?.enabled ? "已配置，未连接" : "未配置"}
              />
              <Typography.Text type="secondary">
                {status?.connected ? "配置已生效，可以接收和发送消息" : "完成密钥配置后自动建立连接"}
              </Typography.Text>
            </div>
          </SettingsPanel>

          <SettingsPanel title="群消息接收" description="控制是否接收授权群内未@机器人的消息。">
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0">
                <Typography.Text>接收群内所有消息（免@）</Typography.Text>
                <Typography.Paragraph type="secondary" className="mb-0 text-xs">
                  开启后实时接收授权群内所有消息作为背景上下文，仍只响应@消息。需在飞书开放平台申请敏感权限
                  im:message.group_msg（获取群组中所有消息），经企业管理员审批并重新发布应用后生效；未授予时仅@消息可达。
                </Typography.Paragraph>
              </div>
              <Switch
                data-testid="receive-all-group"
                aria-label="接收群内所有消息"
                checked={receiveAll}
                loading={savingReceiveAll}
                onChange={(value) => void toggleReceiveAll(value)}
              />
            </div>
          </SettingsPanel>

          <SettingsPanel
            title="应用密钥"
            description="只写不回显；编辑时留空保留原值。点击状态项可统一维护。"
            extra={
              <Button data-testid="configure-secrets" type="primary" onClick={() => setSecretVisible(true)}>
                配置密钥
              </Button>
            }
          >
            <div className="credential-grid">
              {secretCards.map((item) => (
                <Tag
                  key={item.key}
                  data-testid={`secret-status-${item.key}`}
                  checkable
                  checked={item.configured}
                  onCheck={() => setSecretVisible(true)}
                  className={item.configured ? "secret-tag-configured" : "secret-tag-empty"}
                  icon={<span className={`secret-dot ${item.configured ? "configured" : ""}`} />}
                >
                  {item.label} · {item.configured ? "已配置" : "未配置"}
                </Tag>
              ))}
            </div>
          </SettingsPanel>

          <div className="authorization-grid">
            <SettingsPanel title="授权群" description="决定哪些群可以 @ 机器人派活。">
              <div data-testid="allowed-chats" className="mb-3 flex min-h-8 flex-wrap gap-2">
                {allowedChats.map((chatId) => (
                  <Tag key={chatId} data-testid={`allowed-chat-${chatId}`} className="allowlist-tag">
                    <span>{chatNames[chatId] ? `${chatNames[chatId]} · ${chatId}` : chatId}</span>
                    <Popconfirm
                      title="移除这个授权群？"
                      onConfirm={() => setAllowedChats(allowedChats.filter((id) => id !== chatId))}
                    >
                      <Button type="text" size="mini" aria-label={`移除授权群 ${chatId}`} icon={<IconClose />} />
                    </Popconfirm>
                  </Tag>
                ))}
                {!allowedChats.length && <Typography.Text type="secondary">尚未添加授权群</Typography.Text>}
              </div>
              <Button data-testid="add-allowed-chat" icon={<IconPlus />} onClick={openChatModal}>
                添加授权群
              </Button>
            </SettingsPanel>

            <SettingsPanel
              title="授权操作人"
              description="管理可同时发起群聊与私聊任务的用户。"
              extra={
                <Tooltip content="列表中的用户同时获得群聊 @ 与私聊两种派活权限；私聊授权复用此列表，不需要第二个名单。">
                  <button type="button" className="info-hint" aria-label="授权操作人说明">
                    <IconInfo />
                  </button>
                </Tooltip>
              }
            >
              <div data-testid="authorized-operators" className="mb-3 flex min-h-8 flex-wrap gap-2">
                {authorizedOperators.map((openId) => (
                  <Tag key={openId} data-testid={`authorized-operator-${openId}`} className="allowlist-tag">
                    <span>{operatorNames[openId] ? `${operatorNames[openId]} · ${openId}` : openId}</span>
                    <Popconfirm
                      title="移除这个授权操作人？"
                      content="群聊 @ 与私聊权限会同时移除。"
                      onConfirm={() => setAuthorizedOperators(authorizedOperators.filter((id) => id !== openId))}
                    >
                      <Button type="text" size="mini" aria-label={`移除授权人 ${openId}`} icon={<IconClose />} />
                    </Popconfirm>
                  </Tag>
                ))}
                {!authorizedOperators.length && <Typography.Text type="secondary">尚未添加授权操作人</Typography.Text>}
              </div>
              <Space wrap>
                <Button data-testid="add-authorized-operator" icon={<IconPlus />} onClick={openOperatorModal}>
                  添加授权人
                </Button>
                <Button
                  data-testid="save-allowlist"
                  type="primary"
                  loading={savingAllowlist}
                  onClick={() => void persistAllowlist(allowedChats, authorizedOperators)}
                >
                  保存白名单
                </Button>
              </Space>
            </SettingsPanel>
          </div>

          <SettingsPanel
            title="最近未授权消息"
            extra={
              <Button icon={<IconRefresh />} onClick={() => void load()}>
                刷新
              </Button>
            }
          >
            <div data-testid="unauthorized-list">
              <List
                dataSource={unauthorized}
                noDataElement={<Empty description="暂无未授权消息" />}
                render={(event) => (
                  <List.Item key={event.eventId} data-testid={`unauthorized-${event.eventId}`}>
                    <div className="flex w-full flex-wrap items-center gap-2">
                      <Badge
                        status={event.chatType === "p2p" ? "processing" : "warning"}
                        text={event.chatType === "p2p" ? "私聊" : "群聊"}
                      />
                      <Typography.Text type="secondary">{new Date(event.receivedAt).toLocaleString()}</Typography.Text>
                      <Typography.Text code>{event.chatId}</Typography.Text>
                      <Typography.Text code>{event.operatorOpenId}</Typography.Text>
                      <Typography.Text className="min-w-40 flex-1" ellipsis>
                        {event.snippet}
                      </Typography.Text>
                      <Button
                        data-testid={`allow-${event.eventId}`}
                        size="small"
                        type="primary"
                        onClick={() => void allowOne(event)}
                      >
                        加白
                      </Button>
                    </div>
                  </List.Item>
                )}
              />
            </div>
          </SettingsPanel>

          <Modal
            title="配置飞书密钥"
            visible={secretVisible}
            onCancel={() => setSecretVisible(false)}
            unmountOnExit
            footer={
              <Space>
                <Button onClick={() => setSecretVisible(false)}>取消</Button>
                <Button
                  data-testid="save-secrets"
                  type="primary"
                  loading={savingSecrets}
                  onClick={() => void saveSecrets()}
                >
                  保存密钥
                </Button>
              </Space>
            }
          >
            <Alert type="info" className="mb-4" content="密钥只写不回显，留空保留原值；可逐项清除。" />
            <Form layout="vertical">
              {(
                [
                  ["appId", "App ID", "feishu-app-id", "SPCODE_FEISHU_APP_ID", "clear-feishu-app-id"],
                  [
                    "appSecret",
                    "App Secret",
                    "feishu-app-secret",
                    "SPCODE_FEISHU_APP_SECRET",
                    "clear-feishu-app-secret",
                  ],
                  [
                    "botOpenId",
                    "Bot Open ID",
                    "feishu-bot-open-id",
                    "SPCODE_FEISHU_BOT_OPEN_ID",
                    "clear-feishu-bot-open-id",
                  ],
                ] as const
              ).map(([field, label, testId, secretKey, clearTestId]) => (
                <Form.Item key={field} label={label}>
                  <div className="flex gap-2">
                    <Input.Password
                      data-testid={testId}
                      placeholder={`输入新的 ${label}`}
                      value={secretValues[field]}
                      onChange={(value) => setSecretValues((current) => ({ ...current, [field]: value }))}
                    />
                    <Popconfirm title={`清除 ${label}？`} onConfirm={() => clearSecret(secretKey)}>
                      <Button data-testid={clearTestId} status="danger">
                        清除
                      </Button>
                    </Popconfirm>
                  </div>
                </Form.Item>
              ))}
            </Form>
          </Modal>

          <Modal
            title="发送飞书测试消息"
            visible={testVisible}
            onCancel={() => setTestVisible(false)}
            unmountOnExit
            footer={
              <Space>
                <Button onClick={() => setTestVisible(false)}>关闭</Button>
                <Button data-testid="im-test-send" type="primary" loading={testing} onClick={() => void sendTest()}>
                  发送
                </Button>
              </Space>
            }
          >
            <Form layout="vertical">
              <Form.Item label="群 chatId" required>
                <Input
                  data-testid="im-test-chat-id"
                  placeholder="oc_..."
                  value={testChatId}
                  onChange={setTestChatId}
                  onPressEnter={() => void sendTest()}
                />
              </Form.Item>
            </Form>
            {testResult && (
              <Alert
                data-testid="im-test-result"
                type={testResult.ok ? "success" : "error"}
                content={testResult.text}
              />
            )}
          </Modal>

          <Modal
            title="添加授权群"
            visible={chatVisible}
            onCancel={() => setChatVisible(false)}
            unmountOnExit
            footer={
              <Space>
                <Button onClick={() => setChatVisible(false)}>取消</Button>
                <Button data-testid="confirm-add-chat" type="primary" onClick={addChats}>
                  添加
                </Button>
              </Space>
            }
          >
            {chatError && <Alert type="warning" className="mb-4" content={`${chatError}。仍可使用下方手动输入。`} />}
            {chatFormError && <Alert type="error" className="mb-4" content={chatFormError} />}
            {!chatError && (
              <Form layout="vertical">
                <Form.Item label="机器人已加入的群">
                  <Select
                    data-testid="chat-options"
                    mode="multiple"
                    showSearch
                    allowClear
                    placeholder="搜索群名或 chatId"
                    value={selectedChats}
                    onChange={(value) => setSelectedChats(value as string[])}
                    filterOption={(input, option) => {
                      const optionValue = (option as ReactElement<{ value?: string }>).props.value;
                      const chat = chatOptions.find((item) => item.chatId === optionValue);
                      return `${chat?.name ?? ""} ${chat?.chatId ?? ""}`.toLowerCase().includes(input.toLowerCase());
                    }}
                    options={chatOptions.map((chat) => ({
                      value: chat.chatId,
                      label: (
                        <span className="flex flex-col py-1">
                          <span>{chat.name}</span>
                          <span className="text-xs text-neutral-500">
                            {chat.chatId}
                            {chat.description ? ` · ${chat.description}` : ""}
                          </span>
                        </span>
                      ),
                    }))}
                  />
                </Form.Item>
              </Form>
            )}
            <Collapse bordered={false} defaultActiveKey={["manual"]}>
              <Collapse.Item header="手动输入（接口不可用时使用）" name="manual">
                <Input
                  data-testid="manual-chat-id"
                  placeholder="oc_..."
                  value={manualChat}
                  onChange={(value) => {
                    setManualChat(value);
                    setChatFormError("");
                  }}
                />
              </Collapse.Item>
            </Collapse>
          </Modal>

          <Modal
            title="添加授权操作人"
            visible={operatorVisible}
            onCancel={() => setOperatorVisible(false)}
            unmountOnExit
            footer={
              <Space>
                <Button onClick={() => setOperatorVisible(false)}>取消</Button>
                <Button data-testid="confirm-add-operator" type="primary" onClick={addOperators}>
                  添加
                </Button>
              </Space>
            }
          >
            {(operatorError || operatorFormError) && (
              <Alert
                type={operatorFormError ? "error" : "warning"}
                className="mb-4"
                content={`${operatorFormError || operatorError}${operatorError ? "。仍可使用下方手动输入。" : ""}`}
              />
            )}
            <Alert
              type="info"
              className="mb-4"
              content="也可以让 TA 私聊机器人发一条消息，然后在“最近未授权消息”中一键加白。"
            />
            {!operatorError && (
              <Form layout="vertical">
                <Form.Item label="① 从授权群选择成员">
                  <Select
                    data-testid="member-group"
                    placeholder="先选择一个授权群"
                    value={memberGroup || undefined}
                    onChange={(value) => setMemberGroup(String(value))}
                    options={allowedChats.map((chatId) => ({
                      value: chatId,
                      label: chatNames[chatId] ? `${chatNames[chatId]}（${chatId}）` : chatId,
                    }))}
                    notFoundContent={<Empty description="请先添加授权群" />}
                  />
                </Form.Item>
                {memberGroup && (
                  <Form.Item label="群成员（可多选）">
                    <Select
                      data-testid="member-options"
                      mode="multiple"
                      showSearch
                      allowClear
                      placeholder="勾选姓名或 openId"
                      value={selectedOperators}
                      onChange={(value) => setSelectedOperators(value as string[])}
                      options={members.map((member) => ({
                        value: member.openId,
                        label: (
                          <span className="flex flex-col py-1">
                            <span>{member.name}</span>
                            <span className="text-xs text-neutral-500">{member.openId}</span>
                          </span>
                        ),
                      }))}
                    />
                  </Form.Item>
                )}
              </Form>
            )}
            <Collapse bordered={false} defaultActiveKey={["private", "manual"]}>
              <Collapse.Item header="② 私聊后一键加白" name="private">
                <Typography.Text type="secondary">
                  让 TA 私聊机器人发一条消息，关闭此窗口后在“最近未授权消息”中点击“加白”。私聊只会添加操作人。
                </Typography.Text>
              </Collapse.Item>
              <Collapse.Item header="③ 手动输入（ou_ 兜底）" name="manual">
                <Input
                  data-testid="manual-operator-open-id"
                  placeholder="ou_..."
                  value={manualOperator}
                  onChange={(value) => {
                    setManualOperator(value);
                    setOperatorFormError("");
                  }}
                />
              </Collapse.Item>
            </Collapse>
          </Modal>
        </>
      )}
    </div>
  );
}
