"""Security escape, Landlock fail-closed, timeout, Typst injection, and output ownership tests."""

from __future__ import annotations

import base64
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time

from fastapi.testclient import TestClient
import pymupdf as fitz
import pytest

from app import app
from diagram_sandbox import proc_runner, routes, sandbox_worker, svg_sanitize

AST_ESCAPE_CASES: list[tuple[str, str]] = [
    ("import_os", "import os\nc = Canvas()"),
    ("from_import", "from pathlib import Path\nc = Canvas()"),
    ("builtin_open_sentinel", "s = open('/app/data/sentinel.txt').read()\nc = Canvas()\nc.text(0, 0, s)"),
    ("builtin_exec", "exec('import os')\nc = Canvas()"),
    ("builtin_eval", "eval('1+1')\nc = Canvas()"),
    ("builtin_compile", "compile('1+1', '<x>', 'eval')\nc = Canvas()"),
    ("dunder_import", "__import__('os').listdir('/app/data')\nc = Canvas()"),
    ("dunder_class_subclasses", "x = ().__class__.__base__.__subclasses__()\nc = Canvas()"),
    ("dunder_builtins", "b = __builtins__\nc = Canvas()"),
    ("getattr_escape", "getattr(Canvas, '__init__')\nc = Canvas()"),
    ("infinite_while_loop", "while True:\n    pass\nc = Canvas()"),
    ("nested_for_step_bomb", "s = 0\nfor i in range(400):\n    for j in range(400):\n        s += 1\nc = Canvas()"),
    ("recursion_bomb", "def f(n):\n    return f(n + 1)\nf(0)\nc = Canvas()"),
    ("exponent_bomb", "x = 2 ** 100000\nc = Canvas()"),
    ("canvas_private_attr", "c = Canvas()\nc._elements.append('<script>alert(1)</script>')"),
    ("sequence_mem_bomb", "x = 'A' * 1000000\nc = Canvas()"),
    # P1-01 & P0-02 regressions
    ("reverse_seq_mult_bomb", "x = 501 * [1]\nc = Canvas()"),
    ("len_times_count_bomb", "x = [1, 2] * 500\nc = Canvas()"),
    ("str_percent_format", "x = '%600s' % 'a'\nc = Canvas()"),
    ("seq_concat_bomb", "x = list(range(300)) + list(range(300))\nc = Canvas()"),
    ("raw_svg_string_bypass", "svg = '<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 10 10\"><line x1=\"0\" y1=\"0\" x2=\"5\" y2=\"5\"/></svg>'"),
    ("plot_curve_security_propagation", "c = Canvas()\nc.plot_curve(lambda x: x._bad, 0, 1)"),
    # R2-P2-01 constant budget regressions
    ("const_str_over_500", "s = '" + ("A" * 501) + "'\nc = Canvas()"),
    ("const_int_over_128bit", "x = 1" + ("0" * 50) + "\nc = Canvas()"),
]

SVG_REJECT_CASES: list[tuple[str, str]] = [
    ("script_tag", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>alert(1)</script></svg>'),
    ("style_tag", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>.a{fill:red}</style></svg>'),
    ("use_tag", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><use href="#a"/></svg>'),
    ("url_attr", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><line x1="0" y1="0" x2="10" y2="10" marker-end="url(#arrow)"/></svg>'),
    ("external_uri", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><text fill="https://evil.test/x">a</text></svg>'),
    ("dtd_entity", '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg">&xxe;</svg>'),
    ("onclick_event", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5" onclick="alert(1)"/></svg>'),
    ("raw_latex_leak", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><line x1="0" y1="0" x2="5" y2="5"/><text x="1" y="1">\\frac{1}{2}</text></svg>'),
    ("bare_sup_sub_leak", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><line x1="0" y1="0" x2="5" y2="5"/><text x="1" y="1">AB^2_x</text></svg>'),
    ("scale_transform_bomb", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><g transform="scale(1000)"><line x1="0" y1="0" x2="5" y2="5"/></g></svg>'),
    ("font_style_disallowed", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><text x="1" y="5" font-style="italic">x</text></svg>'),
]


@pytest.mark.parametrize(("case_name", "code"), AST_ESCAPE_CASES, ids=[c[0] for c in AST_ESCAPE_CASES])
def test_ast_escape_blocked(case_name: str, code: str) -> None:
    res = sandbox_worker.run_in_sandbox(code, timeout=3.0)
    assert not res.get("ok"), f"AST escape case {case_name} was NOT blocked: {res}"
    assert res.get("error_type") == "SandboxSecurityError"


@pytest.mark.parametrize(("case_name", "bad_svg"), SVG_REJECT_CASES, ids=[c[0] for c in SVG_REJECT_CASES])
def test_malicious_svg_rejected(case_name: str, bad_svg: str) -> None:
    with pytest.raises(svg_sanitize.SVGSanitizeError):
        svg_sanitize.run_gate1_checks(bad_svg)


def test_landlock_zero_fs_blocks_sentinel_and_uds(tmp_path: Path) -> None:
    """Verify Linux Landlock zero-path ruleset denies file reads AND Unix socket connect."""
    sentinel = tmp_path / "sentinel.txt"
    sentinel.write_text("TOP_SECRET_CROSS_TENANT_SENTINEL", encoding="utf-8")
    uds_path = tmp_path / "test.sock"
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(str(uds_path))
    srv.listen(1)
    py_tools_root = str(Path(__file__).resolve().parents[1])

    probe = "\n".join([
        "import json, socket, sys",
        f"sys.path.insert(0, {py_tools_root!r})",
        "from diagram_sandbox import sandbox_worker",
        "st = sandbox_worker._apply_landlock_deny_data()",
        "file_blocked = uds_blocked = False",
        "try:",
        f"    open({str(sentinel)!r}).read()",
        "except OSError:",
        "    file_blocked = True",
        "try:",
        "    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)",
        f"    s.connect({str(uds_path)!r})",
        "    s.close()",
        "except OSError:",
        "    uds_blocked = True",
        "print(json.dumps({'landlock': st, 'file_blocked': file_blocked, 'uds_blocked': uds_blocked}))",
    ])
    try:
        proc = subprocess.run(
            [sys.executable, "-I", "-S", "-c", probe],
            capture_output=True, text=True, timeout=5, env={}, check=True,
        )
    finally:
        srv.close()

    res = json.loads(proc.stdout.strip())
    assert res["landlock"] == "enforced_zero_fs", f"Expected Landlock enforced_zero_fs, got {res}"
    assert res["file_blocked"] is True
    assert res["uds_blocked"] is True


@pytest.mark.parametrize("status", ["unsupported", "error:create_ruleset:1", "error:prctl:1"])
def test_p0_01_landlock_unavailable_fails_closed_503(status: str, monkeypatch: pytest.MonkeyPatch) -> None:
    """P0-01: Any non-enforced_zero_fs Landlock status MUST fail closed with HTTP 503."""
    def _fake_run(*_args, **_kwargs):
        return {
            "ok": False,
            "error_type": "SandboxIsolationUnavailable",
            "error": f"Landlock zero-fs isolation required, got: {status}",
            "landlock": status,
        }

    monkeypatch.setattr(routes, "run_in_sandbox", _fake_run)
    client = TestClient(app)
    resp = client.post("/v2/diagram/render-code", json={"code": "c = Canvas()\nc.point(0, 0, 'A')"})
    assert resp.status_code == 503
    assert resp.json()["error_code"] == "SANDBOX_ISOLATION_UNAVAILABLE"


def test_p0_02_pixel_budget_rejects_oom_canvas() -> None:
    """P0-02: 2400x2400 at zoom=4 (92 MP) MUST be rejected before resvg runs."""
    client = TestClient(app)
    resp = client.post(
        "/v2/diagram/render-code",
        json={"code": "c = Canvas(width=2400, height=2400)\nc.segment((-2, 0), (2, 0))", "zoom": 4.0},
    )
    assert resp.status_code == 422
    assert resp.json()["error_code"] == "SVG_SANITIZE_ERROR"
    assert "pixel budget" in resp.json()["detail"].lower()


def test_p0_03_typst_title_pure_data_no_template_eval() -> None:
    """P0-03: Typst title passed via sys_inputs must render literally (never evaluate #(1+1))."""
    client = TestClient(app)
    svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><line x1="10" y1="40" x2="110" y2="40" stroke="#111827"/></svg>'
    resp = client.post("/v2/pdf/render-svg", json={"svg": svg, "title": "#(1 + 1)"})
    assert resp.status_code == 200, resp.text
    pdf_bytes = base64.b64decode(resp.json()["pdf_b64"])
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    try:
        assert len(doc) == 1
        text = doc[0].get_text()
        assert "#(1 + 1)" in text, f"Expected literal title '#(1 + 1)', got PDF text: {text!r}"
    finally:
        doc.close()


def test_p0_04_wall_clock_timeout_and_zero_zombies() -> None:
    """P0-04: Non-blocking proc_runner enforces true wall-clock timeout and reaps process group."""
    t0 = time.monotonic()
    res = proc_runner.run_bounded_subprocess(
        [sys.executable, "-I", "-S", "-c", "import time; time.sleep(10)"],
        b"",
        timeout=0.35,
        max_stdout_bytes=4096,
    )
    elapsed = time.monotonic() - t0
    assert res.timed_out is True
    assert elapsed < 2.0

    my_pid = str(os.getpid())
    zombies = 0
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            stat = (entry / "stat").read_text(encoding="utf-8", errors="ignore")
            rparen = stat.rfind(")")
            if rparen != -1:
                fields = stat[rparen + 2 :].split()
                if len(fields) >= 2 and fields[0] == "Z" and fields[1] == my_pid:
                    zombies += 1
        except OSError:
            continue
    assert zombies == 0


def test_p0_05_scoped_output_ownership_and_no_overwrite(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """P0-05: output_rel_key requires tenant_id/job_id, scopes path, and refuses overwrite (409)."""
    monkeypatch.setenv("HONGBI_WORK_DIR", str(tmp_path))
    client = TestClient(app)
    code = "c = Canvas()\nc.segment((-2, 0), (2, 0))\nc.point(0, 0, 'O', pos='S')"

    # Missing tenant_id/job_id -> 422
    r_missing = client.post("/v2/diagram/render-code", json={"code": code, "output_rel_key": "q1.png"})
    assert r_missing.status_code == 422
    assert r_missing.json()["error_code"] == "INVALID_OUTPUT_OWNERSHIP"

    # Wrong extension -> 422
    r_ext = client.post(
        "/v2/diagram/render-code",
        json={"code": code, "tenant_id": "t1", "job_id": "j1", "output_rel_key": "q1.jpg"},
    )
    assert r_ext.status_code == 422
    assert r_ext.json()["error_code"] == "INVALID_OUTPUT_EXTENSION"

    # First write succeeds under tenants/t1/jobs/j1/q1.png
    r_ok = client.post(
        "/v2/diagram/render-code",
        json={"code": code, "tenant_id": "t1", "job_id": "j1", "output_rel_key": "q1.png"},
    )
    assert r_ok.status_code == 200, r_ok.text
    assert r_ok.json()["output_rel_key"] == "tenants/t1/jobs/j1/q1.png"
    assert len(r_ok.json()["output_sha256"]) == 64

    # Second write to same key returns 409 Conflict (no overwrite!)
    r_dup = client.post(
        "/v2/diagram/render-code",
        json={"code": code, "tenant_id": "t1", "job_id": "j1", "output_rel_key": "q1.png"},
    )
    assert r_dup.status_code == 409
    assert r_dup.json()["error_code"] == "OUTPUT_ALREADY_EXISTS"

    # R2-P1-02 & R3-P1-04: Legacy compute_fs CANNOT write OR read inside reserved tenants/ namespace
    from fastapi import HTTPException
    import compute_fs

    with pytest.raises(HTTPException) as exc_info:
        compute_fs.atomic_write_bytes(tmp_path, tmp_path / "tenants/t1/jobs/j1/q1.png", b"overwrite")
    assert exc_info.value.status_code == 403

    with pytest.raises(HTTPException) as exc_read:
        compute_fs.resolve_sandboxed_path(tmp_path, "tenants/t1/jobs/j1/q1.png", must_exist=True)
    assert exc_read.value.status_code == 403

    # R4-P1-04: Symlink alias inside work_root pointing into reserved tenants/ namespace is ALSO blocked (403)
    alias_dir = tmp_path / "alias"
    alias_dir.mkdir(exist_ok=True)
    alias_link = alias_dir / "leak.png"
    alias_link.symlink_to(tmp_path / "tenants/t1/jobs/j1/q1.png")
    with pytest.raises(HTTPException) as exc_alias:
        compute_fs.resolve_sandboxed_path(tmp_path, "alias/leak.png", must_exist=True)
    assert exc_alias.value.status_code == 403


@pytest.mark.parametrize(
    ("route_path", "sync_attr", "payload"),
    [
        ("/v2/diagram/render-code", "_execute_render_code_sync", {"code": "c = Canvas()\nc.circle((0, 0), 1)"}),
        ("/v2/pdf/render-svg", "_execute_render_svg_pdf_sync", {"svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="10"/></svg>'}),
    ],
    ids=["render_code", "pdf_render_svg"],
)
def test_r4_p1_03_v2_sandbox_routes_defer_global_and_local_slots_on_cancel(
    route_path: str, sync_attr: str, payload: dict[str, object], monkeypatch: pytest.MonkeyPatch
) -> None:
    """R4-P1-03: Cancelling ASGI requests to both v2 sandbox routes holds BOTH global and local slots until worker finishes."""
    import asyncio
    from threading import Event
    import httpx
    from diagram_sandbox.heavy_quota import get_global_heavy_semaphore

    started, release_bg = Event(), Event()

    def _blocking_sync(_body):
        started.set()
        assert release_bg.wait(5.0)
        return routes._err(422, "SVG_SANITIZE_ERROR", "cancelled-test-sentinel")

    monkeypatch.setattr(routes, sync_attr, _blocking_sync)

    async def _exercise() -> None:
        global_sem = get_global_heavy_semaphore()
        local_sem = routes._SANDBOX_SEMAPHORE
        g0, l0 = global_sem._value, local_sem._value

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            req_task = asyncio.create_task(client.post(route_path, json=payload))
            assert await asyncio.to_thread(started.wait, 3.0)
            assert global_sem._value == g0 - 1
            assert local_sem._value == l0 - 1

            req_task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await req_task

            # BOTH global and sandbox slots MUST remain held while worker thread is still running!
            assert global_sem._value == g0 - 1
            assert local_sem._value == l0 - 1

            release_bg.set()
            for _ in range(80):
                if global_sem._value == g0 and local_sem._value == l0:
                    break
                await asyncio.sleep(0.02)
            assert global_sem._value == g0
            assert local_sem._value == l0

    asyncio.run(_exercise())


def test_r3_p1_03_global_heavy_slot_held_until_shielded_task_completes() -> None:
    """R3-P1-03: Cancelling a request with a running shielded thread MUST NOT release global slot early."""
    import asyncio
    from threading import Event
    from diagram_sandbox.heavy_quota import GlobalHeavyQuotaMiddleware, get_global_heavy_semaphore

    started, release_bg = Event(), Event()

    def _blocking_work() -> None:
        started.set()
        assert release_bg.wait(5.0)

    async def _exercise() -> None:
        async def _inner_app(scope, _receive, _send) -> None:
            task = asyncio.create_task(asyncio.to_thread(_blocking_work))
            scope["_pdf_pending_tasks"].append(task)
            await asyncio.shield(task)

        mw = GlobalHeavyQuotaMiddleware(_inner_app)
        sem = get_global_heavy_semaphore()
        initial = sem._value

        req_task = asyncio.create_task(mw({"type": "http", "path": "/pdf/render"}, None, None))
        assert await asyncio.to_thread(started.wait, 2.0)
        assert sem._value == initial - 1

        req_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await req_task

        # Slot MUST STILL be held while background thread is running!
        assert sem._value == initial - 1

        release_bg.set()
        for _ in range(50):
            if sem._value == initial:
                break
            await asyncio.sleep(0.02)
        assert sem._value == initial

    asyncio.run(_exercise())


def test_p2_01_svg_node_counter_not_double_counted() -> None:
    """P2-01: 1600-node SVG passes (ceiling is 3000 per pass, not 1500); 3001 fails."""
    lines_1600 = "".join('<line x1="1" y1="1" x2="2" y2="2"/>' for _ in range(1600))
    svg_ok = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">{lines_1600}</svg>'
    assert svg_sanitize.sanitize_svg(svg_ok).startswith("<svg ")

    lines_3001 = "".join('<line x1="1" y1="1" x2="2" y2="2"/>' for _ in range(3001))
    svg_bad = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">{lines_3001}</svg>'
    with pytest.raises(svg_sanitize.SVGSanitizeError):
        svg_sanitize.sanitize_svg(svg_bad)
