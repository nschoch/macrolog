#!/usr/bin/env bash
# Provision MacroLog on a Debian/Ubuntu host (tested target: Proxmox LXC).
# Idempotent: safe to re-run. Run as root or with sudo.
#
#   sudo bash deploy/provision.sh
#
# What it does:
#   1. Installs python3 (+ venv) and optionally Pillow via pip.
#   2. Creates a dedicated `macrolog` user rooted at /opt/macrolog.
#   3. Copies the app, writes a systemd unit, enables + starts it.
#   4. Opens nothing by itself — bind stays 0.0.0.0 so Netbird/LAN can reach it;
#      put a firewall in front if the host is internet-facing.
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/macrolog}"
SERVICE_USER="${SERVICE_USER:-macrolog}"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${MACROLOG_PORT:-8765}"

log() { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$*"; }

if [[ $EUID -ne 0 ]]; then
  warn "run with sudo"; exit 1
fi

log "Installing prerequisites"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq python3 python3-venv python3-pip ca-certificates >/dev/null

log "Creating service user $SERVICE_USER"
id -u "$SERVICE_USER" >/dev/null 2>&1 || \
  useradd --system --home "$APP_DIR" --create-home --shell /usr/sbin/nologin "$SERVICE_USER"

log "Syncing app from $SRC_DIR -> $APP_DIR"
mkdir -p "$APP_DIR/data/photos"
# rsync if present, otherwise tar-copy. Excludes: local dev junk and secrets
# (source side) AND server-only state -- the venv, TLS certs, and data must
# survive `--delete`, which previously wiped a provisioned .venv/tls on every
# re-provision.
EXCLUDES=(--exclude '.git' --exclude 'data' --exclude '.env'
          --exclude '__pycache__' --exclude '*.pyc' --exclude '.venv'
          --exclude 'tls' --exclude '*.sqlite' --exclude '*.sqlite-wal'
          --exclude '*.sqlite-shm' --exclude '*.sqlite.*')
if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete "${EXCLUDES[@]}" "$SRC_DIR/" "$APP_DIR/"
else
  TAR_EX=(--exclude='./.git' --exclude='./data' --exclude='./.env'
          --exclude='__pycache__' --exclude='*.pyc' --exclude='./.venv'
          --exclude='./tls' --exclude='./.env.bak')
  ( cd "$SRC_DIR" && tar "${TAR_EX[@]}" -cf - . ) | ( cd "$APP_DIR" && tar -xf - )
fi

log "Optional: installing Pillow for photo downscaling"
python3 -m venv "$APP_DIR/.venv" 2>/dev/null || true
"$APP_DIR/.venv/bin/pip" install --quiet --upgrade pip 2>/dev/null || true
"$APP_DIR/.venv/bin/pip" install --quiet Pillow 2>/dev/null \
  && log "Pillow installed (venv)" \
  || warn "Pillow install skipped; app still works without it"

# cryptography is required only when OIDC login is enabled (RS256 id_token
# verification). Install best-effort; the app fails closed if it's absent.
if [[ -n "${OIDC_ISSUER:-}" ]] || grep -q '^OIDC_ISSUER=..*' "$APP_DIR/.env" 2>/dev/null; then
  log "OIDC appears configured — installing cryptography for token verification"
  "$APP_DIR/.venv/bin/pip" install --quiet cryptography 2>/dev/null \
    && log "cryptography installed" \
    || warn "cryptography install failed; OIDC login will refuse tokens until fixed"
fi

# Ownership. Default = the permissive mode that existing hosts run under.
# MACROLOG_STRICT=1 opts into the hardened layout: code owned by root (the
# service user cannot rewrite its own code or .env), .env group-readable 0640,
# plus a systemd drop-in that switches ProtectSystem to strict. Flip it once
# you have verified the app still writes only under data/ (journalctl -u
# macrolog shows EROFS/EPERM on any missed path).
if [[ "${MACROLOG_STRICT:-0}" == "1" ]]; then
  log "STRICT mode: root-owned code, sandbox drop-in"
  chown -R root:root "$APP_DIR"
  # The database, WAL files, photos, and session key all live under data/ and
  # must remain writable by the service user after the root chown above.
  chown -R "$SERVICE_USER:$SERVICE_USER" "$APP_DIR/data"
  chown root:"$SERVICE_USER" "$APP_DIR/.env" 2>/dev/null || true
  chmod 640 "$APP_DIR/.env" 2>/dev/null || true
  chmod 700 "$APP_DIR/data"
  mkdir -p /etc/systemd/system/macrolog.service.d
  cat > /etc/systemd/system/macrolog.service.d/strict.conf <<'DROPIN'
# Created by provision.sh with MACROLOG_STRICT=1. Delete this file and
# `systemctl daemon-reload` to return to the default (permissive) mode.
[Service]
ProtectSystem=strict
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
RestrictNamespaces=true
MemoryDenyWriteExecute=true
DROPIN
else
  chown -R "$SERVICE_USER:$SERVICE_USER" "$APP_DIR"
  chmod 700 "$APP_DIR/data"
fi

# Use the venv interpreter if it exists, else system python3.
PYBIN="$APP_DIR/.venv/bin/python3"
[[ -x "$PYBIN" ]] || PYBIN="$(command -v python3)"

log "Writing systemd unit"
sed -e "s#^ExecStart=.*#ExecStart=$PYBIN $APP_DIR/server.py#" \
    -e "s#^WorkingDirectory=.*#WorkingDirectory=$APP_DIR#" \
    "$SRC_DIR/deploy/macrolog.service" > /etc/systemd/system/macrolog.service

if [[ ! -f "$APP_DIR/.env" ]]; then
  log "Creating $APP_DIR/.env from template (optional provider keys)"
  cp "$SRC_DIR/.env.example" "$APP_DIR/.env"
  if [[ "${MACROLOG_STRICT:-0}" == "1" ]]; then
    chown root:"$SERVICE_USER" "$APP_DIR/.env"
    chmod 640 "$APP_DIR/.env"
  else
    chown "$SERVICE_USER:$SERVICE_USER" "$APP_DIR/.env"
    chmod 600 "$APP_DIR/.env"
  fi
  warn "No provider key yet. Add one per user in Settings -> AI provider after sign-in,"
  warn "or put a fallback in $APP_DIR/.env (e.g. OPENROUTER_API_KEY), then:"
  warn "  systemctl restart macrolog"
fi

log "Enabling + starting macrolog"
systemctl daemon-reload
if systemctl is-active --quiet macrolog; then
  # Re-provision: the code changed underneath a running service.
  systemctl restart macrolog
else
  systemctl enable --now macrolog
fi
sleep 1
systemctl --no-pager --lines=0 status macrolog || true

HOSTIP="$(hostname -I 2>/dev/null | awk '{print $1}')"
cat <<EOF

  MacroLog is running (bound to 127.0.0.1:$PORT, plain HTTP).

    Local test:  curl http://127.0.0.1:$PORT/api/state
    This host IP ($HOSTIP) is only relevant if you set MACROLOG_HOST=0.0.0.0
    so a remote Caddy can reach it. By default put Caddy in front for HTTPS:

      deploy/Caddyfile.snippet   -> reverse_proxy 127.0.0.1:$PORT
      then caddy reload

    iPhone reaches it at your Caddy hostname over HTTPS (camera works there).

  Provider keys: add them per user in Settings -> AI provider (OpenRouter, Qwen,
    Groq, Gemini, OpenAI, Ollama, or a custom endpoint). Optional fallbacks can
    live in $APP_DIR/.env (OPENROUTER_API_KEY, QWENPLAN_API_KEY, ...); after
    editing that file:
      systemctl restart macrolog

  Logs:          journalctl -u macrolog -f
  Backup:        sqlite3 $APP_DIR/data/macrolog.sqlite ".backup '$APP_DIR/backup.sqlite'"
                 then copy photos/ and backup.sqlite (see README "Backups & privacy").
                 Backups contain API keys in plaintext - keep them encrypted.
EOF
