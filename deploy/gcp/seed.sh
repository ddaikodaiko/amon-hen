#!/usr/bin/env bash
# One-off: carries what a laptop recorded to a VM that has no data yet, so the VM continues the
# same database (its cases, dossiers and labels) instead of starting another.
#
#   deploy/gcp/seed.sh [database] [raw archive]     # data/vigia.sqlite and data/raw by default
#
# Run it after provision.sh and before the first release.sh. It refuses to touch a VM that already
# has a database. The local files are only read.
set -euo pipefail
cd "$(dirname "$0")"
source ./env.sh

root="$(git rev-parse --show-toplevel)"
db="${1:-$root/data/vigia.sqlite}"
raw="${2:-$root/data/raw}"
[ -f "$db" ] || { echo "no database at $db" >&2; exit 1; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

step "Snapshot of $db"
sqlite3 "$db" "VACUUM INTO '$tmp/vigia.sqlite'"
[ "$(sqlite3 "$tmp/vigia.sqlite" 'PRAGMA integrity_check')" = ok ] || { echo "the snapshot is not sound" >&2; exit 1; }

# Only the day directories: the rest of data/raw is caches of other tools.
days=()
if [ -d "$raw" ]; then
  while IFS= read -r d; do days+=("$d"); done < <(cd "$raw" && ls -1d [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] 2>/dev/null)
fi
mkdir "$tmp/raw"
[ "${#days[@]}" -eq 0 ] || tar -C "$raw" -cf - "${days[@]}" | tar -C "$tmp/raw" -xf -
tar -C "$tmp" -cf "$tmp/seed.tar" vigia.sqlite raw
echo "$(du -h "$tmp/seed.tar" | cut -f1), ${#days[@]} days of raw archive"

step "Install on $VM"
vm_scp "$tmp/seed.tar" "$VM:/tmp/vigia-seed.tar"
vm_ssh 'set -e
  if sudo test -e /var/lib/vigia/data/vigia.sqlite; then
    echo "the VM already has a database: not touching it" >&2; rm -f /tmp/vigia-seed.tar; exit 1
  fi
  sudo tar -C /var/lib/vigia/data -xf /tmp/vigia-seed.tar
  sudo chown -R vigia:vigia /var/lib/vigia/data
  rm -f /tmp/vigia-seed.tar
  sudo du -sh /var/lib/vigia/data/vigia.sqlite /var/lib/vigia/data/raw'
