# Shared settings of the GCP deployment. Sourced by the scripts next to it, never executed.
# shellcheck shell=bash

PROJECT="${VIGIA_GCP_PROJECT:-$(gcloud config get-value project 2>/dev/null)}"
[ -n "$PROJECT" ] || { echo "no GCP project: set VIGIA_GCP_PROJECT or 'gcloud config set project'" >&2; exit 1; }

# Hamina, Finland: the data centre closest to the receivers the feed comes from.
REGION=europe-north1
ZONE=europe-north1-b

VM=vigia
MACHINE=e2-medium          # 2 shared vCPU, 4 GB: ingest + server + the hourly coverage worker
DISK_GB=30                 # 30 days of positions and raw archive are ~2 GB
IMAGE_FAMILY=debian-13
BUN_VERSION=1.3.12         # the version the tests run on locally

NETWORK=vigia
SUBNET=vigia-north1
SUBNET_RANGE=10.60.0.0/24
ROUTER=vigia-router
NAT=vigia-nat
TAG=vigia
LABELS=app=vigia

SA_NAME=vigia-vm
SA="$SA_NAME@$PROJECT.iam.gserviceaccount.com"

# Bucket names are global: the project number makes this one ours.
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')"
BUCKET="vigia-backups-$PROJECT_NUMBER"

g() { gcloud --project "$PROJECT" --quiet "$@"; }
have() { "$@" >/dev/null 2>&1; }
step() { printf '\n== %s\n' "$*"; }

# The VM has no public address: every session goes through Identity-Aware Proxy.
vm_ssh() { g compute ssh "$VM" --zone "$ZONE" --tunnel-through-iap --command "$1"; }
vm_scp() { g compute scp --zone "$ZONE" --tunnel-through-iap "$@"; }
