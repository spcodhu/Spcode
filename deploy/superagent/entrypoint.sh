#!/usr/bin/env bash
# Super Agent V2 一体化入口：唯一必填 SPCODE_DOMAIN，其余自动推导。
# 证书三模式：acme（自动签发+续期）/ https（手动证书）/ proxy（平台终止 TLS）；http 仅限显式测试。
set -Eeuo pipefail

mode="${SPCODE_NGINX_MODE:-auto}"
domain="${SPCODE_DOMAIN:-}"
tls_dir=/etc/spcode/tls
lego_path=/data/lego
webroot=/data/acme-webroot

has_certs() { [[ -r "$tls_dir/fullchain.pem" && -r "$tls_dir/privkey.pem" ]]; }

if [[ "$mode" == "auto" ]]; then
  if has_certs; then
    mode=https
  elif [[ -n "$domain" ]]; then
    mode=acme
  else
    mode=http
  fi
fi

install_certs() {
  cp "$lego_path/certificates/$domain.crt" "$tls_dir/fullchain.pem"
  cp "$lego_path/certificates/$domain.key" "$tls_dir/privkey.pem"
}

case "$mode" in
  acme)
    [[ -n "$domain" ]] || { echo '[superagent] acme 模式需要 SPCODE_DOMAIN' >&2; exit 1; }
    mkdir -p "$lego_path" "$webroot"
    if [[ ! -f "$lego_path/certificates/$domain.crt" ]]; then
      # lego 注册 ACME 账号必须带 email；默认 admin@域名，可用 SPCODE_ACME_EMAIL 覆盖为真实邮箱
      email="${SPCODE_ACME_EMAIL:-admin@$domain}"
      args=(--accept-tos --path "$lego_path" --domains "$domain" --email "$email")
      if [[ "${SPCODE_ACME_DNS:-}" == "aliyun" ]]; then
        : "${ALICLOUD_ACCESS_KEY:?DNS-01 需要 ALICLOUD_ACCESS_KEY}"
        : "${ALICLOUD_ACCESS_SECRET:?DNS-01 需要 ALICLOUD_ACCESS_SECRET}"
        args+=(--dns aliyun)
      else
        # 首次签发：nginx 尚未启动，standalone 占用 80
        args+=(--http --http.port :80)
      fi
      echo "[superagent] 为 $domain 自动签发证书（Let's Encrypt）…"
      lego "${args[@]}" run
    fi
    install_certs
    # 续期：HTTP-01 走 nginx webroot（80 已被 nginx 占用）；DNS-01 走 aliyun
    renew_args=(--accept-tos --path "$lego_path" --domains "$domain")
    if [[ "${SPCODE_ACME_DNS:-}" == "aliyun" ]]; then
      renew_args+=(--dns aliyun)
    else
      renew_args+=(--http --http.webroot "$webroot")
    fi
    hook="cp $lego_path/certificates/$domain.crt $tls_dir/fullchain.pem && cp $lego_path/certificates/$domain.key $tls_dir/privkey.pem && /usr/sbin/nginx -s reload"
    {
      [[ "${SPCODE_ACME_DNS:-}" == "aliyun" ]] && printf 'ALICLOUD_ACCESS_KEY=%s\nALICLOUD_ACCESS_SECRET=%s\n' "$ALICLOUD_ACCESS_KEY" "$ALICLOUD_ACCESS_SECRET"
      printf '0 3 * * * root /usr/local/bin/lego %s renew --renew-hook "%s" >> /data/lego-renew.log 2>&1\n' "${renew_args[*]}" "$hook"
    } > /etc/cron.d/lego-renew
    chmod 0644 /etc/cron.d/lego-renew
    cron
    export SPCODE_PUBLIC_URL="https://$domain"
    export SPCODE_TRUSTED_HOSTS="${SPCODE_TRUSTED_HOSTS:-$domain}"
    export SPCODE_TRUSTED_ORIGINS="${SPCODE_TRUSTED_ORIGINS:-https://$domain}"
    export SPCODE_TRUST_PROXY=1 SPCODE_REQUIRE_TLS=1
    mode=https
    ;;
  https)
    has_certs || { echo '[superagent] https 模式需要可读证书：/etc/spcode/tls/fullchain.pem 与 privkey.pem' >&2; exit 1; }
    if [[ -n "$domain" ]]; then
      export SPCODE_PUBLIC_URL="${SPCODE_PUBLIC_URL:-https://$domain}"
      export SPCODE_TRUSTED_HOSTS="${SPCODE_TRUSTED_HOSTS:-$domain}"
      export SPCODE_TRUSTED_ORIGINS="${SPCODE_TRUSTED_ORIGINS:-https://$domain}"
    fi
    : "${SPCODE_PUBLIC_URL:?https 模式需要 SPCODE_PUBLIC_URL 或 SPCODE_DOMAIN}"
    export SPCODE_TRUST_PROXY="${SPCODE_TRUST_PROXY:-1}" SPCODE_REQUIRE_TLS="${SPCODE_REQUIRE_TLS:-1}"
    ;;
  proxy)
    [[ "${SPCODE_TRUST_PROXY:-0}" == "1" ]] || { echo '[superagent] proxy 模式必须显式 SPCODE_TRUST_PROXY=1，且 8080 只能暴露给可信网关' >&2; exit 1; }
    : "${SPCODE_PUBLIC_URL:?proxy 模式需要 SPCODE_PUBLIC_URL（平台公网 HTTPS 地址）}"
    export SPCODE_REQUIRE_TLS="${SPCODE_REQUIRE_TLS:-1}"
    ;;
  http)
    if [[ "${SPCODE_ALLOW_INSECURE_PUBLIC:-0}" != "1" || "${SPCODE_REQUIRE_TLS:-1}" != "0" ]]; then
      echo '[superagent] 未设 SPCODE_DOMAIN 且无证书。生产请设 SPCODE_DOMAIN（自动证书）或挂载证书；' >&2
      echo '[superagent] 仅本地测试可显式 SPCODE_ALLOW_INSECURE_PUBLIC=1 且 SPCODE_REQUIRE_TLS=0 走 http。' >&2
      exit 1
    fi
    export SPCODE_PUBLIC_URL="${SPCODE_PUBLIC_URL:-http://127.0.0.1:8080}"
    export SPCODE_TRUSTED_HOSTS="${SPCODE_TRUSTED_HOSTS:-127.0.0.1:8080,localhost:8080}"
    export SPCODE_TRUSTED_ORIGINS="${SPCODE_TRUSTED_ORIGINS:-http://127.0.0.1:8080,http://localhost:8080}"
    export SPCODE_ALLOW_INSECURE_PUBLIC=1 SPCODE_REQUIRE_TLS=0
    ;;
  *)
    echo "[superagent] 未知 SPCODE_NGINX_MODE=$mode（可选 auto/acme/https/proxy/http）" >&2
    exit 1
    ;;
esac

export SPCODE_NGINX_MODE="$mode"
cp "/etc/nginx/spcode/${mode}.conf" /etc/nginx/conf.d/default.conf
nginx -t
mkdir -p /data
chown node:node /data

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

gosu node node /opt/spcode/server/dist/index.mjs &
control_pid=$!
nginx -g 'daemon off;' &
nginx_pid=$!

set +e
wait -n "${control_pid}" "${nginx_pid}"
status=$?
set -e
shutdown
exit "${status}"