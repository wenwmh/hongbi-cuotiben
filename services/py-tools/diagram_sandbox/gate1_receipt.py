"""HMAC-signed Gate 1 audit receipts and tenant/job-scoped failed-candidate registry.

Fixes R3-P1-01, R4-P1-01, R5-P1-01, and R6-P1-01:
- Receipts bind `(tenant_id, job_id, sha256, policy_version, expected_labels,
  expected_panels, passed, zero_tofu)` via HMAC-SHA256.
- Failed-candidate audit entries are keyed strictly by `(tenant_id, job_id, sha256)`.
- Zero silent truncation: any item > 64 chars, unique count > limit (32 labels / 12 panels),
  or UTF-8 byte budget overflow raises `Gate1RequirementsOverflowError` (HTTP 422), and
  overflows on `record_failed_candidate` latch `overflowed=True` without dropping prior items.
"""

from __future__ import annotations

import base64
from collections import OrderedDict
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
from tempfile import NamedTemporaryFile
from threading import Lock
from typing import Any

_MAX_FAILED_REGISTRY = 2048
_MAX_ENTRY_LABELS = 32
_MAX_ENTRY_PANELS = 12
_MAX_ITEM_CHARS = 64
_MAX_ENTRY_BYTES = 2048


def _signing_key() -> bytes:
    secret = os.getenv("DIAGRAM_RECEIPT_SECRET", "").strip() or os.getenv("HONGBI_GATE1_RECEIPT_SECRET", "").strip()
    if secret:
        return secret.encode("utf-8")
    filename = os.getenv("DIAGRAM_RECEIPT_KEY_FILE")
    if not filename:
        return secrets.token_bytes(32)  # Standalone ephemeral workers.
    path = Path(filename)
    if not path.exists():
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        # Publish a complete 0600 file exactly once, even on concurrent startup.
        with NamedTemporaryFile(dir=path.parent) as tmp:
            tmp.write(secrets.token_bytes(32))
            tmp.flush()
            os.fsync(tmp.fileno())
            try:
                os.link(tmp.name, path)
            except FileExistsError:
                pass
    key = path.read_bytes()
    if len(key) != 32:
        raise ValueError("Invalid DIAGRAM_RECEIPT_KEY_FILE")
    return key


_SIGNING_KEY = _signing_key()
_FAILED_LOCK = Lock()
_FAILED_REGISTRY: OrderedDict[tuple[str, str, str], dict[str, Any]] = OrderedDict()


class Gate1ReceiptError(ValueError):
    """Raised when a Gate 1 receipt is malformed, forged, or ownership-mismatched."""


class Gate1RequirementsOverflowError(ValueError):
    """Raised when merged audit requirements exceed hard count/length/byte budgets."""


def _norm_owner(val: str | None) -> str:
    return (val or "").strip()


def _validate_items(items: list[str], max_count: int, kind: str) -> list[str]:
    unique: set[str] = set()
    for raw in items:
        if not raw:
            continue
        s = raw.strip()
        if not s:
            continue
        if len(s) > _MAX_ITEM_CHARS:
            raise Gate1RequirementsOverflowError(f"{kind} item exceeds {_MAX_ITEM_CHARS} chars")
        unique.add(s)
    cleaned = sorted(unique)
    if len(cleaned) > max_count:
        raise Gate1RequirementsOverflowError(f"{kind} count {len(cleaned)} exceeds limit {max_count}")
    total_bytes = sum(len(s.encode("utf-8")) for s in cleaned)
    if total_bytes > _MAX_ENTRY_BYTES // 2:
        raise Gate1RequirementsOverflowError(f"{kind} total UTF-8 bytes ({total_bytes}) exceed {_MAX_ENTRY_BYTES // 2}")
    return cleaned


def issue_gate1_receipt(
    *,
    sanitized_sha256: str,
    policy_version: str,
    expected_labels: list[str],
    expected_panels: list[str],
    tenant_id: str | None = None,
    job_id: str | None = None,
) -> str:
    payload = {
        "tenant_id": _norm_owner(tenant_id),
        "job_id": _norm_owner(job_id),
        "sha256": sanitized_sha256.lower(),
        "policy_version": policy_version,
        "expected_labels": _validate_items(expected_labels, _MAX_ENTRY_LABELS, "expected_labels"),
        "expected_panels": _validate_items(expected_panels, _MAX_ENTRY_PANELS, "expected_panels"),
        "passed": True,
        "zero_tofu": True,
    }
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
    sig = hmac.new(_SIGNING_KEY, body, hashlib.sha256).hexdigest()
    b64_body = base64.urlsafe_b64encode(body).decode("ascii")
    return f"v1.{b64_body}.{sig}"


def verify_gate1_receipt(
    receipt: str,
    *,
    tenant_id: str | None = None,
    job_id: str | None = None,
) -> dict[str, Any]:
    parts = receipt.strip().split(".")
    if len(parts) != 3 or parts[0] != "v1":
        raise Gate1ReceiptError("Malformed gate1_receipt format")
    try:
        body = base64.urlsafe_b64decode(parts[1].encode("ascii"))
    except Exception as exc:
        raise Gate1ReceiptError("Invalid base64 in gate1_receipt") from exc
    expected_sig = hmac.new(_SIGNING_KEY, body, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected_sig, parts[2]):
        raise Gate1ReceiptError("Invalid gate1_receipt signature")
    try:
        parsed: dict[str, Any] = json.loads(body.decode("utf-8"))
    except Exception as exc:
        raise Gate1ReceiptError("Invalid JSON in gate1_receipt") from exc
    if not parsed.get("passed") or not parsed.get("zero_tofu"):
        raise Gate1ReceiptError("gate1_receipt does not attest passing Gate 1 and zero tofu")
    if parsed.get("tenant_id", "") != _norm_owner(tenant_id) or parsed.get("job_id", "") != _norm_owner(job_id):
        raise Gate1ReceiptError("gate1_receipt tenant_id/job_id ownership mismatch")
    return parsed


def record_failed_candidate(
    sanitized_sha256: str,
    *,
    expected_labels: list[str],
    expected_panels: list[str],
    tenant_id: str | None = None,
    job_id: str | None = None,
) -> None:
    key = (_norm_owner(tenant_id), _norm_owner(job_id), sanitized_sha256.lower())
    with _FAILED_LOCK:
        existing = _FAILED_REGISTRY.get(key) or {"expected_labels": [], "expected_panels": [], "overflowed": False}
        if existing.get("overflowed"):
            _FAILED_REGISTRY.move_to_end(key)
            return
        try:
            merged_labels = _validate_items(existing["expected_labels"] + expected_labels, _MAX_ENTRY_LABELS, "expected_labels")
            merged_panels = _validate_items(existing["expected_panels"] + expected_panels, _MAX_ENTRY_PANELS, "expected_panels")
            _FAILED_REGISTRY[key] = {
                "expected_labels": merged_labels,
                "expected_panels": merged_panels,
                "overflowed": False,
            }
        except Gate1RequirementsOverflowError:
            # Never drop existing required items; latch overflowed=True so candidate is permanently fail-closed
            _FAILED_REGISTRY[key] = {
                "expected_labels": list(existing["expected_labels"]),
                "expected_panels": list(existing["expected_panels"]),
                "overflowed": True,
            }
        _FAILED_REGISTRY.move_to_end(key)
        while len(_FAILED_REGISTRY) > _MAX_FAILED_REGISTRY:
            _FAILED_REGISTRY.popitem(last=False)


def mark_candidate_overflowed(
    sanitized_sha256: str,
    *,
    tenant_id: str | None = None,
    job_id: str | None = None,
) -> None:
    """Latch overflowed=True for (tenant_id, job_id, sha256) while preserving prior items."""
    key = (_norm_owner(tenant_id), _norm_owner(job_id), sanitized_sha256.lower())
    with _FAILED_LOCK:
        existing = _FAILED_REGISTRY.get(key) or {"expected_labels": [], "expected_panels": [], "overflowed": False}
        _FAILED_REGISTRY[key] = {
            "expected_labels": list(existing["expected_labels"]),
            "expected_panels": list(existing["expected_panels"]),
            "overflowed": True,
        }
        _FAILED_REGISTRY.move_to_end(key)
        while len(_FAILED_REGISTRY) > _MAX_FAILED_REGISTRY:
            _FAILED_REGISTRY.popitem(last=False)


def lookup_failed_candidate(
    sanitized_sha256: str,
    *,
    tenant_id: str | None = None,
    job_id: str | None = None,
) -> dict[str, Any] | None:
    key = (_norm_owner(tenant_id), _norm_owner(job_id), sanitized_sha256.lower())
    with _FAILED_LOCK:
        entry = _FAILED_REGISTRY.get(key)
        if entry is None:
            return None
        return {
            "expected_labels": list(entry["expected_labels"]),
            "expected_panels": list(entry["expected_panels"]),
            "overflowed": bool(entry.get("overflowed", False)),
        }


def resolve_effective_requirements(
    sanitized_sha256: str,
    *,
    tenant_id: str | None,
    job_id: str | None,
    expected_labels: list[str],
    expected_panels: list[str],
    receipt_data: dict[str, Any] | None = None,
) -> tuple[list[str], list[str]]:
    """Single source of truth for effective Gate 1 requirements across render-code & pdf/render-svg."""
    labels = list(expected_labels)
    panels = list(expected_panels)
    if receipt_data is not None:
        labels.extend(receipt_data.get("expected_labels") or [])
        panels.extend(receipt_data.get("expected_panels") or [])
    failed = lookup_failed_candidate(sanitized_sha256, tenant_id=tenant_id, job_id=job_id)
    if failed is not None:
        if failed.get("overflowed"):
            raise Gate1RequirementsOverflowError("audit requirements overflowed for this candidate")
        labels.extend(failed["expected_labels"])
        panels.extend(failed["expected_panels"])
    return (
        _validate_items(labels, _MAX_ENTRY_LABELS, "expected_labels"),
        _validate_items(panels, _MAX_ENTRY_PANELS, "expected_panels"),
    )
