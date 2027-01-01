#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
R=$PWD/experiments/round2
N=${NODE_HOME:-$HOME/.local/share/pi-switchboard/node-v26.15.1-darwin-arm64}
P=${PSTACK_DIR:-$HOME/.pi/agent/skills/pstack}
B=${SWITCHBOARD_MAC_BROWSERS:-$HOME/.local/share/pi-switchboard/browsers}/chromium_headless_shell-1260/chrome-headless-shell-mac-arm64
C=$PWD/.scratch/r2-bun
test -x "$C/node_modules/@oven/bun-darwin-aarch64/bin/bun" || { echo "先执行 bash experiments/round2/prepare.sh"; exit 2; }
mkdir -p "$PWD/.scratch"
D=$(mktemp -d /private/tmp/sbr2.XXXXXX)
trap '[[ $D == /private/tmp/sbr2.?????? ]] && rm -rf -- "$D"' EXIT
A=$(mktemp -d "$PWD/.scratch/r2-output.XXXXXX")
echo "output $A"
exec > >(tee "$A/run.log") 2>&1
mkdir "$D"/{kit,home}
K=$D/kit
cp -c "$N/bin/node" "$C/node_modules/@oven/bun-darwin-aarch64/bin/bun" "$K/"
cp -cR "$P" "$K/pstack"
cp -cR "$N/switchboard-deps/darwin-arm64-$(shasum -a 256 package-lock.json | cut -d' ' -f1)/node_modules" "$K/"
cp "$R"/*.mjs "$K/"
S=$K/pstack/skills/pstack-poteto-mode/scripts
for f in bun.lock package.json; do cmp "$C/scripts/$f" "$S/$f"; done
test ! -e "$S/node_modules"
cp -cR "$C/scripts/node_modules" "$S/"
( cd "$S"; { /bin/cat package.json; printf '\0'; /bin/cat bun.lock; } | shasum -a 256 | cut -d' ' -f1 >node_modules/.poteto-mode-tools-install-key )
export PATH="$K:/opt/homebrew/bin:/usr/bin:/bin"
node -v; ffmpeg -version | head -1; git rev-parse HEAD
if command -v swift >/dev/null; then
  node -e 'const r=require("child_process").spawnSync("swift",["-e","import FoundationModels; if #available(macOS 26.0, *) { print(SystemLanguageModel.default.availability) }"],{timeout:20000}); console.log("local language model:",r.status===0?r.stdout.toString():"probe unavailable")'
fi
run(){ env -i PATH="$PATH" HOME="$D/home" TMPDIR="$D/home" CHROME="$B/chrome-headless-shell" ROOT="$D" OUT="$A" PI_OFFLINE=1 node -e '
const r=require("node:child_process").spawnSync(process.execPath,[process.argv[1]],
 {timeout:120000,killSignal:"SIGKILL",stdio:"inherit"})
process.exit(r.status??1)' "$R/$1.mjs"; }
run host
run crash
run load
echo '回放结束。Bun 失败项、回环边界和未验证项见报告。'
