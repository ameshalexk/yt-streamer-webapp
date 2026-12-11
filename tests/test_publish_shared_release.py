import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/publish-shared-release.sh'
REVISION = 'a' * 40
REPO = 'ameshalexk/yt-streamer-webapp'


@unittest.skipUnless(shutil.which('shasum'), 'requires shasum')
class PublishSharedReleaseTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        directory = Path(scratch.name)
        self.log = directory / 'calls.jsonl'
        self.dist = directory / 'dist'
        self.dist.mkdir()
        self.mac = f'yt-streamer-mac-{REVISION}.tar.gz'
        self.ha = f'yt-streamer-ha-{REVISION}.tar.gz'
        checksums = ''
        for name in (self.mac, self.ha):
            content = name.encode()
            (self.dist / name).write_bytes(content)
            checksums += f'{hashlib.sha256(content).hexdigest()}  {name}\n'
        (self.dist / 'SHA256SUMS').write_text(checksums)
        (self.dist / 'manifest.json').write_text(json.dumps({'revision': REVISION}))
        metadata = subprocess.check_output(['shasum', '-a', '256', 'manifest.json', 'SHA256SUMS'], cwd=self.dist)
        gh = directory / 'gh'
        gh.write_text('''#!/usr/bin/env python3
import json
import os
import sys
with open(os.environ['MOCK_LOG'], 'a') as log:
    log.write(json.dumps(sys.argv[1:]) + '\\n')
if sys.argv[1:3] == ['api', '--method']:
    sys.exit(int(os.environ.get('MOCK_TAG_CREATE_EXIT', '0')))
if sys.argv[1] == 'api':
    print(os.environ['MOCK_MAIN'])
''')
        gh.chmod(0o755)
        self.env = {
            **os.environ,
            'PATH': f'{directory}{os.pathsep}{os.environ["PATH"]}',
            'GITHUB_EVENT_NAME': 'workflow_dispatch',
            'GITHUB_REF': 'refs/heads/main',
            'GITHUB_REPOSITORY': REPO,
            'GITHUB_SHA': REVISION,
            'VERIFIED_METADATA_SHA': hashlib.sha256(metadata).hexdigest(),
            'MOCK_LOG': str(self.log),
            'MOCK_MAIN': REVISION,
        }

    def run_publish(self, **overrides):
        return subprocess.run(
            ['bash', str(SCRIPT), str(self.dist)], env={**self.env, **overrides},
            capture_output=True, text=True, timeout=10,
        )

    def calls(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()] if self.log.exists() else []

    def test_creates_exact_tag_and_four_release_assets(self):
        result = self.run_publish()
        self.assertEqual(result.returncode, 0, result.stderr)
        lookup, create, publish = self.calls()
        self.assertEqual(lookup[:2], ['api', f'repos/{REPO}/git/ref/heads/main'])
        self.assertEqual(create, [
            'api', '--method', 'POST', f'repos/{REPO}/git/refs',
            '-f', f'ref=refs/tags/shared-{REVISION}', '-f', f'sha={REVISION}',
        ])
        self.assertEqual(publish[:7], [
            'release', 'create', f'shared-{REVISION}', self.mac, self.ha, 'manifest.json', 'SHA256SUMS',
        ])
        self.assertIn('--verify-tag', publish)

    def test_existing_tag_prevents_release_creation(self):
        self.assertNotEqual(self.run_publish(MOCK_TAG_CREATE_EXIT='1').returncode, 0)
        self.assertEqual(len(self.calls()), 2)

    def test_advanced_main_prevents_ref_creation(self):
        self.assertNotEqual(self.run_publish(MOCK_MAIN='b' * 40).returncode, 0)
        self.assertEqual(len(self.calls()), 1)

    def test_wrong_invocation_cannot_call_github(self):
        for overrides in (
            {'GITHUB_EVENT_NAME': 'pull_request'},
            {'GITHUB_REF': 'refs/heads/feature'},
            {'GITHUB_REPOSITORY': 'fork/yt-streamer-webapp'},
            {'GITHUB_SHA': '--untrusted'},
        ):
            with self.subTest(overrides=overrides):
                self.assertNotEqual(self.run_publish(**overrides).returncode, 0)
        self.assertEqual(self.calls(), [])

    def test_changed_transfer_cannot_call_github(self):
        (self.dist / self.mac).write_text('tampered bundle')
        self.assertNotEqual(self.run_publish().returncode, 0)
        (self.dist / 'SHA256SUMS').write_text('')
        self.assertIn('metadata changed', self.run_publish().stderr)
        self.assertEqual(self.calls(), [])
