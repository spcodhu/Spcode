#!/usr/bin/env bash
set -Eeuo pipefail

required=(SPCODE_PUBLIC_URL SPCODE_OIDC_ISSUER SPCODE_OIDC_AUDIENCE)
missing=()
for name in "${required[@]}"; do
  if [[ -z "${!name:-}" ]]; then missing+=("${name}"); fi
done
if (( ${#missing[@]} > 0 )); then
  printf '[superagent] 缺少必填环境变量：%s\n' "${missing[*]}" >&2
  exit 1
fi
if [[ -z "${SPCODE_OIDC_JWKS_URL:-}" && -z "${SPCODE_OIDC_SHARED_SECRET:-}" ]]; then
  echo '[superagent] OIDC 至少需要 SPCODE_OIDC_JWKS_URL 或 SPCODE_OIDC_SHARED_SECRET' >&2
  exit 1
fi
if [[ "${SPCODE_CONTROL_PORT:-47831}" != "47831" ]]; then
  echo '[superagent] 一体化镜像的控制面端口固定为 47831，请修改容器外映射而非内部端口' >&2
  exit 1
fi

mode="${SPCODE_NGINX_MODE:-proxy}"
case "${mode}" in
  https)
    for file in fullchain.pem privkey.pem; do
      if [[ ! -r "/etc/spcode/tls/${file}" ]]; then
        echo "[superagent] HTTPS 模式缺少可读证书：/etc/spcode/tls/${file}" >&2
        exit 1
      fi
    done
    ;;
  proxy)
    if [[ "${SPCODE_TRUST_PROXY:-0}" != "1" ]]; then
      echo '[superagent] proxy 模式必须显式设置 SPCODE_TRUST_PROXY=1，且 8080 只能暴露给可信网关' >&2
      exit 1
    fi
    ;;
  http)
    if [[ "${SPCODE_ALLOW_INSECURE_PUBLIC:-0}" != "1" || "${SPCODE_REQUIRE_TLS:-1}" != "0" ]]; then
      echo '[superagent] http 仅限测试，必须同时设置 SPCODE_ALLOW_INSECURE_PUBLIC=1 和 SPCODE_REQUIRE_TLS=0' >&2
      exit 1
    fi
    ;;
  *)
    echo "[superagent] 未知 SPCODE_NGINX_MODE=${mode}，可选 https、proxy、http" >&2
    exit 1
    ;;
esac

cp "/etc/nginx/spcode/${mode}.conf" /etc/nginx/conf.d/default.conf
nginx -t
mkdir -p "${SPCODE_HOME}"
chown node:node "${SPCODE_HOME}"

control_pid=''
nginx_pid=''
stopping=0
shutdown() {
  if (( stopping )); then return; fi
  stopping=1
  trap - SIGTERM SIGINT
  for pid in "${nginx_pid}" "${control_pid}"; do
    if [[ -n "${pid}" ]]; then kill -TERM "${pid}" 2>/dev/null || true; fi
  done
  for pid in "${nginx_pid}" "${control_pid}"; do
    if [[ -n "${pid}" ]]; then wait "${pid}" 2>/dev/null || true; fi
  done
}
trap shutdown SIGTERM SIGINT

gosu node node /opt/spcode/control-plane/dist/index.mjs &
control_pid=$!
nginx -g 'daemon off;' &
nginx_pid=$!

set +e
wait -n "${control_pid}" "${nginx_pid}"
status=$?
set -e
shutdown
exit "${status}"
