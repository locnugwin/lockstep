#!/usr/bin/env bash
# Run locally after pulling main. Paste stdout into the DigitalOcean web console.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
base=${1:-f17d70868ed69c329d95cfa8744ee6ec403e22cd}
head=$(git rev-parse refs/heads/main)
git merge-base --is-ancestor "$base" "$head"
if [[ $(git rev-parse "$base") == "$head" ]]; then
  echo "Local main is already at the base revision." >&2
  exit 0
fi
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
git bundle create "$work/update.bundle" refs/heads/main "^$base"
digest=$(sha256sum "$work/update.bundle" | cut -d' ' -f1)
cat <<'BEGIN'
(
set -eu
umask 077
cd /opt/lockstep/source
bundle=$(mktemp)
trap 'rm -f -- "$bundle"' EXIT
base64 -d > "$bundle" <<'LOCKSTEP_BUNDLE'
BEGIN
base64 "$work/update.bundle"
printf '%s\n' LOCKSTEP_BUNDLE
printf 'echo "%s  $bundle" | sha256sum -c -\n' "$digest"
cat <<'END'
git bundle verify "$bundle"
git fetch "$bundle" refs/heads/main
git merge --ff-only FETCH_HEAD
umask 022
bash /opt/lockstep/source/scripts/deploy-production.sh
)
END
