# Super Agent V2 一键部署（Linux）

镜像自包含：Node 服务 + chat-first Web + Nginx + git/bubblewrap/socat/ripgrep/python3 + ACME 客户端（lego）。
**服务器零构建、零下载**：镜像由 CI 预构建推送 ACR 个人仓库（阿里云内网可达），服务器只 pull+run。
认证使用内置账号体系，无需 OIDC。数据全部在 `/data` 数据卷（SQLite/工作区/产物/密钥/证书）。

## 0. 前置（一次性，约 3 行）

```bash
# 1) 安装 Docker（阿里云镜像源）
curl -fsSL https://get.docker.com | bash -s docker --mirror Aliyun
# 2) 域名 A 记录解析到服务器公网 IP；安全组放行 80/443（国内服务器需已备案）
# 3) ACR 镜像仓库设为公开读（控制台一次性操作），服务器免登录 pull
```

## 1. 一行命令部署（自动证书）

```bash
docker run -d --name superagent --restart unless-stopped --security-opt seccomp=unconfined -p 80:80 -p 443:443 -v superagent-data:/data -e SPCODE_DOMAIN=agent.example.com registry.cn-hangzhou.aliyuncs.com/spcodhu/superagent:latest
```

- `SPCODE_DOMAIN` 是唯一必填项：公网 URL、可信 Host/Origin、TLS 全部自动推导。
- 首次启动自动向 Let's Encrypt 签发证书（HTTP-01，占用 80），之后每日 3 点自动续期并 reload nginx。
- `--security-opt seccomp=unconfined` 是容器内 bubblewrap 沙盒所需（user namespace）；去掉它沙盒会如实降级为无沙盒+权限门禁，健康页可见。
- 首启日志打印就绪框：访问地址 + admin + 随机初始密码：

```bash
docker logs superagent | grep -A6 "已就绪"
```

首次登录强制改密。忘记密码（不需要删数据卷）：

```bash
docker exec superagent node /opt/spcode/server/dist/account-admin.mjs reset-admin
```

登录后在 **系统设置** 配置：模型与供应商（数字员工的"大脑"，必填）→ IM 集成（飞书 App 密钥 + 授权白名单，可选）。

## 2. 证书三模式

| 模式 | 触发条件 | 说明 |
| --- | --- | --- |
| 自动 HTTP-01（默认） | 设 `SPCODE_DOMAIN`，无手动证书 | 首启 standalone 签发；续期走 nginx webroot（`/data/acme-webroot`）。要求 80 可达 + 已备案 |
| 自动 DNS-01 | `SPCODE_ACME_DNS=aliyun` + `ALICLOUD_ACCESS_KEY/SECRET` | 无需 80 端口；适合未备案/80 被封场景 |
| 手动证书 | 挂载 `./tls/fullchain.pem` + `privkey.pem` | 已有证书（含云厂商免费证书）直接 https |

平台已终止 TLS（SAE/CLB/API 网关）：`SPCODE_NGINX_MODE=proxy` + `SPCODE_PUBLIC_URL=https://...` + `SPCODE_TRUST_PROXY=1`，平台转发到容器 **8080**（compose 默认只绑 127.0.0.1，不得直接暴露公网）。

仅本地 HTTP 测试（禁止公网生产）：`-e SPCODE_NGINX_MODE=http -e SPCODE_ALLOW_INSECURE_PUBLIC=1 -e SPCODE_REQUIRE_TLS=0 -p 8080:8080`。

## 3. compose 方式（可选，等价）

```bash
cd deploy/superagent
cp .env.example .env   # 编辑 SPCODE_DOMAIN
docker compose pull && docker compose up -d
```

## 4. 更新与回滚

```bash
# 更新（数据卷不动）：
docker pull registry.cn-hangzhou.aliyuncs.com/spcodhu/superagent:latest
docker stop superagent && docker rm superagent
# 重跑第 1 节同一行命令即可

# 回滚：把镜像 tag 换成上一个版本重跑同一行命令
```

Web 系统设置 → 服务诊断也有"重启服务"按钮（专用退出码 75，`--restart unless-stopped` 自动重建）。

## 5. 备份与资源

- **备份 = 备份 `/data` 卷**（含 SQLite、工作区、产物、加密密钥、证书）。`docker run --rm -v superagent-data:/data -v $(pwd):/backup alpine tar czf /backup/superagent-backup.tgz -C /data .`
- 内存建议 ≥2GB（默认并发 2，每会话子进程约 200–400MB）；1GB 机器设 `SPCODE_CONCURRENCY=1`。空闲子进程 15 分钟自动退出。
- 日志自动轮转（32MB×2）；产物与 trace 可在系统设置一键清理（默认保留 30 天）。

## 6. 镜像构建（维护者）

**push 到 `feature/super-agent-v2` 分支即自动构建推送**（push 触发不要求流水线在默认分支，master 保持纯桌面）；
文件合入默认分支后也可 Actions → **Super Agent Image** → Run workflow 手动指定 tag。
需要仓库 Secrets：
`ACR_REGISTRY`（如 registry.cn-hangzhou.aliyuncs.com）、`ACR_NAMESPACE`、`ACR_USERNAME`、`ACR_PASSWORD`（ACR 个人版访问凭证）。
流水线构建完整镜像并推送（latest + sha-<commit> 双 tag，后者供回滚），随后在容器内跑 bubblewrap 沙盒冒烟。服务器永不接触 Docker Hub/GitHub/npm。
Secret 未配齐时运行会失败并列出缺项；补齐后在 Actions 页面 Re-run 即可。

无 ACR 时的兜底：本地 `docker build -f deploy/superagent/Dockerfile -t superagent .` → `docker save | gzip > superagent.tgz` →  scp 到服务器 `docker load`。

## 7. 故障排查（不改代码，全凭日志与 trace）

```bash
docker logs superagent                 # 服务日志（含首启密码）
curl -fsS https://agent.example.com/api/v1/health
```

- Web 系统设置 → 服务诊断：实时日志、健康（子进程/队列/Outbox 积压/沙盒状态）、**trace 搜索**。
- 飞书消息没响应：系统设置 → IM 集成看"最近未授权消息"一键加白；或 trace 搜索粘贴飞书 eventId，全链（Gate 判定→会话→工具→确认→投递）一目了然。
- 证书签发失败：`docker logs superagent | grep lego`；确认 80 可达/备案，或改 DNS-01。
- 沙盒降级：健康页 sandbox 状态；确认启动命令带 `--security-opt seccomp=unconfined`。