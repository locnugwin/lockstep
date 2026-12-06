#!/usr/bin/env bash
set -Eeuo pipefail

# Run as root on Debian after installing nginx, git, npm and Node >=22.13.
# Supply the root-only dotenv file at /etc/lockstep/production.env first.
source_dir=$(cd "$(dirname "$0")/.." && pwd)
root=/srv/lockstep
[[ $EUID == 0 && -f /etc/lockstep/production.env ]] || {
  echo 'Root and /etc/lockstep/production.env are required.' >&2
  exit 1
}
exec 9>/run/lockstep-deploy.lock
flock -n 9 || { echo 'Another deployment is running.' >&2; exit 1; }
if [[ ${1:-} == --pull ]]; then
  git -C "$source_dir" pull --ff-only
elif [[ $# != 0 ]]; then
  echo 'Usage: deploy-production.sh [--pull]' >&2
  exit 2
fi
node -e 'const [m,n] = process.versions.node.split(".").map(Number); process.exit(m > 22 || m === 22 && n >= 13 ? 0 : 1)'
id lockstep >/dev/null 2>&1 || useradd --system --home-dir /var/lib/lockstep --shell /usr/sbin/nologin lockstep
id lockstep-build >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/cache/lockstep-build --shell /usr/sbin/nologin lockstep-build
chmod 600 /etc/lockstep/production.env
install -d -m 755 "$root/releases"
release=$(mktemp -d "$root/releases/$(git -C "$source_dir" rev-parse --short HEAD)-XXXXXXXX")
git -C "$source_dir" archive HEAD | tar -x -C "$release"
chown -R lockstep-build:lockstep-build "$release"
chmod 755 "$release"
cd "$release"
runuser -u lockstep-build -- npm ci --include=dev --no-audit --no-fund
for model in rtmpose-m_halpe26 yolox_tiny_humanart yolox_m_humanart; do
  test -s "public/models/$model.onnx"
done
runuser -u lockstep-build -- npm run build
# Deploy scripts can be installed alongside a checkout before being committed.
if node -e 'process.exit(require("./package.json").scripts["build:mastra"] ? 0 : 1)'; then
  runuser -u lockstep-build -- npm run build:mastra
else
  runuser -u lockstep-build -- npm pkg set scripts.build:mastra="mastra build"
  runuser -u lockstep-build -- npm run build:mastra
fi
chown -R root:root "$release"
install -m 644 "$source_dir/deploy/lockstep.service" /etc/systemd/system/lockstep.service
install -m 644 "$source_dir/deploy/lockstep.nginx" /etc/nginx/sites-available/lockstep
ln -sfn /etc/nginx/sites-available/lockstep /etc/nginx/sites-enabled/lockstep
nginx -t
systemctl daemon-reload
previous=$(readlink "$root/current" || true)
activate() {
  ln -sfn "$1" "$root/.next"
  mv -Tf "$root/.next" "$root/current"
  systemctl restart lockstep
}
healthy() {
  for i in {1..45}; do
    if curl --silent --fail --max-time 3 http://127.0.0.1:4111/coach/profile >/dev/null; then return 0; fi
    sleep 1
  done
  return 1
}
if ! activate "$release" || ! healthy; then
  journalctl -u lockstep -n 15 --no-pager >&2
  if [[ -n $previous ]]; then activate "$previous"; fi
  exit 1
fi
systemctl enable lockstep nginx
systemctl reload-or-restart nginx
curl -fsS http://127.0.0.1:8080/ >/dev/null
curl -fsS http://127.0.0.1:8080/coach/profile >/dev/null
echo "Active release: $release"
