import importlib.util
import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest
import urllib.error
import urllib.request
import zipfile
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('promote_shared_release', ROOT / 'scripts/promote-shared-release.py')
promoter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(promoter)


class PromotionTests(unittest.TestCase):
    def setUp(self):
        self.revision = 'a' * 40
        self.repository = {'id': 42}
        self.workflow_id = 7
        self.run = {
            'id': 100,
            'run_attempt': 2,
            'repository': {'id': 42, 'full_name': promoter.REPOSITORY},
            'head_repository': {'id': 42, 'full_name': promoter.REPOSITORY},
            'workflow_id': 7,
            'path': promoter.WORKFLOW_PATH,
            'event': 'push',
            'head_branch': 'main',
            'head_sha': self.revision,
            'status': 'completed',
            'conclusion': 'success',
        }

    def test_rejects_untrusted_or_incomplete_run(self):
        mutations = [
            {'repository': {'id': 99, 'full_name': 'fork/yt-streamer-webapp'}},
            {'event': 'workflow_dispatch'},
            {'head_branch': 'feature'},
            {'head_sha': 'b' * 40},
            {'status': 'in_progress', 'conclusion': None},
            {'conclusion': 'failure'},
            {'workflow_id': 8},
            {'path': 'other.yml'},
            {'head_repository': {'id': 99, 'full_name': 'fork/yt-streamer-webapp'}},
        ]
        for mutation in mutations:
            with self.subTest(mutation=mutation):
                run = {**self.run, **mutation}
                with self.assertRaises(promoter.PromotionError):
                    promoter.validate_run(run, self.repository, self.workflow_id, self.revision)

    def test_selects_latest_valid_unexpired_artifact_up_to_run_attempt(self):
        attempt_one = {
            'id': 50,
            'name': f'shared-release-{self.revision}-1',
            'workflow_run': {
                'id': 100,
                'repository_id': 42,
                'head_repository_id': 42,
                'head_branch': 'main',
                'head_sha': self.revision,
            },
            'expired': False,
            'digest': 'sha256:' + '0' * 64,
        }
        selected = {
            'id': 51,
            'name': f'shared-release-{self.revision}-2',
            'workflow_run': {
                'id': 100,
                'repository_id': 42,
                'head_repository_id': 42,
                'head_branch': 'main',
                'head_sha': self.revision,
            },
            'expired': False,
            'digest': 'sha256:' + '1' * 64,
        }
        future_attempt = {**selected, 'id': 52, 'name': f'shared-release-{self.revision}-3'}
        self.assertEqual(promoter.select_artifact([selected], 100, 2, self.revision, 42), selected)
        self.assertEqual(promoter.select_artifact([attempt_one], 100, 2, self.revision, 42), attempt_one)
        self.assertEqual(promoter.select_artifact([attempt_one, selected], 100, 2, self.revision, 42), selected)
        bad_association = {**selected, 'workflow_run': {**selected['workflow_run'], 'head_sha': 'b' * 40}}
        for artifacts in (
            [],
            [selected, selected],
            [attempt_one, attempt_one],
            [future_attempt],
            [attempt_one, future_attempt],
            [bad_association],
            [{**selected, 'expired': True}],
            [{**selected, 'digest': None}],
        ):
            with self.subTest(artifacts=artifacts), self.assertRaises(promoter.PromotionError):
                promoter.select_artifact(artifacts, 100, 2, self.revision, 42)

    def test_rejects_wrong_revision_and_unexpected_or_missing_zip_files(self):
        expected = {
            f'yt-streamer-mac-{self.revision}.tar.gz',
            f'yt-streamer-ha-{self.revision}.tar.gz',
            'manifest.json',
            'SHA256SUMS',
        }
        for names in (expected - {'SHA256SUMS'}, expected | {'extra.txt'}):
            buffer = io.BytesIO()
            with zipfile.ZipFile(buffer, 'w') as archive:
                for name in names:
                    archive.writestr(name, b'fixture')
            with self.subTest(names=names), tempfile.TemporaryDirectory() as folder:
                with self.assertRaises(promoter.PromotionError):
                    payload = buffer.getvalue()
                    promoter.verify_bundle_zip(payload, self.revision, Path(folder), 'sha256:' + hashlib.sha256(payload).hexdigest())

        valid_manifest = json.dumps({
            'schemaVersion': 1,
            'revision': self.revision,
            'assets': [
                {'file': f'yt-streamer-mac-{self.revision}.tar.gz', 'sha256': hashlib.sha256(b'fixture').hexdigest()},
                {'file': f'yt-streamer-ha-{self.revision}.tar.gz', 'sha256': hashlib.sha256(b'fixture').hexdigest()},
            ],
        }).encode()
        for manifest_content, checksum_content in ((b'{', b''), (b'[]', b''), (valid_manifest, b'\xff')):
            buffer = io.BytesIO()
            with zipfile.ZipFile(buffer, 'w') as archive:
                for name in expected:
                    value = manifest_content if name == 'manifest.json' else checksum_content if name == 'SHA256SUMS' else b'fixture'
                    archive.writestr(name, value)
            with tempfile.TemporaryDirectory() as folder:
                with self.assertRaises(promoter.PromotionError):
                    promoter.verify_bundle_zip(buffer.getvalue(), self.revision, Path(folder), 'sha256:' + hashlib.sha256(buffer.getvalue()).hexdigest())

    def test_artifact_digest_is_checked_before_unpacking(self):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, 'w'):
            pass
        with tempfile.TemporaryDirectory() as folder, self.assertRaisesRegex(promoter.PromotionError, 'digest'):
            promoter.verify_bundle_zip(buffer.getvalue(), self.revision, Path(folder), 'sha256:' + '0' * 64)

    def test_accepts_and_extracts_verified_packager_output(self):
        package_spec = importlib.util.spec_from_file_location('package_release', ROOT / 'scripts/package-release.py')
        packager = importlib.util.module_from_spec(package_spec)
        package_spec.loader.exec_module(packager)
        with tempfile.TemporaryDirectory() as scratch:
            scratch_path = Path(scratch)
            built = scratch_path / 'built'
            manifest = packager.package('HEAD', built)
            revision = manifest['revision']
            archive_path = scratch_path / 'artifact.zip'
            with zipfile.ZipFile(archive_path, 'w') as archive:
                for item in built.iterdir():
                    archive.write(item, item.name)
            payload = archive_path.read_bytes()
            extracted = scratch_path / 'verified'
            promoter.verify_bundle_zip(payload, revision, extracted, 'sha256:' + hashlib.sha256(payload).hexdigest())
            self.assertEqual(set(path.name for path in extracted.iterdir()), set(path.name for path in built.iterdir()))
            self.assertEqual((extracted / 'manifest.json').read_bytes(), (built / 'manifest.json').read_bytes())

    def test_promote_requires_successful_current_attempt_gate_and_exact_artifact(self):
        artifact_zip = b'zip bytes'
        artifact = {
            'id': 51,
            'name': f'shared-release-{self.revision}-2',
            'workflow_run': {
                'id': 100,
                'repository_id': 42,
                'head_repository_id': 42,
                'head_branch': 'main',
                'head_sha': self.revision,
            },
            'expired': False,
            'digest': 'sha256:' + hashlib.sha256(artifact_zip).hexdigest(),
        }
        gate = {
            'name': 'Both platforms passed',
            'run_id': 100,
            'head_sha': self.revision,
            'status': 'completed',
            'conclusion': 'success',
        }

        def api_for(run=None, jobs=None, artifacts=None, total_override=None):
            def get_json(path, token):
                if path == f'/repos/{promoter.REPOSITORY}':
                    return {'id': 42, 'full_name': promoter.REPOSITORY}
                if path.endswith('/actions/workflows/shared-release.yml'):
                    return {'id': 7, 'path': promoter.WORKFLOW_PATH}
                if path.endswith('/branches/main'):
                    return {'commit': {'sha': self.revision}}
                if '/actions/workflows/7/runs?' in path:
                    runs = [] if run is None else [run]
                    return {'total_count': len(runs), 'workflow_runs': runs}
                if '/attempts/2/jobs?' in path:
                    rows = jobs or []
                    return {'total_count': len(rows), 'jobs': rows}
                if '/actions/runs/100/artifacts?' in path:
                    rows = artifacts or []
                    return {'total_count': len(rows) if total_override is None else total_override, 'artifacts': rows}
                raise AssertionError(f'Unexpected GitHub API route {path}')
            return get_json

        cases = [
            ('missing gate', self.run, [], [artifact]),
            ('no artifact', self.run, [gate], []),
            ('failed run', {**self.run, 'conclusion': 'failure'}, [gate], [artifact]),
            ('in progress run', {**self.run, 'status': 'in_progress'}, [gate], [artifact]),
            ('gate belongs to another run', self.run, [{**gate, 'run_id': 101}], [artifact]),
            ('gate is for another head', self.run, [{**gate, 'head_sha': 'b' * 40}], [artifact]),
            ('gate is incomplete', self.run, [{**gate, 'status': 'in_progress', 'conclusion': None}], [artifact]),
            ('gate failed', self.run, [{**gate, 'conclusion': 'failure'}], [artifact]),
        ]
        for label, run, jobs, artifacts in cases:
            with self.subTest(label=label), patch.object(promoter, 'get_json', side_effect=api_for(run, jobs, artifacts)), patch.object(
                promoter, 'github_get', return_value=artifact_zip
            ) as download:
                with self.assertRaises(promoter.PromotionError):
                    promoter.promote(self.revision, Path('/tmp/unused-release-test'), 'test-token')
                download.assert_not_called()

        with tempfile.TemporaryDirectory() as folder, patch.object(
            promoter, 'get_json', side_effect=api_for(self.run, [gate], [artifact])
        ) as api, patch.object(promoter, 'github_get', return_value=artifact_zip), patch.object(
            promoter, 'verify_bundle_zip'
        ) as verify:
            result = promoter.promote(self.revision, Path(folder), 'test-token')
            self.assertEqual(result, self.run)
            self.assertTrue(any('/attempts/2/jobs?' in call.args[0] for call in api.call_args_list))
            verify.assert_called_once_with(artifact_zip, self.revision, Path(folder), artifact['digest'])

    def test_promote_fails_closed_on_truncated_api_lists_and_stale_main(self):
        valid_run = self.run
        for case in ('truncated runs', 'stale main'):
            with self.subTest(case=case):
                def get_json(path, token):
                    if path == f'/repos/{promoter.REPOSITORY}':
                        return {'id': 42, 'full_name': promoter.REPOSITORY}
                    if path.endswith('/actions/workflows/shared-release.yml'):
                        return {'id': 7, 'path': promoter.WORKFLOW_PATH}
                    if path.endswith('/branches/main'):
                        sha = 'b' * 40 if case == 'stale main' else self.revision
                        return {'commit': {'sha': sha}}
                    if '/actions/workflows/7/runs?' in path:
                        return {'total_count': 101, 'workflow_runs': [valid_run]}
                    raise AssertionError(f'Unexpected GitHub API route {path}')

                with patch.object(promoter, 'get_json', side_effect=get_json):
                    with self.assertRaises(promoter.PromotionError):
                        promoter.promote(self.revision, Path('/tmp/unused-release-test'), 'test-token')

    def test_authorization_is_unredirected_and_http_redirects_are_rejected(self):
        request = urllib.request.Request(promoter.API + '/fixture')
        request.add_unredirected_header('Authorization', 'Bearer opaque-token')
        self.assertIn('Authorization', request.unredirected_hdrs)
        self.assertNotIn('Authorization', request.headers)
        handler = promoter.HttpsRedirectHandler()
        with self.assertRaises(promoter.PromotionError):
            handler.redirect_request(request, None, 302, 'Found', {}, 'http://example.invalid/archive')
        redirected = handler.redirect_request(request, None, 302, 'Found', {}, 'https://objects.example.invalid/archive')
        self.assertNotIn('Authorization', redirected.headers)

    def test_artifact_selection_requires_full_association_shape(self):
        artifact = {
            'id': 15,
            'name': f'shared-release-{self.revision}-2',
            'workflow_run': {
                'id': 100,
                'repository_id': 42,
                'head_repository_id': 42,
                'head_branch': 'main',
                'head_sha': self.revision,
            },
            'digest': 'sha256:' + '1' * 64,
        }
        for field, value in [('id', 101), ('repository_id', 99), ('head_repository_id', 99), ('head_branch', 'other'), ('head_sha', 'b' * 40)]:
            corrupt = {**artifact, 'workflow_run': {**artifact['workflow_run'], field: value}}
            with self.subTest(field=field), self.assertRaises(promoter.PromotionError):
                promoter.select_artifact([corrupt], 100, 2, self.revision, 42)


if __name__ == '__main__':
    unittest.main()
