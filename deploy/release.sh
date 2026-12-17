#!/usr/bin/env bash
# Build a release artifact with a truthful version stamp, then deploy it.
#
#   bash deploy/release.sh v1.2.0            # tag, archive, scp, restart
#   bash deploy/release.sh v1.2.0 --no-deploy  # artifact only (tar.gz path)
#
# Why not rsync from a dirty tree: the UI shows "Version / published" from the
# VERSION file. rsync copies whatever is on disk - including a stale or
# placeholder stamp - so the date shown would be whatever the template says,
# not when you published. `git archive` runs export-subst on VERSION, so the
# artifact can only ever carry the tagged commit's real tag and date.
#
# The artifact lands in ./dist/ ; deploy unpacks it on the server and rsyncs
# the code into /opt/macrolog in place, then restarts the service. data/,
# .env, .venv, and tls/ are excluded from the sync and are never moved.
set -euo pipefail

TAG="${1:-}"
[[ -n "$TAG" ]] || { echo "usage: $0 <git-tag> [--no-deploy]"; exit 1; }
DEPLOY=1; [[ "${2:-}" == "--no-deploy" ]] && DEPLOY=0

HOST="${MACROLOG_HOST_SSH:-root@10.20.10.33}"
APP_DIR="${MACROLOG_APP_DIR:-/opt/macrolog}"
SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"

git -C "$SRC_DIR" rev-parse -q --verify "refs/tags/$TAG" >/dev/null \
  || { echo "tag $TAG does not exist in $SRC_DIR — create it first: git tag $TAG"; exit 1; }
git -C "$SRC_DIR" status --porcelain | grep -q . \
  && echo "note: working tree is dirty; the artifact is built from tag $TAG, not local edits" || true

mkdir -p "$SRC_DIR/dist"
STAMP="$SRC_DIR/dist/macrolog-${TAG}.tar.gz"
# git's export-subst has no date keyword, so the publish date and commit live
# in a build manifest written alongside the artifact and copied to the server.
COMMIT="$(git -C "$SRC_DIR" rev-parse "$TAG^{commit}")"
RELEASED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
cat > "$SRC_DIR/dist/BUILD.json" <<JSON
{
  "version": "${TAG}",
  "commit": "${COMMIT}",
  "released": "${RELEASED}",
  "source": "release"
}
JSON
echo "==> archiving $TAG (VERSION stamped by git export-subst; BUILD.json carries the date)"
git -C "$SRC_DIR" archive --format=tar --prefix="macrolog-${TAG}/" "$TAG" \
  | gzip > "$STAMP"
echo "    artifact: $STAMP"
cat "$SRC_DIR/dist/BUILD.json"

[[ $DEPLOY -eq 1 ]] || { echo "(--no-deploy: done)"; exit 0; }

echo "==> uploading to $HOST"
scp -q "$STAMP" "$HOST:/tmp/macrolog-release.tar.gz"
scp -q "$SRC_DIR/dist/BUILD.json" "$HOST:/tmp/macrolog-release-build.json"
ssh -o BatchMode=yes "$HOST" "bash -s" <<REMOTE
set -euo pipefail
APP_DIR="$APP_DIR"
command -v rsync >/dev/null || { echo "rsync missing on server; run: apt-get install -y rsync"; exit 1; }
rm -rf /tmp/macrolog-new /tmp/macrolog-unpack
mkdir -p /tmp/macrolog-unpack
tar -xzf /tmp/macrolog-release.tar.gz -C /tmp/macrolog-unpack
DIR=\$(ls /tmp/macrolog-unpack)
rm -rf /tmp/macrolog-new
mkdir -p /tmp/macrolog-new
# rsync keeps server-only state (data, .env, .venv, tls) exactly like
# provision.sh; --delete prunes code that no longer exists in the release.
rsync -a --delete \
  --exclude 'data' --exclude '.env' --exclude '.venv' --exclude 'tls' \
  --exclude '__pycache__' --exclude '*.pyc' \
  --exclude '*.sqlite' --exclude '*.sqlite-wal' --exclude '*.sqlite-shm' \
  --exclude 'backup.sqlite' \
  "/tmp/macrolog-unpack/\$DIR/" "/tmp/macrolog-new/"
rm -rf /tmp/macrolog-unpack /tmp/macrolog-release.tar.gz
# Release manifest for the UI's "Version ... published ..." line: written
# into the deployment from the build machine's release metadata.
cp /tmp/macrolog-release-build.json /tmp/macrolog-new/BUILD.json
rm -f /tmp/macrolog-release-build.json
# Keep a code-only backup for rollback. Never copy data or secrets.
BACKUP="\$(mktemp -d /tmp/macrolog-code-backup-XXXXXX)"
rsync -a --delete \
  --exclude 'data' --exclude '.env' --exclude '.venv' --exclude 'tls' \
  --exclude '__pycache__' --exclude '*.pyc' \
  --exclude '*.sqlite' --exclude '*.sqlite-wal' --exclude '*.sqlite-shm' \
  --exclude 'backup.sqlite' \
  "\$APP_DIR/" "\$BACKUP/"
restore_code() {
  systemctl stop macrolog 2>/dev/null || true
  rsync -a --delete --checksum \
    --exclude 'data' --exclude '.env' --exclude '.venv' --exclude 'tls' \
    --exclude '__pycache__' --exclude '*.pyc' \
    --exclude '*.sqlite' --exclude '*.sqlite-wal' --exclude '*.sqlite-shm' \
    --exclude 'backup.sqlite' \
    "\$BACKUP/" "\$APP_DIR/"
  chown -R macrolog:macrolog "\$APP_DIR" 2>/dev/null || true
  chmod 700 "\$APP_DIR/data" 2>/dev/null || true
  systemctl start macrolog || true
  echo "previous code restored from \$BACKUP"
}
systemctl stop macrolog 2>/dev/null || true
# Update the code in place. data/, .env, .venv, and tls/ are excluded, so
# they stay in the same directory and are never moved or deleted.
if ! rsync -a --delete --checksum \
  --exclude 'data' --exclude '.env' --exclude '.venv' --exclude 'tls' \
  --exclude '__pycache__' --exclude '*.pyc' \
  --exclude '*.sqlite' --exclude '*.sqlite-wal' --exclude '*.sqlite-shm' \
  --exclude 'backup.sqlite' \
  "/tmp/macrolog-new/" "\$APP_DIR/"; then
  echo "code sync failed; restoring previous code (data untouched)"
  restore_code
  exit 1
fi
rm -rf /tmp/macrolog-new
chown -R macrolog:macrolog "\$APP_DIR" 2>/dev/null || true
chmod 700 "\$APP_DIR/data" 2>/dev/null || true
systemctl start macrolog || true
sleep 1
if ! systemctl is-active --quiet macrolog; then
  echo "service failed to start; restoring previous code (data untouched)"
  restore_code
  exit 1
fi
rm -rf "\$BACKUP"
cat "\$APP_DIR/BUILD.json" 2>/dev/null || true
echo "deployed + restarted"
REMOTE
echo "done: $TAG live on $HOST"
