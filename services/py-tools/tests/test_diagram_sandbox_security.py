"""25-case security escape, SVG payload, and Landlock isolation tests for diagram_sandbox."""

from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys

import pytest

from diagram_sandbox import sandbox_worker, svg_sanitize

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


def test_landlock_zero_fs_blocks_sentinel_read(tmp_path: Path) -> None:
    """Verify Linux Landlock zero-path ruleset denies reading a real file at kernel level."""
    sentinel = tmp_path / "sentinel.txt"
    sentinel.write_text("TOP_SECRET_CROSS_TENANT_SENTINEL", encoding="utf-8")
    py_tools_root = str(Path(__file__).resolve().parents[1])

    probe = "\n".join([
        "import json, sys",
        f"sys.path.insert(0, {py_tools_root!r})",
        "from diagram_sandbox import sandbox_worker",
        "st = sandbox_worker._apply_landlock_deny_data()",
        "blocked = False",
        "err = ''",
        "try:",
        f"    open({str(sentinel)!r}).read()",
        "except OSError as e:",
        "    blocked = True",
        "    err = str(e)",
        "print(json.dumps({'landlock': st, 'sentinel_blocked': blocked, 'err': err}))",
    ])
    proc = subprocess.run(
        [sys.executable, "-I", "-S", "-c", probe],
        capture_output=True,
        text=True,
        timeout=5,
        env={},
        check=True,
    )
    res = json.loads(proc.stdout.strip())
    if str(res.get("landlock", "")).startswith("enforced"):
        assert res["landlock"] == "enforced_zero_fs"
        assert res["sentinel_blocked"] is True, f"Landlock failed to block sentinel: {res}"
    else:
        # Non-Linux or older kernel without Landlock: probe must still cleanly report unsupported
        assert res["landlock"] in ("unsupported",) or str(res["landlock"]).startswith("error:")


def test_zero_zombie_processes_after_sandbox_runs() -> None:
    """Ensure sandbox child processes of this process are always reaped (no zombies)."""
    import os

    for code in ("c = Canvas()\nc.point(0, 0, 'A')", "import os"):
        sandbox_worker.run_in_sandbox(code, timeout=3.0)

    proc_root = Path("/proc")
    if not proc_root.exists():
        pytest.skip("/proc not available")

    my_pid = str(os.getpid())
    zombies = 0
    for entry in proc_root.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            stat = (entry / "stat").read_text(encoding="utf-8", errors="ignore")
            rparen = stat.rfind(")")
            if rparen == -1:
                continue
            fields = stat[rparen + 2 :].split()
            if len(fields) >= 2 and fields[0] == "Z" and fields[1] == my_pid:
                zombies += 1
        except OSError:
            continue
    assert zombies == 0
