# syntax=docker/dockerfile:1

ARG NODE_BUILD_IMAGE=node:22.22.2-bookworm
ARG NODE_RUNTIME_IMAGE=node:22.22.2-bookworm-slim

FROM ${NODE_BUILD_IMAGE} AS build
WORKDIR /app
ENV PNPM_HOME=/pnpm
ENV PATH=${PNPM_HOME}:${PATH}
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
COPY . .
RUN pnpm install --frozen-lockfile \
    && pnpm --filter @spcode/control-plane build \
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
