# syntax=docker/dockerfile:1

ARG NODE_BUILD_IMAGE=node:22.22.2-bookworm
ARG NODE_RUNTIME_IMAGE=node:22.22.2-bookworm-slim

FROM ${NODE_BUILD_IMAGE} AS build
ARG NPM_REGISTRY=https://registry.npmmirror.com
WORKDIR /app
ENV PNPM_HOME=/pnpm
ENV PATH=${PNPM_HOME}:${PATH}
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
# 依赖清单单独分层：普通源码变化不再使安装层失效。
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY patches ./patches
COPY apps/control-plane/package.json apps/control-plane/
COPY apps/desktop/package.json apps/desktop/
COPY apps/workbench/package.json apps/workbench/
COPY packages/agent-runtime/package.json packages/agent-runtime/
COPY packages/shared/package.json packages/shared/
COPY packages/superagent/package.json packages/superagent/
COPY packages/ui/package.json packages/ui/
RUN --mount=type=cache,target=/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts \
    --store-dir /pnpm/store --registry ${NPM_REGISTRY} \
    --filter @spcode/control-plane... \
    --filter @spcode/desktop... \
    --filter @spcode/workbench...
COPY . .
RUN pnpm --filter @spcode/control-plane build \
    && pnpm --filter @spcode/workbench build

FROM ${NODE_RUNTIME_IMAGE}
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl gosu nginx tini \
    && rm -rf /var/lib/apt/lists/* \
    && rm -f /etc/nginx/conf.d/default.conf

WORKDIR /opt/spcode
ENV NODE_ENV=production \
    HOME=/data \
    SPCODE_HOME=/data \
    SPCODE_CONTROL_PORT=47831 \
    SPCODE_WORKBENCH_DIR=/opt/spcode/workbench/dist \
    SPCODE_SUPERAGENT_ENABLED=1 \
    SPCODE_LOCAL_WORKER_ENABLED=0 \
    SPCODE_NGINX_MODE=proxy

COPY --from=build /app/apps/control-plane/dist ./control-plane/dist
COPY --from=build /app/apps/workbench/dist ./workbench/dist
COPY deploy/superagent/nginx/main.conf /etc/nginx/nginx.conf
COPY deploy/superagent/nginx/ /etc/nginx/spcode/
COPY deploy/superagent/entrypoint.sh /opt/spcode/entrypoint.sh
COPY deploy/superagent/healthcheck.sh /opt/spcode/healthcheck.sh
RUN chmod 0755 /opt/spcode/entrypoint.sh /opt/spcode/healthcheck.sh \
    && mkdir -p /data /etc/nginx/conf.d \
    && chown node:node /data

VOLUME ["/data"]
EXPOSE 80 443 8080
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=8s --start-period=30s --retries=3 CMD ["/opt/spcode/healthcheck.sh"]
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/opt/spcode/entrypoint.sh"]
