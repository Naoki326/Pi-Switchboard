#!/bin/bash
# Run from a trusted project root with the official standalone arm64 Node first on PATH.
set -euo pipefail
umask 077
node_bin=$(node -p 'process.execPath')
[[ $(node -p 'process.platform+"-"+process.arch') == darwin-arm64 ]] || { echo '需要 darwin-arm64 Node.js' >&2; exit 1; }
prefix=${node_bin%/bin/node}
root=$prefix/switchboard-deps
mkdir -p "$root"
stage=$(mktemp -d "$root/.prepare-XXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/home" "$stage/project"
cp package.json package-lock.json "$stage/project/"
key=darwin-arm64-$(/usr/bin/shasum -a 256 "$stage/project/package-lock.json" | cut -d' ' -f1)
if [[ -f $root/$key/node_modules/.package-lock.json ]]; then
  echo "已准备：$root/$key/node_modules"
  exit 0
fi
if [[ -e $root/$key ]]; then echo "缓存不完整：$root/$key" >&2; exit 1; fi
(
  cd "$stage/project"
  env -i HOME="$stage/home" PATH="$prefix/bin:/usr/bin:/bin" npm ci --offline --cache "${npm_config_cache:-$HOME/.npm}" --ignore-scripts --no-audit --no-fund
  test -f node_modules/.package-lock.json || { echo '未生成离线依赖清单' >&2; exit 1; }
  rm package.json package-lock.json
)
mv "$stage/project" "$root/$key"
echo "$root/$key/node_modules"
