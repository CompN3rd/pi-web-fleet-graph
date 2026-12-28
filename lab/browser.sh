#!/bin/sh
# Runs inside the isolated probe; no host ports or browser profile.
set -eu
cd /opt/lab
pw() { node_modules/.bin/playwright-cli "$@"; }
node -e 'const p=require("fs"),dir="/opt/browsers/"; p.writeFileSync("cli.json",JSON.stringify({browser:{browserName:"chromium",launchOptions:{headless:true,chromiumSandbox:false,executablePath:dir+p.readdirSync(dir).find(x=>x.startsWith("chromium_headless_shell"))+"/chrome-headless-shell-linux64/chrome-headless-shell"}}}))'
pw open --config=cli.json http://atlas:8504/ >/dev/null
trap 'pw close >/dev/null' EXIT
snapshot() {
  pw snapshot >/dev/null
  file=$(ls -t .playwright-cli/page* | head -1)
}
ref() {
  grep -F "$1" "$file" | grep -oE 'ref=e[0-9]+' | head -1 | cut -d= -f2
}
wait_for() {
  for n in 1 2 3 4 5 6 7 8 9 10; do
    sleep 1
    snapshot
    grep -Fq "$1" "$file" && return 0
  done
  tail -45 "$file"
  exit 1
}
wait_for 'button "Fleet Graph"'
pw click "$(ref 'button "Fleet Graph"')" >/dev/null
if [ "$1" = offline ]; then
  wait_for 'boreal, offline'
  grep -Fq '3 machines ·' "$file"
  test "$(grep -c 'button "boreal,' "$file")" -eq 1
else
  wait_for '3 machines · 2 providers'
  for edge in 'atlas → boreal' 'boreal → atlas' 'atlas → cedar' 'cedar → boreal'; do grep -Fq "$edge" "$file"; done
  grep -Fq 'lab · shared' "$file"
  grep -Fq 'lab · other' "$file"
  pw click "$(ref 'button "boreal, online')" >/dev/null
  wait_for 'button "Copy UUID"'
  grep -Fq 'Direct · writes via PI WEB' "$file"
  grep -F 'button "boreal, online' "$file" | grep -Fq '[pressed]'
  pw click "$(ref 'button "Refresh"')" >/dev/null
  # The previous graph and selection remain visible during and after a failed refresh.
  wait_for 'button "Refresh"'
  if grep -Fq 'refresh the fleet' "$file"; then tail -45 "$file"; exit 1; fi
  grep -Fq '3 machines · 2 providers' "$file"
  grep -Fq 'button "Close details"' "$file"
  grep -F 'button "boreal, online' "$file" | grep -Fq '[pressed]'
fi
pw run-code 'async page => {
  await page.locator("pi-fleet-graph").screenshot({path:"panel.png"});
}' >/dev/null
test -s panel.png
mv panel.png "$1.png"
if [ "$1" = online ]; then
  pw click "$(ref 'button "Copy UUID"')" >/dev/null
  snapshot
  grep -Eq 'button "(Copied|Selected · copy manually)"' "$file"
  pw click "$(ref 'button "Close details"')" >/dev/null
  snapshot
  if grep -Fq 'button "Close details"' "$file"; then exit 1; fi
fi
echo "PASS Chromium graph $1"
