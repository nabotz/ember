#!/usr/bin/env bash
# Idempotent VPS setup for liqpilot on Ubuntu/Debian.
#
#   curl -fsSL https://raw.githubusercontent.com/<you>/liqpilot/main/deploy/setup-vps.sh | sudo bash -s -- <repo-url>
# or, after cloning the repo:
#   sudo bash deploy/setup-vps.sh <repo-url>
#
# Safe to re-run: it upgrades nothing, only installs what is missing and pulls
# the latest commit before restarting the bot.
set -euo pipefail

APP_NAME="liqpilot"
APP_DIR="/opt/liqpilot"
REPO_URL="${1:-}"
NODE_MAJOR_MIN=22

log() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$*" >&2; }
die() {
  printf '\033[1;31merror:\033[0m %s\n' "$*" >&2
  exit 1
}

if [[ $EUID -ne 0 ]]; then
  die "run as root (sudo bash deploy/setup-vps.sh <repo-url>)"
fi

if [[ -z "$REPO_URL" ]]; then
  if [[ -d "$APP_DIR/.git" ]]; then
    REPO_URL="$(git -C "$APP_DIR" remote get-url origin)"
    log "no repo URL given, reusing existing origin: $REPO_URL"
  else
    die "usage: sudo bash deploy/setup-vps.sh <git-repo-url>"
  fi
fi

log "installing base packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git curl ca-certificates gnupg >/dev/null

node_major() {
  node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/' || echo 0
}

log "checking Node.js (need >= ${NODE_MAJOR_MIN})"
CURRENT_MAJOR="$(node_major)"
if [[ "${CURRENT_MAJOR:-0}" -lt "$NODE_MAJOR_MIN" ]]; then
  log "installing Node.js ${NODE_MAJOR_MIN}.x from NodeSource"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR_MIN}.x" | bash -
  apt-get install -y -qq nodejs >/dev/null
  CURRENT_MAJOR="$(node_major)"
fi
[[ "${CURRENT_MAJOR:-0}" -ge "$NODE_MAJOR_MIN" ]] || die "Node.js >= ${NODE_MAJOR_MIN} required, found $(node -v 2>/dev/null || echo none)"
log "node $(node -v), npm $(npm -v)"

log "checking pm2"
if ! command -v pm2 >/dev/null 2>&1; then
  npm install -g pm2 >/dev/null
fi
log "pm2 $(pm2 -v)"

if [[ -d "$APP_DIR/.git" ]]; then
  log "updating $APP_DIR"
  git -C "$APP_DIR" fetch --quiet origin
  git -C "$APP_DIR" reset --quiet --hard "origin/HEAD"
else
  log "cloning $REPO_URL into $APP_DIR"
  mkdir -p "$(dirname "$APP_DIR")"
  git clone --quiet "$REPO_URL" "$APP_DIR"
fi

cd "$APP_DIR"

log "installing dependencies (npm ci)"
npm ci --no-audit --no-fund

mkdir -p "$APP_DIR/logs" "$APP_DIR/data"

ENV_CREATED=0
if [[ ! -f "$APP_DIR/.env" ]]; then
  cp "$APP_DIR/.env.example" "$APP_DIR/.env"
  chmod 600 "$APP_DIR/.env"
  ENV_CREATED=1
  log "created $APP_DIR/.env from .env.example"
fi

log "starting with pm2"
if pm2 describe "$APP_NAME" >/dev/null 2>&1; then
  pm2 reload deploy/ecosystem.config.cjs --update-env
else
  pm2 start deploy/ecosystem.config.cjs
fi
pm2 save

if [[ "$ENV_CREATED" -eq 1 ]]; then
  warn "ACTION REQUIRED: fill in $APP_DIR/.env (TELEGRAM_BOT_TOKEN, LIQPILOT_SECRET),"
  warn "then apply it with: pm2 restart $APP_NAME"
  warn "generate the secret with:"
  warn "  node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\""
fi

log "status"
pm2 status "$APP_NAME" || true

log "enable start on boot (run the command pm2 prints):"
pm2 startup || warn "could not detect init system; run 'pm2 startup' manually"

cat <<EOF

liqpilot is installed at $APP_DIR
  logs:    pm2 logs $APP_NAME        (or tail -f $APP_DIR/logs/liqpilot.out.log)
  env:     $APP_DIR/.env
  update:  sudo bash $APP_DIR/deploy/setup-vps.sh $REPO_URL

EOF