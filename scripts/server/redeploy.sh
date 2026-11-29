#!/usr/bin/env bash
# Server-side redeploy hook for Iauthor (called by the /server repo's
# deploy/deploy.sh, the autodeploy dispatcher; scripts/deploy triggers the
# same hook): pull -> build inside the flake shell (with dist.old rollback)
# -> restart -> health check. One-time host prerequisites: Nix installed
# with flakes enabled (see AGENTS.md in this repo).
# NOTE: IAUTHOR_DOMAINS is set at build time below — without it Astro's
# CSRF origin check 403s every POST to https://DOMAIN.
set -euo pipefail
REPO_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
DOMAIN=${IAUTHOR_DOMAIN:-write.gerhard.page}

# Nix is not always on the minimal PATH systemd gives us.
command -v nix >/dev/null 2>&1 || export PATH="$PATH:/nix/var/nix/profiles/default/bin"

cd "$REPO_DIR"
echo "[iauthor] pulling..."
git pull --ff-only

echo "[iauthor] installing deps inside the flake shell..."
nix develop -c pnpm install --frozen-lockfile

echo "[iauthor] building..."
rm -rf dist.old
if [ -d dist ]; then mv dist dist.old; fi

if IAUTHOR_DOMAINS=$DOMAIN nix develop -c pnpm build; then
  rm -rf dist.old
else
  echo "[iauthor] build FAILED - restoring previous dist" >&2
  rm -rf dist
  if [ -d dist.old ]; then mv dist.old dist; fi
  exit 1
fi

# the hardened unit bind-mounts .texbuild writable; it must exist first
mkdir -p "$REPO_DIR/.texbuild"

echo "[iauthor] restarting service..."
sudo systemctl restart iauthor
sleep 1
sudo systemctl is-active iauthor

echo "[iauthor] health check..."
for _ in $(seq 1 15); do
  code=$(curl -s -o /dev/null -w '%{http_code}' https://write.gerhard.page/login || true)
  if [ "$code" = "200" ]; then
    echo "[iauthor] healthy"
    exit 0
  fi
  sleep 2
done
echo "[iauthor] health check FAILED" >&2
exit 1
