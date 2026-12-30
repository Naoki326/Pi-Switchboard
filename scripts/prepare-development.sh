#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export MSYS2_ARG_CONV_EXCL='*'
if [[ $OSTYPE == msys ]]; then
  linux() { wsl.exe -d Ubuntu --exec "$@"; }
  linux_path() { linux /usr/bin/wslpath -a "$(cygpath -am "$1")"; }
  in_dir() { local dir=$1; shift; wsl.exe -d Ubuntu --cd "$dir" --exec "$@"; }
elif [[ $OSTYPE == linux* && $(uname -m) == x86_64 ]]; then
  linux() { "$@"; }
  linux_path() { realpath "$1"; }
  in_dir() { (cd "$1"; shift; "$@"); }
else
  echo '需要 Git Bash + WSL Ubuntu x64，或 Linux x64 环境。' >&2
  exit 1
fi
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
  linux /usr/bin/tar -xzf "$(linux_path "$file")" --strip-components=1 -C "$dest"
  rm "$file"
}
package node-linux-x64-25.9.0 yDyyxPf3cgj6E9KD2bN1McLvXDp03EkSe77z46tHu1nH4vhNIXqLRfswCqJlXfEAGlBFycMBvZzJLleM8FJOag== "$runtime"
package npm-11.12.1 zcoUuF1kezGSAo0CqtvoLXX3mkRqzuqYdL6Y5tdo8g69NVV3CkjQ6ZBhBgB4d7vGkPcV6TcvLi3GRKPDFX+xTA== "$runtime/npm"
linux /usr/bin/ln -sfn ../npm/bin/npm-cli.js "$runtime/bin/npm"
key=$(sha256sum package-lock.json | cut -d' ' -f1)
dir=$root/deps/$key
linux /usr/bin/mkdir -p "$dir"
linux /usr/bin/cp package.json package-lock.json "$dir/"
in_dir "$dir" /usr/bin/env -i PATH="$runtime/bin:/usr/bin" HOME="$root" "$runtime/bin/node" "$runtime/npm/bin/npm-cli.js" ci --ignore-scripts --no-audit --no-fund
linux "$runtime/bin/node" --version
