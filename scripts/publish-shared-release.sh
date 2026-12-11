#!/usr/bin/env bash
set -euo pipefail

repo=ameshalexk/yt-streamer-webapp
revision=${GITHUB_SHA:-}
if [[ ${GITHUB_EVENT_NAME:-} != workflow_dispatch || ${GITHUB_REF:-} != refs/heads/main ||
      ${GITHUB_REPOSITORY:-} != "$repo" || ! $revision =~ ^[0-9a-f]{40}$ ]]; then
  echo 'Publication requires a manual dispatch on canonical main.' >&2
  exit 1
fi

cd "${1:?Expected the verified artifact directory}"
metadata_sha=$(shasum -a 256 manifest.json SHA256SUMS | shasum -a 256)
if [[ ${metadata_sha%% *} != "${VERIFIED_METADATA_SHA:?Missing verified metadata digest}" ]]; then
  echo 'Bundle metadata changed after verification.' >&2
  exit 1
fi
shasum -a 256 --check --strict SHA256SUMS

main=$(gh api "repos/$repo/git/ref/heads/main" --jq '.object.sha')
if [[ $main != "$revision" ]]; then
  echo 'Main advanced during verification. Dispatch again for the current main commit.' >&2
  exit 1
fi

tag="shared-$revision"
# GitHub rejects duplicate ref creation atomically. An existing tag always stops
# publication, even when it points at this exact revision.
gh api --method POST "repos/$repo/git/refs" -f ref="refs/tags/$tag" -f sha="$revision" >/dev/null
gh release create "$tag" "yt-streamer-mac-$revision.tar.gz" "yt-streamer-ha-$revision.tar.gz" \
  manifest.json SHA256SUMS --repo "$repo" --verify-tag --title "YT Streamer $revision" \
  --notes "Mac and HA artifacts built from the same commit. Required macOS Apple Silicon regression and artifact checks passed. Deployment is a separate operation."
