#!/usr/bin/env bash
set -euo pipefail

# cfnew-node / argo 一键安装脚本（VLESS-WS Argo 隧道 + Hysteria2 直连双协议合体）
# 兼容 systemd VPS 与无 systemd 容器/沙盒（Debian、Ubuntu、Alpine 等）
# 用法：
#   curl -fsSL https://raw.githubusercontent.com/byJoey/cfnew-node/main/argo/install.sh | bash
# 也可通过环境变量自定义：
#   u=<UUID> PORT=3000 ARGO_AUTH=<Token或JSON> ARGO_DOMAIN=<域名> HY2=1 HY2_PORT=25479 HY2_HOST=<IP或域名> bash install.sh

INSTALL_DIR="${INSTALL_DIR:-/opt/cfnew-argo}"
REPO_RAW="${REPO_RAW:-https://raw.githubusercontent.com/byJoey/cfnew-node/main/argo}"
WS_TGZ_URL="https://registry.npmjs.org/ws/-/ws-8.18.0.tgz"
NODE_FALLBACK_VER="v22.14.0"

ok()   { printf '✓ %s\n' "$*"; }
warn() { printf '! %s\n' "$*" >&2; }
die()  { printf '! %s\n' "$*" >&2; exit 1; }

need_cmd() { command -v "$1" >/dev/null 2>&1; }

detect_pkg_mgr() {
  if need_cmd apt-get; then echo "apt"
  elif need_cmd apk; then echo "apk"
  elif need_cmd dnf; then echo "dnf"
  elif need_cmd yum; then echo "yum"
  else echo "none"
  fi
}

install_base_deps() {
  local mgr="$1"
  local need=""
  need_cmd curl || need="$need curl"
  need_cmd tar  || need="$need tar"
  [ -f /etc/ssl/certs/ca-certificates.crt ] || need="$need ca-certificates"
  [ -z "$need" ] && return 0

  ok "安装基础依赖:$need"
  case "$mgr" in
    apt)
      export DEBIAN_FRONTEND=noninteractive
      apt-get update -qq
      apt-get install -y -qq $need
      ;;
    apk)
      apk add --no-cache $need
      ;;
    dnf|yum)
      "$mgr" install -y -q $need
      ;;
    *)
      die "缺少必要命令 ($need)，且未识别包管理器，请手动安装后重试"
      ;;
  esac
}

node_major() {
  "$1" -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0
}

ensure_node() {
  local mgr="$1"
  if need_cmd node && [ "$(node_major node)" -ge 18 ]; then
    NODE_BIN="$(command -v node)"
    ok "复用系统 Node.js ($("$NODE_BIN" -v))"
    return 0
  fi

  if [ -x "$INSTALL_DIR/node/bin/node" ] && [ "$(node_major "$INSTALL_DIR/node/bin/node")" -ge 18 ]; then
    NODE_BIN="$INSTALL_DIR/node/bin/node"
    ok "复用已安装 Node.js ($("$NODE_BIN" -v))"
    return 0
  fi

  # 优先尝试系统包管理器装 nodejs（跳过笨重的 npm）
  if [ "$mgr" = "apt" ]; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y -qq nodejs || true
  elif [ "$mgr" = "apk" ]; then
    apk add --no-cache nodejs || true
  fi

  if need_cmd node && [ "$(node_major node)" -ge 18 ]; then
    NODE_BIN="$(command -v node)"
    ok "已安装系统 Node.js ($("$NODE_BIN" -v))"
    return 0
  fi

  # 系统源版本低于 18 或无 nodejs 时，拉官方预编译 Node（仅需 curl + tar + xz/gzip）
  local arch node_arch
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64)  node_arch="x64" ;;
    aarch64|arm64) node_arch="arm64" ;;
    armv7l)        node_arch="armv7l" ;;
    *) die "不支持的 CPU 架构: $arch，请手动安装 Node.js 18+" ;;
  esac

  local url="https://nodejs.org/dist/${NODE_FALLBACK_VER}/node-${NODE_FALLBACK_VER}-linux-${node_arch}.tar.gz"
  ok "下载 Node.js ${NODE_FALLBACK_VER} (${node_arch})"
  mkdir -p "$INSTALL_DIR"
  local tmp_tgz="$INSTALL_DIR/node.tar.gz"
  curl -fsSL "$url" -o "$tmp_tgz"
  rm -rf "$INSTALL_DIR/node"
  mkdir -p "$INSTALL_DIR/node"
  tar -xzf "$tmp_tgz" -C "$INSTALL_DIR/node" --strip-components=1
  rm -f "$tmp_tgz"
  NODE_BIN="$INSTALL_DIR/node/bin/node"
  [ -x "$NODE_BIN" ] || die "Node.js 安装失败"
  ok "Node.js 就绪 ($("$NODE_BIN" -v))"
}

gen_uuid() {
  if [ -r /proc/sys/kernel/random/uuid ]; then
    cat /proc/sys/kernel/random/uuid
  elif need_cmd uuidgen; then
    uuidgen | tr '[:upper:]' '[:lower:]'
  else
    "$NODE_BIN" -e "console.log(require('crypto').randomUUID())"
  fi
}

fetch_files() {
  mkdir -p "$INSTALL_DIR"
  local files="server.js argo.js hy2.js preferred.js preferred-catalog.json package.json"
  if [ -n "${LOCAL_SRC:-}" ] && [ -d "$LOCAL_SRC" ]; then
    ok "从本地目录复制文件: $LOCAL_SRC"
    for f in $files; do
      cp "$LOCAL_SRC/$f" "$INSTALL_DIR/$f"
    done
    return 0
  fi

  ok "从 GitHub 下载 argo/ 源码到 $INSTALL_DIR"
  for f in $files; do
    curl -fsSL "${REPO_RAW}/${f}" -o "$INSTALL_DIR/${f}.tmp"
    mv "$INSTALL_DIR/${f}.tmp" "$INSTALL_DIR/${f}"
  done
}

install_ws_dep() {
  if [ -f "$INSTALL_DIR/node_modules/ws/package.json" ]; then
    ok "依赖 ws 已存在"
    return 0
  fi

  if need_cmd npm; then
    ok "通过 npm 安装 ws"
    (cd "$INSTALL_DIR" && npm install --omit=dev --no-audit --no-fund >/dev/null 2>&1) && return 0
  fi

  # 无 npm 时直接拉纯 JS 的 ws 包，避免 apt 安装 npm 带入几百 MB 编译工具链
  ok "下载纯 JS 依赖 ws"
  mkdir -p "$INSTALL_DIR/node_modules/ws"
  local tmp_ws="$INSTALL_DIR/ws.tgz"
  curl -fsSL "$WS_TGZ_URL" -o "$tmp_ws"
  tar -xzf "$tmp_ws" -C "$INSTALL_DIR/node_modules/ws" --strip-components=1
  rm -f "$tmp_ws"
  [ -f "$INSTALL_DIR/node_modules/ws/package.json" ] || die "ws 依赖安装失败"
}

q() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

load_existing_env() {
  [ -f "$INSTALL_DIR/.env" ] || return 0
  # 保存当前调用者传入的环境变量，再加载旧 .env，最后用传入值覆盖回来
  local keys="u U UUID PORT WS_PATH ARGO ARGO_AUTH ARGO_DOMAIN ARGO_PROTOCOL HY2 HY2_PORT HY2_HOST HY2_SNI HY2_PASS HY2_MASQ HY2_NAME HY2_BIN HY2_UP_MBPS HY2_DOWN_MBPS SUB_HOST yx yxURL dkby yxby"
  local k v saved=""
  for k in $keys; do
    eval "v=\${$k:-}"
    if [ -n "$v" ]; then
      saved="${saved}export ${k}=$(q "$v")"$'\n'
    fi
  done
  set -a
  # shellcheck disable=SC1090
  . "$INSTALL_DIR/.env"
  set +a
  [ -n "$saved" ] && eval "$saved"
}

write_env() {
  local uuid="${u:-${U:-${UUID:-}}}"
  if [ -z "$uuid" ]; then
    uuid="$(gen_uuid)"
    ok "未指定 UUID，已自动生成: $uuid"
  fi

  local port="${PORT:-3000}"
  local ws_path="${WS_PATH:-/}"
  local proto="${ARGO_PROTOCOL:-http2}"
  local hy2_flag="${HY2:-1}"
  local hy2_port="${HY2_PORT:-${SERVER_PORT:-}}"
  local hy2_host="${HY2_HOST:-${SERVER_IP:-}}"

  umask 077
  {
    printf 'u=%s\n' "$(q "$uuid")"
    printf 'PORT=%s\n' "$(q "$port")"
    printf 'WS_PATH=%s\n' "$(q "$ws_path")"
    printf 'ARGO=%s\n' "$(q "${ARGO:-}")"
    printf 'ARGO_AUTH=%s\n' "$(q "${ARGO_AUTH:-}")"
    printf 'ARGO_DOMAIN=%s\n' "$(q "${ARGO_DOMAIN:-}")"
    printf 'ARGO_PROTOCOL=%s\n' "$(q "$proto")"
    printf 'ARGO_DIR=%s\n' "$(q "${INSTALL_DIR}/bin")"
    printf 'HY2=%s\n' "$(q "$hy2_flag")"
    printf 'HY2_PORT=%s\n' "$(q "$hy2_port")"
    printf 'HY2_HOST=%s\n' "$(q "$hy2_host")"
    printf 'HY2_SNI=%s\n' "$(q "${HY2_SNI:-}")"
    printf 'HY2_PASS=%s\n' "$(q "${HY2_PASS:-}")"
    printf 'HY2_MASQ=%s\n' "$(q "${HY2_MASQ:-}")"
    printf 'HY2_NAME=%s\n' "$(q "${HY2_NAME:-}")"
    printf 'HY2_BIN=%s\n' "$(q "${HY2_BIN:-}")"
    printf 'HY2_UP_MBPS=%s\n' "$(q "${HY2_UP_MBPS:-}")"
    printf 'HY2_DOWN_MBPS=%s\n' "$(q "${HY2_DOWN_MBPS:-}")"
    printf 'SUB_HOST=%s\n' "$(q "${SUB_HOST:-}")"
    printf 'yx=%s\n' "$(q "${yx:-}")"
    printf 'yxURL=%s\n' "$(q "${yxURL:-}")"
    printf 'dkby=%s\n' "$(q "${dkby:-}")"
    printf 'yxby=%s\n' "$(q "${yxby:-}")"
  } > "$INSTALL_DIR/.env"
  chmod 600 "$INSTALL_DIR/.env"
}

has_systemd() {
  [ -d /run/systemd/system ] && need_cmd systemctl && [ "$(id -u)" -eq 0 ]
}

write_scripts_and_service() {
  cat > "$INSTALL_DIR/run.sh" <<EOF
#!/usr/bin/env bash
set -a
. "$INSTALL_DIR/.env"
set +a
exec "$NODE_BIN" "$INSTALL_DIR/server.js"
EOF
  chmod 755 "$INSTALL_DIR/run.sh"

  cat > "$INSTALL_DIR/start.sh" <<EOF
#!/usr/bin/env bash
PIDFILE="$INSTALL_DIR/app.pid"
if [ -f "\$PIDFILE" ]; then
  PID="\$(cat "\$PIDFILE" 2>/dev/null || true)"
  if [ -n "\$PID" ] && [ -d "/proc/\$PID" ] && tr '\0' ' ' < "/proc/\$PID/cmdline" 2>/dev/null | grep -q "$INSTALL_DIR/server.js"; then
    exit 0
  fi
fi
if command -v setsid >/dev/null 2>&1; then
  setsid "$INSTALL_DIR/run.sh" >"$INSTALL_DIR/app.log" 2>&1 </dev/null &
else
  nohup "$INSTALL_DIR/run.sh" >"$INSTALL_DIR/app.log" 2>&1 </dev/null &
fi
echo \$! > "\$PIDFILE"
EOF
  chmod 755 "$INSTALL_DIR/start.sh"

  cat > "$INSTALL_DIR/stop.sh" <<EOF
#!/usr/bin/env bash
PIDFILE="$INSTALL_DIR/app.pid"
if [ -f "\$PIDFILE" ]; then
  PID="\$(cat "\$PIDFILE" 2>/dev/null || true)"
  if [ -n "\$PID" ] && [ -d "/proc/\$PID" ]; then
    kill -TERM "\$PID" 2>/dev/null || true
    for _ in 1 2 3 4 5; do
      [ ! -d "/proc/\$PID" ] && break
      sleep 0.5
    done
    [ -d "/proc/\$PID" ] && kill -KILL "\$PID" 2>/dev/null || true
  fi
  rm -f "\$PIDFILE"
fi
EOF
  chmod 755 "$INSTALL_DIR/stop.sh"

  if has_systemd; then
    cat > /etc/systemd/system/cfnew-argo.service <<EOF
[Unit]
Description=cfnew-node Argo VLESS Service
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$INSTALL_DIR
ExecStart=$INSTALL_DIR/run.sh
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload
    systemctl enable cfnew-argo >/dev/null 2>&1
    systemctl restart cfnew-argo
    ok "已注册并启动 systemd 服务: cfnew-argo"
  else
    # 无 systemd 环境（如 Altare proot 沙盒 / 容器）：挂进登录 profile 保活自启
    local prof="${HOME:-/root}/.profile"
    touch "$prof"
    grep -Fq "$INSTALL_DIR/start.sh" "$prof" || printf '\n%s/start.sh\n' "$INSTALL_DIR" >> "$prof"
    "$INSTALL_DIR/stop.sh"
    "$INSTALL_DIR/start.sh"
    ok "已以后台守护方式启动，并写入 $prof 实现重启自启"
  fi
}

install_cli() {
  local cli="/usr/local/bin/cfnew-argo"
  [ -w /usr/local/bin ] || cli="${HOME:-/root}/.local/bin/cfnew-argo"
  mkdir -p "$(dirname "$cli")"

  cat > "$cli" <<EOF
#!/usr/bin/env bash
set -euo pipefail
INSTALL_DIR="$INSTALL_DIR"

has_systemd() { [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1 && [ -f /etc/systemd/system/cfnew-argo.service ]; }

case "\${1:-status}" in
  status)
    if has_systemd; then
      systemctl --no-pager -l status cfnew-argo || true
      echo "--- 节点与订阅 ---"
      journalctl -u cfnew-argo -n 50 --no-pager 2>/dev/null | grep -E '\[(argo|hy2)\]' | tail -n 8 || true
    else
      if [ -f "\$INSTALL_DIR/app.pid" ] && [ -d "/proc/\$(cat "\$INSTALL_DIR/app.pid" 2>/dev/null || echo 0)" ]; then
        echo "✓ 运行中 (PID \$(cat "\$INSTALL_DIR/app.pid"))"
      else
        echo "! 未运行"
      fi
      grep -E '\[(argo|hy2)\]' "\$INSTALL_DIR/app.log" 2>/dev/null | tail -n 8 || true
    fi
    ;;
  log|logs)
    if has_systemd; then
      journalctl -u cfnew-argo -n 50 --no-pager
    else
      tail -n 50 "\$INSTALL_DIR/app.log" 2>/dev/null || echo "暂无日志"
    fi
    ;;
  restart)
    if has_systemd; then
      systemctl restart cfnew-argo
    else
      "\$INSTALL_DIR/stop.sh"
      "\$INSTALL_DIR/start.sh"
    fi
    echo "✓ 已重启"
    ;;
  stop)
    if has_systemd; then
      systemctl stop cfnew-argo
    else
      "\$INSTALL_DIR/stop.sh"
    fi
    echo "✓ 已停止"
    ;;
  uninstall)
    if has_systemd; then
      systemctl disable --now cfnew-argo >/dev/null 2>&1 || true
      rm -f /etc/systemd/system/cfnew-argo.service
      systemctl daemon-reload >/dev/null 2>&1 || true
    else
      "\$INSTALL_DIR/stop.sh" || true
    fi
    prof="\${HOME:-/root}/.profile"
    if [ -f "\$prof" ]; then
      grep -Fv "\$INSTALL_DIR/start.sh" "\$prof" > "\${prof}.tmp" || true
      mv "\${prof}.tmp" "\$prof"
    fi
    rm -rf "\$INSTALL_DIR" "\$0"
    echo "✓ 已卸载 cfnew-argo"
    ;;
  *)
    echo "用法: cfnew-argo {status|log|restart|stop|uninstall}"
    exit 1
    ;;
esac
EOF
  chmod 755 "$cli"
  ok "已安装管理命令: $cli"
}

wait_and_print_subs() {
  local want_argo=1 want_hy2=1
  if [ -n "${ARGO:-}" ]; then
    case "$(echo "$ARGO" | tr '[:upper:]' '[:lower:]')" in
      0|false|no|off) want_argo=0 ;;
    esac
  fi
  if [ -n "${HY2:-}" ]; then
    case "$(echo "$HY2" | tr '[:upper:]' '[:lower:]')" in
      0|false|no|off) want_hy2=0 ;;
    esac
  fi

  if [ "$want_argo" -eq 0 ] && [ "$want_hy2" -eq 0 ]; then
    local uuid port
    uuid="$(. "$INSTALL_DIR/.env" && printf '%s' "$u")"
    port="$(. "$INSTALL_DIR/.env" && printf '%s' "$PORT")"
    ok "已关闭 Argo 和 Hy2，本地监听 0.0.0.0:${port}，UUID: ${uuid}"
    return 0
  fi

  ok "等待节点就绪（首次会下载 cloudflared / sing-box）..."
  local i=0 out="" argo_ok=0 hy2_ok=0
  [ "$want_argo" -eq 0 ] && argo_ok=1
  [ "$want_hy2" -eq 0 ] && hy2_ok=1

  while [ "$i" -lt 60 ]; do
    if has_systemd; then
      out="$(journalctl -u cfnew-argo -n 60 --no-pager 2>/dev/null || true)"
    else
      out="$(cat "$INSTALL_DIR/app.log" 2>/dev/null || true)"
    fi
    if [ "$argo_ok" -eq 0 ] && printf '%s\n' "$out" | grep -q '\[argo\] ready:\|\[argo\] fixed tunnel registered\|\[argo\] init failed:\|\[argo\] config error:'; then
      argo_ok=1
    fi
    if [ "$hy2_ok" -eq 0 ] && printf '%s\n' "$out" | grep -q '\[hy2\] ready:\|\[hy2\] init failed:'; then
      hy2_ok=1
    fi
    if [ "$argo_ok" -eq 1 ] && [ "$hy2_ok" -eq 1 ]; then
      echo ""
      printf '%s\n' "$out" | grep -E '\[(argo|hy2)\] (ready|sub|fixed|init failed|config error)' | tail -n 8
      echo ""
      ok "安装完成，日常管理可用: cfnew-argo status | log | restart | stop | uninstall"
      return 0
    fi
    sleep 1
    i=$((i + 1))
  done

  warn "等待就绪超时，已输出当前状态（可用 cfnew-argo log 查看完整日志）："
  printf '%s\n' "$out" | grep -E '\[(argo|hy2)\]' | tail -n 10 || true
}

main() {
  local mgr
  mgr="$(detect_pkg_mgr)"
  install_base_deps "$mgr"
  ensure_node "$mgr"
  fetch_files
  install_ws_dep
  load_existing_env
  write_env
  write_scripts_and_service
  install_cli
  wait_and_print_subs
}

main "$@"
