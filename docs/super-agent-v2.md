# Super Agent V2：通用数字员工（设计与使用）

> 状态：代码实现完成（WP0–WP7），自动化验证全绿；真实环境验收（飞书生产凭据 + 真实模型 + 阿里云公网部署）待执行，见 §6。
> 分支：`feature/super-agent-v2`（自 master）。旧 `feature/super-agent-phase-2` 已废弃，仅作移植来源保留。
> 部署指南：[deploy/superagent/README.md](../deploy/superagent/README.md)。

## 1. 定位

部署在用户服务器上的**通用数字员工**：一个常驻 Node 服务，两个入口——

- **Web 控制台**（域名 + HTTPS）：chat-first。对话、下达任务、看执行过程、批确认、取产物；服务大盘/Trace 与日志/IM/账号/模型收在"系统设置"。
- **飞书 IM**：授权群 @ 机器人、授权账号私聊直接派活。像同事一样：口语化受理 → 安静干活 → 回结果 + 产物链接；需要拍板时发确认卡。不向 IM 透出工具日志/内部 ID 等细节。

与旧方案（phase-2）的本质区别：

| 旧 | V2 |
| --- | --- |
| Router/Worker 分离、配对、租约/fence、Effect Executor、PostgreSQL 多 Router | 单 Node 服务 + 本地会话子进程；SQLite；无分布式机制 |
| 仓库中心：默认 spcodhu/Spcode、Issue 摘要、强制计划审批、Git 写全禁 | 会话中心：每会话独立工作区，任务通用；git 是普通工具；消息直接驱动执行 |
| Worker 对权限请求一律自动拒绝 | 沙盒内自动执行；outward/danger 上抛为 Web/IM 一键确认卡；可按会话开信任模式 |
| 管理后台式 Web，聊天依赖 Electron IPC 代理 | 全新 chat-first Web，直连服务端 API，零 Electron 依赖 |

DeepSeek 分层语义保留为单进程逻辑层（为后期水平扩容留缝）：Thread→Conversation，Worker/Executor→本地会话子进程，Gate→授权闸门，Ticket→Run（轮次），Attention→Confirmation。

## 2. 架构

```
浏览器（chat-first Web）        飞书（授权群/私聊）
     │ HTTPS + WSS                  │ Lark 长连接（出站）
     ▼                              ▼
┌─────────────────────────────────────────────┐
│ apps/superagent（单 Node 服务）              │
│ HTTP/WSS/静态 Web · 内置账号 · 公网安全      │
│ Conversation 引擎（SQLite v1）               │
│ IM Gateway + Outbox（保序/退避/UNKNOWN）     │
│ Confirmation Broker（双端裁决/超时兜底）     │
│ Session Manager（并发/空闲退出/恢复）        │
│ Artifact（outbox 扫描/下载/ShareLink）       │
│ Config Center（AES-256-GCM）· PiModelService │
│ PluginManager（不可变快照/能力白名单）       │
│ Trace（全链 JSONL + 索引检索）               │
└─────────────────────────────────────────────┘
     │ fork（每活跃会话一个，空闲 15min 退出，sessionFile 恢复）
     ▼
packages/agent-runtime（pi 宿主 + OS 沙盒，桌面共用同一运行时）
```

关键不变量：事实先落库再投递；每会话 1 个 active Run + FIFO 排队 + 全局并发（默认 2）；重启在途轮次标 interrupted 不自动重放；Outbox SENDING 遗留转 UNKNOWN 不盲目重发；确认超时（权限 10min/提问 30min）按拒绝/未答收尾。

### 代码地图

| 位置 | 职责 |
| --- | --- |
| `apps/superagent/src/conversations.ts` | 会话引擎：消息→轮次→子进程→确认→产物→结果 |
| `apps/superagent/src/session-runner.ts` | 会话子进程（长生命周期/权限上抛/三段式停止） |
| `apps/superagent/src/im-gateway.ts` + `integrations/feishu/` | 飞书 Gate/映射/卡片/Outbox |
| `apps/superagent/src/store.ts` / `trace.ts` | SQLite v1 / 全链 Trace |
| `apps/superagent/src/server.ts` | HTTP/WSS/静态/认证/安全 |
| `apps/superagent/src/model-service.ts` | Pi 多供应商目录、凭证与配置 revision |
| `apps/superagent/src/plugin-manager.ts` / `plugin-installer.ts` | 插件注册、精确来源安装、不可变快照 |
| `packages/agent-runtime/src/plugin-contract.ts` / `plugin-ui.ts` | 插件能力复核、Web/IM 扩展提问桥 |
| `apps/superagent-web/` | chat-first 控制台 + 系统设置 + trace UI |
| `packages/superagent/` | 纯领域：状态机/Gate/IM 映射 |
| `packages/shared/src/superagent.ts` / `control-client.ts` | V2 wire 协议 / Client SDK |
| `packages/agent-runtime/` | pi 宿主（桌面与服务器共用） |
| `deploy/superagent/` + `.github/workflows/superagent-image.yml` | 一体化镜像 / ACR 流水线 |

## 3. 使用

### 本地开发

```bash
pnpm install
pnpm --filter @spcode/superagent-server build
pnpm --filter @spcode/superagent-web build
SPCODE_SUPERAGENT_FAKE_RUNNER=1 pnpm --filter @spcode/superagent-server start
# 终端打印 http://127.0.0.1:47831/#bootstrap=<token>，浏览器打开即用（fake 模型）
```

真实模型：去掉 FAKE_RUNNER，登录后系统设置 → 模型与供应商配置密钥和默认模型。支持 Pi 内置多供应商目录、完整兼容协议、自定义供应商/模型 CRUD、启停、在线发现导入、目录同步和费率覆盖；密钥只写不回显。配置变化不打断当前轮次，下一轮使用新 revision。数据在 `~/.spcode/superagent/`。

**备用模型顺序**：模型与供应商页可配置有序备用列表（`modelFallbackOrder`）。默认模型不可用（缺失/停用/无密钥）时按顺序选下一个可用模型；运行期模型报错且本轮尚未执行任何工具时，自动切换备用模型重试本轮（已执行工具不重试，避免重复副作用），并在会话内插 notice 说明切换。显式选择模型的会话严格只用该模型，不回退。

### 插件

系统设置 → 插件可安装并选配 **Pi 原生插件**：精确 npm 版本、完整 Git commit 或受信本地目录。首版支持工具、技能、提示词和受约束的 `context.append`；Provider、压缩和任意上下文变换不开放，DSH/Cordis 包不直接兼容。安装默认停用，启停/排序/更新在当前轮次结束后生效。详见 [插件架构与开发指南](super-agent-plugins.md)。

### 生产部署

见 [deploy/superagent/README.md](../deploy/superagent/README.md)：一行 `docker run -e SPCODE_DOMAIN=...`，自动证书，首启日志取初始密码。

### 飞书接入

1. 飞书开发者后台：事件订阅选**长连接**，添加 `im.message.receive_v1`；开通机器人收发群/单聊、读取机器人所在群列表与群成员的权限；发布版本。
2. Bot Open ID 用 `bot/v3/info` 获取（`ou_...`，是 bot 的 open_id，不是你的）。
3. Web 系统设置 → IM 集成，点击"配置密钥"：App ID、App Secret、Bot Open ID 均为**只写不回显**，留空保留原值；三张状态卡分别显示配置状态，可逐项清除。保存后既有热重载会自动重建长连接，状态条显示"已连接/已配置未连接/未配置"。
4. **授权群**：点击"添加授权群"，从机器人已加入的群下拉列表搜索并多选；列表显示群名、chatId 与描述。接口不可用或缺 scope 时弹窗会提示原因，仍可在手动输入区填 `oc_...`。已添加群以标签展示，可逐个移除。
5. **授权操作人**：点击"添加授权人"，可先选授权群再多选群成员（姓名 + openId）；也可让 TA 私聊机器人发一条消息，再在"最近未授权消息"一键加白；手动输入 `ou_...` 始终可用。
   - 授权模型只有一个 `authorizedOperators` 列表：**列表中的用户同时获得授权群内 @ 派活与直接私聊派活两种权限**。
   - 群消息加白会同时加入群 chatId 与操作人 openId；**私聊消息加白只加入操作人 openId，不会把 p2p chatId 写入授权群**。
   - 飞书 API 不提供"组织管理员"或"机器人私聊联系人"枚举，因此授权人来源就是群成员、未授权事件与手动输入三条路径。
6. 右上角"发送测试消息"可验证指定 `oc_...` 群的投递；群里 @ 机器人或授权人私聊即可派活。每轮最多两条回复（受理+结果），确认/提问另发卡。
7. **群消息接收与历史回补**：
   - 默认只接收 @ 机器人的群消息；@ 触发时自动回拉近期群历史（`im.message.list`）作为背景上下文，覆盖服务启动前的历史与**编辑后的最新内容**。
   - 在 IM 集成开启「接收群内所有消息（免@）」后，实时接收授权群内所有消息作背景，**仍只响应 @**。需开通敏感权限 `im:message.group_msg`（见下表），经企业管理员审批并重新发布应用后生效；未授予时仅 @ 消息可达。
   - **编辑后才 @ 的消息不会主动触发回复**（飞书不推送编辑事件）；其编辑后内容会在下次 @ 触发时作为上下文可见。如需机器人响应，请另发一条 @ 消息。

**飞书权限清单**：

| 权限 | 类型 | 用途 |
| --- | --- | --- |
| `im:message` | 基础 | 读取/发送消息 |
| `im:message.group_at_msg:readonly` | 基础 | 接收群内 @ 机器人消息事件 |
| `im:message.p2p_msg:readonly` | 基础 | 接收单聊消息 |
| `im:message.group_msg` | **敏感** | 接收群内所有消息（免@）与读取非@历史；需管理员审批+重新发布 |
| `im:chat:readonly` | 基础 | 读取机器人所在群列表 |
| 群成员读取、消息资源（图片/文件）读取 | 基础 | 授权人勾选、附件下载 |

### 时间感知与上下文压缩

- **时间感知**：每轮 prompt 前置「当前时间」锚点与消息发送时间戳（默认 `Asia/Shanghai`，可在「上下文与压缩」设置改时区），模型可感知消息间隔、正确理解「昨天/前几天」。
- **时效压缩**：距上次活动超过 `compactionMaxAgeHours`（默认 12h）或距上次压缩超过 `compactionMaxTurns`（默认 30 轮）时，自动压缩旧上下文并注入时间断点提示，把新消息按新话题处理；阈值在「上下文与压缩」设置可调，设 0 禁用。token 触发的自动压缩与旧工具结果清扫（microcompact）始终作为兜底；短对话压缩可能不实际折叠，但断点提示仍保证语义。
- **群聊背景回补窗口**：`contextBackfillHours`（默认 48h）/`contextMaxMessages`（默认 50）控制回补范围与背景块大小。

Web 三页统一使用 React 19 + Arco Design（锁定 `2.66.19`），布局沿用桌面端工作台骨架；默认亮色，支持暗色切换并本地持久化，Markdown 渲染基底随主题联动。设置页采用统一的管理后台标题、分组面板、表格与表单；所有密钥、仓库绑定、删除与清理操作均使用组件库 Modal/Popconfirm，不再使用浏览器原生 prompt/confirm。

### 交付约定

agent 把要交给用户的文件写工作区 `outbox/` 目录 → 轮次结束自动登记产物 → Web 下载/分享，IM 结果卡附限时分享链接。上传在 `uploads/`；会话可绑定 Git 仓库（服务克隆，token 克隆后即剥离；v1 不做 push）。

## 4. 日志与 Trace

- 运维日志：终端 + `/data/superagent/logs/superagent.log`（轮转）+ 系统设置实时日志页。
- 每轮全链 trace：`traces/<runId>.jsonl`（message.persist→run.queue→run.start→child.spawn→session.open→prompt.send→pi.event(每个工具)→permission.request/decide→artifact.register→run.end→outbox.enqueue/send→im.reply）；IM 前置阶段在 `traces/im_<eventId>.jsonl`。
- 服务大盘：系统设置首位「服务大盘」，执行中/排队/今日 Tokens/今日成本数字卡 + ECS 风格时间序列图表（1小时~14天窗口，分钟级采样 + 逐次 token 流水，按模型拆曲线）+ 按模型用量表；服务操作（重启/清理）收在页头按钮。
- 检索：系统设置 → 「Trace 与日志」独立 tab → trace 搜索（飞书 eventId / 会话 id / 轮次 id）+ 实时日志弹窗；会话内"执行轨迹"抽屉看瀑布时间线。
- 脱敏：密钥/token 永不入 trace；文本默认截断（`SPCODE_TRACE_FULL_TEXT=1` 全量）；保留期默认 30 天可清理。

## 5. 验证命令（与 ci.yml 对齐）

```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm build
pnpm --filter @spcode/superagent-server test        # 领域/存储/执行/服务/IM 单测与集成
pnpm --filter @spcode/superagent-web build && pnpm --filter @spcode/superagent-web test:e2e
pnpm --filter @spcode/desktop build && pnpm --filter @spcode/desktop test:e2e   # 桌面回归（运行时抽取）
```

E2E 跑在临时 SPCODE_HOME（`.tmp/superagent-e2e-home`），fake runner 确定性注入确认与产物，不读写真实 `~/.spcode`。

## 6. 验收清单

### 自动化（已通过）

- [x] 领域状态机/Gate/IM 映射/确认幂等与超时（33 单测）
- [x] 存储/重启恢复/Outbox 保序与 UNKNOWN/trace 索引（25 单测）
- [x] 执行核心：并发 FIFO、确认三态、崩溃/超时/空闲恢复、并行隔离、真实 git 克隆、trace 阶段完整性（52 单测）
- [x] 服务：认证/角色/CSRF/TLS/Host/分享撤销/WSS/trace 检索/重启钩子（58 单测）
- [x] 飞书集成：群/私聊/话题/去重/未授权一键加白/确认卡/提问/重启不重发/产物链接/密钥恢复重连（12 集成测试）
- [x] 模型供应商：目录/密钥/自定义供应商和模型 CRUD、启停、费率、默认模型、真实本地 HTTP 发现导入与 revision（单测 + 2 E2E）
- [x] 插件：安装/启停/排序/卸载、不可变版本、真实子进程生命周期、Provider/工具覆盖拒绝、项目恶意扩展隔离（单测 + 1 E2E）
- [x] Web E2E：确认批准/拒绝、产物下载、轨迹、设置全链，以及密钥标签、群目录、成员选择、私聊/群聊加白、接口降级、明暗主题与侧栏折叠持久化、390px 布局、模型供应商和插件（15 用例）
- [x] 桌面回归：1142 单测 + 30 E2E（运行时抽取无损）
- [x] 构建产物冒烟：bootstrap→对话→13 span 全阶段→优雅关机

### 真实环境（待用户补环境执行，结果如实记录于 docs/super-agent-v2-acceptance.md）

- [ ] 真实模型：Web 对话流式回复；调研任务产出 outbox 报告并下载/分享
- [ ] outward 确认：Web/IM 批准/拒绝/超时三态
- [ ] 飞书生产：授权群 @→受理→结果回话题；追问连续；私聊；未授权一键加白
- [ ] IM 代码任务：公开 repo 克隆→修改→验证→本地 commit→群里摘要+patch
- [ ] 运行中杀服务→重启：历史完整、interrupted、IM 不重发
- [ ] 阿里云干净环境一行部署：自动证书→首登改密→公网重复上述；更新/回滚演练
- [ ] 联调零补日志演练：仅凭飞书 eventId 在 trace 搜索定位全链
- [ ] 长期 dogfood：空闲退出内存有界、日志轮转、产物/trace 清理、连续数日无卡死

## 7. 已知边界（v1 取舍）

- 不做 push/PR/merge（凭据不下放 agent）；代码交付以 patch/bundle 产物。后续以"发布确认+受控凭据"增量补。
- 不做定时任务、多 IM（接口已留缝）、S3/OSS、分布式/多实例（分层边界即未来拆分边界）。
- Web 界面 v1 为简体中文硬编码（i18n 抽取后续）；容器沙盒需三个 security-opt（seccomp/apparmor/systempaths unconfined，已实测），Ubuntu 24.04 宿主另需放开 userns sysctl；不可用时如实降级。
- Windows 服务端不支持（生产仅 Linux；macOS 可本地开发）。
- 插件首版只支持 Pi 原生工具/技能/提示词/context.append，不直接运行 DSH/Cordis 插件；插件是受信进程内代码，不等同 OS 沙盒。