# Deploying Ember on a VPS

Ember is a long-running Node process: it polls the Phoenix API and talks to
Telegram. No inbound ports, no wallet keys, no database server — a 1 vCPU /
1 GB Ubuntu 22.04+ or Debian 12 box is plenty.

The bot reads its configuration from `.env` in the repo root (loaded by
`dotenv` when the process starts) and writes its JSON stores to `DATA_DIR`
(`./data` by default).

## First-time deploy (pm2)

```bash
ssh root@your-vps
# 1. One command: installs Node >= 22, pm2, clones the repo into /opt/ember,
#    runs npm ci and starts the bot.
bash <(curl -fsSL https://raw.githubusercontent.com/<you>/ember/main/deploy/setup-vps.sh) \
  https://github.com/<you>/ember.git
```

If you already cloned the repo on the box, run the same script from it:

```bash
sudo bash deploy/setup-vps.sh https://github.com/<you>/ember.git
```

2. Fill in the secrets. The script copies `.env.example` to `.env` on first run
   and prints a reminder:

```bash
nano /opt/ember/.env
```

- `TELEGRAM_BOT_TOKEN` — from [@BotFather](https://t.me/BotFather) (`/newbot`).
- `EMBER_SECRET` — the AES-256 master key for user BYOK keys. Generate it:

  ```bash
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  ```

  Keep it stable and backed up: existing encrypted LLM keys become
  unreadable if it changes.

3. Apply the config and make sure the bot starts on boot:

```bash
pm2 restart ember
pm2 startup            # prints one command; run it
systemctl enable pm2-root   # (the `pm2 startup` command usually does this)
```

4. Verify:

```bash
pm2 status
pm2 logs ember --lines 50
```

The script is idempotent, so it is safe to re-run at any time.

## Updating

```bash
sudo bash /opt/ember/deploy/setup-vps.sh https://github.com/<you>/ember.git
```

That fetches `origin`, hard-resets to `origin/HEAD`, runs `npm ci` and
`pm2 reload` (zero-ish downtime: the process restarts, in-flight polls are
abandoned and retried). `.env`, `data/` and `logs/` are never touched.

Manual equivalent:

```bash
cd /opt/ember
git pull --ff-only
npm ci
pm2 reload deploy/ecosystem.config.cjs --update-env
pm2 save
```

## Logs

```bash
pm2 logs ember              # live, both streams
pm2 logs ember --lines 200  # last 200 lines
pm2 logs ember --err        # errors only
pm2 flush ember             # truncate log files
```

The same output is on disk, because pm2 is configured with explicit paths:

```bash
tail -f /opt/ember/logs/ember.out.log
tail -f /opt/ember/logs/ember.err.log
```

## systemd instead of pm2

The repo ships `deploy/ember.service` as an alternative supervisor. Use one
or the other, not both (they would run two bot instances and Telegram would
reject the duplicate long-poll).

```bash
# stop pm2 first if it is running ember
pm2 delete ember || true
pm2 save

sudo useradd --system --create-home --home-dir /opt/ember ember || true
sudo mkdir -p /opt/ember/logs /opt/ember/data
sudo chown -R ember:ember /opt/ember

sudo cp /opt/ember/deploy/ember.service /etc/systemd/system/ember.service
sudo systemctl daemon-reload
sudo systemctl enable --now ember
```

Manage it with `systemctl status|restart|stop ember` and read logs with
`journalctl -u ember -f` (or the files under `/opt/ember/logs/`).

## Troubleshooting

| Symptom | Fix |
|---|---|
| `EMBER_SECRET is not set` in the logs | `.env` is missing the key or the process started before you edited it: `pm2 restart ember`. |
| `401 Unauthorized` from Telegram | wrong/rotated `TELEGRAM_BOT_TOKEN`; re-copy from BotFather. |
| Bot silent after a deploy | `pm2 logs ember --err`; the usual cause is a duplicate instance polling the same token. |
| `EACCES` writing stores | `chown -R $USER /opt/ember/data` (pm2) or check `ReadWritePaths` (systemd). |
| Node too old | re-run `deploy/setup-vps.sh`; it installs Node 22 via NodeSource. |