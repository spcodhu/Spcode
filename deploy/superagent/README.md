# Super Agent V2 一键部署（Linux）

镜像自包含：Node 服务 + chat-first Web + Nginx + git/bubblewrap/socat/ripgrep/python3 + ACME 客户端（lego）。
**服务器零构建、零下载**：镜像在维护者本机（或 CI）构建完整后推送 ACR 个人仓库（阿里云内网可达），服务器只 pull+run。
认证使用内置账号体系，无需 OIDC。数据全部在 `/data` 数据卷（SQLite/工作区/产物/密钥/证书）。
唯一网络例外是管理员在插件页**主动安装第三方插件**；需要对应 npm/Git 网络可达，且只接受精确版本/提交。详见 [插件架构](../../docs/super-agent-plugins.md)。

## 0. 前置（一次性，约 3 行）

```bash
# 1) 安装 Docker（阿里云镜像源）
curl -fsSL https://get.docker.com | bash -s docker --mirror Aliyun
# 2) 域名 A 记录解析到服务器公网 IP；安全组放行 80/443（国内服务器需已备案）
# 3) ACR 镜像仓库设为公开读（控制台一次性操作），服务器免登录 pull
```

## 1. 一行命令部署（自动证书）

```bash
docker run -d --name superagent --restart unless-stopped \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined \
  -p 80:80 -p 443:443 -v superagent-data:/data \
  -e SPCODE_DOMAIN=agent.example.com \
  registry.cn-hangzhou.aliyuncs.com/spcodhu/superagent:latest
```

- `SPCODE_DOMAIN` 是唯一必填项：公网 URL、可信 Host/Origin、TLS 全部自动推导。
- 首次启动自动向 Let's Encrypt 签发证书（HTTP-01，占用 80），之后每日 3 点自动续期并 reload nginx（90 天证书约 60 天自动续，等效永久，无需手动换证）。
- 证书账号 email 默认 `admin@你的域名`；设 `SPCODE_ACME_EMAIL=真实邮箱` 可接收 Let's Encrypt 到期提醒。
- 三个 `--security-opt` 是容器内 bubblewrap 沙盒所需（已实测验证，不需要 privileged）；去掉会如实降级为无沙盒+权限门禁，健康页可见。
- **Ubuntu 24.04 宿主机**额外需要：`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`（并写 /etc/sysctl.d 持久化）；阿里云 Linux 3 / Ubuntu 22.04 无此限制。
- 首启日志打印就绪框：访问地址 + admin + 随机初始密码：

```bash
docker logs superagent | grep -A6 "已就绪"
```

首次登录强制改密。忘记密码（不需要删数据卷）：

```bash
docker exec superagent node /opt/spcode/server/dist/account-admin.mjs reset-admin
```

登录后在 **系统设置** 配置：模型与供应商（数字员工的"大脑"，必填）→ IM 集成（飞书 App 密钥 + 授权白名单，可选）→ 插件（Pi 原生工具/技能，可选）。供应商支持完整 Pi 目录、自定义端点与模型、启停、发现导入和费率覆盖。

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

# 回滚：把镜像 tag 换成 sha-<commit> 版本重跑同一行命令
```

Web 系统设置 → 服务诊断也有"重启服务"按钮（专用退出码 75，`--restart unless-stopped` 自动重建）。

## 5. 备份与资源

- **备份 = 备份 `/data` 卷**（含 SQLite、工作区、产物、加密密钥、证书）。`docker run --rm -v superagent-data:/data -v $(pwd):/backup alpine tar czf /backup/superagent-backup.tgz -C /data .`
- 内存建议 ≥2GB（默认并发 2，每会话子进程约 200–400MB）；1GB 机器设 `SPCODE_CONCURRENCY=1`。空闲子进程 15 分钟自动退出。
- 日志自动轮转（32MB×2）；产物与 trace 可在系统设置一键清理（默认保留 30 天）。

## 6. 镜像构建（维护者，本地构建推 ACR）

主路径：**本机构建 → 推 ACR → 服务器 pull**，ACR 凭证不经 GitHub。仓库里的
`superagent-image.yml` 仅保留手动触发备用（文件在默认分支时才可 dispatch），feature 分支日常 push 不会触发镜像构建。

一次性环境（Apple Silicon 交叉构建 linux/amd64，Rosetta 加速）：

```bash
brew install colima docker docker-buildx socat
colima start --vm-type vz --vz-rosetta --cpu 4 --memory 6
```

Clash 仅监听 127.0.0.1（allow-lan: false）时，虚拟机够不着，起一个 0.0.0.0 中继：

```bash
socat TCP-LISTEN:7899,bind=0.0.0.0,fork,reuseaddr TCP:127.0.0.1:7890 &
```

构建 + 冒烟 + 登录 + 推送（凭证交互输入，只留在本机）：

```bash
ACR_REGISTRY=registry.cn-hangzhou.aliyuncs.com ACR_NAMESPACE=你的命名空间 \
  ./deploy/superagent/build-local.sh
```

脚本自动识别 colima：构建内代理默认走 `http://192.168.5.2:7899`（lima 网关→宿主机中继；
colima 构建容器解析不了 host.docker.internal）；Docker Desktop/OrbStack 默认 `host.docker.internal:7890`。
可用 `BUILD_PROXY` 覆盖。colima 的 docker daemon 拉取基础镜像也需代理：

```bash
colima ssh -- sudo sh -c 'mkdir -p /etc/systemd/system/docker.service.d && printf "[Service]\nEnvironment=\"HTTP_PROXY=http://192.168.5.2:7899\"\nEnvironment=\"HTTPS_PROXY=http://192.168.5.2:7899\"\nEnvironment=\"NO_PROXY=localhost,127.0.0.1,*.aliyuncs.com,registry.npmmirror.com\"\n" > /etc/systemd/system/docker.service.d/proxy.conf && systemctl daemon-reload && systemctl restart docker'
```

产出 `latest` + `sha-<commit>` 双 tag（后者供回滚），推送前自动跑容器内 bwrap 沙盒冒烟。
只构建不推：末尾加 `--no-push`。无 ACR 时兜底：`docker save <image> | gzip > superagent.tgz` → scp → 服务器 `docker load`。
服务器核心部署永不接触 Docker Hub/GitHub/npm；只有管理员主动安装第三方插件时才会访问所选 npm registry 或 Git 仓库。

## 7. 故障排查（不改代码，全凭日志与 trace）

```bash
docker logs superagent                 # 服务日志（含首启密码）
curl -fsS https://agent.example.com/api/v1/health
```

- Web 系统设置 → 服务诊断：实时日志、健康（子进程/队列/Outbox 积压/沙盒状态）、**trace 搜索**。
- 飞书消息没响应：系统设置 → IM 集成看"最近未授权消息"一键加白；或 trace 搜索粘贴飞书 eventId，全链（Gate 判定→会话→工具→确认→投递）一目了然。
- 证书签发失败：`docker logs superagent | grep lego`；确认 80 可达/备案，或改 DNS-01。
- 沙盒降级：健康页 sandbox 状态；确认启动命令带齐三个 `--security-opt`；Ubuntu 24.04 宿主检查 `kernel.apparmor_restrict_unprivileged_userns=0`。