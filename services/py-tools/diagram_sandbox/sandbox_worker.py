"""Isolated subprocess runner for hb_draw geometry scripts.

Double-layer fail-closed sandbox:
1. Parent spawns `python -I -S sandbox_worker.py --worker` via `proc_runner`
   with absolute wall-clock deadline (before spawn/stdin write), non-blocking
   stdin/stdout/stderr, hard byte caps, and unconditional process-group SIGKILL.
2. Child applies OS isolation BEFORE reading/executing ANY user code:
   - Blocks numpy & matplotlib in sys.modules
   - Pre-imports trusted stdlib-only modules
   - Applies Linux Landlock v1 empty-path ruleset (`enforced_zero_fs`), revoking ALL
     filesystem & Unix Domain Socket access (including /app/data, /var/lib/hongbi-work,
     /run/py-tools). If Landlock is NOT `enforced_zero_fs`, child FAILS CLOSED immediately
     with `SandboxIsolationUnavailable` (never interprets user code).
   - Applies strict RLIMIT_CPU / RLIMIT_AS / RLIMIT_FSIZE / RLIMIT_NOFILE / RLIMIT_NPROC
     (clamping to current hard limit and failing closed on error).
"""

from __future__ import annotations

import json
import os
import resource
import signal
import sys
from typing import Any

MAX_IPC_INPUT_BYTES = 128 * 1024
MAX_STDOUT_BYTES = 512 * 1024
DEFAULT_TIMEOUT_SEC = 4.0
CHILD_RLIMIT_CPU = 4
CHILD_RLIMIT_AS = 192 * 1024 * 1024
CHILD_RLIMIT_FSIZE = 0
CHILD_RLIMIT_NOFILE = 16
CHILD_RLIMIT_NPROC = 16


def _apply_seccomp_deny_sockets() -> str:
    """Install minimal seccomp-BPF filter returning EPERM on socket()/connect() syscalls."""
    try:
        import ctypes
        import errno

        arch = os.uname().machine.lower()
        if arch in ("x86_64", "amd64"):
            nr_socket, nr_connect = 41, 42
        elif arch in ("aarch64", "arm64"):
            nr_socket, nr_connect = 198, 203
        else:
            return "unsupported_arch"

        class SockFilter(ctypes.Structure):
            _fields_ = [("code", ctypes.c_uint16), ("jt", ctypes.c_uint8), ("jf", ctypes.c_uint8), ("k", ctypes.c_uint32)]

        class SockFprog(ctypes.Structure):
            _fields_ = [("len", ctypes.c_uint16), ("filter", ctypes.POINTER(SockFilter))]

        bpf_ld_w_abs = 0x20
        bpf_jmp_jeq_k = 0x15
        bpf_ret_k = 0x06
        seccomp_ret_allow = 0x7FFF0000
        seccomp_ret_errno = 0x00050000 | errno.EPERM
        pr_set_seccomp = 22
        seccomp_mode_filter = 2

        insns = (SockFilter * 5)(
            SockFilter(bpf_ld_w_abs, 0, 0, 0),  # load syscall nr (offsetof(seccomp_data, nr) == 0)
            SockFilter(bpf_jmp_jeq_k, 2, 0, nr_socket),
            SockFilter(bpf_jmp_jeq_k, 1, 0, nr_connect),
            SockFilter(bpf_ret_k, 0, 0, seccomp_ret_allow),
            SockFilter(bpf_ret_k, 0, 0, seccomp_ret_errno),
        )
        prog = SockFprog(len=len(insns), filter=insns)
        libc = ctypes.CDLL("libc.so.6", use_errno=True)
        if libc.prctl(pr_set_seccomp, seccomp_mode_filter, ctypes.byref(prog), 0, 0) != 0:
            return f"error:seccomp:{ctypes.get_errno()}"
        return "enforced_no_sockets"
    except Exception as exc:
        return f"error:{exc}"


def _apply_landlock_deny_data() -> str:
    """Apply Linux Landlock v1 zero-path ruleset revoking all filesystem & UDS access."""
    try:
        import ctypes
        import errno

        libc = ctypes.CDLL("libc.so.6", use_errno=True)
        sys_landlock_create_ruleset = 444
        sys_landlock_restrict_self = 446
        pr_set_no_new_privs = 38
        all_fs = (1 << 13) - 1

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
            if libc.prctl(pr_set_no_new_privs, 1, 0, 0, 0) != 0:
                return f"error:prctl:{ctypes.get_errno()}"
            if libc.syscall(sys_landlock_restrict_self, ruleset_fd, 0) != 0:
                return f"error:restrict_self:{ctypes.get_errno()}"
            seccomp_st = _apply_seccomp_deny_sockets()
            if seccomp_st != "enforced_no_sockets":
                return f"error:seccomp:{seccomp_st}"
            return "enforced_zero_fs"
        finally:
            os.close(ruleset_fd)
    except Exception as exc:
        return f"error:{exc}"


def _set_clamped_rlimit(res_const: int, limit: int) -> None:
    _, cur_hard = resource.getrlimit(res_const)
    target = limit if cur_hard == resource.RLIM_INFINITY else min(limit, cur_hard)
    resource.setrlimit(res_const, (target, target))


def _apply_strict_rlimits() -> None:
    _set_clamped_rlimit(resource.RLIMIT_CPU, CHILD_RLIMIT_CPU)
    _set_clamped_rlimit(resource.RLIMIT_AS, CHILD_RLIMIT_AS)
    _set_clamped_rlimit(resource.RLIMIT_FSIZE, CHILD_RLIMIT_FSIZE)
    _set_clamped_rlimit(resource.RLIMIT_NOFILE, CHILD_RLIMIT_NOFILE)
    _set_clamped_rlimit(resource.RLIMIT_NPROC, CHILD_RLIMIT_NPROC)


def _child_main() -> None:
    sys.dont_write_bytecode = True
    sys.modules["numpy"] = None  # type: ignore[assignment]
    sys.modules["matplotlib"] = None  # type: ignore[assignment]

    pkg_parent = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if pkg_parent not in sys.path:
        sys.path.insert(0, pkg_parent)

    from diagram_sandbox import hb_draw, sandbox_ast, svg_sanitize  # noqa: F401

    landlock_status = _apply_landlock_deny_data()
    if landlock_status != "enforced_zero_fs":
        out: dict[str, Any] = {
            "ok": False,
            "error_type": "SandboxIsolationUnavailable",
            "error": f"Landlock zero-fs isolation required, got: {landlock_status}",
            "landlock": landlock_status,
        }
        sys.stdout.write(json.dumps(out, ensure_ascii=False))
        sys.stdout.flush()
        return

    try:
        _apply_strict_rlimits()
    except (ValueError, OSError) as exc:
        out = {
            "ok": False,
            "error_type": "SandboxIsolationUnavailable",
            "error": f"Failed to enforce child rlimits: {exc}",
            "landlock": landlock_status,
        }
        sys.stdout.write(json.dumps(out, ensure_ascii=False))
        sys.stdout.flush()
        return

    raw_bytes = sys.stdin.buffer.read(MAX_IPC_INPUT_BYTES + 1)
    if len(raw_bytes) > MAX_IPC_INPUT_BYTES:
        out = {
            "ok": False,
            "error_type": "SandboxSecurityError",
            "error": f"Sandbox IPC input exceeds {MAX_IPC_INPUT_BYTES} bytes",
            "landlock": landlock_status,
        }
        sys.stdout.write(json.dumps(out, ensure_ascii=False))
        sys.stdout.flush()
        return

    try:
        payload = json.loads(raw_bytes.decode("utf-8"))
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
        out = {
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


def run_in_sandbox(
    source: str,
    *,
    timeout: float = DEFAULT_TIMEOUT_SEC,
    expected_labels: list[str] | None = None,
    expected_panels: list[str] | None = None,
) -> dict[str, Any]:
    """Execute restricted geometry script in an isolated `python -I -S` child process."""
    payload = json.dumps(
        {
            "source": source,
            "expected_labels": expected_labels or [],
            "expected_panels": expected_panels or [],
        },
        ensure_ascii=False,
    ).encode("utf-8")
    if len(payload) > MAX_IPC_INPUT_BYTES:
        return {
            "ok": False,
            "error_type": "SandboxSecurityError",
            "error": f"Encoded IPC payload exceeds {MAX_IPC_INPUT_BYTES} bytes",
            "elapsed_ms": 0.0,
        }

    from diagram_sandbox.proc_runner import run_bounded_subprocess

    worker_path = os.path.abspath(__file__)
    cmd = [sys.executable, "-I", "-S", worker_path, "--worker"]
    res = run_bounded_subprocess(
        cmd,
        payload,
        timeout=timeout,
        max_stdout_bytes=MAX_STDOUT_BYTES,
        env={},
    )
    if res.timed_out:
        return {
            "ok": False,
            "error_type": "TimeoutError",
            "error": f"Sandbox exceeded {timeout}s wall-clock timeout",
            "elapsed_ms": res.elapsed_ms,
        }
    if res.stdout_overflow or res.stderr_overflow:
        return {
            "ok": False,
            "error_type": "ResourceLimitError",
            "error": "Sandbox output exceeded byte cap",
            "elapsed_ms": res.elapsed_ms,
        }
    raw_out = res.stdout.decode("utf-8", errors="replace").strip()
    if not raw_out:
        if res.returncode in (-signal.SIGXCPU, -signal.SIGKILL, -signal.SIGXFSZ):
            return {
                "ok": False,
                "error_type": "ResourceLimitError",
                "error": f"Sandbox terminated by resource limit signal ({res.returncode})",
                "elapsed_ms": res.elapsed_ms,
            }
        stderr_txt = res.stderr.decode("utf-8", errors="replace")[:300]
        return {
            "ok": False,
            "error_type": "ChildCrash",
            "error": f"exit={res.returncode} stderr={stderr_txt}",
            "elapsed_ms": res.elapsed_ms,
        }
    try:
        parsed: dict[str, Any] = json.loads(raw_out)
    except json.JSONDecodeError as exc:
        return {
            "ok": False,
            "error_type": "MalformedIPC",
            "error": f"Invalid JSON from sandbox child: {exc}",
            "elapsed_ms": res.elapsed_ms,
        }
    parsed["elapsed_ms"] = res.elapsed_ms
    parsed["returncode"] = res.returncode
    return parsed


if __name__ == "__main__":
    if "--worker" in sys.argv:
        _child_main()
