# 不用 # syntax=docker/dockerfile:1 外部前端指令：它会强制从 Docker Hub 拉 dockerfile 前端镜像，
# 国内网络下被 reset；docker 23+ 内置前端已支持本文件全部特性（含 RUN --mount=type=cache）。
# Super Agent V2 一体化镜像：本机构建完整镜像推 ACR，服务器只 pull+run（零构建零下载）。
# 构建发生在网络良好的 CI runner；npm 用 npmmirror，lego 由 CI 下载，服务器不接触 Docker Hub/GitHub。

# 基础镜像默认走 DaoCloud 国内镜像（直连、不依赖代理；Docker Hub 直连在国内不稳定）。
# 网络好的环境（如 CI）可用 --build-arg NODE_BUILD_IMAGE=node:22.22.2-bookworm 覆盖回官方。
ARG NODE_BUILD_IMAGE=m.daocloud.io/docker.io/library/node:22.22.2-bookworm
ARG NODE_RUNTIME_IMAGE=m.daocloud.io/docker.io/library/node:22.22.2-bookworm-slim

FROM ${NODE_BUILD_IMAGE} AS build
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG LEGO_VERSION=4.19.2
WORKDIR /app
ENV PNPM_HOME=/pnpm
ENV PATH=${PNPM_HOME}:${PATH}
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
# 依赖清单单独分层：普通源码变化不再使安装层失效
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY patches ./patches
COPY apps/superagent/package.json apps/superagent/
COPY apps/superagent-web/package.json apps/superagent-web/
COPY packages/agent-runtime/package.json packages/agent-runtime/
COPY packages/shared/package.json packages/shared/
COPY packages/superagent/package.json packages/superagent/
COPY packages/ui/package.json packages/ui/
RUN --mount=type=cache,target=/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts \
    --store-dir /pnpm/store --registry ${NPM_REGISTRY} \
    --filter @spcode/superagent-server... \
    --filter @spcode/superagent-web...
COPY . .
RUN pnpm --filter @spcode/superagent-server build \
    && pnpm --filter @spcode/superagent-web build
# ACME 客户端（lego，MIT）：CI 下载，镜像自包含
RUN curl -fsSL "https://github.com/go-acme/lego/releases/download/v${LEGO_VERSION}/lego_v${LEGO_VERSION}_linux_amd64.tar.gz" \
    | tar -xz -C /usr/local/bin lego

FROM ${NODE_RUNTIME_IMAGE}
# git/沙盒依赖/常用工具全部内置：agent 开箱即用，服务器零下载
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ca-certificates curl gosu nginx tini git bubblewrap socat ripgrep python3 cron xz-utils \
    && rm -rf /var/lib/apt/lists/* \
    && rm -f /etc/nginx/conf.d/default.conf

WORKDIR /opt/spcode
ENV NODE_ENV=production \
    HOME=/data \
    SPCODE_HOME=/data \
    SPCODE_CONTROL_PORT=47831 \
    SPCODE_WORKBENCH_DIR=/opt/spcode/web/dist \
    SPCODE_NGINX_MODE=auto

COPY --from=build /app/apps/superagent/dist ./server/dist
COPY --from=build /app/apps/superagent-web/dist ./web/dist
COPY --from=build /usr/local/bin/lego /usr/local/bin/lego
COPY deploy/superagent/nginx/main.conf /etc/nginx/nginx.conf
COPY deploy/superagent/nginx/ /etc/nginx/spcode/
COPY deploy/superagent/entrypoint.sh /opt/spcode/entrypoint.sh
COPY deploy/superagent/healthcheck.sh /opt/spcode/healthcheck.sh
RUN chmod 0755 /opt/spcode/entrypoint.sh /opt/spcode/healthcheck.sh \
    && mkdir -p /data /etc/spcode/tls /etc/nginx/conf.d \
    && chown node:node /data

VOLUME ["/data"]
EXPOSE 80 443 8080
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=8s --start-period=40s --retries=3 CMD ["/opt/spcode/healthcheck.sh"]
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/opt/spcode/entrypoint.sh"]