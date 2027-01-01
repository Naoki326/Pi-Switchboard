#!/bin/bash
# 仅为第一次准备 Bun 和锁定的运行依赖。运行实验不联网。
set -eu
cd "$(dirname "$0")/../.."
D="$PWD/.scratch/r2-bun"
S=${PSTACK_DIR:-$HOME/.pi/agent/skills/pstack}/skills/pstack-poteto-mode/scripts
mkdir -p "$D"/{home,scripts}
npm install --prefix "$D" --ignore-scripts --no-audit --no-fund --fetch-retries=1 --fetch-timeout=20000 @oven/bun-darwin-aarch64@1.3.5
cp "$S"/{package.json,bun.lock} "$D/scripts/"
cd "$D/scripts"
node -e '
const r=require("node:child_process").spawnSync(process.argv[1]+"/node_modules/@oven/bun-darwin-aarch64/bin/bun",
 ["install","--production","--ignore-scripts","--frozen-lockfile"],
 {timeout:45000,stdio:"inherit",env:{HOME:process.argv[1]+"/home",PATH:"/usr/bin:/bin"}})
process.exit(r.status??1)' "$D"
