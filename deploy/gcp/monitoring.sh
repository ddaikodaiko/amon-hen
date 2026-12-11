#!/usr/bin/env bash
# The alert: an email when Vigía stops being healthy. Idempotent.
#
#   deploy/gcp/monitoring.sh you@example.com
#
# The VM writes a heartbeat to Cloud Logging every 5 minutes (vm/heartbeat.sh). This counts the
# healthy ones in a log-based metric and alerts when none has arrived for 15 minutes. One rule
# covers a stalled feed, a dead server, a full disk and a VM that is gone, because in all of them
# the healthy heartbeats stop. The incident closes by itself when they come back.
set -euo pipefail
cd "$(dirname "$0")"
source ./env.sh

email="${1:?usage: monitoring.sh <email>}"
metric=vigia_heartbeat_ok
policy_name="Vigía is not healthy"
api="https://monitoring.googleapis.com/v3/projects/$PROJECT"

call() { # method, path, [json body]
  curl -fsS -X "$1" "$api/$2" \
    -H "Authorization: Bearer $(gcloud auth print-access-token)" \
    -H "x-goog-user-project: $PROJECT" -H "Content-Type: application/json" ${3:+-d "$3"}
}

step "Log-based metric $metric"
filter="logName=\"projects/$PROJECT/logs/vigia-heartbeat\" AND jsonPayload.ok=true"
if have g logging metrics describe "$metric"; then
  g logging metrics update "$metric" --log-filter "$filter" >/dev/null
else
  g logging metrics create "$metric" --description "Healthy heartbeats of the Vigía VM" --log-filter "$filter"
fi

step "Email channel"
channel="$(call GET "notificationChannels?filter=$(printf 'type="email" AND labels.email_address="%s"' "$email" | jq -sRr @uri)" |
  jq -r '.notificationChannels[0].name // empty')"
if [ -z "$channel" ]; then
  channel="$(call POST notificationChannels "$(jq -n --arg e "$email" \
    '{type: "email", displayName: "Vigía alerts", labels: {email_address: $e}}')" | jq -r .name)"
fi
echo "$channel"

step "Alert policy"
existing="$(g monitoring policies list --filter "displayName=\"$policy_name\"" --format 'value(name)')"
if [ -n "$existing" ]; then
  echo "already there: $existing"
  exit 0
fi
jq -n --arg name "$policy_name" --arg channel "$channel" --arg metric "$metric" '{
  displayName: $name,
  combiner: "OR",
  notificationChannels: [$channel],
  documentation: {
    mimeType: "text/markdown",
    content: "No healthy heartbeat from the Vigía VM for 15 minutes: the AIS feed stalled, the server is down, the disk is filling up, or the VM is gone.\n\nLook at the last heartbeats (log `vigia-heartbeat`) to see which, then `deploy/gcp/panel.sh ssh` and `journalctl -u vigia-ingest -u vigia-server -n 50`. Runbook: `deploy/gcp/README.md`."
  },
  conditions: [{
    displayName: "No healthy heartbeat for 15 minutes",
    conditionAbsent: {
      filter: ("metric.type=\"logging.googleapis.com/user/" + $metric + "\" AND resource.type=\"global\""),
      duration: "900s",
      aggregations: [{alignmentPeriod: "300s", perSeriesAligner: "ALIGN_SUM", crossSeriesReducer: "REDUCE_SUM"}]
    }
  }]
}' > /tmp/vigia-policy.$$.json
g monitoring policies create --policy-from-file "/tmp/vigia-policy.$$.json" --format 'value(name)'
rm -f "/tmp/vigia-policy.$$.json"
