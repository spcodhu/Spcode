/**
 * Preload：渲染进程唯一的能力入口，白名单式暴露。
 */

import {
  type AdvancedSearchConfig,
  type AppSettings,
  type AutoLaunchStatus,
  type ComposerDraft,
  type DailyUsage,
  type HostCommandInput,
  type HostEvent,
  type ImageAttachment,
  type ImageContextMenuResult,
  type ImageGenConfig,
  IPC,
  type PickedFile,
  type ProjectGitInfo,
  type QuotaInfo,
  type RemotePairingInfo,
  type RemoteStatus,
  type SandboxStatusReport,
  type ScheduledRunRetry,
  type ScheduledRunRetryInput,
  type ScheduleTask,
  type ScheduleTaskInput,
  type SessionRegistryEntry,
  type SessionSearchResultItem,
  type SessionUsageSnapshot,
  type SettingsNavigationTarget,
  type UpdateState,
  type WebFetchConfig,
  type WindowChromeState,
  type WindowCloseAction,
  type WorkspaceFileMenuInput,
  type WorkspaceFileMenuResult,
} from "@spcode/shared";
import { contextBridge, ipcRenderer } from "electron";

// 新建窗口时主进程可能在 React effect 订阅前就发出导航事件；preload 提前监听并暂存最后一次请求
const openSettingsListeners = new Set<(target: SettingsNavigationTarget) => void>();
let bufferedOpenSettings: SettingsNavigationTarget | null = null;
ipcRenderer.on(IPC.openSettings, (_event, target: SettingsNavigationTarget) => {
  if (target !== "usage") return;
  if (openSettingsListeners.size === 0) {
    bufferedOpenSettings = target;
    return;
  }
  bufferedOpenSettings = null;
  for (const cb of openSettingsListeners) cb(target);
});

export interface SpcodeApi {
  /** 发送带 id 的宿主命令并等待响应 */
  command<T = unknown>(cmd: HostCommandInput): Promise<T>;
  /** 订阅宿主事件流 */
  onEvent(cb: (event: HostEvent) => void): () => void;
  /** 权限确认回复；rememberProject=true 时由主进程把真实请求沉淀为当前项目规则 */
  replyPermission(requestId: string, approved: boolean, scope?: import("@spcode/shared").PermissionScope): void;
  /** 撤销免审批授权（会话级临时授权与待决请求）；项目持久规则在设置页逐条移除 */
  revokePermissions(sessionId?: string): Promise<{ ok: boolean }>;
  /** 结构化提问回复（AskUserQuestion 工具） */
  replyQuestion(requestId: string, answers: import("@spcode/shared").QuestionAnswers): void;
  /** 会话注册表（跨重启持久化） */
  listSessions(): Promise<SessionRegistryEntry[]>;
  removeSession(id: string): Promise<void>;
  /** 会话标题+正文全文搜索 */
  searchSessions(query: string): Promise<SessionSearchResultItem[]>;
  /** 定时任务 CRUD 与立即试运行 */
  scheduleList(): Promise<ScheduleTask[]>;
  scheduleCreate(input: ScheduleTaskInput): Promise<ScheduleTask>;
  scheduleUpdate(id: string, patch: Partial<ScheduleTaskInput>): Promise<ScheduleTask | null>;
  scheduleDelete(id: string): Promise<void>;
  scheduleRunNow(id: string): Promise<string>;
  /** 会话错误卡的持久化定时重试 */
  runRetryList(): Promise<ScheduledRunRetry[]>;
  runRetrySchedule(input: ScheduledRunRetryInput): Promise<ScheduledRunRetry>;
  runRetryCancel(id: string): Promise<void>;
  /** 用量聚合（按日×模型）与厂商配额 */
  usageSummary(days?: number): Promise<DailyUsage[]>;
  /** 指定会话的跨日累计用量（含 revision，防止历史/实时快照竞态） */
  usageSession(sessionId: string): Promise<SessionUsageSnapshot>;
  usageAggregate(range: "today" | "week" | "all"): Promise<{
    total: import("@spcode/shared").UsageAggregate;
    byModel: Record<string, import("@spcode/shared").UsageAggregate>;
  }>;
  quotaQuery(force?: boolean): Promise<QuotaInfo[]>;
  /** 沙盒运行状态（设置页展示真实状态与不可用原因） */
  sandboxStatus(): Promise<SandboxStatusReport>;
  /** 选择项目文件夹 */
  pickDirectory(): Promise<string | null>;
  /** 在 Finder/资源管理器中显示路径 */
  revealPath(path: string): Promise<void>;
  /** 选择图片附件（多选，base64 内联） */
  pickImages(): Promise<{ name: string; mimeType: string; data: string }[]>;
  /** 显示原生图片菜单：复制位图 / 另存为 / 默认应用打开 */
  showImageContextMenu(image: ImageAttachment): Promise<ImageContextMenuResult>;
  /** 选择任意文件（MD 输入模式）：文本类含内容，图片转附件，二进制/超大标 rejected */
  pickFiles(): Promise<PickedFile[]>;
  /** 输入框草稿：全量读取（启动时）/ 全量保存（防抖） */
  getComposerDrafts(): Promise<Record<string, ComposerDraft>>;
  setComposerDrafts(drafts: Record<string, ComposerDraft>): Promise<void>;
  /** 外观：字体导入/字体数据/主题 JSON 导入 */
  pickFontFile(): Promise<{ file: string; family: string } | null>;
  getFontData(fileName: string): Promise<Uint8Array | null>;
  pickThemeFile(): Promise<string | null>;
  getSettings(): Promise<AppSettings>;
  /** 原生窗口平台与全屏状态；用于 macOS 非全屏红绿灯 inset 自适应 */
  getWindowChrome(): Promise<WindowChromeState>;
  onWindowChromeChanged(cb: (state: WindowChromeState) => void): () => void;
  /** 共享 Modal 遮罩显隐：Windows 原生窗口按钮随遮罩切换配色 */
  windowModalOverlaySet(open: boolean): Promise<void>;
  /** Windows 用户点窗口叉号后的关闭确认与选择 */
  onWindowCloseRequested(cb: () => void): () => void;
  /** 订阅主进程请求打开设置指定页（如菜单栏「查看用量」），返回取消订阅函数 */
  onOpenSettings(cb: (target: SettingsNavigationTarget) => void): () => void;
  windowCloseResolve(action: WindowCloseAction): Promise<void>;
  readPlanFile(path: string): Promise<string>;
  /** 右侧工作区面板预览：主进程按 sessionId 查注册表确定 cwd/scratch，渲染层不能指定目录 */
  readWorkspaceFile(path: string, sessionId: string): Promise<{ path: string; text: string }>;
  /** 显示原生文件菜单：默认应用打开 / 复制路径 / 在文件管理器中显示 */
  showWorkspaceFileMenu(input: WorkspaceFileMenuInput): Promise<WorkspaceFileMenuResult>;
  /** Markdown 本地图片：相对路径以 documentPath 所在目录解析，主进程仍只准读当前会话工作区 */
  readWorkspaceImage(
    path: string,
    sessionId: string,
    documentPath?: string,
  ): Promise<{ path: string; mimeType: string; data: string }>;
  setSettings(patch: Partial<AppSettings>): Promise<AppSettings>;
  /** Windows/macOS 系统登录项真实状态与一键设置 */
  autoLaunchStatus(): Promise<AutoLaunchStatus>;
  autoLaunchSetEnabled(enabled: boolean): Promise<AutoLaunchStatus>;
  /** 应用版本号（设置页更新通道开关展示默认值用） */
  getAppVersion(): Promise<string>;
  /** 高级搜索「测试连接」：主进程发真实请求验证配置 */
  searchTest(config: AdvancedSearchConfig): Promise<{ ok: true; count: number } | { ok: false; error: string }>;
  /** WebFetch 抓取后端「测试连接」：主进程发真实请求验证配置 */
  webFetchTest(config: WebFetchConfig): Promise<{ ok: true; length: number } | { ok: false; error: string }>;
  /** 生图技能「测试生成」：主进程真实生成一张测试图，成功返回位图供设置页预览 */
  imageGenTest(
    config: ImageGenConfig,
  ): Promise<{ ok: true; image: { mimeType: string; data: string } } | { ok: false; error: string }>;
  /** 输入框下方项目 Git 状态 / 本地分支切换；普通目录的 info 为 null */
  projectGitInfo(cwd: string): Promise<ProjectGitInfo | null>;
  projectGitSwitch(cwd: string, branch: string): Promise<ProjectGitInfo>;
  /** 会话 git 改动（评审 R3-F2）：基线状态 / diff 内容 / 还原（stash push 可恢复） */
  sessionGitState(id: string): Promise<{ hasBaseline: boolean; changed: boolean; stat: string }>;
  sessionGitDiff(id: string): Promise<{ stat: string; patch: string; untracked: string[] } | null>;
  sessionGitRevert(id: string): Promise<string | null>;
  /** 远程控制：状态（开关/监听地址/设备列表/当前配对窗口） */
  remoteStatus(): Promise<RemoteStatus>;
  /** 远程控制开关（可选同时设置端口；null = 随机端口），返回最新状态 */
  remoteSetEnabled(enabled: boolean, port?: number | null): Promise<RemoteStatus>;
  /** 重新生成 OTP 并返回 QR payload（单次有效，5 分钟过期） */
  remoteRegeneratePairing(): Promise<RemotePairingInfo>;
  /** 解绑（吊销）已配对设备 */
  remoteUnpairDevice(deviceId: string): Promise<boolean>;
  /** 测试 relay 地址与访问密钥，不占用真实会话 channel */
  remoteRelayTest(input: {
    url: string;
    accessKey?: string | null;
  }): Promise<{ ok: true } | { ok: false; error: string }>;
  /** 飞书通道：解绑授权用户（open_id） */
  remoteFeishuUnbind(openId: string): Promise<boolean>;
  /** 更新：状态查询与订阅 / 手动检查 / 手动下载 / 重启安装 / 忽略版本 */
  updateGetState(): Promise<UpdateState>;
  onUpdateState(cb: (state: UpdateState) => void): () => void;
  /** 关于页主动检查；返回 false = 更新器未初始化（开发运行/未配置更新源） */
  updateCheck(): Promise<boolean>;
  updateDownload(): Promise<void>;
  updateInstall(): Promise<void>;
  updateIgnore(version: string): Promise<void>;
}

const api: SpcodeApi = {
  command(cmd) {
    // id 由主进程补发（preload 不引 crypto——为 sandbox:true 扫清障碍，评审 R3-C6）
    return ipcRenderer.invoke(IPC.hostCommand, cmd);
  },
  onEvent(cb) {
    const listener = (_e: unknown, event: HostEvent) => cb(event);
    ipcRenderer.on(IPC.hostEvent, listener);
    return () => ipcRenderer.removeListener(IPC.hostEvent, listener);
  },
  replyPermission(requestId, approved, scope) {
    ipcRenderer.send(IPC.permissionReply, { requestId, approved, scope });
  },
  revokePermissions(sessionId) {
    return ipcRenderer.invoke(IPC.permissionRevoke, sessionId);
  },
  replyQuestion(requestId, answers) {
    ipcRenderer.send(IPC.questionReply, { requestId, answers });
  },
  listSessions() {
    return ipcRenderer.invoke(IPC.listSessions);
  },
  removeSession(id) {
    return ipcRenderer.invoke(IPC.removeSession, id);
  },
  searchSessions(query) {
    return ipcRenderer.invoke(IPC.searchSessions, query);
  },
  scheduleList() {
    return ipcRenderer.invoke(IPC.scheduleList);
  },
  scheduleCreate(input) {
    return ipcRenderer.invoke(IPC.scheduleCreate, input);
  },
  scheduleUpdate(id, patch) {
    return ipcRenderer.invoke(IPC.scheduleUpdate, id, patch);
  },
  scheduleDelete(id) {
    return ipcRenderer.invoke(IPC.scheduleDelete, id);
  },
  scheduleRunNow(id) {
    return ipcRenderer.invoke(IPC.scheduleRunNow, id);
  },
  runRetryList() {
    return ipcRenderer.invoke(IPC.runRetryList);
  },
  runRetrySchedule(input) {
    return ipcRenderer.invoke(IPC.runRetrySchedule, input);
  },
  runRetryCancel(id) {
    return ipcRenderer.invoke(IPC.runRetryCancel, id);
  },
  usageSummary(days) {
    return ipcRenderer.invoke(IPC.usageSummary, days);
  },
  usageSession(sessionId) {
    return ipcRenderer.invoke(IPC.usageSession, sessionId);
  },
  usageAggregate(range) {
    return ipcRenderer.invoke(IPC.usageAggregate, range);
  },
  quotaQuery(force?: boolean) {
    return ipcRenderer.invoke(IPC.quotaQuery, force);
  },
  sandboxStatus() {
    return ipcRenderer.invoke(IPC.sandboxStatus);
  },
  pickDirectory() {
    return ipcRenderer.invoke(IPC.pickDirectory);
  },
  revealPath(path) {
    return ipcRenderer.invoke(IPC.revealPath, path);
  },
  pickImages() {
    return ipcRenderer.invoke(IPC.pickImages);
  },
  showImageContextMenu(image) {
    return ipcRenderer.invoke(IPC.imageContextMenu, image);
  },
  pickFiles() {
    return ipcRenderer.invoke(IPC.pickFiles);
  },
  getComposerDrafts() {
    return ipcRenderer.invoke(IPC.getComposerDrafts);
  },
  setComposerDrafts(drafts) {
    return ipcRenderer.invoke(IPC.setComposerDrafts, drafts);
  },
  pickFontFile() {
    return ipcRenderer.invoke(IPC.pickFontFile);
  },
  getFontData(fileName) {
    return ipcRenderer.invoke(IPC.getFontData, fileName);
  },
  pickThemeFile() {
    return ipcRenderer.invoke(IPC.pickThemeFile);
  },
  getSettings() {
    return ipcRenderer.invoke(IPC.getSettings);
  },
  getWindowChrome() {
    return ipcRenderer.invoke(IPC.windowChromeGet);
  },
  onWindowChromeChanged(cb) {
    const listener = (_e: unknown, state: WindowChromeState) => cb(state);
    ipcRenderer.on(IPC.windowChromeChanged, listener);
    return () => ipcRenderer.removeListener(IPC.windowChromeChanged, listener);
  },
  windowModalOverlaySet(open) {
    return ipcRenderer.invoke(IPC.windowModalOverlaySet, open);
  },
  onWindowCloseRequested(cb) {
    const listener = () => cb();
    ipcRenderer.on(IPC.windowCloseRequested, listener);
    return () => ipcRenderer.removeListener(IPC.windowCloseRequested, listener);
  },
  onOpenSettings(cb) {
    openSettingsListeners.add(cb);
    if (bufferedOpenSettings) {
      const target = bufferedOpenSettings;
      bufferedOpenSettings = null;
      cb(target);
    }
    return () => openSettingsListeners.delete(cb);
  },
  windowCloseResolve(action) {
    return ipcRenderer.invoke(IPC.windowCloseResolve, action);
  },
  readPlanFile(path) {
    return ipcRenderer.invoke(IPC.planRead, path);
  },
  readWorkspaceFile(path, sessionId) {
    return ipcRenderer.invoke(IPC.workspaceFileRead, path, sessionId);
  },
  showWorkspaceFileMenu(input) {
    return ipcRenderer.invoke(IPC.workspaceFileMenu, input);
  },
  readWorkspaceImage(path, sessionId, documentPath) {
    return ipcRenderer.invoke(IPC.workspaceImageRead, path, sessionId, documentPath);
  },
  getAppVersion() {
    return ipcRenderer.invoke(IPC.getAppVersion);
  },
  setSettings(patch) {
    return ipcRenderer.invoke(IPC.setSettings, patch);
  },
  autoLaunchStatus() {
    return ipcRenderer.invoke(IPC.autoLaunchStatus);
  },
  autoLaunchSetEnabled(enabled) {
    return ipcRenderer.invoke(IPC.autoLaunchSetEnabled, enabled);
  },
  searchTest(config) {
    return ipcRenderer.invoke(IPC.searchTest, config);
  },
  webFetchTest(config) {
    return ipcRenderer.invoke(IPC.webFetchTest, config);
  },
  imageGenTest(config) {
    return ipcRenderer.invoke(IPC.imageGenTest, config);
  },
  projectGitInfo(cwd) {
    return ipcRenderer.invoke(IPC.projectGitInfo, cwd);
  },
  projectGitSwitch(cwd, branch) {
    return ipcRenderer.invoke(IPC.projectGitSwitch, cwd, branch);
  },
  sessionGitState(id) {
    return ipcRenderer.invoke(IPC.sessionGitState, id);
  },
  sessionGitDiff(id) {
    return ipcRenderer.invoke(IPC.sessionGitDiff, id);
  },
  sessionGitRevert(id) {
    return ipcRenderer.invoke(IPC.sessionGitRevert, id);
  },
  remoteStatus() {
    return ipcRenderer.invoke(IPC.remoteStatus);
  },
  remoteSetEnabled(enabled, port) {
    return ipcRenderer.invoke(IPC.remoteSetEnabled, enabled, port);
  },
  remoteRegeneratePairing() {
    return ipcRenderer.invoke(IPC.remoteRegeneratePairing);
  },
  remoteUnpairDevice(deviceId) {
    return ipcRenderer.invoke(IPC.remoteUnpairDevice, deviceId);
  },
  remoteRelayTest(input) {
    return ipcRenderer.invoke(IPC.remoteRelayTest, input);
  },
  remoteFeishuUnbind(openId) {
    return ipcRenderer.invoke(IPC.remoteFeishuUnbind, openId);
  },
  updateGetState() {
    return ipcRenderer.invoke(IPC.updateGetState);
  },
  updateCheck() {
    return ipcRenderer.invoke(IPC.updateCheck);
  },
  onUpdateState(cb) {
    const listener = (_e: unknown, state: UpdateState) => cb(state);
    ipcRenderer.on(IPC.updateState, listener);
    return () => ipcRenderer.removeListener(IPC.updateState, listener);
  },
  updateDownload() {
    return ipcRenderer.invoke(IPC.updateDownload);
  },
  updateInstall() {
    return ipcRenderer.invoke(IPC.updateInstall);
  },
  updateIgnore(version) {
    return ipcRenderer.invoke(IPC.updateIgnore, version);
  },
};

contextBridge.exposeInMainWorld("spcode", api);
