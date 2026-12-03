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
metadata_sha=$(sha256sum manifest.json SHA256SUMS | sha256sum)
if [[ ${metadata_sha%% *} != "${VERIFIED_METADATA_SHA:?Missing verified metadata digest}" ]]; then
  echo 'Bundle metadata changed after verification.' >&2
  exit 1
fi
sha256sum --check --strict SHA256SUMS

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
  --notes "Mac and HA artifacts built from the same commit. macOS/Linux regression tests and native amd64/aarch64 container checks passed. Deployment is a separate operation."
