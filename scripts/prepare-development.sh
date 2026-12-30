#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export MSYS2_ARG_CONV_EXCL='*'
linux() { wsl.exe -d Ubuntu --exec "$@"; }
root=/var/lib/pi-switchboard
runtime=$root/runtime
linux /usr/bin/bwrap --version
linux /usr/bin/mkdir -p "$runtime/npm" "$root/deps"
package() {
  local name=$1 hash=$2 dest=$3 file
  mkdir -p .scratch
  file=$(mktemp .scratch/runtime-XXXXXX)
  curl -fsSL "https://registry.npmjs.org/${name%-[0-9]*}/-/$name.tgz" -o "$file"
  test "$(openssl dgst -sha512 -binary "$file" | openssl base64 -A)" = "$hash"
  linux /usr/bin/tar -xzf "$(linux /usr/bin/wslpath -a "$(cygpath -am "$file")")" --strip-components=1 -C "$dest"
  rm "$file"
}
package node-linux-x64-25.9.0 yDyyxPf3cgj6E9KD2bN1McLvXDp03EkSe77z46tHu1nH4vhNIXqLRfswCqJlXfEAGlBFycMBvZzJLleM8FJOag== "$runtime"
package npm-11.12.1 zcoUuF1kezGSAo0CqtvoLXX3mkRqzuqYdL6Y5tdo8g69NVV3CkjQ6ZBhBgB4d7vGkPcV6TcvLi3GRKPDFX+xTA== "$runtime/npm"
linux /usr/bin/ln -sfn ../npm/bin/npm-cli.js "$runtime/bin/npm"
key=$(sha256sum package-lock.json | cut -d' ' -f1)
dir=$root/deps/$key
linux /usr/bin/mkdir -p "$dir"
linux /usr/bin/cp package.json package-lock.json "$dir/"
wsl.exe -d Ubuntu --cd "$dir" --exec /usr/bin/env -i PATH="$runtime/bin:/usr/bin" HOME="$root" "$runtime/bin/node" "$runtime/npm/bin/npm-cli.js" ci --ignore-scripts --no-audit --no-fund
linux "$runtime/bin/node" --version
