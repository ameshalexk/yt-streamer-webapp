"""Exercise the Darwin credential helper with disposable worktree fixtures."""

import errno
import importlib.util
import os
from pathlib import Path
import pty
import select
import socket
import stat
import subprocess
import sys
import tempfile
import termios
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch


WEBAPP = Path(__file__).resolve().parents[1]
HELPER = WEBAPP / "src/lib/teslamon-gemini-credential.py"
SPEC = importlib.util.spec_from_file_location(
    "credential", HELPER,
)
credential = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(credential)
FAKE_KEY = b"mock-gemini-key-for-local-tests"
ROTATED_KEY = b"rotated-mock-gemini-key-for-local-tests"


@unittest.skipUnless(sys.platform == "darwin", "requires Darwin ACL APIs")
class CredentialTests(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory(prefix="gemini-fixture-", dir=WEBAPP)
        self.addCleanup(fixture.cleanup)
        self.home = Path(fixture.name)
        self.support = self.home / "Library/Application Support"
        self.support.mkdir(parents=True, mode=0o700)
        self.secret = self.support / credential.SECRET_DIRECTORY
        self.key_file = self.secret / credential.KEY_FILE

    def seed(self):
        with credential.open_secret_directory(self.home, create=True) as directory:
            credential.replace_key(directory, FAKE_KEY)

    def read(self):
        with credential.open_secret_directory(self.home) as directory:
            return credential.read_key(directory)

    def test_atomic_replacement_keeps_private_mode_and_cleans_up(self):
        self.seed()
        with self.key_file.open("rb") as prior:
            with credential.open_secret_directory(self.home) as directory:
                credential.replace_key(directory, ROTATED_KEY)
                with patch.object(os, "replace", side_effect=OSError(errno.EIO, "fixture failure")):
                    with self.assertRaises(OSError):
                        credential.replace_key(directory, FAKE_KEY)
            self.assertEqual(prior.read(), FAKE_KEY + b"\n")
        self.assertEqual(self.read(), ROTATED_KEY)
        self.assertEqual(set(self.secret.iterdir()), {self.key_file})
        self.assertEqual(stat.S_IMODE(self.secret.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(self.key_file.stat().st_mode), 0o600)

    def test_rejects_bad_contents_including_an_oversized_file(self):
        self.seed()
        for payload in [b"", b"A" * 513, FAKE_KEY + b"\n\n", b" " + FAKE_KEY, b"\0" + FAKE_KEY]:
            with self.subTest(payload_length=len(payload)):
                self.key_file.write_bytes(payload)
                with self.assertRaises(credential.UnsafeCredential):
                    self.read()
        self.key_file.write_bytes(b"A" * 512 + b"\n")
        self.assertEqual(self.read(), b"A" * 512)

    def test_rejects_links_fifo_and_symlinked_parent(self):
        self.seed()
        linked = self.secret / "linked"
        self.key_file.rename(linked)
        self.key_file.symlink_to(linked)
        self.assert_rejected_for_read_and_replacement()
        self.key_file.unlink()
        os.link(linked, self.key_file)
        self.assert_rejected_for_read_and_replacement()
        self.key_file.unlink()
        os.mkfifo(self.key_file, 0o600)
        self.assert_rejected_for_read_and_replacement()
        self.key_file.unlink()
        linked.rename(self.key_file)
        moved = self.support.with_name("moved")
        self.support.rename(moved)
        self.support.symlink_to(moved)
        with self.assertRaises(OSError):
            self.read()

    def assert_rejected_for_read_and_replacement(self):
        with self.assertRaises(credential.UnsafeCredential):
            self.read()
        with credential.open_secret_directory(self.home) as directory:
            with self.assertRaises(credential.UnsafeCredential):
                credential.replace_key(directory, ROTATED_KEY)

    def test_rejects_unsafe_owner_mode_and_acl_inspection_failure(self):
        self.seed()
        with patch.object(os, "geteuid", return_value=os.geteuid() + 1):
            with self.assertRaises(credential.UnsafeCredential):
                self.read()
            with self.assertRaises(credential.UnsafeCredential):
                credential.validate_key_file(self.key_file.stat())
        self.key_file.chmod(0o640)
        self.assert_rejected_for_read_and_replacement()
        self.key_file.chmod(0o600)
        self.secret.chmod(0o750)
        with self.assertRaises(credential.UnsafeCredential):
            self.read()
        self.secret.chmod(0o700)
        with self.assertRaises(credential.UnsafeCredential):
            credential.reject_extended_acl(-1)

    def test_rejects_real_extended_acls_on_file_and_directory(self):
        self.seed()
        # Only disposable fixtures get ACLs. Deny entries are rejected too.
        subprocess.run(["/bin/chmod", "+a", "everyone deny execute", self.key_file], check=True)
        self.assert_rejected_for_read_and_replacement()
        subprocess.run(["/bin/chmod", "-a#", "0", self.key_file], check=True)
        self.assertEqual(self.read(), FAKE_KEY)
        subprocess.run(["/bin/chmod", "+a", "everyone allow list", self.secret], check=True)
        with self.assertRaises(credential.UnsafeCredential):
            self.read()

    def test_terminal_input_hides_mock_key_and_restores_echo(self):
        master, slave = pty.openpty()
        self.addCleanup(os.close, slave)
        self.addCleanup(os.close, master)
        original = termios.tcgetattr(slave)
        with patch.object(credential, "open", create=True,
                          side_effect=lambda *_args, **_opts: os.fdopen(os.dup(slave), "r+b", buffering=0)):
            with ThreadPoolExecutor(max_workers=1) as pool:
                result = pool.submit(credential.prompt_key)
                try:
                    self.assertTrue(select.select([master], [], [], 2)[0])
                    self.assertEqual(os.read(master, 128), b"Gemini API key: ")
                    self.assertFalse(termios.tcgetattr(slave)[3] & termios.ECHO)
                finally:
                    os.write(master, FAKE_KEY + b"\n")
                self.assertEqual(result.result(timeout=2), FAKE_KEY)
        self.assertEqual(termios.tcgetattr(slave), original)
        self.assertEqual(os.read(master, 128), b"\r\n")

    def test_relay_helper_uses_private_socket_output(self):
        self.seed()
        code = """
import pwd, runpy, sys, types
helper, fake_home = sys.argv[1:]
pwd.getpwuid = lambda _uid: types.SimpleNamespace(pw_dir=fake_home)
sys.argv = [helper, "read-for-relay"]
runpy.run_path(helper, run_name="__main__")
"""
        args = [sys.executable, "-ISB", "-c", code, HELPER, self.home]
        refused = subprocess.run(args, capture_output=True, timeout=3)
        self.assertEqual((refused.returncode, refused.stdout, refused.stderr), (1, b"", b""))
        left, right = socket.socketpair()
        with left, right:
            result = subprocess.run(args, stdout=right, stderr=subprocess.PIPE, timeout=3)
            self.assertEqual((result.returncode, result.stderr), (0, b""))
            right.close()
            with left.makefile("rb") as output:
                self.assertEqual(output.read(514), FAKE_KEY)


if __name__ == "__main__":
    unittest.main()
