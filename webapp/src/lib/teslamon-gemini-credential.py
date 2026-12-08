#!/usr/bin/env python3
"""Private macOS Gemini credential reader and interactive owner provisioner."""

import ctypes
import errno
import os
import pwd
import re
import stat
import sys
import termios
from contextlib import ExitStack, contextmanager
from pathlib import Path
from secrets import token_hex


SECRET_DIRECTORY = "YTStreamerSecrets"
KEY_FILE = "gemini.key"
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
MAX_KEY_BYTES = 512
KEY_PATTERN = re.compile(rb"[\x21-\x7e]{10,512}")


class UnsafeCredential(Exception):
    pass


def reject_extended_acl(fd):
    # Darwin sys/acl.h: ACL_TYPE_EXTENDED = 0x100. On a valid descriptor,
    # Darwin libc's FILESEC_ACL lookup reports ENOENT for an absent ACL.
    libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
    get_acl = libc.acl_get_fd_np
    get_acl.argtypes = (ctypes.c_int, ctypes.c_int)
    get_acl.restype = ctypes.c_void_p
    free_acl = libc.acl_free
    free_acl.argtypes = (ctypes.c_void_p,)
    free_acl.restype = ctypes.c_int
    ctypes.set_errno(0)
    acl = get_acl(fd, 0x100)
    if acl:
        free_acl(acl)
        raise UnsafeCredential()
    if ctypes.get_errno() != errno.ENOENT:
        raise UnsafeCredential()


@contextmanager
def open_secret_directory(home, *, create=False):
    # Walk from the filesystem root so no path component can be a symlink.
    # The account path must come from the user database in CLI entry points.
    uid = os.geteuid()
    home = Path(home)
    if home.anchor != "/" or len(home.parts) < 2 or ".." in home.parts:
        raise UnsafeCredential()
    with ExitStack() as opened:
        parent = os.open("/", DIRECTORY_FLAGS)
        opened.callback(os.close, parent)
        components = (*home.parts[1:], "Library", "Application Support")
        for index, component in enumerate(components, start=1):
            parent = os.open(component, DIRECTORY_FLAGS, dir_fd=parent)
            opened.callback(os.close, parent)
            info = os.fstat(parent)
            owners = (0, uid) if index < len(home.parts) - 1 else (uid,)
            if info.st_uid not in owners or info.st_mode & 0o022:
                raise UnsafeCredential()
        if create:
            try:
                os.mkdir(SECRET_DIRECTORY, 0o700, dir_fd=parent)
            except FileExistsError:
                pass
        directory = os.open(SECRET_DIRECTORY, DIRECTORY_FLAGS, dir_fd=parent)
        opened.callback(os.close, directory)
        info = os.fstat(directory)
        if info.st_uid != uid or stat.S_IMODE(info.st_mode) != 0o700:
            raise UnsafeCredential()
        reject_extended_acl(directory)
        yield directory


def validate_key_file(info):
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
            or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1):
        raise UnsafeCredential()


@contextmanager
def open_key_file(directory):
    validate_key_file(os.stat(KEY_FILE, dir_fd=directory, follow_symlinks=False))
    fd = os.open(KEY_FILE, FILE_FLAGS, dir_fd=directory)
    with os.fdopen(fd, "rb") as key_file:
        validate_key_file(os.fstat(key_file.fileno()))
        reject_extended_acl(key_file.fileno())
        yield key_file


def parse_key(raw):
    key = raw[:-1] if raw.endswith(b"\n") else raw
    if not KEY_PATTERN.fullmatch(key):
        raise UnsafeCredential()
    return key


def read_key(directory):
    with open_key_file(directory) as key_file:
        return parse_key(key_file.read(MAX_KEY_BYTES + 2))


def check_replacement_target(directory):
    try:
        with open_key_file(directory):
            pass
    except FileNotFoundError:
        pass


def replace_key(directory, key):
    if not KEY_PATTERN.fullmatch(key):
        raise UnsafeCredential()
    check_replacement_target(directory)
    temporary = f".gemini-{token_hex(16)}.tmp"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    fd = os.open(temporary, flags, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, "wb") as key_file:
            validate_key_file(os.fstat(key_file.fileno()))
            reject_extended_acl(key_file.fileno())
            key_file.write(key + b"\n")
            key_file.flush()
            os.fsync(key_file.fileno())
        check_replacement_target(directory)
        os.replace(temporary, KEY_FILE, src_dir_fd=directory, dst_dir_fd=directory)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
        except FileNotFoundError:
            pass


def prompt_key():
    # A controlling terminal and successful echo suppression are required.
    # There is no stdin fallback, and excess input is discarded on restoration.
    with open("/dev/tty", "r+b", buffering=0) as tty:
        fd = tty.fileno()
        original = termios.tcgetattr(fd)
        hidden = original.copy()
        hidden[3] = (hidden[3] | termios.ICANON) & ~(termios.ECHO | termios.ECHONL)
        termios.tcsetattr(fd, termios.TCSAFLUSH, hidden)
        try:
            tty.write(b"Gemini API key: ")
            return parse_key(tty.readline(MAX_KEY_BYTES + 2))
        finally:
            termios.tcsetattr(fd, termios.TCSAFLUSH, original)
            tty.write(b"\n")


def main():
    args = sys.argv[1:]
    if args not in (["provision"], ["read-for-relay"]):
        print("Usage: python3 -IS teslamon-gemini-credential.py provision", file=sys.stderr)
        return 2
    try:
        if sys.platform != "darwin" or os.getuid() != os.geteuid():
            raise UnsafeCredential()
        home = pwd.getpwuid(os.geteuid()).pw_dir
        if args == ["provision"]:
            if os.geteuid() == 0:
                raise UnsafeCredential()
            os.umask(0o077)
            with open_secret_directory(home, create=True) as directory:
                check_replacement_target(directory)
                replace_key(directory, prompt_key())
            print("Gemini credential file saved.")
        else:
            # Node's execFile captures stdout through a Unix socket. Refuse
            # stdout to a terminal, redirected file or shell pipe.
            if not stat.S_ISSOCK(os.fstat(1).st_mode):
                raise UnsafeCredential()
            with open_secret_directory(home) as directory:
                sys.stdout.buffer.write(read_key(directory))
                sys.stdout.buffer.flush()
    except (Exception, KeyboardInterrupt):
        # Error details may contain sensitive paths, file data or input.
        if args == ["provision"]:
            print("Gemini credential was not saved. Check the private path, permissions and input.",
                  file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
