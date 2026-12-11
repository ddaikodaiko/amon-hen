#!/usr/bin/env bash
# Writes one entry to the Cloud Logging log "vigia-heartbeat" saying whether Vigía is healthy:
#   ingest_ok   the feed delivered a message in the last 10 minutes
#   server_ok   the panel's API answers
#   disk_ok     the data disk is under 85 %
# ok is the three together. A dead-man's switch: the alert watches for healthy heartbeats that
# stop coming, so it also fires when the VM itself is gone and nothing can report the failure.
set -uo pipefail

db=/var/lib/vigia/data/vigia.sqlite
now="$(date +%s)"

last_ms="$(sqlite3 -readonly -cmd '.timeout 10000' "$db" \
  'SELECT minute_ts FROM ingest_minutes WHERE msg_count > 0 ORDER BY minute_ts DESC LIMIT 1' 2>/dev/null)"
lag=$(( now - ${last_ms:-0} / 1000 ))
ingest_ok=false; [ "$lag" -lt 600 ] && ingest_ok=true

server_ok=false
curl -fsS -m 10 -o /dev/null http://127.0.0.1:4250/api/meta 2>/dev/null && server_ok=true

disk_pct="$(df --output=pcent /var/lib/vigia | tail -1 | tr -dc '0-9')"
disk_ok=false; [ "${disk_pct:-100}" -lt 85 ] && disk_ok=true

ok=false; severity=ERROR
if $ingest_ok && $server_ok && $disk_ok; then ok=true; severity=INFO; fi

payload="$(printf '{"ok":%s,"ingest_ok":%s,"ingest_lag_s":%d,"server_ok":%s,"disk_ok":%s,"disk_pct":%d}' \
  "$ok" "$ingest_ok" "$lag" "$server_ok" "$disk_ok" "${disk_pct:-100}")"
echo "$payload"
exec gcloud logging write vigia-heartbeat "$payload" --payload-type=json --severity="$severity" --quiet
