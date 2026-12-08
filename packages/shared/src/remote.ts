/**
 * 远程控制协议（手机 PWA / 飞书等通道 ↔ harness 主进程）——设计文档 4.2/4.3 节。
 *
 * 分层：
 * - RemoteCommand / RemoteEvent：加密层（NaCl box）内传输的业务 JSON；
 * - RemoteClientHello / RemoteServerHello：连接建立时的明文控制帧（pair / auth）；
 * - RemoteEncryptedFrame：配对完成后所有业务流量的统一信封（base64 密文 + 单调 seq）。
 *
 * 本文件只放纯类型，禁止引入任何运行时依赖（同 index.ts 约定）。
 */

import type {
  ModelRef,
  PermissionRequest,
  QuestionRequest,
  ScheduleTaskInput,
  SessionMeta,
  SessionMode,
  TodoItem,
  UsageRecord,
} from "./index.js";
import type { PermissionMode } from "./permission.js";

// ---------------------------------------------------------------------------
// 业务消息（加密层内明文形态）
// ---------------------------------------------------------------------------

/** 手机 → 桌面 */
export type RemoteCommand =
  | { type: "session.list" }
  | { type: "models.list" }
  /** 首次进入会话：按游标读取权威历史；before 缺省 = 最近一页 */
  | { type: "session.history"; sessionId: string; before?: number }
  | {
      type: "session.create";
      mode: SessionMode;
      cwd?: string;
      prompt?: string;
      model?: ModelRef;
      /** 新会话权限模式；缺省取桌面设置的新会话默认档（旧客户端兼容）。手机端新建固定传 never */
      permissionMode?: PermissionMode;
    }
  /** 空闲 = 正常输入；运行中 = steer 插话（宿主侧无需特判） */
  | { type: "session.prompt"; sessionId: string; text: string }
  | { type: "session.abort"; sessionId: string }
  | { type: "session.setModel"; sessionId: string; model: ModelRef }
  | { type: "session.setThinkingLevel"; sessionId: string; level: string }
  /** 切换会话权限模式（三档；与桌面输入框同一套宿主逻辑，运行中切换立即生效） */
  | { type: "session.setPermissionMode"; sessionId: string; mode: PermissionMode }
  /** 切换会话计划模式（与桌面输入框同一套宿主逻辑；计划态只读，模型产出 PLAN.md） */
  | { type: "session.setPlanMode"; sessionId: string; enabled: boolean }
  /**
   * 读取会话计划文件内容（~/.spcode/plans/<id>.md，经 plan-file 守卫校验；
   * 尚未落盘时返回 null）
   */
  | { type: "session.plan"; sessionId: string }
  /** 订阅某会话事件流（M1：所有事件本就广播给全部已配对设备，返回 ok 即可） */
  | { type: "session.subscribe"; sessionId: string }
  | {
      type: "permission.reply";
      requestId: string;
      approved: boolean;
      /** 显式授权作用域；缺省 once。旧客户端的 rememberProject 不再沉淀持久规则 */
      scope?: import("./permission.js").PermissionScope;
      /** @deprecated 旧客户端标记；新协议一律使用 scope */
      rememberProject?: boolean;
    }
  | { type: "question.reply"; requestId: string; answers: import("./questions.js").QuestionAnswers }
  | { type: "schedule.list" }
  | { type: "schedule.create"; input: ScheduleTaskInput }
  | { type: "schedule.update"; id: string; patch: Partial<ScheduleTaskInput> }
  | { type: "schedule.remove"; id: string }
  | { type: "schedule.runNow"; id: string }
  /**
   * 注册 Web Push 订阅（M2）：浏览器 PushSubscription 的 JSON 形态
   * （endpoint / keys.p256dh / keys.auth），按 deviceId 存桌面端；
   * 推送 payload 只含无内容提醒，不含任务数据
   */
  | { type: "push.subscribe"; subscription: RemotePushSubscription }
  /** 断线补拉：拉取某会话 seq > afterSeq 的输出 chunk（响应为 session.output.backfill 事件） */
  | { type: "session.output.since"; sessionId: string; afterSeq: number }
  /** 重命名会话（与桌面端同一套注册表逻辑，完成后广播 session.renamed / sessions.changed） */
  | { type: "session.rename"; sessionId: string; title: string }
  /** 删除会话（注册表 + 计划文件 + 宿主实例一并清理，完成后广播 sessions.changed） */
  | { type: "session.remove"; sessionId: string };

export type RemoteSessionStatus = "running" | "idle" | "waiting_permission";

/** 认证快照中的会话：注册表元数据 + 主进程事件镜像推导出的当前运行状态。 */
export interface RemoteSessionSnapshot extends SessionMeta {
  status: RemoteSessionStatus;
  /** 注册表持久化的最近一次 TodoWrite 清单；旧桌面可能不带此字段 */
  todos?: TodoItem[];
  /** 会话权限模式（注册表持久化）；旧桌面可能不带此字段，移动端按 ask 展示 */
  permissionMode?: PermissionMode;
  /** 计划模式状态（注册表持久化）；旧桌面可能不带此字段，移动端按关展示 */
  planMode?: boolean;
  /** WritePlan 落盘的计划文件路径；null/缺省 = 尚未生成计划 */
  planFile?: string | null;
}

/** 桌面 → 手机 */
export type RemoteEvent =
  /**
   * auth / pair 成功后的首个服务端事件：携带 VAPID 公钥（Web Push 订阅用；
   * 未生成时为空串，客户端据此禁用推送开关）
   */
  | { type: "remote.hello"; vapidPublicKey: string; locale?: import("./i18n/types.js").Locale }
  | { type: "locale.changed"; locale: import("./i18n/types.js").Locale }
  /** 连接/配对成功后的权威全量快照；移动端据此替换运行状态与待决请求，而非追加旧卡片 */
  | {
      type: "session.snapshot";
      sessions: RemoteSessionSnapshot[];
      pendingPermissions: PermissionRequest[];
      pendingQuestions: QuestionRequest[];
    }
  | { type: "session.status"; sessionId: string; status: RemoteSessionStatus }
  /** 节流聚合（约 400ms）后的助手输出、完整用户输入，或工具调用的最新状态快照；seq 共用同一单调序列 */
  | {
      type: "session.output";
      sessionId: string;
      chunk: string;
      seq: number;
      kind?: "user" | "text" | "thinking" | "tool";
      tool?: RemoteToolCall;
    }
  | { type: "session.todo"; sessionId: string; todos: TodoItem[] }
  | { type: "session.usage"; sessionId: string; usage: UsageRecord }
  | { type: "session.renamed"; sessionId: string; title: string }
  | {
      type: "session.model";
      sessionId: string;
      model: ModelRef | null;
      thinkingLevel: string;
      supportedThinkingLevels?: string[];
    }
  | { type: "session.planmode"; sessionId: string; enabled: boolean }
  /** WritePlan 落盘了计划文件（注册表同步回填 planFile；移动端据此更新「查看计划」入口） */
  | { type: "session.plan"; sessionId: string; path: string }
  /** 权限模式变化（桌面输入框或另一台设备切换后同步；移动端据此更新会话设置页档位） */
  | { type: "session.permissionmode"; sessionId: string; mode: PermissionMode }
  /** 含 risk 级别；danger 级手机端必须强确认 UI */
  | { type: "permission.request"; request: PermissionRequest }
  /**
   * 权限请求已在任一端裁决（M3 双端撤卡）：另一端收到后关闭同 requestId 的批准卡。
   * by = 裁决来源端（"local" 桌面 / "remote" 手机）
   */
  | { type: "permission.resolved"; requestId: string; approved: boolean; by: "local" | "remote" }
  | { type: "question.request"; request: QuestionRequest }
  /** 提问已结清（任一端回答/超时/会话终结）：对端撤下同 requestId 的提问卡（评审 R3-C11） */
  | { type: "question.resolved"; requestId: string }
  | { type: "schedule.fired"; taskId: string; name: string; sessionId: string }
  | { type: "sessions.changed" }
  /** 断线补拉响应：session.output.since 的结果，按 seq 升序（只含 > afterSeq 的 chunk） */
  | { type: "session.output.backfill"; sessionId: string; chunks: RemoteOutputChunk[] };

// ---------------------------------------------------------------------------
// 配对握手（连接后第一帧，明文控制帧）
// ---------------------------------------------------------------------------

/** 手机 → 桌面：连接建立后发送的第一个帧 */
export type RemoteClientHello =
  /**
   * 新设备配对（协议 v3）：pk = 手机临时 X25519 公钥，
   * c = base64( box( JSON(PairHelloInner), nonce, desktopPk, phoneSecretKey ) )，布局 nonce(24B) ‖ ciphertext。
   * 桌面公钥经 QR 带外下发，relay 看到的只是公钥密文：既不能离线穷举 OTP，也不能替换 pk
   * （v2 的 secretbox(KDF(8 位 OTP)) 可被在途 relay 数分钟内暴破后抢先配对——安全审计）。
   */
  | { t: "pair"; v: 3; pk: string; c: string }
  /**
   * 已配对设备身份声明：未知公钥直接断开。
   * deviceId 仅经 relay 连接时携带（pair_ack 里分配的那个 id）：host 按它把帧分流到
   * 该设备的逻辑连接；局域网直连无需携带。
   * nextSeq：设备持久化的下一个出站 seq（协议 v2，跨连接单调）；缺省按 0 处理。
   */
  | { t: "auth"; publicKey: string; deviceId?: string; nextSeq?: number }
  /**
   * 挑战-应答（协议 v2，评审 R3-C2）：设备收到 auth_challenge 后回复，
   * c = base64( box( nonce, desktopPk, deviceSecret ) )——只有持有私钥的设备能产出可解密的 box。
   * 纯公钥声明不再视为已认证（防 relay/嗅探者冒充已配对设备并重放历史帧）。
   */
  | { t: "auth_proof"; c: string };

/**
 * 桌面 → 手机：hello 帧的应答。
 * 协议 v3：pair_ack / auth_ack 无论成败一律 box 加密（对手机声明的公钥）——
 * 伪 host / 在途 relay 无桌面私钥，无法伪造 unknown_device/seq_rollback 把手机打成"需重新配对"，
 * 也无法篡改 resumeSeq；手机只信任能解开的应答。
 */
export type RemoteServerHello =
  /** c = box( JSON(PairAckInner), phonePk, desktopSk ) */
  | { t: "pair_ack"; ok: true; c: string }
  /** c = box( JSON(HelloErrorInner), phonePk, desktopSk )；error: "locked" | "expired" | "otp_mismatch" | "bad_payload" */
  | { t: "pair_ack"; ok: false; c: string }
  /** auth 挑战：随机 nonce（明文即可，证明绑定在设备私钥上） */
  | { t: "auth_challenge"; nonce: string }
  /** c = box( JSON(AuthAckInner), devicePk, desktopSk ) */
  | { t: "auth_ack"; ok: true; c: string }
  /** c = box( JSON(HelloErrorInner), claimedPk, desktopSk )；error: "unknown_device" | "bad_proof" | "seq_rollback" */
  | { t: "auth_ack"; ok: false; c: string };

/** PairHello 密文内明文（协议 v3：OTP + 设备名；手机公钥在帧外层） */
export interface PairHelloInner {
  v: 3;
  /** 8 位数字一次性配对码（桌面常数时间比对） */
  otp: string;
  name: string;
}

/**
 * relay 设备准入令牌（协议 v3）：桌面用 X25519(relayPk, desktopSk) 共享密钥对
 * `channelId:subject:exp` 做 HMAC；relay 以 X25519(desktopPk, relaySk) 复算验证。
 * 不含秘密，仅证明"桌面允许该 subject 在 exp 前经此 relay 入场"。
 */
export interface RelayDeviceGrant {
  /** 过期时间戳（ms） */
  exp: number;
  /** base64 HMAC-SHA256（32B） */
  mac: string;
}

/** PairAck 密文内明文（桌面公钥 + 分配的设备 id + 可选 relay 准入令牌） */
export interface PairAckInner {
  desktopPk: string;
  deviceId: string;
  relayGrant?: RelayDeviceGrant;
}

/** auth_ack 成功密文内明文 */
export interface AuthAckInner {
  desktopPk: string;
  /** host 期望的下一个入站 seq（设备出站计数据此续接，跨连接单调） */
  resumeSeq: number;
  /** relay 启用且 relayPk 已知时每次 auth 刷新（7 天滚动续期） */
  relayGrant?: RelayDeviceGrant;
}

/** pair_ack / auth_ack 失败密文内明文 */
export interface HelloErrorInner {
  error: string;
}

/** GET /v1/relay-info 响应 */
export interface RelayInfo {
  version: 3;
  /** relay 的 X25519 公钥（base64） */
  relayPk: string;
}

// ---------------------------------------------------------------------------
// 加密业务帧
// ---------------------------------------------------------------------------

/**
 * 配对完成后所有业务流量的信封：c = base64( nonce(24B) ‖ box(JSON(RemoteEncryptedPayload)) )
 *
 * seq 语义：绑定「逻辑连接」而非配对关系——
 * - 局域网：每条 TCP/WS 连接建立时双方 seq 从 0 重新开始；
 * - relay：seq 绑定「设备-relay 连接」。设备重连 relay 后必须重新 auth，
 *   host 收到 auth 即重置该设备的入站 seq 校验（出站 seq 按 deviceId 维度单调递增，
 *   跨 host-relay 断线重连保持不变）；relay 的离线补投帧沿用发送方原始 seq 且按 FIFO 补投，
 *   因此重放校验不会误判。
 */
export interface RemoteEncryptedFrame {
  /** 帧 id（命令帧由发送方生成，响应用同 id 关联） */
  id: string;
  /** 每连接每方向单调递增（从 0 开始），防重放 */
  seq: number;
  t: "encrypted";
  c: string;
  /**
   * relay 路由/过滤元数据（仅经 relay 的帧携带；局域网直连省略）：
   * 多设备共享一条 host↔relay 连接时，发送方在帧外层带上对端 deviceId——
   * device→host 方向 host 按它分流到对应虚拟连接；host→device 方向 relay 为广播
   * 语义，该字段供接收端廉价丢弃他设备帧（隔离由逐设备加密兜底）。
   * 明文元数据，relay 本就能看到等量信息（连接对），不扩大暴露面。
   */
  deviceId?: string;
}

/**
 * relay 管道上的控制帧（relay 服务器产生，业务两端不生成）：
 * - relay.hello：连接建立后 relay 下发，queued = 离线队列补投条数；
 * - relay.error：如 channel_full（同 channel 已有 host 在线）等，记录日志即可。
 */
export type RelayControlFrame =
  | { t: "relay.hello"; role: "host" | "device"; queued: number }
  | { t: "relay.error"; error: string };

export type RemoteWireFrame = RemoteClientHello | RemoteServerHello | RemoteEncryptedFrame | RelayControlFrame;

/** 加密帧解密后的载荷 */
export type RemoteEncryptedPayload =
  | { kind: "command"; command: RemoteCommand }
  | { kind: "event"; event: RemoteEvent }
  | { kind: "response"; id: string; ok: boolean; data?: unknown; error?: string };

// ---------------------------------------------------------------------------
// 设备记录与状态（持久化 + IPC）
// ---------------------------------------------------------------------------

export interface PairedDevice {
  id: string;
  name: string;
  /** X25519 公钥（base64） */
  publicKey: string;
  pairedAt: number;
  /** 协议 v2：该设备最后一个被接受的入站 seq（跨连接单调，防重放基准线；节流落盘） */
  lastInSeq?: number;
}

/** 工具调用的可序列化快照；同一 tool id 的后续事件覆盖此前状态。 */
export interface RemoteToolCall {
  id: string;
  name: string;
  args: unknown;
  status: "running" | "done" | "error";
  output: string;
  /** edit/write 的 unified patch，双端共用 DiffPatch 渲染 */
  patch?: string;
}

/** 手机历史页中的输出块；工具块以 tool 为权威数据，chunk 固定为空串。 */
export interface RemoteHistoryChunk {
  kind: "user" | "text" | "thinking" | "notice" | "tool";
  chunk: string;
  tool?: RemoteToolCall;
}

export interface RemoteHistoryPage {
  chunks: RemoteHistoryChunk[];
  /** 更早一页的 before 游标；null = 没有更早历史 */
  olderBefore: number | null;
  /** 桌面历史响应对应的实时输出高水位；手机据此丢弃重复 chunk 并继续补拉 */
  outputSeq: number;
}

/** 断线补拉的输出 chunk（工具块携带同一 tool id 的最新快照，客户端按 id 覆盖去重） */
export interface RemoteOutputChunk {
  seq: number;
  kind: "user" | "text" | "thinking" | "tool";
  chunk: string;
  tool?: RemoteToolCall;
}

/** 设置项：远程控制开关、监听端口与 relay 地址 */
export const OFFICIAL_RELAY_URL = "wss://spcod-relay.hlt.cab";
export const OFFICIAL_MOBILE_URL = "https://spcod-relay.hlt.cab/";
export type RelayMode = "official" | "custom" | "disabled";

/** relay 设备准入令牌有效期默认值（天） */
export const DEFAULT_DEVICE_GRANT_TTL_DAYS = 7;
/** relay 设备准入令牌有效期上限（天） */
export const MAX_DEVICE_GRANT_TTL_DAYS = 365;
/** 设置页可选档位（天；UI 与校验同源） */
export const DEVICE_GRANT_TTL_OPTIONS = [7, 30, 90, 180, 365] as const;

/**
 * 设备准入令牌有效期归一化（fail-safe，与其他安全字段同口径）：
 * 仅接受 1–365 的整数，其余（含手工改坏 settings.json 的情况）回落默认 7 天。
 */
export function normalizeDeviceGrantTtlDays(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_DEVICE_GRANT_TTL_DAYS
    ? value
    : DEFAULT_DEVICE_GRANT_TTL_DAYS;
}

export interface RemoteSettings {
  enabled: boolean;
  /** 局域网监听端口（null = 随机端口） */
  port: number | null;
  /** 缺省按旧配置推断：relayUrl 非空为 custom，否则为 disabled（避免老用户意外上公网） */
  relayMode?: RelayMode;
  /** 自托管访问密钥（仅 custom 使用；official 固定为空）。 */
  relayAccessKey?: string | null;
  /**
   * custom relay 地址（wss://host[:port]，不含路径；official 使用 OFFICIAL_RELAY_URL）。
   * host 侧出站连接 wss://<relayUrl>/channel/<channelId>?role=host。
   */
  relayUrl: string | null;
  /**
   * relay 设备准入令牌有效期（天，默认 7，范围 1–365，见 DEVICE_GRANT_TTL_OPTIONS）：
   * 桌面在配对成功及每次 auth 成功时按该时长滚动签发；已签发令牌按原 exp 到期，不追溯。
   */
  deviceGrantTtlDays?: number;
  /**
   * Tailscale 直连（M3，默认 false）：开启且检测到 tailscaled 时，
   * 执行 tailscale serve 把局域网端口映射到 tailnet https 地址
   */
  tailscale: boolean;
  /** Web Push 通知（M2，默认 false）：权限请求 / 提问 / 定时任务触发时推无内容提醒 */
  pushEnabled: boolean;
  /** 飞书机器人通道（M4，默认关闭；明文过飞书服务器，非 E2E——见设计文档 4.8） */
  feishu: RemoteFeishuSettings;
}

export interface ResolvedRelayConfig {
  mode: RelayMode;
  url: string | null;
  accessKey: string | null;
}

/** 新旧配置统一解析；旧 relayUrl 非空保留 custom，旧 null 保持 LAN-only。 */
export function resolveRelayConfig(
  settings: Pick<RemoteSettings, "relayMode" | "relayUrl" | "relayAccessKey">,
): ResolvedRelayConfig {
  const mode = settings.relayMode ?? (settings.relayUrl ? "custom" : "disabled");
  if (mode === "official") return { mode, url: OFFICIAL_RELAY_URL, accessKey: null };
  if (mode === "custom") {
    const url = settings.relayUrl?.trim() || null;
    const accessKey = settings.relayAccessKey?.trim() || null;
    return { mode, url, accessKey };
  }
  return { mode: "disabled", url: null, accessKey: null };
}

/**
 * 飞书机器人通道配置（设计文档 4.8，BYO-app：用户自建企业应用）。
 * appSecret 存 ~/.spcode/settings.json（与 auth.json 同级风险，可接受）；
 * RemoteStatus 透出时脱敏，只回传 configured: boolean。
 */
export interface RemoteFeishuSettings {
  enabled: boolean;
  appId: string;
  appSecret: string;
}

/** 浏览器 PushSubscription 的 JSON 形态（push.subscribe 命令载荷） */
export interface RemotePushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** Tailscale 通道状态（RemoteStatus 字段） */
export interface RemoteTailscaleStatus {
  /** 检测到 tailscaled 可用 */
  available: boolean;
  /** 设置开启且 serve 已生效 */
  enabled: boolean;
  /** tailnet https 地址（如 https://my-mac.tail1234.ts.net），未生效为 null */
  url: string | null;
}

/** 当前有效的配对窗口（OTP 单次有效，5 分钟过期） */
export interface RemotePairingInfo {
  otp: string;
  /**
   * QR payload（v4）：
   *   spcode-remote://pair?v=4&hosts=<逗号分隔的 base url,URL编码>&desktop_pk=<base64>&otp=<8位数字>
   *     [&relay_key=<自托管访问密钥>][&relay_grant=<exp>.<base64url mac>]
   * 例：spcode-remote://pair?v=4&hosts=http%3A%2F%2F192.168.1.5%3A8123&desktop_pk=…&otp=12345678
   * （OTP 走 QR 带外通道是安全的——威胁模型是不可信的网络/relay 路径，QR 展示在桌面屏幕上）
   * relay_grant：桌面签发的配对准入令牌（subject = "pair"，exp = OTP 过期时间），
   * 手机凭它向 relay 换取 device 票据发送 pair 帧；relay 未启用或 relayPk 未知时省略。
   *
   * hosts 前缀约定：普通项为局域网直连 base url（http://ip:port）；
   * 以 `relay+` 开头的项为 relay 通道（如 relay+wss://relay.example.com），
   * 客户端据此区分直连与 relay——relay 项去掉前缀后按
   *   wss://<relay>/channel/<channelId>?role=device&ticket=… 建连，
   * channelId = SHA-256(desktop_pk 解码后的原始 32 字节) 的 hex 小写。
   */
  qrPayload: string;
  /** custom relay 的 QR 含访问密钥时提示勿分享；official/无密钥为 false。 */
  containsRelayAccessKey?: boolean;
  expiresAt: number;
  urls: string[];
}

/** relay 通道连接状态：auth_failed = relay 拒绝接入（证明/票据失败，自动长退避重试），error = 其他连接错误 */
export type RemoteRelayState = "disabled" | "connecting" | "connected" | "auth_failed" | "error";

/** 飞书通道连接状态：disabled = 未启用 / 未配置 appId+appSecret；error = 建连失败（详情见主进程日志） */
export type RemoteFeishuState = "disabled" | "connecting" | "connected" | "error";

/** 飞书授权用户（open_id）记录，持久化在 ~/.spcode/remote/feishu.json */
export interface RemoteFeishuAllowedUser {
  openId: string;
  boundAt: number;
}

/** RemoteStatus 的飞书分区：脱敏透出（不回传 appId/appSecret，只有 configured 标记） */
export interface RemoteFeishuStatus {
  state: RemoteFeishuState;
  /** appId 与 appSecret 均已填写 */
  configured: boolean;
  /** 当前有效的绑定验证码（6 位，5 分钟有效，单次）；通道未连接时为 null */
  pendingBindCode: string | null;
  /** 白名单用户数 */
  allowlistCount: number;
  /** 白名单明细（设置页管理用；open_id 是飞书公开标识，非敏感字段） */
  allowlist: RemoteFeishuAllowedUser[];
}

/** getRemoteStatus IPC 的返回结构 */
export interface RemoteStatus {
  enabled: boolean;
  /** 当前实际监听端口；未运行时为 null。首次绑定后会持久化以稳定 PWA origin */
  port: number | null;
  /** 手机 PWA 资源状态：安装版应始终 available；开发版可用于展示构建提示 */
  mobilePwa: {
    available: boolean;
    packaged: boolean;
  };
  /** 可访问地址列表（局域网 http://ip:port + relay+wss://… 前缀项 + tailscale https 直连项）；未启动时为空 */
  urls: string[];
  devices: PairedDevice[];
  pairing: RemotePairingInfo | null;
  /** relay 通道连接状态 */
  relay: RemoteRelayState;
  /** 当前模式与脱敏配置状态（访问密钥本身绝不回传） */
  relayMode: RelayMode;
  relayAccessKeyConfigured: boolean;
  /** Tailscale 通道状态 */
  tailscale: RemoteTailscaleStatus;
  /** 飞书机器人通道状态（M4） */
  feishu: RemoteFeishuStatus;
}
