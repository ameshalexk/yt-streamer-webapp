import importlib.util
import io
import json
from pathlib import Path
import unittest
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    'wait_for_verified_artifact', ROOT / 'scripts/wait-for-verified-artifact.py'
)
waiter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(waiter)


class FakeResponse:
    def __init__(self, payload: bytes, status: int = 200, url: str = 'https://api.github.com/ok'):
        self._stream = io.BytesIO(payload)
        self.status = status
        self._url = url

    def read(self, size: int = -1) -> bytes:
        return self._stream.read(size)

    def geturl(self) -> str:
        return self._url

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


class ScriptedOpener:
    def __init__(self, handlers):
        self.handlers = list(handlers)
        self.calls = []

    def open(self, request, timeout=15):
        self.calls.append((request.full_url, dict(request.header_items())))
        if not self.handlers:
            raise AssertionError(f'Unexpected request to {request.full_url}')
        action = self.handlers.pop(0)
        if isinstance(action, Exception):
            raise action
        return action


def http_error(code: int, url: str = 'https://api.github.com/err') -> urllib.error.HTTPError:
    return urllib.error.HTTPError(url, code, f'HTTP {code}', hdrs=None, fp=None)


def artifact_list_response(artifacts, total_count=None):
    total = len(artifacts) if total_count is None else total_count
    payload = json.dumps({'total_count': total, 'artifacts': artifacts}).encode()
    return FakeResponse(payload, status=200)


class WaitForVerifiedArtifactTests(unittest.TestCase):
    def setUp(self):
        self.repo = 'ameshalexk/yt-streamer-webapp'
        self.run_id = 47915642327
        self.artifact_id = 16100454906
        self.valid_entry = {
            'id': self.artifact_id,
            'name': 'publication-layout-fixture-1',
            'expired': False,
            'workflow_run': {'id': self.run_id},
        }

    def test_recovers_from_empty_list_and_transient_zip_404_before_converging(self):
        sleeps = []
        opener = ScriptedOpener([
            # Attempt 1: list replica has not indexed the finalized upload yet.
            artifact_list_response([]),
            # Attempt 2: list sees artifact, but /zip endpoint returns 404 Not Found.
            artifact_list_response([self.valid_entry]),
            http_error(404),
            # Attempt 3: list + /zip succeed once.
            artifact_list_response([self.valid_entry]),
            FakeResponse(b'P', status=206, url='https://objects.githubusercontent.com/blob'),
            # Attempt 4 (confirmation probe): list + /zip succeed consecutively.
            artifact_list_response([self.valid_entry]),
            FakeResponse(b'P', status=206, url='https://objects.githubusercontent.com/blob'),
        ])
        waiter.wait_for_artifact(
            self.repo,
            self.run_id,
            self.artifact_id,
            'secret-token',
            attempts=6,
            delay_seconds=1.0,
            confirm_delay_seconds=0.5,
            sleep_fn=sleeps.append,
            opener=opener,
        )
        self.assertEqual(sleeps, [1.0, 1.0, 0.5])
        self.assertEqual(len(opener.calls), 7)

    def test_fails_closed_immediately_on_wrong_run_expired_or_auth_error(self):
        wrong_run = {**self.valid_entry, 'workflow_run': {'id': self.run_id + 1}}
        expired = {**self.valid_entry, 'expired': True}
        cases = [
            ('wrong run', [artifact_list_response([wrong_run])]),
            ('expired', [artifact_list_response([expired])]),
            ('list 403', [http_error(403)]),
            ('zip 401', [artifact_list_response([self.valid_entry]), http_error(401)]),
            ('non-https redirect', [artifact_list_response([self.valid_entry]), FakeResponse(b'P', status=206, url='http://insecure.invalid/zip')]),
        ]
        for label, responses in cases:
            with self.subTest(label=label):
                sleeps = []
                opener = ScriptedOpener(responses)
                with self.assertRaises(waiter.FatalArtifactError):
                    waiter.wait_for_artifact(
                        self.repo,
                        self.run_id,
                        self.artifact_id,
                        'secret-token',
                        attempts=5,
                        sleep_fn=sleeps.append,
                        opener=opener,
                    )
                self.assertEqual(sleeps, [])

    def test_times_out_when_artifact_never_propagates(self):
        sleeps = []
        opener = ScriptedOpener([
            artifact_list_response([self.valid_entry]),
            http_error(404),
            artifact_list_response([self.valid_entry]),
            http_error(404),
            artifact_list_response([self.valid_entry]),
            http_error(404),
        ])
        with self.assertRaises(waiter.ArtifactWaitError):
            waiter.wait_for_artifact(
                self.repo,
                self.run_id,
                self.artifact_id,
                'secret-token',
                attempts=3,
                delay_seconds=1.0,
                sleep_fn=sleeps.append,
                opener=opener,
            )
        self.assertEqual(sleeps, [1.0, 1.0])

    def test_redirect_handler_drops_authorization_and_rejects_http(self):
        request = waiter.api_request('/repos/ameshalexk/yt-streamer-webapp/actions/artifacts/1/zip', 'secret-token')
        self.assertIn('Authorization', request.unredirected_hdrs)
        self.assertNotIn('Authorization', request.headers)
        handler = waiter.HttpsRedirectHandler()
        with self.assertRaises(waiter.FatalArtifactError):
            handler.redirect_request(request, None, 302, 'Found', {}, 'http://example.invalid/blob.zip')
        redirected = handler.redirect_request(request, None, 302, 'Found', {}, 'https://objects.example.invalid/blob.zip')
        self.assertNotIn('Authorization', redirected.headers)
        self.assertNotIn('Authorization', redirected.unredirected_hdrs)


if __name__ == '__main__':
    unittest.main()
