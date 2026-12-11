#!/usr/bin/env bash
set -euo pipefail

cache=$1
destination=$2
version=153.0.8010.12
expected=930e2a2c15addbaca1fe9b07bfa520667bced556d7988707186819cb4279ef3b
archive="$cache/chrome-$version-mac-arm64.zip"
test "$(uname -s)" = Darwin
test "$(uname -m)" = arm64
mkdir -p "$cache" "$destination"

check_archive() {
  printf '%s  %s\n' "$expected" "$1" | shasum -a 256 --check --strict >&2
}
if [[ ! -f "$archive" ]] || ! check_archive "$archive"; then
  temporary=$(mktemp "$destination/download.XXXXXX")
  curl --fail --silent --show-error --location --retry 2 --max-time 75 \
    --proto '=https' --proto-redir '=https' \
    "https://storage.googleapis.com/chrome-for-testing-public/$version/mac-arm64/chrome-mac-arm64.zip" \
    --output "$temporary"
  check_archive "$temporary"
  mv "$temporary" "$archive"
fi
ditto -x -k "$archive" "$destination"
chrome="$destination/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
test -x "$chrome"
[[ $("$chrome" --version) == "Google Chrome for Testing $version"* ]]
printf '%s\n' "$chrome"
