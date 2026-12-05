#!/usr/bin/env bash
# 本地构建 Super Agent V2 镜像并推送 ACR（凭证只留在本机，不经 GitHub）。
#
# 用法：
#   ACR_REGISTRY=registry.cn-hangzhou.aliyuncs.com ACR_NAMESPACE=你的命名空间 \
#     ./deploy/superagent/build-local.sh            # 构建 + 冒烟 + 登录 + 推送
#   ... ./deploy/superagent/build-local.sh --no-push   # 只构建 + 冒烟
#
# ACR_REGISTRY=crpi-udqvlnf84scsyyhp.cn-wulanchabu.personal.cr.aliyuncs.com/spcode/spcode-dependencies ACR_NAMESPACE=spcode-dependencies ./deploy/superagent/build-local.sh
#
#
# 依赖：docker（colima/OrbStack/Docker Desktop 均可）+ buildx；Apple Silicon 交叉构建 linux/amd64。
# 代理：构建内下载（基础镜像由 daemon 拉取、lego 由 RUN 下载）默认走 host.docker.internal:7890（Clash）。
#   Clash 仅监听 127.0.0.1 时，用 BUILD_PROXY 指向一个 0.0.0.0 中继（见 README §6）。
set -Eeuo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"

: "${ACR_REGISTRY:?请设置 ACR_REGISTRY，如 registry.cn-hangzhou.aliyuncs.com}"
: "${ACR_NAMESPACE:?请设置 ACR_NAMESPACE（ACR 命名空间）}"
IMAGE="$ACR_REGISTRY/$ACR_NAMESPACE/superagent"
SHA="$(git rev-parse HEAD)"
# colima 的构建容器解析不了 host.docker.internal，用 lima 网关 IP 直达宿主机中继；
# Docker Desktop/OrbStack 用 host.docker.internal。
if docker context show 2>/dev/null | grep -q colima; then
  PROXY="${BUILD_PROXY:-http://192.168.5.2:7899}"
else
  PROXY="${BUILD_PROXY:-http://host.docker.internal:7890}"
fi

command -v docker >/dev/null || { echo "缺少 docker（brew install colima docker docker-buildx && colima start --vm-type vz --vz-rosetta）" >&2; exit 1; }

echo "[build-local] 构建 linux/amd64 镜像：${IMAGE}:latest（代理 ${PROXY}）"
docker buildx build --platform linux/amd64 \
  --build-arg HTTP_PROXY="$PROXY" \
  --build-arg HTTPS_PROXY="$PROXY" \
  --build-arg NO_PROXY="registry.npmmirror.com,*.aliyuncs.com" \
  --build-arg NPM_REGISTRY="https://registry.npmmirror.com" \
  -f deploy/superagent/Dockerfile \
  -t "$IMAGE:latest" \
  -t "$IMAGE:sha-$SHA" \
  --load .

echo "[build-local] 容器内沙盒冒烟（bwrap，node 用户＝生产真实路径）…"
# 必须 --entrypoint 覆盖镜像入口；三个 security-opt 缺一不可（seccomp/apparmor/proc 掩码）
docker run --rm --platform linux/amd64 --user node \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined \
  --entrypoint bwrap "$IMAGE:latest" --ro-bind / / --dev /dev --proc /proc true
echo "[build-local] bwrap OK"

if [[ "${1:-}" == "--no-push" ]]; then
  echo "[build-local] --no-push：跳过推送。镜像：$IMAGE:latest / $IMAGE:sha-$SHA"
  exit 0
fi

echo "[build-local] 登录 ACR（输入 ACR 访问凭证用户名/密码，不回显不入库）…"
docker login "$ACR_REGISTRY"
docker push "$IMAGE:latest"
docker push "$IMAGE:sha-$SHA"
echo "[build-local] 已推送：${IMAGE}:latest 与 ${IMAGE}:sha-${SHA}（回滚用）"
echo "[build-local] 服务器部署：docker pull $IMAGE:latest 后按 deploy/superagent/README.md 一行 run"