# Super Agent 一体化部署

这个镜像把以下组件放进同一个容器：

- Node.js 控制面与统一 Web 工作台；
- Nginx，负责 HTTP/HTTPS、反向代理、限流和 WebSocket Upgrade；
- 默认启用 Super Agent，并设置 `SPCODE_LOCAL_WORKER_ENABLED=0`，只使用远程 Worker Node。

服务器不需要另外安装 Node.js、pnpm 或 Nginx。镜像不包含本地 Worker 或 Effect Executor；它们继续在各自节点运行。

## 1. 直接 HTTPS：ECS/普通服务器

### 准备配置

```bash
cd deploy/superagent
cp .env.example .env
```

编辑 `.env`，至少替换：

- `SPCODE_PUBLIC_URL`、`SPCODE_TRUSTED_HOSTS`、`SPCODE_TRUSTED_ORIGINS`；
- `SPCODE_OIDC_ISSUER`、`SPCODE_OIDC_AUDIENCE`、`SPCODE_OIDC_JWKS_URL`；
- GitHub/飞书等按需填写，不要把 `.env` 提交到 Git。

把证书放到 `deploy/superagent/tls/`：

```text
tls/fullchain.pem
tls/privkey.pem
```

证书目录可以通过 `SPCODE_TLS_DIR` 修改；文件名保持 `fullchain.pem` 和 `privkey.pem`，容器内固定读取 `/etc/spcode/tls/` 下的这两个文件。

### 一键构建并启动

```bash
docker compose up -d --build
```

启动后访问 `https://你的域名`。检查状态与日志：

```bash
docker compose ps
docker compose logs -f superagent
curl -fsS https://你的域名/api/v1/health
```

容器健康检查同时验证 Node 控制面和 Nginx。默认开放宿主机 80/443；80 只用于跳转 HTTPS。可用 `SPCODE_HTTP_PORT`、`SPCODE_HTTPS_PORT` 修改宿主机端口。

服务器内存紧张时，建议在本地或 CI 构建并推送镜像，再在服务器执行 `docker compose pull && docker compose up -d`，不要在最低配服务器上执行完整 monorepo 构建。可通过 `SPCODE_IMAGE` 指定镜像地址。

## 2. 平台代理：SAE/CLB/API 网关

如果平台已经终止 TLS：

1. 在 `.env` 设置 `SPCODE_NGINX_MODE=proxy`，保留 `SPCODE_TRUST_PROXY=1`、`SPCODE_REQUIRE_TLS=1`；
2. 平台将 HTTPS 请求转发到容器 **8080**，并传递 `X-Forwarded-Proto: https` 和原始 `Host`；
3. 健康检查使用 `/api/v1/health`；Worker 仍连接同一个公网 HTTPS 地址；
4. Compose 部署在网关后的宿主机时，另设 `SPCODE_PROXY_BIND_ADDRESS=0.0.0.0`。

**安全边界：proxy 模式的 8080 只能被可信网关访问，不得直接暴露公网。** 否则客户端可以伪造 `X-Forwarded-Proto`。Compose 默认只把 8080 绑定到 `127.0.0.1`。

镜像直接使用 `proxy` 作为默认模式，方便 SAE 部署；Compose 为普通服务器显式改成 `https`。

## 3. 启动本地远程 Worker

首次配对需要控制面的 `serviceToken`。它是敏感凭据，不要发送到群或提交到 Git：

```bash
docker compose exec superagent node -e "process.stdout.write(JSON.parse(require('node:fs').readFileSync('/data/superagent/runtime.json', 'utf8')).serviceToken)"
```

在本地项目根目录构建并启动 Worker Node：

```bash
pnpm install
pnpm --filter @spcode/worker-node build

SPCODE_CONTROL_PLANE_URL=https://agent.example.com \
SPCODE_WORKER_PAIR_TOKEN=<上面的 serviceToken> \
SPCODE_WORKER_NODE_NAME=worker-local-1 \
SPCODE_WORKER_NODE_DATA_DIR=$HOME/.spcode/worker-node \
SPCODE_WORKER_REPO_PATH=/absolute/path/to/Spcode \
SPCODE_WORKER_NODE_CAPACITY=1 \
pnpm --filter @spcode/worker-node start
```

首次配对后，凭据保存在本地 `SPCODE_WORKER_NODE_DATA_DIR/node.json`，后续启动可去掉 `SPCODE_WORKER_PAIR_TOKEN`。生产真实 Worker 不设置 `SPCODE_SUPERAGENT_FAKE_WORKER`。

如果云端误启动了本地 Worker，首先检查 `docker compose exec superagent printenv SPCODE_LOCAL_WORKER_ENABLED`，应为 `0`。

## 4. 数据与外部依赖

- 默认使用命名卷 `superagent-data` 保存 `/data`，其中包含 SQLite、配置、令牌和本地 Artifact；普通容器重建不会清空该卷。
- 单 Router 无需额外 PostgreSQL。设置同一个 `SPCODE_POSTGRES_URL` 后可运行多 Router。
- Artifact 需要对象存储时，沿用 [阶段二环境变量样例](../../docs/super-agent-phase-2.env.example) 的 `SPCODE_ARTIFACT_S3_*` 配置。
- 本地状态外置不在本次改造范围内；SAE 等会替换容器的平台仍需为 `/data` 配置持久化存储。

## 5. 停止与更新

```bash
# 停止；on-failure 不会因主动正常停止而自动拉起
docker compose stop

# 更新镜像后重建并启动
docker compose up -d --build

# 仅查看状态
docker compose ps
```

## 6. 仅本地 HTTP 测试

仅在明确不需要 TLS 的测试环境设置：

```dotenv
SPCODE_NGINX_MODE=http
SPCODE_PUBLIC_URL=http://127.0.0.1:8080
SPCODE_TRUSTED_HOSTS=127.0.0.1:8080
SPCODE_TRUSTED_ORIGINS=http://127.0.0.1:8080
SPCODE_ALLOW_INSECURE_PUBLIC=1
SPCODE_REQUIRE_TLS=0
```

仍需配置 OIDC；HS256 sharedSecret 只适合本地联调。不要把该模式用于公网生产。
