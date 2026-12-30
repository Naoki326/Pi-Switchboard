#!/usr/bin/env bash
# Run from Git Bash or directly in WSL Ubuntu 26.04 (amd64).
set -euo pipefail
if [[ $OSTYPE == msys ]]; then
  export MSYS2_ARG_CONV_EXCL='*'
  exec wsl.exe -d Ubuntu --cd / --exec /bin/bash -s < "$0"
fi

if [[ $OSTYPE != linux* || $(uname -m) != x86_64 ]]; then
  echo '当前浏览器包仅适用于 Linux x64。' >&2
  exit 1
fi
runtime=/var/lib/pi-switchboard/runtime
stage=$(mktemp -d "$runtime/.browser.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cd "$stage"
mkdir browser
fetch() {
  curl -qfsSL "$1" -o "$2"
  echo "$3  $2" | sha256sum -c -
}

# Chrome for Testing: match playwright-core's chromium-headless-shell.
version=161.0.8219.4
fetch "https://storage.googleapis.com/chrome-for-testing-public/$version/linux64/chrome-headless-shell-linux64.zip" chrome.zip \
  5a72bbd73f9031eaca95a604d8e0c2a88286bf35109f2036928ca28c0152a430
python3 -B -m zipfile -e chrome.zip browser
chmod +x browser/chrome-headless-shell-linux64/chrome-headless-shell

# Missing libraries and CJK font only. Extract without running package scripts.
deb() {
  fetch "https://archive.ubuntu.com/ubuntu/pool/$1" "${1##*/}" "$2"
  dpkg-deb -x "${1##*/}" browser
}
deb main/n/nspr/libnspr4_4.38.2-1ubuntu1_amd64.deb 2f28284b35765aaccad1785ab017425e1ca378c395256331f9c662d04335d43f
deb main/n/nss/libnss3_3.120-1ubuntu2_amd64.deb 2d6d4480a86b0fbc9d36a61c50d5480b2f8c931845bc5392c5374f7a2108e22b
deb main/a/alsa-lib/libasound2t64_1.2.15.3-1ubuntu1_amd64.deb bf19fe95f14e25c770fcdbe5e70e7d44bb4a9b1bedf58f239e86d4c677b7d10a
deb universe/f/fonts-wqy-zenhei/fonts-wqy-zenhei_0.9.45-8build1_all.deb 7b44a781b0560a49d5bcfe2e5cf9a6f90e4863a8ad12794113e962bab38f030b

# No /etc in the workspace. Keep font caches inside its private tmpfs.
cat > browser/fonts.conf <<'XML'
<fontconfig>
  <dir>/usr/share/fonts</dir>
  <dir>/runtime/browser/usr/share/fonts</dir>
  <cachedir>/tmp/fontconfig</cachedir>
</fontconfig>
XML
cat > browser/chrome <<'SH'
#!/bin/sh
export FONTCONFIG_FILE=/runtime/browser/fonts.conf
export LD_LIBRARY_PATH=/runtime/browser/usr/lib/x86_64-linux-gnu
exec /runtime/browser/chrome-headless-shell-linux64/chrome-headless-shell "$@"
SH
chmod +x browser/chrome
mkdir -p "$runtime/browser"
mv -T --exchange browser "$runtime/browser"
