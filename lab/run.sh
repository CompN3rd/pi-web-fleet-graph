#!/usr/bin/env bash
# Run only against an explicitly local Docker socket. No host paths in Compose.
set -euo pipefail
cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1
context=${FLEET_TEST_CONTEXT:-desktop-linux}
case "$(docker context inspect "$context" --format '{{.Endpoints.docker.Host}}')" in
  npipe://*|unix://*) ;;
  *) echo "Choose a local Docker context for the lab." >&2; exit 1 ;;
esac
project="fleetlab-$(date +%s)-$$-$RANDOM"
files=(-f lab/compose.yml)
if [ "${1:-}" = model ]; then files+=(-f lab/model.yml); fi
if [ "${1:-}" = nicknames ]; then export FLEET_LAB_NICKNAMES=1; fi
dc() { docker --context "$context" compose -p "$project" "${files[@]}" "$@"; }
run_checks() { dc exec -T probe node --input-type=module - "$1" < lab/check.mjs; }
browser() {
  dc exec -T probe sh -s "$1" < lab/browser.sh
  dc cp "probe:/opt/lab/$1.png" "output/playwright/$project-$1.png"
}
cleanup() {
  result=$?
  if [ "$result" -ne 0 ]; then dc logs --tail 8 || true; fi
  dc down --volumes --timeout 15
  exit "$result"
}
echo "Disposable project $project"
mkdir -p output/playwright
dc config --quiet
dc build atlas probe
trap cleanup EXIT
if [ "${1:-}" = model ]; then
  dc build cpu
  dc up --no-build -d --wait --wait-timeout 120 probe cedar cedar-web cpu
  run_checks model
  exit 0
fi
dc up --no-build -d --wait --wait-timeout 120
for host in atlas boreal cedar; do
  dc exec -T "$host" sh -ec '
    test "$(id -u)" = 1000
    test "$HOSTEXEC_MODE" = disabled
    test ! -e /var/run/docker.sock
    grep -Eq "^CapEff:[[:space:]]+0+$" /proc/self/status
    grep -Eq "^NoNewPrivs:[[:space:]]+1$" /proc/self/status
  '
done
if [ "${1:-}" = nicknames ]; then
  nicknames() { dc exec -T probe node /opt/lab/nicknames.mjs "$1"; }
  run_checks nicknames
  nicknames write
  dc stop atlas-web cedar-web atlas cedar
  dc up --no-build --force-recreate --no-deps -d --wait boreal boreal-web
  nicknames persisted
  dc up --no-build -d --wait atlas atlas-web
  nicknames clear
  dc stop atlas-web atlas
  dc up --no-build --force-recreate --no-deps -d --wait boreal boreal-web
  nicknames cleared
  dc up --no-build -d --wait atlas atlas-web cedar cedar-web
  nicknames reconnected
  echo "PASS $project"
  exit 0
fi
if [ "${1:-}" = browser ]; then
  run_checks browser
  browser online
  exit 0
fi
if [ "${1:-}" = identity ]; then
  run_checks identity
  dc up --no-build --force-recreate --no-deps -d --wait atlas atlas-web
  run_checks identity-offline
  run_checks identity-add
  run_checks identity-recover
  echo "PASS $project"
  exit 0
fi
if [ "${1:-}" != relay ]; then
  run_checks check
  browser online
  run_checks prepare
  dc stop boreal-web boreal
  dc up --no-build --force-recreate --no-deps -d --wait atlas atlas-web
  run_checks offline
  browser offline
  dc up --no-build -d --wait boreal boreal-web
  run_checks recover
fi
run_checks relay-prepare
# Modify only this throwaway project's isolated PI WEB settings.
for host in atlas boreal; do
  dc exec -T probe node -e 'process.stdout.write(JSON.stringify(require("/tmp/relay-lab.json")))' |
  dc exec -T "$host" node -e '
    const fs=require("node:fs"), host=require("node:os").hostname();
    const {published,via}=JSON.parse(fs.readFileSync(0,"utf8"));
    const path="/data/config/pi-web/config.json", config=JSON.parse(fs.readFileSync(path,"utf8"));
    if(config.installationName!==host || !["atlas","boreal"].includes(host)) throw Error("Unexpected test host");
    const settings=config.plugins["fleet-node"].settings;
    if(host==="atlas") settings.forwardOrigins=[published.origin];
    else settings.syncOrigins={[via]:[published.origin]};
    fs.writeFileSync(path,JSON.stringify(config));
  '
done
dc up --no-build -d --force-recreate --wait atlas atlas-web boreal boreal-web
run_checks relay
echo "PASS $project"
