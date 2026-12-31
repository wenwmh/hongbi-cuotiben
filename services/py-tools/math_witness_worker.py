"""Stdlib-only Landlock/seccomp child worker for math_witness_routes (`python -I -S`)."""

from __future__ import annotations

import json
import os
import sys

MAX_WITNESS_IPC_BYTES = 96 * 1024


def _worker_main() -> None:
    sys.dont_write_bytecode = True
    sys.modules["numpy"] = None  # type: ignore[assignment]
    sys.modules["matplotlib"] = None  # type: ignore[assignment]

    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)

    from diagram_sandbox import sandbox_worker  # noqa: E402
    import hb_math_geom  # noqa: E402

    landlock_status = sandbox_worker._apply_landlock_deny_data()
    if landlock_status != "enforced_zero_fs":
        sys.stdout.write(json.dumps({
            "ok": False,
            "error_type": "SandboxIsolationUnavailable",
            "error": f"Landlock zero-fs required, got {landlock_status}",
            "landlock": landlock_status,
        }))
        sys.stdout.flush()
        return

    try:
        sandbox_worker._apply_strict_rlimits()
        raw = sys.stdin.buffer.read(MAX_WITNESS_IPC_BYTES + 1)
        if len(raw) > MAX_WITNESS_IPC_BYTES:
            raise ValueError("Witness input exceeds IPC cap")
        req = json.loads(raw.decode("utf-8"))
        out = hb_math_geom.evaluate_geometry_witness(req)
        sys.stdout.write(json.dumps({"ok": True, "landlock": landlock_status, **out}, ensure_ascii=False))
    except Exception as exc:
        sys.stdout.write(json.dumps({
            "ok": False,
            "landlock": landlock_status,
            "error_type": type(exc).__name__,
            "error": str(exc)[:600],
        }, ensure_ascii=False))
    sys.stdout.flush()


if __name__ == "__main__":
    _worker_main()
