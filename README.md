# Super Agent 一体化部署（Phase 2）

> 本分支提供内置账号与权限、内置 Nginx、统一 Web 工作台和独立 Worker Node。默认关闭控制面内置 Worker，推荐使用个人电脑上的单一独立 Worker。
>
> 完整配置与四种 Worker 拓扑见 [一体化部署手册](deploy/superagent/README.md)。

## 一键部署前准备

- 服务器已安装 Git、Docker 和 Docker Compose 插件；
- 服务器无需安装 Node.js、pnpm 或宿主机 Nginx；
- 首次部署建议在本地/CI 或网络正常的机器构建镜像。当前构建会过滤无关工作区、跳过 Electron 安装脚本，并持久化复用 pnpm Store；
- 生产使用域名 + HTTPS。纯 IP + HTTP 只适合临时测试，密码与 Cookie 不受 TLS 保护。

## 首次部署

```bash
git clone --branch feature/super-agent-phase-2 --single-branch \
  https://github.com/spcodhu/Spcode.git Spcode
cd Spcode/deploy/superagent
cp .env.example .env
vi .env
```

域名 + HTTPS 的最小配置：

```dotenv
SPCODE_PUBLIC_URL=https://agent.example.com
SPCODE_TRUSTED_HOSTS=agent.example.com
SPCODE_TRUSTED_ORIGINS=https://agent.example.com
SPCODE_NGINX_MODE=https
SPCODE_SUPERAGENT_ENABLED=1
SPCODE_LOCAL_WORKER_ENABLED=0
```

将证书放到 `tls/fullchain.pem` 和 `tls/privkey.pem`。

如果只是用 IP + 8080 临时验证，改用：

```dotenv
SPCODE_PUBLIC_URL=http://服务器IP:8080
SPCODE_TRUSTED_HOSTS=服务器IP:8080
SPCODE_TRUSTED_ORIGINS=http://服务器IP:8080
SPCODE_NGINX_MODE=http
SPCODE_ALLOW_INSECURE_PUBLIC=1
SPCODE_REQUIRE_TLS=0
SPCODE_TRUST_PROXY=0
SPCODE_SUPERAGENT_ENABLED=1
SPCODE_LOCAL_WORKER_ENABLED=0
SPCODE_PROXY_BIND_ADDRESS=0.0.0.0
SPCODE_PROXY_PORT=8080
```

服务器无法访问 Docker Hub、且个人加速器缺少 Node 缓存时，在 `.env` 中使用完整缓存地址：

```dotenv
SPCODE_NODE_BUILD_IMAGE=m.daocloud.io/docker.io/library/node:22.22.2-bookworm
SPCODE_NODE_RUNTIME_IMAGE=m.daocloud.io/docker.io/library/node:22.22.2-bookworm-slim
```

依赖下载默认使用 `https://registry.npmmirror.com`，可通过 `SPCODE_NPM_REGISTRY` 覆盖。随后一条命令构建并启动：

```bash
docker compose up -d --build
```

检查：

```bash
docker compose ps
docker compose logs -f --tail=200 superagent
curl http://服务器IP:8080/api/v1/health  # 域名部署则使用 https://域名/api/v1/health
```

健康响应应包含 `ok: true` 和 `authMode: "account"`。

## 首次登录与 Worker 配对

1. 打开 `SPCODE_PUBLIC_URL` 对应的地址；
2. 用户名使用 `admin`；
3. 密码来自 `.env` 的 `SPCODE_ADMIN_INITIAL_PASSWORD`，未设置时只在首次创建账号的日志中显示随机密码；
4. 按页面强制修改密码；
5. 进入 **Worker 与运维 → Worker 配置与部署**；
6. 选择“单一独立 Worker”，生成一次性配对码；
7. 将页面生成的完整命令复制到个人电脑的项目根目录执行；
8. 节点变为 ACTIVE 且配置显示已生效后，即可开始派活。

初始日志丢失或忘记密码时，不删除数据卷，直接运行：

```bash
docker compose exec --user node superagent \
  node /opt/spcode/control-plane/dist/account-admin.mjs reset-admin
```

该命令生成一次性恢复密码并撤销旧会话。容器未运行时的恢复方式见部署手册。

## 后续更新

```bash
cd Spcode
git pull --ff-only origin feature/super-agent-phase-2
cd deploy/superagent
docker compose up -d --build
```

普通源码更新会复用依赖清单层与 BuildKit pnpm Store，不应再出现近千个依赖全部重新下载。已有账号、配置、配对和任务保留在 `superagent-data` 数据卷中。

**不要执行 `docker compose down -v`**，除非明确要删除全部本地数据。

如果服务器资源不足或网络不稳定，可在本地/CI 构建并推送最终镜像，设置：

```dotenv
SPCODE_IMAGE=registry.example.com/namespace/spcode-superagent:phase2
```

服务器只拉取并运行：

```bash
docker compose pull
docker compose up -d --no-build
```

更多内容：飞书/GitHub/Cloudflare 图形化配置、Provider ACK、控制面重启、proxy 模式、PostgreSQL、多 Worker 集群及故障处理见 [deploy/superagent/README.md](deploy/superagent/README.md)。

---

# Spcod Harness

**中文** · [English](README.en.md)

以 [Pi](https://github.com/earendil-works/pi) 为引擎的 Agentic Code 桌面工作台。Spcod 将项目会话、工具执行、计划、权限审批和远程控制整合到同一套桌面界面中，支持 macOS 和 Windows。

[下载安装包](https://github.com/spcodhu/Spcode/releases) · [远程连接教程](docs/remote-connection.md) · [自托管 relay](https://github.com/spcodhu/spcod-relay) · [远程控制设计](docs/remote-control-design.md)

![Spcod 桌面工作台](docs/assets/release/desktop-home-zh.png)

## 核心功能

- **远程控制**：手机 PWA 支持会话流、项目与模型选择、定时任务、权限批准和多设备管理；提供局域网、公网 relay、Tailscale 和 Web Push。
- **自托管数据路径**：PWA 通道使用 X25519 与 NaCl box 端到端加密。部署自己的 relay 后，Spcod 官方不参与数据转发。
- **开发工作流**：聊天与项目双模式、计划模式、Git diff、stash 还原、全文搜索、会话 Fork 与导出。
- **Agent 工具**：read / write / edit / Bash / grep / find / ls、WebSearch、WebFetch、TodoWrite、AskUserQuestion、Task 子代理和 MCP。
- **长任务管理**：运行中插话、中断与恢复、自动上下文压缩、分层记忆和会话结束蒸馏。
- **模型与用量**：自定义模型和 OpenAI 兼容端点、七档思考强度、Token / 缓存 / 成本统计及供应商配额卡片。
- **桌面体验**：亮暗主题、主题与本地字体导入、图片附件、桌面通知、网络代理、中英文界面和自动更新。

## 架构

Renderer 使用 React 19、Zustand 和 Tailwind 4。Electron 主进程管理本地服务和远程连接，`AgentBridge` 通过结构化克隆与 `utilityProcess` 中的 AgentHost 交换类型化消息。AgentHost 基于 Pi 1.5.2，负责模型调用、会话状态和工具执行。

![Spcod 分层架构](docs/assets/release/architecture-zh.png)

## 快速开始

### 下载安装包

从 [GitHub Releases](https://github.com/spcodhu/Spcode/releases) 下载 macOS 或 Windows 版本。macOS 包当前未经过 Apple 开发者签名；如被 Gatekeeper 拦截，可执行：

```bash
xattr -cr /Applications/Spcod.app
```

首次打开后，在「设置 → 模型」中配置任一模型供应商的 API Key。

### 从源码运行

要求 Node.js 22.19 或更高版本，包管理器使用 pnpm 9。

```bash
pnpm install
pnpm dev
```

## 自托管远程控制

完整的局域网与公网连接步骤见 [远程连接教程](docs/remote-connection.md)。

![自托管远程控制链路](docs/assets/release/self-hosted-remote-zh.png)

1. 在自己的服务器部署 [spcod-relay](https://github.com/spcodhu/spcod-relay)，支持 Docker 和 Node.js 22.19+。
2. 公网部署时通过反向代理启用 TLS，得到 `wss://` 地址，并建议配置 `RELAY_ACCESS_KEY`。
3. 在桌面端打开「设置 → 远程控制」，启用服务并选择「自托管」，填写 relay 地址和访问密钥。
4. 生成配对码，用手机 PWA 扫码或粘贴完整配对码。8 位 OTP 已包含在配对码中，不能单独用于手动配对；只在同一网络使用时可以选择「仅局域网」。

relay 只转发密文，可见 deviceId、连接时间和流量等元数据。离线队列保存在内存中，重启后不保留。完整配置见 [自托管指南](https://github.com/spcodhu/spcod-relay/blob/master/docs/SELF_HOSTING.md)。

> 可选飞书机器人通道默认关闭，消息明文经过飞书平台，不属于 PWA 通道的端到端加密链路。

## 权限与沙盒

权限模式决定审批策略，沙盒决定 Bash 命令的操作系统边界。三档模式为「总是询问」「必要时询问」「总不询问」，按会话生效；常用命令可以保存为项目级免审批规则。

macOS 使用 Seatbelt，Linux 使用 bubblewrap，支持工作目录写入限制、敏感路径保护和网络域名控制。沙盒外重试始终需要确认。Windows 暂不支持命令沙盒，当前使用审批网关。

![工具执行、权限与沙盒](docs/assets/release/permission-sandbox-zh.png)

详细行为见 [权限模式](docs/permission-modes.md) 和 [命令沙盒](docs/sandbox.md)。

## 开发

```bash
pnpm dev                                      # Electron 开发模式与 HMR
pnpm typecheck                                # 全部工作区类型检查
pnpm test                                     # Vitest 单元测试
pnpm build                                    # 生产构建
pnpm --filter @spcode/desktop test:e2e        # Playwright E2E
pnpm --filter @spcode/desktop dist:mac        # macOS dmg + zip
pnpm --filter @spcode/desktop dist:win        # Windows NSIS + zip
```

E2E 使用临时 `SPCODE_HOME` 和独立 Electron 数据目录，不读写真实的 `~/.spcode/`。

## 数据目录

```text
~/.spcode/
├── settings.json       设置、权限规则和远程配置
├── sessions.json       会话注册表
├── schedules.json      定时任务
├── SOUL.md             长期人格与行为约定
├── USER.md MEMORY.md   用户信息与长期记忆
├── memory/             每日日志、lessons 和项目记忆
├── usage/*.jsonl       Token 与成本流水
├── plans/              计划模式的 PLAN.md
├── fonts/              导入的字体
├── remote/             配对密钥与远程状态
├── agent/              Pi 引擎数据、认证和会话文件
└── scratch/            聊天模式工作目录
```

## 文档

- [远程连接教程：局域网与公网](docs/remote-connection.md)（[English](docs/remote-connection.en.md)）
- [远程控制设计](docs/remote-control-design.md)
- [远程安全检查清单](docs/remote-security-checklist.md)
- [权限模式](docs/permission-modes.md)
- [命令沙盒](docs/sandbox.md)
- [网络代理](docs/network-proxy.md)
- [计划模式](docs/plan-mode-design.md)
- [飞书通道配置](docs/feishu-setup.md)

## 技术栈

TypeScript · pnpm monorepo · Electron 44 · React 19 · Zustand · Tailwind 4 · Pi 1.5.2 · Streamdown · electron-builder · electron-updater
