"""Isolated subprocess runner for hb_draw geometry scripts.

Double-layer sandbox:
1. Parent spawns `python -I -S sandbox_worker.py --worker` with `env={}`, `close_fds=True`,
   own process group (`start_new_session=True`), bounded wall-clock timeout,
   streaming stdout byte cap (512 KiB), and guaranteed process-group SIGKILL + wait()
   (zero zombie processes).
2. Child applies OS resource limits before executing any user AST:
   - RLIMIT_CPU = (4, 4), RLIMIT_AS = (192 MiB, 192 MiB), RLIMIT_FSIZE = (0, 0),
     RLIMIT_NOFILE = (16, 16), RLIMIT_NPROC = (16, 16)
   - Explicitly blocks numpy & matplotlib in sys.modules
   - Applies Linux Landlock v1 empty-path ruleset (`enforced_zero_fs`) AFTER pre-importing
     trusted modules, revoking ALL filesystem open/read/write access (including /app/data)
   - Interprets AST strictly via sandbox_ast (never calls exec/eval/compile).
"""

from __future__ import annotations

import json
import os
import resource
import signal
import subprocess
import sys
import time
from typing import Any

MAX_STDOUT_BYTES = 512 * 1024
DEFAULT_TIMEOUT_SEC = 4.0
CHILD_RLIMIT_CPU = 4
CHILD_RLIMIT_AS = 192 * 1024 * 1024
CHILD_RLIMIT_FSIZE = 0
CHILD_RLIMIT_NOFILE = 16
CHILD_RLIMIT_NPROC = 16


def _apply_landlock_deny_data() -> str:
    """Apply Linux Landlock v1 zero-path ruleset revoking all filesystem access.

    Returns status string: 'enforced_zero_fs', 'unsupported', or 'error:<msg>'.
    """
    try:
        import ctypes
        import errno

        libc = ctypes.CDLL("libc.so.6", use_errno=True)
        sys_landlock_create_ruleset = 444
        sys_landlock_restrict_self = 446
        pr_set_no_new_privs = 38

        all_fs = (1 << 13) - 1  # Landlock ABI v1 access rights bits 0..12

        class RulesetAttr(ctypes.Structure):
            _fields_ = [("handled_access_fs", ctypes.c_uint64)]

        attr = RulesetAttr(handled_access_fs=all_fs)
        ruleset_fd = libc.syscall(sys_landlock_create_ruleset, ctypes.byref(attr), ctypes.sizeof(attr), 0)
        if ruleset_fd < 0:
            err = ctypes.get_errno()
            if err in (errno.ENOSYS, errno.EOPNOTSUPP):
                return "unsupported"
            return f"error:create_ruleset:{err}"

        try:
            # All trusted modules are already imported in memory. Adding ZERO path_beneath
            # rules revokes ALL filesystem open/read/write access (including /app/data,
            # /var/lib/hongbi-work, /run/py-tools, /etc, /tmp), creating a pure compute jail.
            if libc.prctl(pr_set_no_new_privs, 1, 0, 0, 0) != 0:
                return f"error:prctl:{ctypes.get_errno()}"
            if libc.syscall(sys_landlock_restrict_self, ruleset_fd, 0) != 0:
                return f"error:restrict_self:{ctypes.get_errno()}"
            return "enforced_zero_fs"
        finally:
            os.close(ruleset_fd)
    except Exception as exc:
        return f"error:{exc}"


def _child_main() -> None:
    sys.dont_write_bytecode = True
    # Explicitly block heavy numeric/plotting stacks inside the sandbox child
    sys.modules["numpy"] = None  # type: ignore[assignment]
    sys.modules["matplotlib"] = None  # type: ignore[assignment]

    # Add services/py-tools root so `diagram_sandbox.*` imports work under `python -I -S`
    pkg_parent = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if pkg_parent not in sys.path:
        sys.path.insert(0, pkg_parent)

    # Pre-import trusted stdlib-only modules BEFORE tightening NOFILE & Landlock
    from diagram_sandbox import hb_draw, sandbox_ast, svg_sanitize  # noqa: F401

    landlock_status = _apply_landlock_deny_data()

    resource.setrlimit(resource.RLIMIT_CPU, (CHILD_RLIMIT_CPU, CHILD_RLIMIT_CPU))
    resource.setrlimit(resource.RLIMIT_AS, (CHILD_RLIMIT_AS, CHILD_RLIMIT_AS))
    resource.setrlimit(resource.RLIMIT_FSIZE, (CHILD_RLIMIT_FSIZE, CHILD_RLIMIT_FSIZE))
    resource.setrlimit(resource.RLIMIT_NOFILE, (CHILD_RLIMIT_NOFILE, CHILD_RLIMIT_NOFILE))
    try:
        resource.setrlimit(resource.RLIMIT_NPROC, (CHILD_RLIMIT_NPROC, CHILD_RLIMIT_NPROC))
    except (ValueError, OSError):
        pass

    raw_in = sys.stdin.read(64 * 1024)
    try:
        payload = json.loads(raw_in)
        source = payload["source"]
        expected_labels = payload.get("expected_labels") or []
        expected_panels = payload.get("expected_panels") or []
        raw_svg = sandbox_ast.execute_geometry_script(source)
        clean_svg = svg_sanitize.sanitize_svg(raw_svg)
        gate1 = svg_sanitize.run_gate1_checks(
            clean_svg,
            expected_labels=expected_labels,
            expected_panels=expected_panels,
        )
        out: dict[str, Any] = {
            "ok": True,
            "svg": clean_svg,
            "gate1": gate1,
            "landlock": landlock_status,
        }
    except Exception as exc:
        out = {
            "ok": False,
            "error_type": type(exc).__name__,
            "error": str(exc)[:500],
            "landlock": landlock_status,
        }

    sys.stdout.write(json.dumps(out, ensure_ascii=False))
    sys.stdout.flush()


def _reap_proc_group(proc: subprocess.Popen[bytes]) -> None:
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()


def run_in_sandbox(
    source: str,
    *,
    timeout: float = DEFAULT_TIMEOUT_SEC,
    expected_labels: list[str] | None = None,
    expected_panels: list[str] | None = None,
) -> dict[str, Any]:
    """Execute restricted geometry script in an isolated `python -I -S` child process."""
    worker_path = os.path.abspath(__file__)
    cmd = [sys.executable, "-I", "-S", worker_path, "--worker"]
    payload = json.dumps(
        {
            "source": source,
            "expected_labels": expected_labels or [],
            "expected_panels": expected_panels or [],
        },
        ensure_ascii=False,
    ).encode("utf-8")

    t0 = time.perf_counter()
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env={},
        close_fds=True,
        start_new_session=True,
    )
    try:
        if proc.stdin is None or proc.stdout is None or proc.stderr is None:
            raise RuntimeError("Sandbox stdio pipe unavailable")
        proc.stdin.write(payload)
        proc.stdin.close()

        deadline = time.monotonic() + timeout
        stdout_chunks: list[bytes] = []
        total_bytes = 0
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise subprocess.TimeoutExpired(cmd, timeout)
            chunk = proc.stdout.read(65536)
            if not chunk:
                break
            total_bytes += len(chunk)
            if total_bytes > MAX_STDOUT_BYTES:
                raise ValueError(f"Sandbox stdout exceeded {MAX_STDOUT_BYTES} bytes")
            stdout_chunks.append(chunk)

        proc.wait(timeout=max(0.1, deadline - time.monotonic()))
        stderr_data = proc.stderr.read(8192).decode("utf-8", errors="replace")
        elapsed_ms = (time.perf_counter() - t0) * 1000.0

        raw_out = b"".join(stdout_chunks).decode("utf-8", errors="replace").strip()
        if not raw_out:
            return {
                "ok": False,
                "error_type": "ChildCrash",
                "error": f"exit={proc.returncode} stderr={stderr_data[:300]}",
                "elapsed_ms": elapsed_ms,
            }
        res: dict[str, Any] = json.loads(raw_out)
        res["elapsed_ms"] = elapsed_ms
        res["returncode"] = proc.returncode
        return res
    except subprocess.TimeoutExpired:
        _reap_proc_group(proc)
        return {
            "ok": False,
            "error_type": "TimeoutError",
            "error": f"Sandbox exceeded {timeout}s timeout",
            "elapsed_ms": (time.perf_counter() - t0) * 1000.0,
        }
    except Exception as exc:
        _reap_proc_group(proc)
        return {
            "ok": False,
            "error_type": type(exc).__name__,
            "error": str(exc)[:400],
            "elapsed_ms": (time.perf_counter() - t0) * 1000.0,
        }
    finally:
        _reap_proc_group(proc)


if __name__ == "__main__":
    if "--worker" in sys.argv:
        _child_main()
