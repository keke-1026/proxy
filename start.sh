#!/usr/bin/env bash
# WG_CONFIG（WireGuard設定ファイルの中身）が設定されているときだけ、
# wireproxy を起動して上流通信をその固定IP経由にする。
# 設定がなければ今まで通り node server.js を起動するだけ。
set -e
cd "$(dirname "$0")"

if [ -n "$WG_CONFIG" ]; then
  CONF=/tmp/wireproxy.conf
  printf '%s\n' "$WG_CONFIG" > "$CONF"
  if ! grep -qi '^\[Socks5\]' "$CONF"; then
    printf '\n[Socks5]\nBindAddress = 127.0.0.1:1080\n' >> "$CONF"
  fi
  chmod 600 "$CONF"

  if [ ! -x /tmp/wireproxy ]; then
    echo "[start] wireproxy をダウンロードします"
    curl -fsSL -o /tmp/wireproxy.tar.gz \
      https://github.com/octeep/wireproxy/releases/download/v1.1.3/wireproxy_linux_amd64.tar.gz
    tar -xzf /tmp/wireproxy.tar.gz -C /tmp wireproxy
    chmod +x /tmp/wireproxy
  fi

  /tmp/wireproxy -c "$CONF" &
  export UPSTREAM_PROXY="${UPSTREAM_PROXY:-socks5://127.0.0.1:1080}"
  echo "[start] wireproxy 起動（上流は固定IP経由）"
fi

if [ ! -x /tmp/yt-dlp ]; then
  echo "[start] yt-dlp をダウンロードします"
  curl -fsSL -o /tmp/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux || true
  chmod +x /tmp/yt-dlp || true
fi

if [ ! -x /tmp/ffmpeg ]; then
  echo "[start] ffmpeg をダウンロードします"
  curl -fsSL -o /tmp/ffmpeg.tar.xz https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz || true
  tar -xJf /tmp/ffmpeg.tar.xz -C /tmp --wildcards '*/ffmpeg' --strip-components=1 || true
  chmod +x /tmp/ffmpeg || true
fi

exec node server.js
