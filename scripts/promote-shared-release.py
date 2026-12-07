#!/usr/bin/env python3
"""Select and verify the exact artifacts from a trusted successful main run."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import tarfile
import urllib.error
import urllib.parse
import urllib.request
import zipfile

API = 'https://api.github.com'
REPOSITORY = 'ameshalexk/yt-streamer-webapp'
WORKFLOW_PATH = '.github/workflows/shared-release.yml'


class PromotionError(RuntimeError):
    pass


def validate_run(run, repository, workflow_id, revision):
    if not isinstance(run, dict) or not isinstance(repository, dict):
        raise PromotionError('Workflow run metadata is malformed')
    if not isinstance(run.get('id'), int) or not isinstance(run.get('run_attempt'), int) or run['run_attempt'] < 1:
        raise PromotionError('Workflow run ID or attempt is invalid')
    run_repository = run.get('repository')
    head_repository = run.get('head_repository')
    if not isinstance(run_repository, dict) or not isinstance(head_repository, dict):
        raise PromotionError('Workflow run repository metadata is malformed')
    if run_repository.get('full_name') != REPOSITORY:
        raise PromotionError('Run is not from the canonical repository')
    if run_repository.get('id') != repository.get('id'):
        raise PromotionError('Run repository ID does not match the canonical repository')
    if head_repository.get('full_name') != REPOSITORY or head_repository.get('id') != repository.get('id'):
        raise PromotionError('Run head repository is not canonical')
    if run.get('workflow_id') != workflow_id or run.get('path') != WORKFLOW_PATH:
        raise PromotionError('Run does not belong to the canonical shared release workflow')
    if run.get('event') != 'push' or run.get('head_branch') != 'main':
        raise PromotionError('Only a push run on main can be promoted')
    if run.get('head_sha') != revision:
        raise PromotionError('Successful push run does not match the requested revision')
    if run.get('status') != 'completed' or run.get('conclusion') != 'success':
        raise PromotionError('Canonical push run has not completed successfully')


def select_artifact(artifacts, run_id, attempt, revision, repository_id):
    if not isinstance(artifacts, list):
        raise PromotionError('Workflow artifact list is malformed')
    if not isinstance(attempt, int) or attempt < 1:
        raise PromotionError('Workflow run attempt is invalid')
    pattern = re.compile(rf'^shared-release-{re.escape(revision)}-([1-9][0-9]*)$')
    by_attempt = {}
    for item in artifacts:
        if not isinstance(item, dict) or not isinstance(item.get('name'), str):
            continue
        match = pattern.fullmatch(item['name'])
        if not match:
            continue
        artifact_attempt = int(match.group(1))
        if artifact_attempt > attempt:
            raise PromotionError('Bundle artifact attempt exceeds the verified workflow run attempt')
        if artifact_attempt in by_attempt:
            raise PromotionError('Expected at most one bundle artifact per run attempt')
        by_attempt[artifact_attempt] = item
    if not by_attempt:
        raise PromotionError('Expected exactly one bundle artifact for this run attempt')
    artifact = by_attempt[max(by_attempt)]
    workflow_run = artifact.get('workflow_run')
    if not isinstance(workflow_run, dict):
        raise PromotionError('Bundle artifact workflow association is missing')
    expected_association = {
        'id': run_id,
        'repository_id': repository_id,
        'head_repository_id': repository_id,
        'head_branch': 'main',
        'head_sha': revision,
    }
    if any(workflow_run.get(key) != value for key, value in expected_association.items()):
        raise PromotionError('Bundle artifact is not attached to the verified canonical main run')
    if artifact.get('expired') is not False:
        raise PromotionError('Bundle artifact has expired')
    if not isinstance(artifact.get('id'), int) or artifact['id'] < 1:
        raise PromotionError('Bundle artifact has an invalid ID')
    if not isinstance(artifact.get('digest'), str) or not re.fullmatch(r'sha256:[0-9a-f]{64}', artifact['digest']):
        raise PromotionError('Bundle artifact has no valid SHA-256 digest')
    return artifact


def verify_bundle_zip(payload, revision, output, artifact_digest):
    if not isinstance(artifact_digest, str) or not re.fullmatch(r'sha256:[0-9a-f]{64}', artifact_digest):
        raise PromotionError('GitHub artifact has no valid SHA-256 digest')
    if hashlib.sha256(payload).hexdigest() != artifact_digest.removeprefix('sha256:'):
        raise PromotionError('GitHub artifact archive digest does not match')
    expected_files = {
        f'yt-streamer-mac-{revision}.tar.gz',
        f'yt-streamer-ha-{revision}.tar.gz',
        'manifest.json',
        'SHA256SUMS',
    }
    try:
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            members = archive.infolist()
            names = [item.filename for item in members]
            if len(names) != len(set(names)) or set(names) != expected_files:
                raise PromotionError('Bundle artifact contains missing, duplicate, or unexpected files')
            if any(item.is_dir() or (item.external_attr >> 16) & 0o170000 not in (0, 0o100000) for item in members):
                raise PromotionError('Bundle artifact contains a non-regular file')
            files = {name: archive.read(name) for name in names}
    except (zipfile.BadZipFile, KeyError) as error:
        raise PromotionError('Bundle artifact is not a valid ZIP') from error

    try:
        manifest = json.loads(files['manifest.json'])
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise PromotionError('Bundle manifest is invalid JSON') from error
    if not isinstance(manifest, dict) or manifest.get('schemaVersion') != 1 or manifest.get('revision') != revision:
        raise PromotionError('Bundle manifest does not identify the requested revision')
    expected_assets = {
        f'yt-streamer-mac-{revision}.tar.gz',
        f'yt-streamer-ha-{revision}.tar.gz',
    }
    assets = manifest.get('assets')
    if (set(manifest) != {'schemaVersion', 'revision', 'assets'}
            or not isinstance(assets, list) or len(assets) != 2
            or any(not isinstance(asset, dict) for asset in assets)
            or {asset.get('file') for asset in assets} != expected_assets):
        raise PromotionError('Bundle manifest has an unexpected asset list')
    sums = {}
    try:
        checksum_lines = files['SHA256SUMS'].decode('ascii').splitlines()
    except UnicodeDecodeError as error:
        raise PromotionError('SHA256SUMS is not ASCII text') from error
    for line in checksum_lines:
        match = re.fullmatch(r'([0-9a-f]{64})  ([^/]+)', line)
        if not match or match.group(2) in sums:
            raise PromotionError('SHA256SUMS is malformed or contains duplicate names')
        sums[match.group(2)] = match.group(1)
    if set(sums) != expected_assets:
        raise PromotionError('SHA256SUMS does not cover exactly both bundles')
    for asset in assets:
        if set(asset) != {'file', 'sha256'} or not isinstance(asset.get('sha256'), str):
            raise PromotionError('Bundle manifest asset metadata is malformed')
        name = asset['file']
        digest = hashlib.sha256(files[name]).hexdigest()
        if asset.get('sha256') != digest or sums.get(name) != digest:
            raise PromotionError(f'Bundle checksum mismatch for {name}')
        _verify_tarball(files[name], name, revision)

    output.mkdir(parents=True, exist_ok=True)
    for name in expected_files:
        (output / name).write_bytes(files[name])


def _verify_tarball(payload, filename, revision):
    folder = 'webapp' if filename.startswith('yt-streamer-mac-') else 'ha-addon'
    try:
        with tarfile.open(fileobj=io.BytesIO(payload), mode='r:gz') as bundle:
            members = bundle.getmembers()
            if (len({member.name for member in members}) != len(members)
                    or any(not Path(member.name).parts or member.name.startswith('/')
                           or '..' in Path(member.name).parts or Path(member.name).parts[0] != folder
                           or not (member.isdir() or member.isfile()) for member in members)):
                raise PromotionError('Bundle contains an unsafe path')
            metadata = json.load(bundle.extractfile(f'{folder}/release.json'))
            if metadata != {'schemaVersion': 1, 'revision': revision}:
                raise PromotionError(f'{folder} release metadata does not match the requested revision')
            if folder == 'ha-addon':
                config = bundle.extractfile('ha-addon/config.yaml').read().decode()
                dockerfile = bundle.extractfile('ha-addon/Dockerfile').read().decode()
                build = bundle.extractfile('ha-addon/build.yaml').read().decode()
                version_lines = re.findall(r'(?m)^version: "([^"]+)"$', config)
                if version_lines != [f'2.1.0-pipeline-{revision[:12]}']:
                    raise PromotionError('HA add-on version does not match the bundle revision')
                docker_pins = re.findall(r'(?m)^ARG APP_REF=([0-9a-f]{40})$', dockerfile)
                build_pins = re.findall(r'(?m)^\s+APP_REF: "([0-9a-f]{40})"$', build)
                if docker_pins != [revision] or build_pins != [revision]:
                    raise PromotionError('HA source pins do not match the bundle revision')
    except (tarfile.TarError, KeyError, AttributeError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise PromotionError(f'Invalid {folder} release bundle') from error


def github_get(path, token):
    request = urllib.request.Request(API + path)
    request.add_header('Accept', 'application/vnd.github+json')
    request.add_header('X-GitHub-Api-Version', '2022-11-28')
    request.add_unredirected_header('Authorization', f'Bearer {token}')
    opener = urllib.request.build_opener(HttpsRedirectHandler())
    try:
        with opener.open(request, timeout=30) as response:
            if urllib.parse.urlsplit(response.geturl()).scheme != 'https':
                raise PromotionError('GitHub API redirect did not use HTTPS')
            return response.read()
    except (urllib.error.URLError, TimeoutError) as error:
        raise PromotionError('GitHub API request failed') from error


class HttpsRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        if urllib.parse.urlsplit(new_url).scheme != 'https':
            raise PromotionError('Refusing non-HTTPS GitHub API redirect')
        return super().redirect_request(request, response, code, message, headers, new_url)


def get_json(path, token):
    try:
        return json.loads(github_get(path, token))
    except json.JSONDecodeError as error:
        raise PromotionError('GitHub API returned invalid JSON') from error


def list_response(data, key):
    if not isinstance(data, dict):
        raise PromotionError('GitHub API list response is malformed')
    values = data.get(key)
    total = data.get('total_count')
    if not isinstance(values, list) or not isinstance(total, int) or total != len(values):
        raise PromotionError(f'GitHub API {key} response is incomplete or malformed')
    return values


def promote(revision, output, token):
    if not re.fullmatch(r'[0-9a-f]{40}', revision):
        raise PromotionError('Revision must be a full lowercase commit SHA')
    repository = get_json(f'/repos/{REPOSITORY}', token)
    if (not isinstance(repository, dict) or repository.get('full_name') != REPOSITORY
            or not isinstance(repository.get('id'), int) or repository['id'] < 1):
        raise PromotionError('Canonical repository metadata is invalid')
    workflow = get_json(f'/repos/{REPOSITORY}/actions/workflows/shared-release.yml', token)
    if (not isinstance(workflow, dict) or workflow.get('path') != WORKFLOW_PATH
            or not isinstance(workflow.get('id'), int) or workflow['id'] < 1):
        raise PromotionError('Canonical workflow path does not match')
    main = get_json(f'/repos/{REPOSITORY}/branches/main', token)
    if main.get('commit', {}).get('sha') != revision:
        raise PromotionError('Requested revision is no longer the current main head')
    runs_response = get_json(
        f'/repos/{REPOSITORY}/actions/workflows/{workflow["id"]}/runs?event=push&branch=main&head_sha={revision}&per_page=100',
        token,
    )
    runs = list_response(runs_response, 'workflow_runs')
    eligible = []
    for run in runs:
        try:
            validate_run(run, repository, workflow['id'], revision)
        except PromotionError:
            continue
        job_response = get_json(
            f'/repos/{REPOSITORY}/actions/runs/{run["id"]}/attempts/{run["run_attempt"]}/jobs?per_page=100', token
        )
        jobs = list_response(job_response, 'jobs')
        if any(
            isinstance(job, dict)
            and job.get('name') == 'Both platforms passed'
            and job.get('run_id') == run['id']
            and job.get('head_sha') == revision
            and job.get('status') == 'completed'
            and job.get('conclusion') == 'success'
            for job in jobs
        ):
            eligible.append(run)
    if not eligible:
        raise PromotionError('No successful canonical push run with the Both platforms passed gate exists for current main')
    run = max(eligible, key=lambda candidate: (candidate['run_attempt'], candidate['id']))
    artifact_response = get_json(f'/repos/{REPOSITORY}/actions/runs/{run["id"]}/artifacts?per_page=100', token)
    artifacts = list_response(artifact_response, 'artifacts')
    artifact = select_artifact(artifacts, run['id'], run['run_attempt'], revision, repository['id'])
    zip_data = github_get(f'/repos/{REPOSITORY}/actions/artifacts/{artifact["id"]}/zip', token)
    verify_bundle_zip(zip_data, revision, output, artifact.get('digest'))
    return run


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--revision', required=True)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    token = os.environ.get('GH_TOKEN')
    if not token:
        parser.error('GH_TOKEN is required')
    run = promote(args.revision, args.output, token)
    print(f'Verified shared release from run {run["id"]} attempt {run["run_attempt"]} for {args.revision}')


if __name__ == '__main__':
    try:
        main()
    except PromotionError as error:
        raise SystemExit(str(error))
