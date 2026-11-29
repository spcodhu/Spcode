# Super Agent 一体化部署

镜像包含 Node.js 控制面、统一 Web 工作台和 Nginx。**公网登录使用 Spcode 内置账号与权限体系，不需要 OIDC 或其他外部身份服务。**

默认拓扑：

- 启用 Super Agent；
- 内置 Worker 默认关闭，推荐保持关闭；
- 个人电脑作为独立 Worker Node，通过主动出站 WSS 连接控制面；
- SQLite、账号、配置、密钥密文和 Artifact 默认保存在 `/data` 数据卷。

服务器不需要另外安装 Node.js、pnpm 或 Nginx。Effect Executor 仍作为独立进程运行，不进入该镜像。

## 1. 直接 HTTPS：ECS/普通服务器

### 准备配置

```bash
cd deploy/superagent
cp .env.example .env
vi .env
```

至少替换：

```dotenv
SPCODE_PUBLIC_URL=https://agent.example.com
SPCODE_TRUSTED_HOSTS=agent.example.com
SPCODE_TRUSTED_ORIGINS=https://agent.example.com
```

可选：指定初始管理员密码。未指定时会自动生成随机密码。

```dotenv
SPCODE_ADMIN_USERNAME=admin
SPCODE_ADMIN_INITIAL_PASSWORD=替换为至少12位的初始密码
```

GitHub、飞书等可以留空，登录后由 admin 在 **设置 → 集成与执行配置** 中维护。不要把 `.env` 提交到 Git。

把证书放到 `deploy/superagent/tls/`：

```text
tls/fullchain.pem
tls/privkey.pem
```

证书目录可以通过 `SPCODE_TLS_DIR` 修改；文件名保持 `fullchain.pem` 和 `privkey.pem`。

### 一键构建并启动

```bash
docker compose up -d --build
```

查看状态和首启日志：

```bash
docker compose ps
docker compose logs -f superagent
```

如果没有设置 `SPCODE_ADMIN_INITIAL_PASSWORD`，日志会在首次创建用户时显示随机初始密码。重启不会重复生成或覆盖密码。

### 首次登录

1. 打开 `https://agent.example.com`；
2. 用户名使用 `admin`；
3. 输入初始密码；
4. 按页面要求设置至少 12 位新密码；
5. 修改完成后自动进入工作台，旧初始会话失效。

### 看不到初始密码或忘记管理员密码

初始密码只在首次创建 admin 时打印，后续重启不会重复显示。可以先搜索已有日志：

```bash
docker compose logs superagent | grep -E '超级管理员|初始密码'
```

如果日志已丢失，不需要删除数据卷。使用容器内受控恢复命令：

```bash
docker compose exec --user node superagent \
  node /opt/spcode/control-plane/dist/account-admin.mjs reset-admin
```

该命令会生成新的一次性密码、强制下次登录改密并撤销旧会话。不要在命令参数中传密码，避免进入 Shell 历史。容器未运行时可以使用：

```bash
docker compose run --rm --user node --entrypoint node superagent \
  /opt/spcode/control-plane/dist/account-admin.mjs reset-admin
```

健康检查：

```bash
curl -fsS https://agent.example.com/api/v1/health
```

应返回 `ok: true` 和 `authMode: "account"`。容器健康检查同时验证 Node 控制面和 Nginx。

默认开放宿主机 80/443；80 只用于跳转 HTTPS。可通过 `SPCODE_HTTP_PORT`、`SPCODE_HTTPS_PORT` 修改宿主机端口。如果服务器已有站点占用这些端口，不要直接启动，先调整端口或使用现有网关的 proxy 模式。

服务器内存紧张时，建议在本地或 CI 构建并推送镜像，再执行 `docker compose pull && docker compose up -d --no-build`，避免在最低配服务器上执行完整 monorepo 构建。可通过 `SPCODE_IMAGE` 指定镜像地址。

### 构建速度与依赖缓存

镜像构建只安装控制面、桌面共享 UI 和 Workbench 所需依赖，并使用 `--ignore-scripts` 跳过 Electron、原生模块等安装脚本。依赖清单在源码之前复制，pnpm Store 使用 BuildKit 持久化缓存；普通源码更新不应重复下载全部依赖。

npm 默认使用 `https://registry.npmmirror.com`，可通过 `SPCODE_NPM_REGISTRY` 覆盖。首次构建仍需真实下载依赖，后续网络与服务器缓存会影响耗时，不承诺固定秒数。

### 基础镜像加速器返回 not found

阿里云个人加速器可能未缓存固定 Node 标签。服务器无法直连 Docker Hub 时，可使用 DaoCloud 的完整前缀地址：

```dotenv
SPCODE_NODE_BUILD_IMAGE=m.daocloud.io/docker.io/library/node:22.22.2-bookworm
SPCODE_NODE_RUNTIME_IMAGE=m.daocloud.io/docker.io/library/node:22.22.2-bookworm-slim
```

然后执行 `docker compose up -d --build`。公共缓存可能限流，高峰期可换闲时执行。

如果已有可访问 Docker Hub 的网络，也可以改成 `registry-1.docker.io/library/node:22.22.2-bookworm` 和对应 `bookworm-slim`。ACR 制品订阅目前是企业版能力；个人版更合适的做法是外部构建完整镜像后推送到个人仓库。`https://<ID>.mirror.aliyuncs.com` 是加速器地址，不能直接拼接成普通镜像仓库地址。

## 2. 选择 Worker 拓扑

登录后进入 **Worker 与运维 → Worker 配置与部署**。

| 模式 | 使用场景 | 建议 |
|---|---|---|
| 单一独立 Worker | 个人电脑执行全部任务 | **默认推荐，capacity=1** |
| 独立 Worker 集群 | 多台电脑并行、故障接管 | 每节点从 capacity=1 开始 |
| 内置 + 单一独立 Worker | 控制面服务器也执行任务 | 服务器资源充足时才开启内置 Worker |
| 内置 + 独立 Worker 集群 | 较高负载混合执行 | 不作为初始部署方案 |

说明：

- “内置 Worker”指与控制面同机、由 WorkerManager 启动的执行器；个人电脑上的 Worker Node 属于独立 Worker。
- 多 Worker 不要求多 Router；只有多 Router 才必须共享 PostgreSQL。
- 每个集群节点必须使用不同名称、一次性配对码和数据目录，不共享 `node.json`。
- 模型认证和本机仓库凭据留在 Worker 所在电脑，云端不会下发。

## 3. 通过 Web 向导启动独立 Worker

推荐不再读取或分发 `runtime.json` 里的高权限 `serviceToken`。

1. 在 Worker 页面选择拓扑；
2. 填写节点名称、并发和允许仓库；
3. 点击 **生成一次性配对码**；
4. 复制页面生成的完整命令到本地项目根目录执行；
5. 点击 **检查节点连接**，等待状态变为 ACTIVE、配置显示已生效。

命令形态如下，实际命令以页面生成值为准：

```bash
pnpm install
pnpm --filter @spcode/worker-node build

SPCODE_CONTROL_PLANE_URL=https://agent.example.com \
SPCODE_WORKER_PAIR_TOKEN=<页面生成的一次性配对码> \
SPCODE_WORKER_NODE_NAME=worker-local-1 \
SPCODE_WORKER_NODE_DATA_DIR=$HOME/.spcode/worker-node \
SPCODE_WORKER_REPO_PATH=$PWD \
SPCODE_WORKER_NODE_CAPACITY=1 \
pnpm --filter @spcode/worker-node start
```

配对码短期有效、只能使用一次，不能用于登录或管理配置。首次配对后，凭据保存在本机 `SPCODE_WORKER_NODE_DATA_DIR/node.json`，后续启动可去掉配对码。若旧凭据被吊销，服务端返回 401 且本次显式提供了新配对码时，Worker 会自动强制重配一次，不会无限重试。生产真实 Worker 不设置 `SPCODE_SUPERAGENT_FAKE_WORKER`。

管理页面还支持：

- 修改节点并发和允许仓库；
- Drain 停止接新任务、恢复调度；
- 重启 Worker 运行态；
- 吊销节点；
- 查看配置版本是否已被节点确认。

## 4. 图形化配置与服务重启

admin 在设置页可以维护：

- 飞书 App ID、App Secret、Bot Open ID，授权群与授权操作人；
- GitHub Token、默认仓库和摘要配置；
- Nginx 与 Deployment 允许目录；
- Cloudflare API Token；
- 用户、角色、密码和会话；
- 内置 Worker 与独立 Worker。

密钥只写不回显，留空保留原值，清除需单独确认。飞书配置保存后热重载；Executor 拉取 Provider 配置后返回 ACK，页面显示版本。

需要重启时，页面会区分“已保存”和“已生效”：

- Worker/Executor 重启会等待节点确认；
- Nginx 仍使用 Effect 审批、`nginx -t` 和 reload，不直接写服务器文件；
- 控制面提供 **重启控制面** 按钮，等待新进程恢复后刷新页面；
- Docker 使用专用退出码区分重启与主动停止；
- TLS 证书、容器端口和启动模式仍需修改部署配置后重新创建容器。

### 飞书群授权与入站事件检查

飞书开发者后台还需要完成：

1. **事件与回调** 中选择使用长连接接收事件，并添加 `im.message.receive_v1`（接收消息）；
2. **权限管理** 中开通机器人收发单聊、群组消息所需权限；
3. 配置变更后重新发布应用版本，并确认机器人在目标群内、目标用户在应用可用范围内；
4. 在目标群发送一条 `@机器人 你好`。

授权配置为空时，机器人会回复配置提示，不创建 WorkItem。服务器日志会显示该群和你的用户标识，但不记录消息正文：

```bash
docker compose logs superagent | grep '未授权群消息'
```

日志形态：

```text
[feishu] 未授权群消息 chatId=oc_... operatorOpenId=ou_... allowedChats=0 authorizedOperators=0
```

然后在 Web 设置中添加：

- **授权群**：日志中的 `chatId`，通常是 `oc_...`；
- **授权操作人**：日志中的 `operatorOpenId`，通常是 `ou_...`；这是你的用户身份，不是 Bot Open ID；
- 多项使用英文逗号分隔。

保存后再次 `@机器人`。通过 Gate 后才会创建 WorkItem。私聊在 headless 模式下只返回能力说明，不开启通用对话。

如果群聊仍无响应，查看全部飞书入站日志：

```bash
docker compose logs superagent | grep '\[feishu\]'
```

带 @ 的群消息还会显示：

```text
[feishu] 群消息入站 chatId=oc_... operatorOpenId=ou_... mentionIds=ou_... mentionKeys=@_user_... fromBot=false
```

- 没有该日志：事件没有进入 Gate，继续检查长连接、`im.message.receive_v1` 和版本发布；
- `mentionIds` 与配置的 Bot Open ID 不同：重新通过 `bot/v3/info` 获取并更新；
- ID 匹配且授权列表为空：会收到未配置回执；
- ID 匹配且已配置群/人：才允许创建 WorkItem。

最新版本还会输出实际判定与落库结果：

```text
[feishu] Gate 判定 enabled=true mentionedBot=true chatAllowed=true operatorAllowed=true fromBot=false
[feishu] Gate 通过 workItemId=wi_... created=true chatId=oc_...
```

哪一个布尔值为 `false`，就修哪一项。如果全部为 `true` 但 `created=false`，则是事件去重或旧时间戳丢弃，不再误判为授权配置问题。

## 5. 平台代理：SAE/CLB/API 网关

如果平台已经终止 TLS：

1. 设置 `SPCODE_NGINX_MODE=proxy`，保留 `SPCODE_TRUST_PROXY=1`、`SPCODE_REQUIRE_TLS=1`；
2. 平台将 HTTPS 转发到容器 **8080**，传递 `X-Forwarded-Proto: https` 和原始 `Host`；
3. 健康检查使用 `/api/v1/health`；Worker 使用同一个公网 HTTPS 地址；
4. Compose 部署在网关后的宿主机时，另设 `SPCODE_PROXY_BIND_ADDRESS=0.0.0.0`。

**proxy 模式的 8080 只能被可信网关访问，不得直接暴露公网。** Compose 默认只把它绑定到 `127.0.0.1`。镜像默认使用 `proxy`，Compose 为普通服务器显式改成 `https`。

## 6. 数据与外部依赖

- 命名卷 `superagent-data` 保存 `/data`；普通容器重建不会清空该卷。
- 单 Router 无需额外 PostgreSQL；多 Router 必须设置相同的 `SPCODE_POSTGRES_URL`。
- 配置密钥可通过 `SPCODE_CONFIG_ENCRYPTION_KEY` 提供；未提供时在 `/data` 生成权限为 `0600` 的密钥文件。备份时同时保护数据与密钥。
- Artifact 对象存储沿用 [阶段二环境变量样例](../../docs/super-agent-phase-2.env.example) 的 `SPCODE_ARTIFACT_S3_*`。
- SAE 等会替换容器的平台仍需为 `/data` 配置持久化存储。

## 7. 停止、重启与更新

```bash
# 主动停止；on-failure 不会因正常退出码 0 自动拉起
docker compose stop

# 更新后重建
docker compose up -d --build

# 查看状态
docker compose ps
```

Web 的重启使用专用非零退出码触发 Docker 重建，与主动停止不同。不要使用 `docker compose down -v`，除非你明确要删除全部本地数据。

## 8. 仅本地 HTTP 测试

仅在明确不需要 TLS 的测试环境设置：

```dotenv
SPCODE_NGINX_MODE=http
SPCODE_PUBLIC_URL=http://127.0.0.1:8080
SPCODE_TRUSTED_HOSTS=127.0.0.1:8080
SPCODE_TRUSTED_ORIGINS=http://127.0.0.1:8080
SPCODE_ALLOW_INSECURE_PUBLIC=1
SPCODE_REQUIRE_TLS=0
```

本地 HTTP 测试同样使用 Spcode 内置账号和强制改密，不需要 OIDC。不要把该模式用于公网生产。
