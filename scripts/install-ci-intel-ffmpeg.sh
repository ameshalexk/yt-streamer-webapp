#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ ${RUNNER_OS:-} != macOS || ${RUNNER_ARCH:-} != X64 || $(uname -m) != x86_64 ]]; then
  echo "This FFmpeg fallback requires the macOS X64 runner." >&2
  exit 1
fi

# FFmpeg's download page links to Evermeet for static macOS Intel builds:
# https://ffmpeg.org/download.html
# ZIPs verified against Evermeet's detached signatures and the published
# OpenPGP fingerprint 20F6EA3E0CFD6B4C53447A73476C4B611A660874 before pinning.
readonly version=9.1
readonly base=https://evermeet.cx/ffmpeg
stage="$(mktemp -d "${RUNNER_TEMP:?missing RUNNER_TEMP}/ffmpeg-x64.XXXXXX")"
mkdir "$stage/bin"

install_binary() {
  local name="$1" sha256="$2"
  local archive="$stage/$name-$version.zip" binary="$stage/bin/$name"
  curl --proto '=https' --proto-redir '=https' --fail --silent --show-error --location \
    --connect-timeout 20 --max-time 90 --retry 2 --retry-max-time 120 \
    --output "$archive" "$base/$name-$version.zip"
  printf '%s  %s\n' "$sha256" "$archive" | shasum -a 256 -c - >&2
  [[ "$(unzip -Z1 "$archive")" == "$name" ]]
  unzip -p "$archive" "$name" > "$binary"
  /usr/bin/file -b "$binary" | grep -q '^Mach-O 64-bit executable x86_64'
  chmod 700 "$binary"
  "$binary" -version | sed -n '1p' >&2
}

install_binary ffmpeg 9962f7b3c01af9ac89673c91df9ef998343a280ac0857c295e2d2a301820598a
install_binary ffprobe fe81b028c213d6387a5c6b315692b3ceddcd31eb6dae55bbcae257a862573918
printf '%s\n' "$stage/bin"
