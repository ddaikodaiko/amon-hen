#!/usr/bin/env bash
# Copies what cannot be recorded again to gs://$VIGIA_BACKUP_BUCKET:
#   db/vigia-<UTC time>.sqlite.zst   a consistent snapshot of the database (cases, dossiers, labels)
#   raw/YYYY-MM-DD/HH.ndjson.gz      the raw archive, closed hours only
# The bucket deletes the snapshots after 30 days and keeps the raw archive, from which the
# positions can be imported again (bun run ingest --from-archive).
set -euo pipefail
: "${VIGIA_BACKUP_BUCKET:?}"

data=/var/lib/vigia/data
work=/var/lib/vigia/backup
snap="$work/vigia-$(date -u +%Y%m%dT%H%MZ).sqlite"

mkdir -p "$work"
rm -f "$work"/*

# VACUUM INTO reads one snapshot of the WAL, so the ingest keeps writing meanwhile. (.backup starts
# over every time another connection writes, and the ingest writes every second.)
sqlite3 -cmd ".timeout 30000" "$data/vigia.sqlite" "VACUUM INTO '$snap'"
check="$(sqlite3 "$snap" 'PRAGMA quick_check')"
[ "$check" = ok ] || { echo "the snapshot fails quick_check: $check" >&2; exit 1; }
zstd -q -T0 --rm "$snap"
gcloud storage cp --quiet "$snap.zst" "gs://$VIGIA_BACKUP_BUCKET/db/"
echo "database: $(basename "$snap.zst"), $(du -h "$snap.zst" | cut -f1)"
rm -f "$snap.zst"

# The hour being written is still plain .ndjson: it goes up once it is closed and gzipped.
if [ -d "$data/raw" ]; then
  gcloud storage rsync --quiet --recursive --exclude '.*\.ndjson$|.*\.tmp$' \
    "$data/raw" "gs://$VIGIA_BACKUP_BUCKET/raw"
  echo "raw archive: in sync"
fi
