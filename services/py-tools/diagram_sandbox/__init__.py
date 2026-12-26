"""Trusted pure-Python geometry drawing sandbox for Hongbi vNext.

Keep top-level imports stdlib-only so `python -I -S` child workers can import
submodules cleanly without site-packages.
"""

from diagram_sandbox.hb_draw import (
    Canvas,
    MultiPanel,
    foot_of_perpendicular,
    lerp,
    midpoint,
    proj3d,
    rotate,
)
from diagram_sandbox.sandbox_ast import SandboxSecurityError, execute_geometry_script, validate_ast
from diagram_sandbox.sandbox_worker import run_in_sandbox
from diagram_sandbox.svg_sanitize import (
    SVGSanitizeError,
    check_three_tier_compat,
    run_gate1_checks,
    sanitize_svg,
)

__all__ = [
    "Canvas",
    "MultiPanel",
    "SVGSanitizeError",
    "SandboxSecurityError",
    "check_three_tier_compat",
    "execute_geometry_script",
    "foot_of_perpendicular",
    "lerp",
    "midpoint",
    "proj3d",
    "rotate",
    "run_gate1_checks",
    "run_in_sandbox",
    "sanitize_svg",
    "validate_ast",
]
