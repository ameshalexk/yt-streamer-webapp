#!/usr/bin/env python3
"""Wait until a verified GitHub Actions artifact is readable via the REST API."""
import argparse
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request

API = 'https://api.github.com'
REPO_PATTERN = re.compile(r'^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$')


class ArtifactWaitError(RuntimeError):
    pass


class FatalArtifactError(ArtifactWaitError):
    pass


class HttpsRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        if urllib.parse.urlsplit(new_url).scheme != 'https':
            raise FatalArtifactError('Refusing non-HTTPS GitHub API redirect')
        redirected = super().redirect_request(request, response, code, message, headers, new_url)
        if redirected is not None:
            redirected.headers.pop('Authorization', None)
            redirected.unredirected_hdrs.pop('Authorization', None)
        return redirected


def build_opener():
    return urllib.request.build_opener(HttpsRedirectHandler())


def api_request(path, token, extra_headers=None):
    request = urllib.request.Request(API + path)
    request.add_header('Accept', 'application/vnd.github+json')
    request.add_header('X-GitHub-Api-Version', '2022-11-28')
    request.add_header('User-Agent', 'yt-streamer-artifact-waiter')
    if extra_headers:
        for key, value in extra_headers.items():
            request.add_header(key, value)
    request.add_unredirected_header('Authorization', f'Bearer {token}')
    return request


def find_run_artifact(repository, run_id, artifact_id, token, opener):
    page = 1
    seen = 0
    while True:
        path = f'/repos/{repository}/actions/runs/{run_id}/artifacts?per_page=100&page={page}'
        try:
            with opener.open(api_request(path, token), timeout=15) as response:
                if urllib.parse.urlsplit(response.geturl()).scheme != 'https':
                    raise FatalArtifactError('GitHub API redirect did not use HTTPS')
                payload = json.loads(response.read())
        except urllib.error.HTTPError as error:
            if error.code in (401, 403):
                raise FatalArtifactError(f'GitHub API rejected artifact list request with HTTP {error.code}') from error
            if error.code == 404 or 500 <= error.code < 600:
                return False
            raise FatalArtifactError(f'Unexpected HTTP {error.code} listing workflow artifacts') from error
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError):
            return False

        if not isinstance(payload, dict) or not isinstance(payload.get('artifacts'), list):
            return False
        artifacts = payload['artifacts']
        for item in artifacts:
            if not isinstance(item, dict) or item.get('id') != artifact_id:
                continue
            workflow_run = item.get('workflow_run')
            if not isinstance(workflow_run, dict) or workflow_run.get('id') != run_id:
                raise FatalArtifactError('Artifact does not belong to the verified workflow run')
            if item.get('expired') is not False:
                raise FatalArtifactError('Verified artifact has expired')
            return True

        seen += len(artifacts)
        total = payload.get('total_count')
        if not artifacts or not isinstance(total, int) or seen >= total:
            return False
        page += 1


def probe_artifact_zip(repository, artifact_id, token, opener):
    path = f'/repos/{repository}/actions/artifacts/{artifact_id}/zip'
    request = api_request(path, token, extra_headers={'Range': 'bytes=0-0'})
    try:
        with opener.open(request, timeout=15) as response:
            if urllib.parse.urlsplit(response.geturl()).scheme != 'https':
                raise FatalArtifactError('Artifact download redirect did not use HTTPS')
            if response.status not in (200, 206):
                return False
            return len(response.read(1)) >= 1
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            raise FatalArtifactError(f'GitHub API rejected artifact zip probe with HTTP {error.code}') from error
        if error.code == 404 or 500 <= error.code < 600:
            return False
        raise FatalArtifactError(f'Unexpected HTTP {error.code} probing artifact archive') from error
    except (urllib.error.URLError, TimeoutError):
        return False


def probe_once(repository, run_id, artifact_id, token, opener=None):
    active_opener = opener or build_opener()
    if not find_run_artifact(repository, run_id, artifact_id, token, active_opener):
        return False
    return probe_artifact_zip(repository, artifact_id, token, active_opener)


def wait_for_artifact(
    repository,
    run_id,
    artifact_id,
    token,
    *,
    attempts=15,
    delay_seconds=1.0,
    confirm_delay_seconds=0.5,
    sleep_fn=time.sleep,
    opener=None,
):
    if not isinstance(repository, str) or not REPO_PATTERN.fullmatch(repository):
        raise FatalArtifactError('Repository must be in owner/name format')
    if not isinstance(run_id, int) or run_id < 1:
        raise FatalArtifactError('Workflow run ID must be a positive integer')
    if not isinstance(artifact_id, int) or artifact_id < 1:
        raise FatalArtifactError('Artifact ID must be a positive integer')
    if not isinstance(token, str) or not token:
        raise FatalArtifactError('GH_TOKEN is required')
    if not isinstance(attempts, int) or attempts < 2:
        raise FatalArtifactError('Attempts must be an integer >= 2')

    active_opener = opener or build_opener()
    consecutive_ready = 0
    for index in range(attempts):
        if probe_once(repository, run_id, artifact_id, token, opener=active_opener):
            consecutive_ready += 1
            if consecutive_ready >= 2:
                return
            if index + 1 < attempts and confirm_delay_seconds > 0:
                sleep_fn(confirm_delay_seconds)
            continue
        consecutive_ready = 0
        if index + 1 < attempts and delay_seconds > 0:
            sleep_fn(min(delay_seconds * (1 + index // 3), 4.0))

    raise ArtifactWaitError(
        f'Artifact {artifact_id} for run {run_id} did not become downloadable within {attempts} attempts'
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repository', required=True)
    parser.add_argument('--run-id', required=True, type=int)
    parser.add_argument('--artifact-id', required=True, type=int)
    parser.add_argument('--attempts', default=15, type=int)
    parser.add_argument('--delay-seconds', default=1.0, type=float)
    parser.add_argument('--confirm-delay-seconds', default=0.5, type=float)
    args = parser.parse_args()
    token = os.environ.get('GH_TOKEN', '')
    wait_for_artifact(
        args.repository,
        args.run_id,
        args.artifact_id,
        token,
        attempts=args.attempts,
        delay_seconds=args.delay_seconds,
        confirm_delay_seconds=args.confirm_delay_seconds,
    )
    print(f'Verified Actions API readiness for artifact {args.artifact_id} in run {args.run_id}')


if __name__ == '__main__':
    try:
        main()
    except ArtifactWaitError as error:
        raise SystemExit(str(error))
