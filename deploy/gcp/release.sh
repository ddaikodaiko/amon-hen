#!/usr/bin/env bash
# Builds a commit and puts it live on the VM.
#
#   deploy/gcp/release.sh [git ref]      # HEAD by default
#
# The release is exactly that commit, exported to a clean directory: what is not committed does not
# ship. It must pass `bun run check` first (SKIP_CHECK=1 skips it). The panel is built here, so the
# VM only installs the runtime dependencies. On the VM, activate.sh switches to the release, waits
# for the ingest and the API to answer, and goes back to the previous release if they do not.
set -euo pipefail
cd "$(dirname "$0")"
source ./env.sh

root="$(git rev-parse --show-toplevel)"
ref="${1:-HEAD}"
sha="$(git -C "$root" rev-parse --short=12 "$ref^{commit}")"
rel="$(date -u +%Y%m%dT%H%M%SZ)-$sha"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
src="$tmp/src"
mkdir "$src"

step "Export $sha"
git -C "$root" archive "$sha" | tar -x -C "$src"
echo "$sha" > "$src/REVISION"

step "Install, check and build"
(
  cd "$src"
  bun install --frozen-lockfile --silent
  [ "${SKIP_CHECK:-}" = 1 ] || bun run check
  bun run --cwd panel build
)

step "Package"
tar -C "$src" -czf "$tmp/release.tgz" \
  --exclude=node_modules --exclude=./panel/.svelte-kit --exclude=./panel/src \
  --exclude=./docs --exclude=./specs --exclude=./tests --exclude=./scripts \
  --exclude=./.claude --exclude=./.specify .
echo "$(du -h "$tmp/release.tgz" | cut -f1) → $VM:/tmp/vigia-$rel.tgz"

step "Ship and activate $rel"
vm_scp "$tmp/release.tgz" "$VM:/tmp/vigia-$rel.tgz"
vm_ssh "sudo /usr/local/lib/vigia/activate.sh '$rel' '/tmp/vigia-$rel.tgz'"
