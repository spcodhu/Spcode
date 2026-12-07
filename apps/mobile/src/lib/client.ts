/**
 * RemoteClient：手机侧 WS 协议客户端（配对 / 重连 / 加密帧收发）。
 *
 * 与桌面端 RemoteServer 的契约（packages/shared/src/remote.ts，协议 v3）：
 * - 首帧明文：pair（外层手机公钥 + box 到桌面公钥的 OTP）或 auth（已配对公钥）；
 * - pair_ack / auth_ack 一律是对本机公钥的 box 密文——解不开的应答不可信，直接忽略
 *   （伪 host / 在途 relay 无法把我们打成"需重新配对"或篡改 resumeSeq）；
 * - 之后全部 {id, seq, t:"encrypted", c}，seq 每连接每方向 0 起严格递增；
 * - 乱序 / 重放 / 解密失败 → 本端主动断开（与桌面行为一致）；
 * - command 帧带自增唯一 id，响应用同 id 关联；
 * - relay 通道：建连前凭桌面签发的准入令牌换票（配对用 QR 的 relay_grant，之后用 ack 下发并
 *   持久化的 relayGrant）；令牌过期且无 LAN 可达 → grant_expired，提示在局域网内连一次续期。
 *
 * 环境要求：全局 WebSocket（浏览器 / Node ≥ 22 均有）；tweetnacl 的随机数
 * 依赖 crypto.getRandomValues（非安全上下文也可用）。
 */

import type {
  AuthAckInner,
  PairAckInner,
  RelayDeviceGrant,
  RemoteCommand,
  RemoteCommand as RemoteCommandExt,
  RemoteEncryptedFrame,
  RemoteEncryptedPayload,
  RemoteEvent as RemoteEventExt,
} from "@spcode/shared";
import {
  boxEncrypt,
  generateBoxKeyPair,
  openAuthAck,
  openHelloError,
  openPayload,
  pairOpen,
  SeqCounter,
  SeqGuard,
  sealPairHello,
  sealPayload,
} from "@spcode/shared/crypto";
import type { PairingRecord } from "./db";
import { savePairing } from "./db";
import { MobileError, type MobileKey } from "./i18n";
import { parseQrPayload } from "./qr";
import { isGrantUsable, isRelayHost, orderHosts, relayTicketQuery, relayWsUrl } from "./relay";

export type PairErrorCode = "locked" | "expired" | "otp_mismatch" | "bad_payload";

const PAIR_ERROR_KEYS = {
  locked: "pair.locked",
  expired: "pair.expired",
  otp_mismatch: "pair.otpMismatch",
  bad_payload: "pair.badPayload",
} as const satisfies Record<PairErrorCode, MobileKey>;

export class PairError extends MobileError {
  constructor(
    readonly code: PairErrorCode,
    key: MobileKey = PAIR_ERROR_KEYS[code],
  ) {
    super(key);
    this.name = "PairError";
  }
}

/** 帧 id：非安全上下文下 crypto.randomUUID 不可用，用计数器 + getRandomValues 随机段 */
let idCounter = 0;
function genFrameId(): string {
  const rand = new Uint8Array(6);
  globalThis.crypto?.getRandomValues?.(rand);
  const hex = [...rand].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `m${Date.now().toString(36)}-${(idCounter++).toString(36)}-${hex}`;
}

function wsUrlOf(host: string): string {
  return `${host.replace(/^http/, "ws").replace(/\/+$/, "")}/ws`;
}

/** host 项 → 实际 ws url：relay 前缀项先凭准入令牌换票再走 channel 路径，其余为 LAN 直连 */
async function connectUrlOf(
  host: string,
  desktopPk: string,
  deviceId: string | undefined,
  grant: RelayDeviceGrant | undefined,
  accessKey?: string,
): Promise<string> {
  if (!isRelayHost(host)) return wsUrlOf(host);
  const ticket = await relayTicketQuery(host, desktopPk, deviceId, grant, accessKey);
  return `${relayWsUrl(host, desktopPk, deviceId)}${ticket}`;
}

/**
 * 等一帧满足条件的消息；超时或断连即 reject。
 * pred 返回非 undefined 即命中（可顺手返回解密结果），返回 undefined 继续等。
 */
function waitFrame<T>(
  ws: WebSocket,
  pred: (frame: unknown) => T | undefined,
  timeoutMs: number,
  what: "pair" | "challenge" | "auth",
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new MobileError(`error.${what}Timeout`));
    }, timeoutMs);
    const onMessage = (ev: MessageEvent) => {
      let frame: unknown;
      try {
        frame = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      const hit = pred(frame);
      if (hit !== undefined) {
        cleanup();
        resolve(hit);
      }
    };
    const onClose = () => {
      cleanup();
      reject(new MobileError(`error.${what}Disconnected`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("close", onClose);
    };
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
  });
}

/** 建立 WS 连接（带超时），成功返回 OPEN 态的 ws */
function connectWs(url: string, timeoutMs = 6000): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new MobileError("error.connectionTimeout"));
    }, timeoutMs);
    const ws = new WebSocket(url);
    ws.addEventListener("open", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ws);
    });
    ws.addEventListener("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new MobileError("error.connectionFailed"));
    });
  });
}

/**
 * 一次性配对流程（协议 v3）：解析 QR payload → 逐个 host 尝试 pair 握手 → 返回可持久化的 PairingRecord。
 * pair 帧 = {t:"pair", v:3, pk, c}，c = box({v:3, otp, name}, desktopPk, 本机临时私钥)。
 * pair_ack 无论成败都是对本机公钥的密文：解不开的 ack 不可信（伪 host / relay 伪造），
 * 视为该 host 失败换下一个；解开的确定性失败（OTP 已消耗）不再尝试其余 host。
 *
 * relay 注意：pair 帧不带 deviceId（此时尚未分配），换票用 QR 里的配对令牌（relay_grant）；
 * pair_ack ok 后桌面即关闭配对用的逻辑连接——本函数随后关掉物理连接，业务流量由 RemoteClient
 * 重新连接并先走 auth（带 deviceId、用 ack 下发的设备令牌换票）再发加密帧。
 */
export async function pairWithQr(qrText: string, deviceName: string): Promise<PairingRecord> {
  const payload = parseQrPayload(qrText);
  const keyPair = generateBoxKeyPair();
  const c = sealPairHello({ otp: payload.otp, name: deviceName }, payload.desktopPk, keyPair.secretKey);

  let lastError: Error | null = null;
  for (const host of orderHosts(payload.hosts)) {
    let ws: WebSocket | null = null;
    try {
      ws = await connectWs(
        await connectUrlOf(host, payload.desktopPk, undefined, payload.relayGrant, payload.relayAccessKey),
      );
      ws.send(JSON.stringify({ t: "pair", v: 3, pk: keyPair.publicKey, c }));
      const ack = await waitFrame(
        ws,
        (f) => {
          const frame = f as { t?: unknown; ok?: unknown; c?: unknown };
          if (frame.t !== "pair_ack" || typeof frame.c !== "string") return undefined;
          if (frame.ok === true) {
            const inner = pairOpen(frame.c, payload.desktopPk, keyPair.secretKey);
            return inner ? ({ ok: true, inner } as const) : undefined;
          }
          const err = openHelloError(frame.c, payload.desktopPk, keyPair.secretKey);
          return err ? ({ ok: false, error: err.error } as const) : undefined;
        },
        8000,
        "pair",
      );
      ws.close();
      if (!ack.ok) {
        throw new PairError(Object.hasOwn(PAIR_ERROR_KEYS, ack.error) ? (ack.error as PairErrorCode) : "bad_payload");
      }
      const inner: PairAckInner = ack.inner;
      if (inner.desktopPk !== payload.desktopPk) {
        throw new PairError("bad_payload", "pair.keyMismatch");
      }
      return {
        version: 2,
        desktopPk: inner.desktopPk,
        deviceId: inner.deviceId,
        hosts: payload.hosts,
        deviceName,
        keyPair,
        pairedAt: Date.now(),
        ...(payload.relayAccessKey ? { relayAccessKey: payload.relayAccessKey } : {}),
        ...(inner.relayGrant ? { relayGrant: inner.relayGrant } : {}),
      };
    } catch (err) {
      ws?.close();
      if (err instanceof PairError) throw err; // 确定性失败：OTP 已消耗，不再换 host
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw lastError ?? new MobileError("error.allHostsFailed");
}

// ---------------------------------------------------------------------------
// 长连接客户端（auth 模式 + 自动重连）
// ---------------------------------------------------------------------------

export type ConnectionState =
  | "connecting" // 首次连接 / 握手中
  | "ready" // 已认证，可收发
  | "reconnecting" // 断线，退避重连中
  | "unpaired" // 桌面端不认识本设备（已在桌面侧解除配对）→ 需重新扫码
  | "incompatible" // 桌面过旧，无法安全恢复跨连接序号 → 升级桌面，而非重新配对
  | "grant_expired" // 仅 relay 可达且准入令牌过期/缺失 → 在局域网内连一次续期，或重新扫码
  | "stopped";

export type ConnectionDetail = string | Error;

export interface RemoteClientCallbacks {
  onEvent(event: RemoteEventExt): void;
  onState(state: ConnectionState, detail?: ConnectionDetail): void;
}

const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
const COMMAND_TIMEOUT_MS = 30_000;

export interface RemoteClientOptions {
  /** 测试用：覆盖重连退避起步值 */
  backoffMinMs?: number;
  backoffMaxMs?: number;
}

export class RemoteClient {
  private ws: WebSocket | null = null;
  private state: ConnectionState = "stopped";
  private stopped = true;
  /** start/stop 代次：stop 后完成的异步握手不得再发布 ready/unpaired。 */
  private generation = 0;
  private backoff: number;
  private readonly backoffMin: number;
  private readonly backoffMax: number;
  private hostIndex = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** 连续连接失败计数（ready 归零）：识别「LAN 持续失败 + relay 令牌不可用」这种重连不会自愈的场景 */
  private consecutiveFailures = 0;
  /** 连接尝试顺序：LAN 直连优先，relay 殿后（构造时固化） */
  private readonly hosts: string[];
  /** 当前连接是否 relay 通道（决定 deviceId 帧外层封装/过滤与解密失败语义） */
  private relay = false;

  private readonly outSeq = new SeqCounter();
  private readonly inSeq = new SeqGuard();
  private readonly pending = new Map<
    string,
    { resolve: (data: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  /**
   * 握手完成前到达的加密帧缓冲：auth_ack 与紧随其后的 snapshot 可能落在同一 TCP 段里，
   * 被同一轮事件循环同步派发——此时状态还没翻成 ready，直接丢会丢快照（真实发生过）。
   */
  private earlyFrames: unknown[] = [];

  constructor(
    private readonly record: PairingRecord,
    private readonly cb: RemoteClientCallbacks,
    opts: RemoteClientOptions = {},
  ) {
    this.hosts = orderHosts(record.hosts);
    this.backoffMin = opts.backoffMinMs ?? BACKOFF_MIN_MS;
    this.backoffMax = opts.backoffMaxMs ?? BACKOFF_MAX_MS;
    this.backoff = this.backoffMin;
  }

  getState(): ConnectionState {
    return this.state;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const generation = ++this.generation;
    this.backoff = this.backoffMin;
    this.consecutiveFailures = 0;
    void this.connectOnce(generation);
  }

  stop(): void {
    this.stopped = true;
    // close 回调会因代次失效而忽略，因此 stop 自己必须先保存跨连接出站序号。
    this.persistOutSeq();
    this.generation++;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.setState("stopped");
    this.failAllPending(new MobileError("error.stopped"));
    this.ws?.close();
    this.ws = null;
  }

  /** 发送加密命令并等待同 id 响应；非 ready 态立即失败 */
  command<T = unknown>(cmd: RemoteCommandExt, timeoutMs = COMMAND_TIMEOUT_MS): Promise<T> {
    const ws = this.ws;
    if (this.state !== "ready" || !ws) {
      return Promise.reject(new MobileError("error.notConnected"));
    }
    const id = genFrameId();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new MobileError("error.commandTimeout"));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (data: unknown) => void, reject, timer });
      try {
        this.sendEncrypted(ws, id, { kind: "command", command: cmd as RemoteCommand });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private setState(state: ConnectionState, detail?: ConnectionDetail): void {
    this.state = state;
    this.cb.onState(state, detail);
  }

  private async connectOnce(generation: number): Promise<void> {
    if (this.stopped || generation !== this.generation) return;
    this.setState(this.state === "reconnecting" ? "reconnecting" : "connecting");
    const host = this.pickHost();
    if (!host) {
      // 只剩 relay 可选且准入令牌不可用：等用户在局域网内连一次（桌面会在 auth_ack 里续发新令牌）
      this.stopped = true;
      this.setState("grant_expired");
      return;
    }
    this.relay = isRelayHost(host);
    let ws: WebSocket;
    try {
      ws = await connectWs(
        await connectUrlOf(
          host,
          this.record.desktopPk,
          this.record.deviceId,
          this.record.relayGrant,
          this.record.relayAccessKey,
        ),
      );
    } catch (err) {
      if (generation === this.generation) {
        const error = err instanceof Error ? err : new MobileError("error.connectionFailed");
        // relay 取票被明确拒绝（令牌缺失/过期/被拒）：重连不会自愈，直接停驻到可解释终态。
        // 不清除本地 relayGrant——自托管访问密钥错误同样表现为 401/403，清令牌会把可恢复场景变成必须回 LAN。
        if (
          error instanceof MobileError &&
          (error.key === "error.relayUnauthorized" || error.key === "error.relayGrantMissing")
        ) {
          this.stopped = true;
          this.setState("grant_expired", error);
          return;
        }
        this.scheduleReconnect(error, generation);
      }
      return;
    }
    if (this.stopped || generation !== this.generation) {
      ws.close();
      return;
    }
    this.ws = ws;

    ws.addEventListener("message", (ev) => this.onRawMessage(ws, ev));
    ws.addEventListener("close", () => {
      if (generation !== this.generation || this.ws !== ws) return;
      this.ws = null;
      this.persistOutSeq(); // 断连兜底落盘
      this.failAllPending(new MobileError("error.disconnected"));
      if (!this.stopped && this.state !== "unpaired") {
        this.scheduleReconnect(new MobileError("error.disconnected"), generation);
      }
    });
    ws.addEventListener("error", () => ws.close());

    // auth 握手（协议 v2）：出站 seq 从持久化值续接（跨连接单调，配合 host 侧持久基准线关闭重放窗口）；
    // 入站 seq 每连接重置（host→device 方向出站 seq relay 跨重连不归零，SeqGuard 兼容两种语义）。
    this.outSeq.setNext(this.record.lastOutSeq ?? 0);
    this.inSeq.reset();
    this.earlyFrames = [];
    const desktopPk = this.record.desktopPk;
    const mySk = this.record.keyPair.secretKey;
    const forMe = (frame: { deviceId?: unknown }): boolean =>
      !this.relay || typeof frame.deviceId !== "string" || frame.deviceId === this.record.deviceId;
    try {
      // relay 定向投递：auth 帧外层带 deviceId，host 据此把帧分流到本设备的虚拟连接
      const hello: { t: "auth"; publicKey: string; deviceId?: string; nextSeq: number } = {
        t: "auth",
        publicKey: this.record.keyPair.publicKey,
        nextSeq: this.outSeq.peek(),
      };
      if (this.relay) hello.deviceId = this.record.deviceId;
      ws.send(JSON.stringify(hello));

      // 第一步：等服务端挑战。未知设备会被直接回加密的 auth_ack(ok:false) 而不发挑战，两种帧都要接；
      // 解不开的 auth_ack 不是桌面发的（伪 host / 他设备残留），继续等到超时再退避。
      type FirstFrame = { kind: "challenge"; nonce: string } | { kind: "rejected"; error: string };
      const first = await waitFrame<FirstFrame>(
        ws,
        (f) => {
          const frame = f as { t?: unknown; deviceId?: unknown; nonce?: unknown; ok?: unknown; c?: unknown };
          if (!forMe(frame)) return undefined;
          if (frame.t === "auth_challenge" && typeof frame.nonce === "string") {
            return { kind: "challenge", nonce: frame.nonce };
          }
          if (frame.t === "auth_ack" && frame.ok === false && typeof frame.c === "string") {
            const err = openHelloError(frame.c, desktopPk, mySk);
            return err ? { kind: "rejected", error: err.error } : undefined;
          }
          return undefined;
        },
        8000,
        "challenge",
      );

      if (this.stopped || generation !== this.generation) return;
      if (first.kind === "rejected") {
        this.handleAuthRejected(first.error, ws);
        return;
      }

      // 第二步：私钥证明（box 密封 nonce 回传）
      const proof = boxEncrypt(first.nonce, desktopPk, mySk);
      const proofFrame: { t: "auth_proof"; c: string; deviceId?: string } = { t: "auth_proof", c: proof };
      if (this.relay) proofFrame.deviceId = this.record.deviceId;
      ws.send(JSON.stringify(proofFrame));

      type AckFrame = { kind: "ok"; inner: AuthAckInner } | { kind: "rejected"; error: string };
      const ack = await waitFrame<AckFrame>(
        ws,
        (f) => {
          const frame = f as { t?: unknown; deviceId?: unknown; ok?: unknown; c?: unknown };
          if (frame.t !== "auth_ack" || typeof frame.c !== "string" || !forMe(frame)) return undefined;
          if (frame.ok === true) {
            const inner = openAuthAck(frame.c, desktopPk, mySk);
            return inner ? { kind: "ok", inner } : undefined;
          }
          const err = openHelloError(frame.c, desktopPk, mySk);
          return err ? { kind: "rejected", error: err.error } : undefined;
        },
        8000,
        "auth",
      );
      if (this.stopped || generation !== this.generation) return;
      if (ack.kind === "rejected") {
        this.handleAuthRejected(ack.error, ws);
        return;
      }
      if (ack.inner.desktopPk !== desktopPk) {
        // 桌面换了身份密钥（重装/重置）：旧配对全部作废
        this.stopped = true;
        this.setState("unpaired", new MobileError("error.identityChanged"));
        ws.close();
        return;
      }
      this.backoff = this.backoffMin;
      this.consecutiveFailures = 0;
      // 协议 v2：按 host 的 resumeSeq 续接出站序号（与本地持久值取大者）
      this.outSeq.setNext(Math.max(ack.inner.resumeSeq, this.outSeq.peek()));
      // 协议 v3：桌面每次 auth 续发 relay 准入令牌；v1 记录由此升级为 v2
      if (ack.inner.relayGrant) this.record.relayGrant = ack.inner.relayGrant;
      this.record.version = 2;
      // 立即记录权威续接点；即使下一次刷新又来不及走 close 落盘，也尽量缩小回滚窗口。
      this.persistOutSeq();
      this.setState("ready");
      // 冲刷握手期间（同一轮事件循环里）先到的加密帧（典型：snapshot 紧随 auth_ack）
      const early = this.earlyFrames;
      this.earlyFrames = [];
      for (const frame of early) this.onEncryptedFrame(ws, frame);
    } catch (err) {
      ws.close();
      if (!this.stopped && generation === this.generation) {
        this.scheduleReconnect(err instanceof Error ? err : new MobileError("error.authFailed"), generation);
      }
    }
  }

  /**
   * 选下一个 host：LAN 直连随时可试；relay 项只有准入令牌可用时才试。
   * 全部 host 都不可试（只剩令牌失效的 relay）返回 null。
   */
  private pickHost(): string | null {
    for (let i = 0; i < this.hosts.length; i++) {
      const host = this.hosts[(this.hostIndex + i) % this.hosts.length]!;
      if (isRelayHost(host) && !isGrantUsable(this.record.relayGrant)) continue;
      this.hostIndex = (this.hostIndex + i + 1) % this.hosts.length;
      return host;
    }
    return null;
  }

  /** 桌面（经密文验证的）拒绝：unknown_device / bad_proof → 重新扫码；seq_rollback → 升级桌面 */
  private handleAuthRejected(error: string, ws: WebSocket): void {
    const incompatible = error === "seq_rollback";
    this.stopped = true;
    this.setState(
      incompatible ? "incompatible" : "unpaired",
      incompatible ? new MobileError("error.desktopUpgrade") : undefined,
    );
    ws.close();
  }

  private scheduleReconnect(reason: ConnectionDetail, generation: number): void {
    if (this.stopped || generation !== this.generation || this.reconnectTimer) return;
    this.consecutiveFailures++;
    // LAN 直连持续失败且 relay 项因令牌过期/缺失被 pickHost 跳过：无限重连不会自愈，
    // 停驻到 grant_expired 说明真实原因（回到局域网点「重试」即可经 LAN 认证续期）。
    if (this.consecutiveFailures >= 3 && this.hosts.some(isRelayHost) && !isGrantUsable(this.record.relayGrant)) {
      this.stopped = true;
      this.setState("grant_expired");
      return;
    }
    this.setState("reconnecting", reason);
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, this.backoffMax);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped && generation === this.generation) void this.connectOnce(generation);
    }, delay);
  }

  private onRawMessage(ws: WebSocket, ev: MessageEvent): void {
    if (ws !== this.ws) return;
    let frame: unknown;
    try {
      frame = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    const f = frame as { t?: unknown; c?: unknown; id?: unknown; deviceId?: unknown };
    // relay 控制帧（relay.hello / relay.error）：只与通道有关，业务层忽略
    if (f.t === "relay.hello" || f.t === "relay.error") return;
    // relay 广播语义：带 deviceId 且不是本设备的帧廉价丢弃（隔离由逐设备加密兜底）
    if (this.relay && typeof f.deviceId === "string" && f.deviceId !== this.record.deviceId) return;
    if (f.t !== "encrypted" || typeof f.c !== "string" || typeof f.id !== "string") return;
    if (this.state !== "ready") {
      // 握手阶段的消息由 waitFrame 处理；紧随 ack 到达的加密帧先缓冲，ready 后按序冲刷。
      // 上限 256 帧：relay 广播风暴/异常对端不能借此刷爆内存
      if (this.earlyFrames.length < 256) this.earlyFrames.push(frame);
      return;
    }
    this.onEncryptedFrame(ws, frame);
  }

  private onEncryptedFrame(ws: WebSocket, frame: unknown): void {
    const f = frame as Partial<RemoteEncryptedFrame>;
    if (typeof f.c !== "string") return;

    // 先解密鉴帧再动 seq 防重放：relay 广播下无 deviceId 的他设备残留帧（pair 期帧等）
    // 解不开直接丢弃，不能让它推进/触发本设备的 SeqGuard。
    const payload = openPayload(f.c, this.record.desktopPk, this.record.keyPair.secretKey);
    if (!payload) {
      // LAN 直连不存在串线，解密失败即篡改/密钥错配，主动断开（与桌面行为一致）
      if (this.relay) return;
      ws.close();
      return;
    }
    // 防重放：seq 必须严格递增；乱序 → 主动断开（桌面同款策略）
    if (!this.inSeq.accept(f.seq)) {
      ws.close();
      return;
    }
    this.routePayload(payload);
  }

  private routePayload(payload: RemoteEncryptedPayload): void {
    if (payload.kind === "event") {
      this.cb.onEvent(payload.event);
      return;
    }
    if (payload.kind === "response") {
      const entry = this.pending.get(payload.id);
      if (!entry) return;
      this.pending.delete(payload.id);
      clearTimeout(entry.timer);
      if (payload.ok) entry.resolve(payload.data);
      else entry.reject(payload.error == null ? new MobileError("error.commandFailed") : new Error(payload.error));
    }
  }

  private sendEncrypted(ws: WebSocket, id: string, payload: RemoteEncryptedPayload): void {
    const frame: RemoteEncryptedFrame = {
      id,
      seq: this.outSeq.take(),
      t: "encrypted",
      c: sealPayload(payload, this.record.desktopPk, this.record.keyPair.secretKey),
    };
    // relay 广播语义：帧外层带 deviceId，host 据此分流到本设备的虚拟连接
    if (this.relay) frame.deviceId = this.record.deviceId;
    ws.send(JSON.stringify(frame));
    // 出站 seq 节流持久化（每 32 帧一次；断连时由 close 路径兜底），跨连接单调
    if (this.outSeq.peek() % 32 === 0) void this.persistOutSeq();
  }

  /** 出站 seq 落盘（fire-and-forget：丢一次只让序号前进 32 以内，不回滚） */
  private persistOutSeq(): void {
    this.record.lastOutSeq = this.outSeq.peek();
    savePairing(this.record).catch(() => {
      // 持久化失败不阻塞通信（极端情况：host 侧基准线高于本地时由 seq_rollback 明示）
    });
  }

  private failAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }
}
