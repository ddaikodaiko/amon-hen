#!/usr/bin/env bash
# Creates everything Vigía needs on Google Cloud, then prepares the VM. Idempotent: every step
# checks before it creates, so running it again only fills in what is missing.
#
#   deploy/gcp/provision.sh
#
# What it leaves (all labelled app=vigia):
#   - a network of its own with no way in except SSH through IAP, and Cloud NAT as the way out;
#   - a service account that can write logs, metrics and its backup bucket, and nothing else;
#   - a bucket for the backups (database snapshots expire after 30 days, the raw archive stays);
#   - the VM, without a public address, with Bun, the vigia user and the systemd units.
# It deploys no code: that is release.sh.
set -euo pipefail
cd "$(dirname "$0")"
source ./env.sh

step "APIs"
g services enable compute.googleapis.com iap.googleapis.com logging.googleapis.com \
  monitoring.googleapis.com storage.googleapis.com

step "Network: private subnet, NAT out, SSH in only through IAP"
have g compute networks describe "$NETWORK" ||
  g compute networks create "$NETWORK" --subnet-mode=custom
have g compute networks subnets describe "$SUBNET" --region "$REGION" ||
  g compute networks subnets create "$SUBNET" --network "$NETWORK" --region "$REGION" \
    --range "$SUBNET_RANGE" --enable-private-ip-google-access
have g compute routers describe "$ROUTER" --region "$REGION" ||
  g compute routers create "$ROUTER" --network "$NETWORK" --region "$REGION"
have g compute routers nats describe "$NAT" --router "$ROUTER" --region "$REGION" ||
  g compute routers nats create "$NAT" --router "$ROUTER" --region "$REGION" \
    --auto-allocate-nat-external-ips --nat-all-subnet-ip-ranges
# 35.235.240.0/20 is the range IAP forwards TCP from.
have g compute firewall-rules describe vigia-allow-iap-ssh ||
  g compute firewall-rules create vigia-allow-iap-ssh --network "$NETWORK" --direction INGRESS \
    --allow tcp:22 --source-ranges 35.235.240.0/20 --target-tags "$TAG"

step "Service account"
if ! have g iam service-accounts describe "$SA"; then
  g iam service-accounts create "$SA_NAME" --display-name "Vigía VM"
  # A new account takes a few seconds to exist everywhere.
  until have g iam service-accounts describe "$SA"; do sleep 2; done
  sleep 10
fi
for role in roles/logging.logWriter roles/monitoring.metricWriter; do
  g projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role "$role" \
    --condition=None >/dev/null
done

step "Backup bucket gs://$BUCKET"
have g storage buckets describe "gs://$BUCKET" ||
  g storage buckets create "gs://$BUCKET" --location "$REGION" --uniform-bucket-level-access \
    --public-access-prevention
g storage buckets update "gs://$BUCKET" --lifecycle-file=bucket-lifecycle.json \
  --update-labels "$LABELS" >/dev/null
g storage buckets add-iam-policy-binding "gs://$BUCKET" --member "serviceAccount:$SA" \
  --role roles/storage.objectUser >/dev/null

step "VM $VM ($MACHINE, $ZONE)"
have g compute instances describe "$VM" --zone "$ZONE" ||
  g compute instances create "$VM" --zone "$ZONE" --machine-type "$MACHINE" \
    --image-family "$IMAGE_FAMILY" --image-project debian-cloud \
    --boot-disk-size "${DISK_GB}GB" --boot-disk-type pd-balanced \
    --network-interface "subnet=$SUBNET,no-address" \
    --service-account "$SA" --scopes cloud-platform \
    --tags "$TAG" --labels "$LABELS" --metadata enable-oslogin=TRUE \
    --shielded-secure-boot --shielded-vtpm --shielded-integrity-monitoring

step "Waiting for SSH"
for i in $(seq 1 30); do
  have vm_ssh true && break
  [ "$i" -lt 30 ] || { echo "the VM does not answer over IAP" >&2; exit 1; }
  sleep 10
done

step "Bootstrap"
vm_ssh 'rm -rf /tmp/vigia-vm && mkdir /tmp/vigia-vm'
vm_scp --recurse vm/. "$VM:/tmp/vigia-vm/"
vm_ssh "sudo BUN_VERSION=$BUN_VERSION VIGIA_BACKUP_BUCKET=$BUCKET bash /tmp/vigia-vm/bootstrap.sh && rm -rf /tmp/vigia-vm"

step "Done"
echo "Next: deploy/gcp/release.sh   (and deploy/gcp/monitoring.sh <email> for the alert)"
