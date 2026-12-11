# One source, two deployments

`main` is the shared application source for `stream.ameshalex.com` on the Mac
and `streamha.ameshalex.com` on the HAOS Pi. Hosts retain separate libraries,
accounts and configuration. A code release does not synchronize their data.

## Pipeline

Every pull request and push to main runs **Shared release**:

1. Ubuntu runs the complete Node 22 suite. The macOS 26 Intel core and
   Apple Silicon TeslaMon and media jobs run in parallel. Core runs the full
   Node suite (including the
   real-Chrome viewport capture regression), packaging and platform-sensitive
   browser checks, and compiles the native audio helper. TeslaMon runs same-tab
   and Aura; Media runs buffered MJPEG transport and the
   hardware-dependent H.264 checks. Identical JavaScript parsing and simulated
   iPhone/Access UI checks run once on Ubuntu. Aura browser behavior still runs
   on both platforms; only the Mac lane collects and uploads screenshots.
   The dedicated audiobook browser suite is no longer a required release step.
   To run it manually, use `node scripts/audiobook-sprint1-browser-check.mjs`
   from `webapp`. The full Node suite is unchanged.
   When the Intel runner lacks usable FFmpeg or FFprobe, CI uses the pinned
   FFmpeg.org-linked Evermeet Intel archives and checks both SHA-256 digests.
   This avoids Homebrew source builds without changing media test coverage.
   When updating the pins, verify both detached signatures against the
   supplier's published fingerprint and run the real media fixtures.
2. In parallel with regression, the packager builds both bundles from the run's
   exact commit. It records the revision in the artifact name, manifest,
   bundle filenames and both embedded `release.json` files.
3. Both native amd64 and aarch64 HA runners validate that artifact and build
   and exercise their containers, including source revision, configuration,
   FFmpeg fixture generation and persistent-volume survival.
4. A short parallel job uploads a synthetic publication artifact, downloads it
   by exact ID using the same action as publication, and checks the files and
   bundle checksum directly under `dist/`.
5. **Both platforms passed** requires all regression jobs, the bundle, both
   container jobs and the publication layout check. An unsuccessful lane blocks
   the gate.

Use **Re-run all jobs** whenever `bundles` or `container` needs to be rebuilt so
their attempt-suffixed bundle name stays aligned. If only a non-bundle lane
(`regression` or `publication-layout`) is retried via **Re-run failed jobs** on
the same push run, promotion selects the highest verified bundle attempt (`<=
run_attempt`) attached to that exact run and commit. Evidence artifacts also
include the runner, lane and attempt. The same-tab npm fixture has a 6.5-minute
watchdog and a separate 7-minute Actions step limit.

The PR #183 baseline was 22m12s end-to-end, with 19m49s on macOS and
10m13s on Ubuntu. The four moved suites took about 12 minutes in series.
With balanced Mac lanes and runners available together, budget roughly 11–14
minutes end-to-end. Compare GitHub queue time, wall time and the sum of Mac
runner minutes on the first comparable runs. The two extra Mac jobs each
repeat setup and dependency installation. The dispatch avoids repeating any
regression, packaging or container jobs.

The HA build defaults retain the last reviewed standalone source pin. The
release packager replaces both APP_REF pins and the add-on version in generated
artifacts; it never advances a host behind the user's back.

## Publish a release

From GitHub Actions, run **Shared release** on **main** with **publish** checked,
or use:

```sh
gh workflow run shared-release.yml --repo ameshalexk/yt-streamer-webapp --ref main -f publish=true
```

Wait for **Both platforms passed** on the canonical **push** run for the current
`main` SHA before dispatching. The dispatch has separate concurrency, does not
rerun the suites, and fails if the exact push is pending, failed, or missing its
verified bundle. If main advances, dispatch again for the new head after it
passes. There is no run ID, artifact name or revision input.

A read-only job checks the canonical workflow and run provenance, then verifies
the artifact digest, both bundle checksums, the manifest, embedded revisions and
HA source pins/version. The write job accepts only that job's verified files
and rechecks their digests and the current head before creating
`shared-<full SHA>` and publishing both bundles, `manifest.json` and
`SHA256SUMS`. A tag that already exists blocks publication. If release creation
fails after the tag is created, review the existing tag and release state before
any recovery. CI needs no SSH, HA or OAuth secrets and does not deploy.
GitHub enforces protection against later tag and asset changes when
[release immutability is enabled](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/establish-provenance-and-integrity/prevent-release-changes)
in repository settings.

For local package inspection, run
`python3 scripts/package-release.py --ref HEAD --output /tmp/yt-release`.
Packaging alone does not certify a passing pipeline.

## Coordinated rollout

Download all four assets from the same release and verify SHA256SUMS before
extracting either bundle. Record the manifest SHA in the rollout report.
Check both hosts for active streams, browser sessions and APNE/download jobs;
wait until idle. Back up Mac application code and take an HA backup containing
`local_yt_streamer` before any update. Keep both previous versions available.

Mac: extract `webapp/`, run `npm ci` there, then its
`scripts/deploy-runtime.sh`. This preserves runtime `data` and the signed native
helper identity. Restart only the `com.ytstreamer.webapp` LaunchAgent. The launchd
configuration, OAuth values and public tunnel are not part of a release.

HA: extract `ha-addon/` into a staging folder, copy its files (including
`release.json`) into `/local_apps/yt_streamer`, and run `ha store reload`.
Rebuild/update only `local_yt_streamer` through Supervisor. The generated Dockerfile
fetches the same application SHA as the Mac bundle. Preserve `/data` and all
existing Supervisor options; do not uninstall the app to update it.

Check local `/api/health` on both hosts: `release.revision` must equal the release
manifest SHA, and `release.platform` must be `darwin` / `linux` respectively.
Then check the authenticated public URLs through the owner's Chrome profile and
exercise the affected flows, including video/audio when applicable. Record
**tested**, **installed** and **verified** separately for each host. If either
host fails, halt rollout and restore the previous code/package on the changed
host(s); never claim the pair is synchronized until both revisions agree.

## Rollback and limits

Mac rollback restores the previous application code and dependencies while
preserving runtime data and native helper identity, then restarts its LaunchAgent.
HA rollback reinstalls the prior packaging/source pin and rebuilds the app while
retaining `/data`. If a change migrates stored data, assess backward compatibility
before rollout and restore the pre-upgrade data backup only when required.
Backup restore must be reported as untested until exercised.

CI uses synthetic local media and isolated state. It does not prove third-party
YouTube/APNE availability, physical Tesla playback, Mac privacy permissions,
real microphone/capture behavior, signed-in public playback, or Raspberry Pi
performance. Validate the affected external/platform behavior during rollout.
Browser/iCloud features remain Mac-specific. The pipeline publishes tested
artifacts; live rollout remains a deliberate coordinated operation.
