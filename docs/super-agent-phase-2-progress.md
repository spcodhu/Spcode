# Super Agent 阶段二使用、测试与环境配置

> 更新时间：2026-11-23。阶段二代码与 Fake/临时基础设施验收已完成。真实公网账号安全、云 PostgreSQL、真实云 Worker、云 S3/OSS、GitHub/飞书生产凭据和真实模型负载仍需你补环境后联调，不在本文冒充已验收。

## 1. 已实现范围

- 公网 Web：Spcode 内置账号、viewer/operator/admin、初始超管强制改密、Secure Cookie、可信 Host/Origin、TLS 代理、CSRF、限流、内置 Nginx 的一体化镜像；Electron 可选本地或外部 Router。
- 管理后台：用户与角色、一次性 Worker 配对、四种 Worker 拓扑向导、飞书/GitHub/Provider 只写密钥配置、Executor ACK、控制面与 Worker 重启。
- 数据层：真实 PostgreSQL Store、SQLite 备份导入、非空目标拒绝、identity 序列恢复、多 Router Source 单活和 WorkItem CAS。
- Worker Node：主动出站 WSS、配对/吊销、能力注册、心跳、拉取、取消、并发背压、独立 worktree、跨节点 RecoveryBundle。
- Effect：独立审批、幂等请求、Executor fence、UNKNOWN 对账；Artifact/Report、Nginx、Deployment、DNS、Git push/PR、受限系统调用。
- Artifact：本地磁盘与 S3/OSS 后端、私有认证下载、可过期/撤销 ShareLink、生命周期清理。
- Thread：CI/review/纯上下文 Mailbox 与人工新需求 PlanRevision 分流，停止不被唤醒。
- 运维台：Worker/Effect/分享状态、失联恢复入口和 Artifact 分享按钮。

## 2. 本地启动控制面

先安装依赖并构建：

```bash
pnpm install
pnpm --filter @spcode/control-plane build
pnpm --filter @spcode/workbench build
pnpm --filter @spcode/worker-node build
pnpm --filter @spcode/effect-executor build
```

本地启动：

```bash
SPCODE_SUPERAGENT_ENABLED=1 pnpm --filter @spcode/control-plane start
```

终端会打印带本地设备引导 fragment 的 URL。打开后完成认证，进入 **Super Agent**。也可以用 `pnpm dev` 启动 Electron，再点击 **Super Agent → 在浏览器打开**。

本地控制面默认仅监听 `127.0.0.1:47831`，数据在 `~/.spcode/superagent/`。关闭 Electron 不停止控制面；停止电脑、睡眠或显式停止服务才离线。

## 3. 公网 Router + 内置账号

### 一体化 Docker 部署（推荐）

`deploy/superagent/` 提供包含控制面、Web 工作台和 Nginx 的多阶段镜像及 Compose 文件。容器默认 `SPCODE_LOCAL_WORKER_ENABLED=0`，只使用远程 Worker Node；单 Router 默认把 SQLite 和现有本地状态保存在 `/data` 数据卷，不要求额外部署 PostgreSQL。

准备好域名和证书后即可运行，不需要外部 OIDC：

```bash
cd deploy/superagent
cp .env.example .env
# 编辑 .env，并将 fullchain.pem / privkey.pem 放入 tls/
docker compose up -d --build
```

启动后使用 admin 和首启日志中的初始密码登录，服务端强制修改密码。直接 HTTPS、SAE/CLB 代理模式、远程 Worker 配对及更新步骤见 [deploy/superagent/README.md](../../deploy/superagent/README.md)。

### 原主机 Nginx 手动部署

1. 在 `deploy/nginx/spcode.conf` 替换 `agent.example.com`、证书路径和上游端口，启用 HTTPS。
2. 设置 `SPCODE_PUBLIC_URL=https://agent.example.com`、`SPCODE_TRUSTED_HOSTS`、`SPCODE_TRUSTED_ORIGINS` 和初始管理员配置。
3. 启动 Router。公网使用 Spcode 内置账号换取 Secure HttpOnly Cookie，不接受 device-token 代替身份认证。
4. 将 Electron 的 `SPCODE_CONTROL_PLANE_URL` 指向公网 Router；外部 Router 直接进入账号登录页，本地 loopback 仍使用设备引导。

角色：

| 角色 | 权限 |
|---|---|
| viewer | 读取工作台、节点、Effect、分享状态 |
| operator | 工作项、审批、Effect 请求/批准/对账、恢复 |
| admin | 额外修改配置、配对/吊销节点、停止服务 |

## 4. 启动 Worker Node

### 仅远程 Worker Node

内置 Worker 默认关闭，推荐关闭；可在 Web 的 Worker 页面由 admin 显式开启。云端仅使用远程 Worker Node 时，也可在启动环境中设置：

```bash
SPCODE_LOCAL_WORKER_ENABLED=0
```

此时控制面不会创建本地 WorkerManager、克隆仓库或启动本地模型进程，工作项只等待已配对的远程 Worker Node。显式传 `SPCODE_LOCAL_WORKER_ENABLED=1` 或 admin 在 Web 开启可恢复内置 Worker。

### 本地配对

推荐由 admin 在 Web 的 Worker 页面选择单一独立 Worker 或集群，生成短期一次性配对码并复制完整命令。不要再读取或分发 `runtime.json` 中的高权限 serviceToken。命令形态：

```bash
SPCODE_CONTROL_PLANE_URL=http://127.0.0.1:47831 \
SPCODE_WORKER_PAIR_TOKEN=<Web 生成的一次性配对码> \
SPCODE_WORKER_NODE_NAME=worker-local-1 \
SPCODE_WORKER_NODE_DATA_DIR=/tmp/spcode-worker-1 \
SPCODE_WORKER_REPO_PATH=$PWD \
SPCODE_WORKER_NODE_CAPACITY=1 \
SPCODE_SUPERAGENT_FAKE_WORKER=1 \
pnpm --filter @spcode/worker-node start
```

节点第一次启动会写入 `SPCODE_WORKER_NODE_DATA_DIR/node.json`（0600）。之后可以去掉 `SPCODE_WORKER_PAIR_TOKEN`，也可以显式传 `SPCODE_WORKER_NODE_ID` / `SPCODE_WORKER_NODE_TOKEN`。旧凭据触发 401 且本次显式提供一次性配对码时，会自动强制重配一次。命令需在本地项目根目录执行，因此 `$PWD` 就是本地只读仓库来源。

生产真实 Worker 不设置 `SPCODE_SUPERAGENT_FAKE_WORKER`，使用本地模型 profile。每个节点有自己的 mirror/worktree；控制面只发送已批准计划，GitHub/飞书/云资源凭据不下发。

### 多节点/多 Router

- 每个 Router 设置相同 `SPCODE_POSTGRES_URL`，业务表共享。
- 节点可以连不同 Router，只需各自的 `SPCODE_CONTROL_PLANE_URL`。
- 节点 capacity 默认 1，建议每个节点从 1 开始，按机器资源逐步增加。
- `POST /api/v1/worker-nodes/revoke` 吊销后，旧节点不能继续领取或写入。

## 5. 启动 Effect Executor

Executor 与 Worker token 分离：

```bash
SPCODE_CONTROL_PLANE_URL=http://127.0.0.1:47831 \
SPCODE_EXECUTOR_TOKEN=<另一个受控 token> \
SPCODE_EXECUTOR_ID=effect-executor-1 \
pnpm --filter @spcode/effect-executor start
```

Executor 不运行模型、不接收通用远程 Shell。它只处理已批准的 Effect：

1. operator 创建 EffectRequest（独立 `PENDING_APPROVAL`）。
2. 使用对应 `inputHash` 批准，才进入可领取队列。
3. Executor 竞争 fence 并调用一个 Provider。
4. 成功、失败、UNKNOWN 均写回；UNKNOWN 必须对账，不能自动重放。

Provider 环境：

- Nginx：`SPCODE_NGINX_ROOT` 限制目标配置目录，先 `nginx -t`，非法配置不会 reload。
- Deployment：`SPCODE_DEPLOYMENT_ROOT` 限制 Compose 文件，固定 `docker compose up -d <service>`。
- DNS：`SPCODE_CLOUDFLARE_API_TOKEN`，按 zone/record 查询后 upsert，超时 UNKNOWN。
- Publisher：只允许 `superagent/*` 分支首推或 fast-forward，拒绝 non-fast-forward/force；不自动 merge。
- 系统运维：仅允许白名单可执行文件，不开放通用远程 Shell。

## 6. Artifact 与分享

默认使用本地受管磁盘。配置 `SPCODE_ARTIFACT_S3_*` 后使用 S3/OSS 兼容存储，数据库仍只保存元数据，凭据仅在对象存储 worker 中。

- 私有 Artifact 在 WorkItem 详情中下载。
- 点击 **分享** 创建一次性高熵 ShareLink，当前有效期 1 小时；token 只在创建响应中出现一次。
- 匿名分享是独立发布授权，过期/撤销立即失效；列表不显示 token 原文。
- `prune` 支持按时间清理对象和分享授权。

## 7. SQLite → PostgreSQL 迁移

先构建，再导出（备份文件权限 0600，不含身份 token/会话）：

```bash
SPCODE_MIGRATE_DIRECTION=export \
SPCODE_MIGRATE_FROM_SQLITE=/absolute/path/to/control.sqlite \
SPCODE_MIGRATE_BACKUP=/absolute/path/to/control-backup.json \
node apps/control-plane/scripts/migrate-store.mjs
```

确认目标 PG 没有 WorkItem、Outbox 或 Artifact 记录，再导入：

```bash
SPCODE_MIGRATE_DIRECTION=import \
SPCODE_POSTGRES_URL=postgresql://spcode:change-me@127.0.0.1:5432/spcode \
SPCODE_MIGRATE_BACKUP=/absolute/path/to/control-backup.json \
node apps/control-plane/scripts/migrate-store.mjs
```

非空目标会拒绝导入，防止双写或覆盖。导入事务失败会回滚。恢复包、节点租约、Effect、Outbox、Artifact 引用一起迁移，PG identity 序列会推进。

## 8. 测试命令

```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm build

# 阶段二真实临时基础设施
pnpm --filter @spcode/control-plane test -- postgres-store.test.ts router-migration.test.ts multi-router.test.ts
pnpm --filter @spcode/control-plane test -- artifact-object.test.ts share-link.test.ts effect-gateway.test.ts
pnpm --filter @spcode/worker-node test
pnpm --filter @spcode/effect-executor test

# 阶段二 2 Router + 3 Worker Node 拓扑
pnpm --filter @spcode/worker-node test -- phase2-e2e.test.ts

# 统一工作台
pnpm --filter @spcode/workbench build && pnpm --filter @spcode/workbench test:e2e
pnpm --filter @spcode/desktop build && pnpm --filter @spcode/desktop test:e2e
```

嵌入式 PostgreSQL 与 s3rver 都是真实临时进程/协议服务，测试结束自动停止清理。Fake Worker 拓扑只用于确定性地验证调度和恢复，不能替代真实模型验收。

## 9. 已验证与待联调

已验证：内置账号登录与强制改密、用户角色、一次性 Worker 配对与配置 ACK、真实 PG 多 Router、3 节点并行与断线恢复、Effect Provider、S3/OSS、ShareLink、连续 Thread、当前仓库 dogfood、统一 Web 工作台。

Fake 拓扑实测示例：p50≈219ms、p95≈244ms（本机一次运行，非性能承诺）。

仍需你补环境后联调：

- 公网真实账号安全与进程管理器重建、云 PostgreSQL、真实云 Worker Node、云 S3/OSS。
- 真实飞书/GitHub 生产凭据、Publisher 的真实远端和 Cloudflare/DNS/Nginx/Compose 目标。
- 真实模型计划与执行，以及真实 Pi 负载 p50/p95。

环境变量样例见 [super-agent-phase-2.env.example](./super-agent-phase-2.env.example)。真实联调通过前，不把 Fake 结果写成公网生产验收完成。

## 10. 本轮可用性整改与部署验收

当前 `feature/super-agent-phase-2` 已加入：

- 顶部显示真实 Worker socket 在线数，不再用 Electron 桌面适配器冒充 Worker；断线节点在运维页显示 OFFLINE。
- 非安全 HTTP 上下文使用兼容请求 ID，创建任务和拉取摘要不依赖 `crypto.randomUUID`；纯浏览器入口不再发出桌面 IPC 400。
- 授权群使用确定性 Gate：问候直接回复；明确问答和只读调研进入免审批 `respond` Attempt；修改、部署、发布等仍走计划审批。
- 超管私聊卡片支持批准和拒绝，授权群与私聊同步显示“开始执行”或“拒绝终止”；两端使用独立、可恢复的 Outbox。
- Super Agent 设置中心只保留任务与通知、Pi 模型与供应商、集成配置、服务诊断；供应商交互复用 Master 的 `ModelsPage`，密钥只写且不回显。
- 控制面关闭时主动终止 WebSocket 并销毁剩余 HTTP socket，避免停止/重启被 keep-alive 连接卡住。
- 自研轻量组件重排工作区、摘要、Worker、账号与设置页面，无新增前端组件库依赖。

本地验证已通过：`pnpm lint`、`pnpm typecheck`、`pnpm test`、桌面构建、Workbench 3 条 E2E，以及 Electron 31 passed / 3 个非当前平台跳过。曾出现的关闭超时已定位到 HTTP socket 并修复，相关浏览器用例连续 5 轮通过。

### 部署后建议按此顺序验收

1. 保持本地 Worker 在线，刷新 Web，确认顶部“执行 Worker”显示在线数量；停止 Worker 后在“Worker 与运维”确认节点变为 OFFLINE。
2. 在授权群分别发送“你好”、“请只读调研当前 Worker 调度链”和一个明确代码修复需求：前两者不等待计划批准，代码修复仍必须出现审批。
3. 在“设置中心 → 任务与通知”配置超管私聊 `chat_id` 与 `operatorOpenId`。提交代码计划后，检查超管私聊收到卡片；分别验收一次同意和拒绝，并核对授权群状态同步。
4. 在“模型与供应商”配置 Pi 供应商密钥并选择默认模型。内置 Worker 直接使用控制面配置；独立 Worker 只接收模型选择，需在本机 Pi 配置同名供应商凭据。
5. 创建一个真实代码任务，确认计划、批准、执行、验证、本地 commit、日志和 diff 均可查看；真实模型、真实飞书和生产服务器结果仍需以本次部署为准。

## 11. 二次验收整改

- 计划卡片和详情页提供明确操作：待审批计划可批准/驳回，计划中任务可驳回/删除，手动计划支持“提交并批准”；任务删除为软删除，保留审计与执行证据。
- 模型选择不再显示“跟随 Worker”：无密钥时禁用；有密钥但未选择时显示“请选择模型”及配置提示。
- Worker 支持编辑名称和 Owner，Owner 非空时显示在节点卡片；已吊销节点可从管理列表删除，历史租约证据保留。
- 数据库升级至 v9，新增任务软删除字段及 Worker Owner/删除标记，旧数据自动迁移。
- 页面改为 Arco 管理后台风格：固定左侧分组导航、设置子菜单、独立顶栏和内容区；窄屏使用可展开抽屉，不再使用横向导航。

二次整改验证：`pnpm lint`、`pnpm typecheck`、`pnpm test`、桌面构建、Workbench 4 条 E2E、Electron 31 passed / 3 个非当前平台跳过全部通过。新增浏览器用例覆盖计划驳回/删除/一步批准、模型空态、Worker 名称与 Owner 编辑及吊销后删除。
