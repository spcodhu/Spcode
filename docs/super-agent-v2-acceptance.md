# Super Agent V2 验收记录

> 更新时间：2026-12-05。分支 `feature/super-agent-v2`。
> 口径：自动化（fake 确定性）与真实环境分开标注；未执行的不写成已通过。

## 1. 自动化验证（已执行，全绿）

执行环境：macOS（本机），Node 22.22.2，pnpm 9.15.9。与 ci.yml 同序。

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| Lint | `pnpm lint` | ✅（3 warnings / 4 infos 为 master 既有，非 error） |
| 类型 | `pnpm typecheck` | ✅ 全部 6 个工作区包 |
| 单测 | `pnpm test` | ✅ 领域 33 + 服务 69 + 桌面 1142（6 跳过）+ 移动 149 |
| 构建 | `pnpm build` | ✅ 全部包（含 superagent-server esbuild + lark SDK 打包、superagent-web vite） |
| 桌面 E2E | `pnpm --filter @spcode/desktop test:e2e` | ✅ 30 passed / 3 skipped（Windows 用例） |
| Web E2E | `pnpm --filter @spcode/superagent-web test:e2e` | ✅ 3 passed（确认批准/拒绝、产物下载、轨迹、设置全链） |

### 服务单测覆盖要点（69）

- 存储：schema v1、sourceKey 唯一、软删除重建、Outbox 同会话保序/退避/UNKNOWN 恢复、重启 interrupted、确认过期、trace 索引检索/清理、事务回滚。
- 执行核心：全局并发 FIFO + 同会话互斥、确认批准/拒绝/超时/双击幂等、提问答案回传、子进程崩溃/模型错误失败收尾、停止取消、空闲退出 + sessionFile 复活、并行工作区隔离、真实 git 克隆、**trace 阶段完整性断言（REQUIRED_RUN_STAGES 缺一即失败）**。
- 服务：device bootstrap / 账号登录 / 强制改密 / 角色（viewer/operator/admin）/ 不可信 Host 421 / 不可信 Origin 403 / TLS 403 / 分享匿名访问与撤销 / 路径穿越 403 / WSS 认证与广播 / trace 检索 / 重启钩子。
- 飞书集成（FakeFeishuApi，11）：群 @ 受理→结果、eventId 去重、未授权观测、空配置提示、话题独立会话、私聊持久会话、确认卡授权校验 + 终态更新、提问文本作答、重启 SENDING→UNKNOWN 不重发、产物 ShareLink、未配置不崩。

### 构建产物冒烟（已执行）

1. fake runner：bootstrap→建会话→发消息→completed→13 span 覆盖全部必需阶段→SIGTERM 优雅关机。✅
2. **真实 agent-runtime 子进程（无 fake、无模型密钥）**：fork 真实 dist/agent-runtime.mjs → 模型调用失败 → run=failed + 可操作错误通知（"No API key found for the selected model"）落库 → trace/child 日志齐全 → 优雅关机。✅（验证真实 fork 路径与错误传播；配置模型后即可正常对话）
3. **本地镜像构建 + 容器级冒烟（colima，linux/amd64）**：✅
   - `build-local.sh --no-push` 构建成功（Rosetta 交叉构建，Clash 中继代理）；
   - 容器内 bwrap 冒烟（node 用户＝生产路径，三个 security-opt）通过；
   - http 测试模式起容器：nginx→health ✓、Web 静态 ✓、初始密码登录→强制改密→建会话→fake 轮次 completed ✓；
   - **admin/health 返回 sandbox state=active（linux）——OS 沙盒在容器内真实生效**；
   - 诊断结论：容器沙盒需 seccomp/apparmor/systempaths 三个 unconfined（无需 privileged）；Ubuntu 24.04 宿主另需 kernel.apparmor_restrict_unprivileged_userns=0（colima VM 已设；阿里云 Linux 3 无此限制）。

### 容器验证（CI 执行，本机无 Docker）

- 容器沙盒冒烟（本地 colima 实测通过）：node 用户（生产真实路径）+ `seccomp/apparmor/systempaths=unconfined` 三选项下 `bwrap --ro-bind / / --dev /dev --proc /proc true` 成功；无需 privileged/SYS_ADMIN。Ubuntu 24.04 宿主（含 colima VM）需 `kernel.apparmor_restrict_unprivileged_userns=0`；阿里云 Linux 3 无此限制。CI 流水线内置同款冒烟（尚未触发，主路径已改本地构建）。

## 2. 真实环境验收（待用户补环境执行）

需要：飞书生产应用（长连接 + im.message.receive_v1 + 收发权限 + 发布版本）、真实模型供应商密钥、阿里云服务器（域名已备案 + A 记录 + 安全组 80/443）、ACR 个人仓库 secrets（ACR_REGISTRY/ACR_NAMESPACE/ACR_USERNAME/ACR_PASSWORD）。

| # | 场景 | 状态 |
| --- | --- | --- |
| 1 | 本地真实模型：Web 对话流式回复；调研任务产出 outbox 报告，下载/分享手机可开 | ⏳ |
| 2 | outward 确认：Web/IM 批准继续、拒绝收尾、超时拒绝三态 | ⏳ |
| 3 | 飞书生产：授权群 @→口语受理→结果回话题；追问上下文连续；私聊同验；未授权忽略 + 一键加白 | ⏳ |
| 4 | IM 代码任务：公开 repo 克隆→修改→验证→本地 commit→群里摘要 + patch 链接 | ⏳ |
| 5 | 运行中杀服务→重启：历史完整、Run=interrupted、IM 不重发、再发消息正常 | ⏳ |
| 6 | 阿里云干净环境一行部署：装 Docker→一行 run→自动证书→首登改密→公网重复 1–5；更新/回滚演练 | ⏳ |
| 7 | 联调零补日志演练：任取一条飞书消息，仅凭 eventId 在 trace 搜索定位全链（Gate/工具/确认/投递） | ⏳ |
| 8 | 长期 dogfood：空闲子进程退出内存有界、日志轮转、产物/trace 清理、/data 备份即整机备份、连续数日无卡死 | ⏳ |

执行后逐项把结果（含日期、环境、证据截图/日志摘录）补记到本文件；失败项先修根因再复验，不移动已验收结论。

## 3. 已知边界（v1 取舍，非缺陷）

- 不做 push/PR/merge（凭据不下放 agent）；代码交付以 patch/bundle 产物。
- 不做定时任务、多 IM、S3/OSS、分布式/多实例；分层边界为后期扩容留缝。
- Web v1 简体中文硬编码；容器沙盒需三个 security-opt（已实测），Ubuntu 24.04 宿主另需放开 userns sysctl；不可用时如实降级并在健康页可见。
- 生产仅 Linux；macOS 可本地开发；Windows 服务端不支持。

## 4. 2026-12-09 模型供应商与插件增量验证

分支：`feature/super-agent-v2-models-plugins`。本机 Node 22 / pnpm，均使用临时 `SPCODE_HOME` 或临时目录。

| 检查 | 结果 |
| --- | --- |
| `pnpm lint && pnpm typecheck && pnpm test && pnpm build` | ✅ 全通过（lint 只有既有 warning/info，无 error） |
| Super-agent server 单测与集成 | ✅ 86 passed，含模型 revision、插件注册/加载/真实子进程、管理 API |
| Super-agent Web E2E | ✅ 15 passed，含供应商/模型 CRUD、启停、费率、默认模型、真实本地 HTTP 发现导入、插件安装启停卸载 |
| 桌面 Electron 回归 | ✅ 30 passed / 3 skipped（Windows 用例） |
| 真实 Pi 子进程 | ✅ 正常插件启动与释放；Provider 拒绝；空快照不执行工作区恶意 `.pi/extensions`；初始化失败回收进程 |
| context.append 协调 | ✅ 命名空间 section 可追加；替换完整 system prompt 被拒绝；权限门保持最后 |

未执行项保持原口径：真实公网模型对话、飞书生产凭据、公网阿里云部署与长期 dogfood 仍待验收，未用 fake runner 替代这些结论。DSH/Cordis 包、Provider/压缩插件和任意上下文变换仍属未开放边界，不是本次已验证能力。