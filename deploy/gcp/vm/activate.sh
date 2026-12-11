#!/usr/bin/env bash
# Runs on the VM as root, from release.sh: unpacks a release, switches to it and checks that it
# works. If it does not, it switches back to the previous one and fails.
#
#   activate.sh <release id> <tarball>
set -euo pipefail
rel="$1"
tarball="$2"
dest="/opt/vigia/releases/$rel"
current=/opt/vigia/current

healthy() {
  for _ in $(seq 1 30); do
    if systemctl is-active --quiet vigia-ingest && curl -fs -m 5 -o /dev/null http://127.0.0.1:4250/api/meta; then
      return 0
    fi
    sleep 2
  done
  return 1
}

switch_to() {
  ln -sfn "$1" "$current.new"
  mv -T "$current.new" "$current"
  systemctl restart vigia-ingest vigia-server
}

rm -rf "$dest"
mkdir -p "$dest"
tar -xzf "$tarball" -C "$dest"
rm -f "$tarball"
(cd "$dest" && HOME=/root /usr/local/bin/bun install --frozen-lockfile --production --silent)
chown -R root:root "$dest"
chmod -R a+rX,go-w "$dest"

previous="$(readlink -f "$current" 2>/dev/null || true)"
switch_to "$dest"

if ! healthy; then
  echo "release $rel is not healthy:" >&2
  journalctl -u vigia-ingest -u vigia-server -n 30 --no-pager >&2
  if [ -n "$previous" ] && [ -d "$previous" ] && [ "$previous" != "$dest" ]; then
    echo "rolling back to $(basename "$previous")" >&2
    switch_to "$previous"
  fi
  exit 1
fi

# Keep the five newest releases.
ls -1dt /opt/vigia/releases/*/ | tail -n +6 | xargs -r rm -rf
echo "release $rel is live ($(cat "$dest/REVISION"))"
