#!/usr/bin/env bash
set -Eeuo pipefail

port="${SPCODE_CONTROL_PORT:-47831}"
curl --noproxy '*' -fsS \
  -H "Host: 127.0.0.1:${port}" \
  -H 'X-Forwarded-Proto: https' \
  "http://127.0.0.1:${port}/api/v1/health" >/dev/null

case "${SPCODE_NGINX_MODE:-proxy}" in
  https)
    curl --noproxy '*' -kfsS https://127.0.0.1/healthz >/dev/null
    ;;
  proxy | http)
    curl --noproxy '*' -fsS http://127.0.0.1:8080/healthz >/dev/null
    ;;
  *)
    exit 1
    ;;
esac
