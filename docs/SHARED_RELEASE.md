# One source, two deployments

`main` is the shared application source for `stream.ameshalex.com` on the Mac
and `streamha.ameshalex.com` on the HAOS Pi. Hosts retain separate libraries,
accounts and configuration. A code release does not synchronize their data.

## Pipeline

Every pull request and push to main runs **Shared release**:

1. Hosted Apple Silicon runners run the app checks. Core covers syntax,
   serial Node tests, the iPhone viewport, sign-in UI, wake/playback and native
   Audio Tap compilation; separate TeslaMon and Media lanes cover the
   responsive/fullscreen UI and real playback fixtures. The dedicated
   audiobook browser suite is optional: run
   `node scripts/audiobook-sprint1-browser-check.mjs` from `webapp`.
   The full 1x/2x viewport test pins a digest-verified ARM Chrome for Testing
   version for reproducible pixel assertions. Other browser checks use the
   runner Chrome; advance the viewport pin only after its full fixture passes.
2. The packager builds both deployment bundles from the exact run commit,
   recording the revision in the artifact, manifest and embedded metadata.
   Home Assistant container runtime checks are not part of the Mac gate;
   the existing HA bundle remains available and is not deployed automatically.
3. The publication-layout job exercises exact artifact-ID download and strict
   checksums on a synthetic fixture. The existing required check named
   **Both platforms passed** gates all Mac regression jobs and artifacts; its
   stable name preserves branch protection and canonical release verification.

Use **Re-run all jobs** if bundles need rebuilding. For a failed regression or
layout job, **Re-run failed jobs** retains promotion's exact-run, exact-commit
bundle selection. The same-tab browser fixture retains its 6.5-minute watchdog
and separate 7-minute step limit. Measure queue and run time on comparable
hosted Mac runs rather than assuming a fixed speedup.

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
