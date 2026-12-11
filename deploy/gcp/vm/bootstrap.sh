#!/usr/bin/env bash
# Runs on the VM as root, from provision.sh. Idempotent.
#
# Layout it sets up:
#   /opt/vigia/releases/<id>   one directory per release, read-only for the services
#   /opt/vigia/current         symlink to the release in use
#   /var/lib/vigia/data        the database and the raw archive: the only thing worth backing up
#   /etc/vigia/vigia.env       the application's settings (see .env.example)
#   /etc/vigia/ops.env         settings of the backup and the heartbeat
set -euo pipefail
: "${BUN_VERSION:?}" "${VIGIA_BACKUP_BUCKET:?}"
here="$(cd "$(dirname "$0")" && pwd)"

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends sqlite3 zstd unzip curl ca-certificates unattended-upgrades >/dev/null

if [ "$(/usr/local/bin/bun --version 2>/dev/null || true)" != "$BUN_VERSION" ]; then
  tmp="$(mktemp -d)"
  base="https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION"
  curl -fsSL -o "$tmp/bun-linux-x64.zip" "$base/bun-linux-x64.zip"
  curl -fsSL -o "$tmp/SHASUMS256.txt" "$base/SHASUMS256.txt"
  (cd "$tmp" && grep ' bun-linux-x64.zip$' SHASUMS256.txt | sha256sum -c --quiet -)
  unzip -q "$tmp/bun-linux-x64.zip" -d "$tmp"
  install -m 0755 "$tmp/bun-linux-x64/bun" /usr/local/bin/bun
  rm -rf "$tmp"
fi

id vigia >/dev/null 2>&1 ||
  useradd --system --home-dir /var/lib/vigia --shell /usr/sbin/nologin vigia
install -d -o root -g root -m 0755 /opt/vigia /opt/vigia/releases /usr/local/lib/vigia
install -d -o vigia -g vigia -m 0750 /var/lib/vigia /var/lib/vigia/data
install -d -o root -g vigia -m 0750 /etc/vigia

# Settings are written once and then belong to whoever operates the VM.
if [ ! -e /etc/vigia/vigia.env ]; then
  install -o root -g vigia -m 0640 "$here/vigia.env" /etc/vigia/vigia.env
fi
printf 'VIGIA_BACKUP_BUCKET=%s\n' "$VIGIA_BACKUP_BUCKET" > /etc/vigia/ops.env
chown root:vigia /etc/vigia/ops.env && chmod 0640 /etc/vigia/ops.env

install -m 0755 "$here/activate.sh" "$here/backup.sh" "$here/heartbeat.sh" /usr/local/lib/vigia/
install -m 0755 "$here/vigia" /usr/local/bin/vigia
install -m 0644 "$here"/*.service "$here"/*.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --quiet vigia-ingest.service vigia-server.service
systemctl enable --quiet --now vigia-brief.timer vigia-backup.timer vigia-heartbeat.timer

echo "bootstrap done: bun $(/usr/local/bin/bun --version), $(sqlite3 --version | cut -d' ' -f1)"
