# Deploying liqpilot on a VPS

liqpilot is a long-running Node process: it polls the Phoenix API and talks to
Telegram. No inbound ports, no wallet keys, no database server — a 1 vCPU /
1 GB Ubuntu 22.04+ or Debian 12 box is plenty.

The bot reads its configuration from `.env` in the repo root (loaded by
`dotenv` when the process starts) and writes its JSON stores to `DATA_DIR`
(`./data` by default).

## First-time deploy (pm2)

```bash
ssh root@your-vps
# 1. One command: installs Node >= 22, pm2, clones the repo into /opt/liqpilot,
#    runs npm ci and starts the bot.
bash <(curl -fsSL https://raw.githubusercontent.com/<you>/liqpilot/main/deploy/setup-vps.sh) \
  https://github.com/<you>/liqpilot.git
```

If you already cloned the repo on the box, run the same script from it:

```bash
sudo bash deploy/setup-vps.sh https://github.com/<you>/liqpilot.git
```

2. Fill in the secrets. The script copies `.env.example` to `.env` on first run
   and prints a reminder:

```bash
nano /opt/liqpilot/.env
```

- `TELEGRAM_BOT_TOKEN` — from [@BotFather](https://t.me/BotFather) (`/newbot`).
- `LIQPILOT_SECRET` — the AES-256 master key for user BYOK keys. Generate it:

  ```bash
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  ```

  Keep it stable and backed up: existing encrypted LLM keys become
  unreadable if it changes.

3. Apply the config and make sure the bot starts on boot:

```bash
pm2 restart liqpilot
pm2 startup            # prints one command; run it
systemctl enable pm2-root   # (the `pm2 startup` command usually does this)
```

4. Verify:

```bash
pm2 status
pm2 logs liqpilot --lines 50
```

The script is idempotent, so it is safe to re-run at any time.

## Updating

```bash
sudo bash /opt/liqpilot/deploy/setup-vps.sh https://github.com/<you>/liqpilot.git
```

That fetches `origin`, hard-resets to `origin/HEAD`, runs `npm ci` and
`pm2 reload` (zero-ish downtime: the process restarts, in-flight polls are
abandoned and retried). `.env`, `data/` and `logs/` are never touched.

Manual equivalent:

```bash
cd /opt/liqpilot
git pull --ff-only
npm ci
pm2 reload deploy/ecosystem.config.cjs --update-env
pm2 save
```

## Logs

```bash
pm2 logs liqpilot              # live, both streams
pm2 logs liqpilot --lines 200  # last 200 lines
pm2 logs liqpilot --err        # errors only
pm2 flush liqpilot             # truncate log files
```

The same output is on disk, because pm2 is configured with explicit paths:

```bash
tail -f /opt/liqpilot/logs/liqpilot.out.log
tail -f /opt/liqpilot/logs/liqpilot.err.log
```

## systemd instead of pm2

The repo ships `deploy/liqpilot.service` as an alternative supervisor. Use one
or the other, not both (they would run two bot instances and Telegram would
reject the duplicate long-poll).

```bash
# stop pm2 first if it is running liqpilot
pm2 delete liqpilot || true
pm2 save

sudo useradd --system --create-home --home-dir /opt/liqpilot liqpilot || true
sudo mkdir -p /opt/liqpilot/logs /opt/liqpilot/data
sudo chown -R liqpilot:liqpilot /opt/liqpilot

sudo cp /opt/liqpilot/deploy/liqpilot.service /etc/systemd/system/liqpilot.service
sudo systemctl daemon-reload
sudo systemctl enable --now liqpilot
```

Manage it with `systemctl status|restart|stop liqpilot` and read logs with
`journalctl -u liqpilot -f` (or the files under `/opt/liqpilot/logs/`).

## Troubleshooting

| Symptom | Fix |
|---|---|
| `LIQPILOT_SECRET is not set` in the logs | `.env` is missing the key or the process started before you edited it: `pm2 restart liqpilot`. |
| `401 Unauthorized` from Telegram | wrong/rotated `TELEGRAM_BOT_TOKEN`; re-copy from BotFather. |
| Bot silent after a deploy | `pm2 logs liqpilot --err`; the usual cause is a duplicate instance polling the same token. |
| `EACCES` writing stores | `chown -R $USER /opt/liqpilot/data` (pm2) or check `ReadWritePaths` (systemd). |
| Node too old | re-run `deploy/setup-vps.sh`; it installs Node 22 via NodeSource. |