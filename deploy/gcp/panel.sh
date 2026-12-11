#!/usr/bin/env bash
# Opens the live panel of the VM on this machine, through an SSH tunnel over IAP.
#
#   deploy/gcp/panel.sh [local port]     # then http://localhost:4250 ; Ctrl+C closes it
#
# With "ssh" as the first argument it opens a shell on the VM instead: deploy/gcp/panel.sh ssh
set -euo pipefail
cd "$(dirname "$0")"
source ./env.sh

if [ "${1:-}" = ssh ]; then
  exec gcloud --project "$PROJECT" compute ssh "$VM" --zone "$ZONE" --tunnel-through-iap
fi
port="${1:-4250}"
echo "Vigía live panel → http://localhost:$port   (Ctrl+C to close)"
exec gcloud --project "$PROJECT" compute ssh "$VM" --zone "$ZONE" --tunnel-through-iap -- \
  -N -L "$port:127.0.0.1:4250"
