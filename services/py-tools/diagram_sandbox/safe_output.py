"""Tenant-scoped, symlink-free, non-overwriting atomic file output helper.

Fixes P0-05:
- Binds every output file to explicit `(tenant_id, job_id)` ownership prefix:
  `<work_root>/tenants/<tenant_id>/jobs/<job_id>/<output_rel_key>`.
- Validates strict relative path & expected file extension (`.png` or `.pdf`).
- Walks/creates directory components using `dir_fd` + `O_NOFOLLOW` to prevent
  TOCTOU symlink races.
- Publishes atomically via temp file + `os.link(tmp, final, dir_fd)` (fails with
  409 Conflict if target already exists — never silently overwrites another job's file).
"""

from __future__ import annotations

import errno
import hashlib
import os
from pathlib import Path, PurePosixPath
import re
import secrets

_OWNER_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
_SAFE_PART_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")


class SafeOutputError(Exception):
    def __init__(self, status_code: int, error_code: str, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.error_code = error_code
        self.detail = detail


def _validate_owner_id(value: str | None, field_name: str) -> str:
    if not value or not _OWNER_ID_RE.fullmatch(value):
        raise SafeOutputError(
            422,
            "INVALID_OUTPUT_OWNERSHIP",
            f"{field_name} is required and must match [A-Za-z0-9][A-Za-z0-9_-]{{0,63}} when output_rel_key is set",
        )
    return value


def _validate_rel_parts(rel_key: str, expected_ext: str) -> list[str]:
    if not isinstance(rel_key, str) or not rel_key.strip():
        raise SafeOutputError(400, "INVALID_OUTPUT_PATH", "empty output_rel_key")
    raw = rel_key.strip()
    if _CTRL_RE.search(raw) or "\\" in raw or raw.startswith("/"):
        raise SafeOutputError(400, "INVALID_OUTPUT_PATH", "illegal characters or absolute path")
    parts = raw.split("/")
    if len(parts) > 8 or any(p in ("", ".", "..") or not _SAFE_PART_RE.fullmatch(p) for p in parts):
        raise SafeOutputError(400, "INVALID_OUTPUT_PATH", "invalid path segment or depth")
    if not parts[-1].lower().endswith(expected_ext.lower()):
        raise SafeOutputError(422, "INVALID_OUTPUT_EXTENSION", f"output_rel_key must end with {expected_ext}")
    return parts


def _open_or_create_dir_fd(parent_fd: int, name: str) -> int:
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    try:
        return os.open(name, flags, dir_fd=parent_fd)
    except FileNotFoundError:
        try:
            os.mkdir(name, 0o750, dir_fd=parent_fd)
        except FileExistsError:
            pass
        try:
            return os.open(name, flags, dir_fd=parent_fd)
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                raise SafeOutputError(403, "SYMLINK_ESCAPE_BLOCKED", "refusing to traverse symlink") from exc
            raise
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            raise SafeOutputError(403, "SYMLINK_ESCAPE_BLOCKED", "refusing to traverse symlink") from exc
        raise


def write_scoped_output_no_overwrite(
    work_root: Path,
    *,
    tenant_id: str | None,
    job_id: str | None,
    output_rel_key: str,
    expected_ext: str,
    data: bytes,
) -> tuple[str, str, int]:
    """Write `data` atomically under `<work_root>/tenants/<tenant_id>/jobs/<job_id>/<output_rel_key>`.

    Returns `(scoped_rel_key, sha256_hex, byte_len)`.
    Raises `SafeOutputError(409, 'OUTPUT_ALREADY_EXISTS', ...)` if file already exists.
    """
    tid = _validate_owner_id(tenant_id, "tenant_id")
    jid = _validate_owner_id(job_id, "job_id")
    user_parts = _validate_rel_parts(output_rel_key, expected_ext)

    all_parts = ["tenants", tid, "jobs", jid, *user_parts]
    dir_parts, filename = all_parts[:-1], all_parts[-1]
    scoped_rel = str(PurePosixPath(*all_parts))

    work_root.mkdir(parents=True, exist_ok=True)
    cur_fd = os.open(str(work_root), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in dir_parts:
            next_fd = _open_or_create_dir_fd(cur_fd, part)
            os.close(cur_fd)
            cur_fd = next_fd

        tmp_name = f".hb-tmp-{secrets.token_hex(8)}"
        tmp_fd = os.open(
            tmp_name,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
            0o640,
            dir_fd=cur_fd,
        )
        try:
            try:
                view = memoryview(data)
                written = 0
                while written < len(view):
                    n = os.write(tmp_fd, view[written:])
                    if n <= 0:
                        raise OSError("short write to temp output")
                    written += n
                os.fsync(tmp_fd)
            finally:
                os.close(tmp_fd)

            # os.link fails with EEXIST if filename already exists (never overwrites!)
            os.link(tmp_name, filename, src_dir_fd=cur_fd, dst_dir_fd=cur_fd)
        except FileExistsError as exc:
            raise SafeOutputError(
                409,
                "OUTPUT_ALREADY_EXISTS",
                f"refusing to overwrite existing output: {scoped_rel}",
            ) from exc
        finally:
            try:
                os.unlink(tmp_name, dir_fd=cur_fd)
            except OSError:
                pass
    finally:
        os.close(cur_fd)

    digest = hashlib.sha256(data).hexdigest()
    return scoped_rel, digest, len(data)
