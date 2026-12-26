"""HMAC-signed Gate 1 audit receipts and tenant/job-scoped failed-candidate registry.

Fixes R3-P1-01 & R4-P1-01:
- Receipts bind `(tenant_id, job_id, sha256, policy_version, expected_labels,
  expected_panels, passed, zero_tofu)` via HMAC-SHA256 so a receipt issued for one
  tenant/job cannot be replayed under another tenant/job.
- Failed-candidate audit entries are keyed strictly by `(tenant_id, job_id, sha256)`
  with hard caps on per-entry labels (32), panels (12), entry bytes (2048), and
  total entries (2048), eliminating cross-tenant pollution on identical SVGs.
"""

from __future__ import annotations

import base64
from collections import OrderedDict
import hashlib
import hmac
import json
import os
import secrets
from threading import Lock
from typing import Any

_MAX_FAILED_REGISTRY = 2048
_MAX_ENTRY_LABELS = 32
_MAX_ENTRY_PANELS = 12
_MAX_ENTRY_BYTES = 2048
_SIGNING_KEY: bytes = (
    os.environ.get("HONGBI_GATE1_RECEIPT_SECRET", "").encode("utf-8") or secrets.token_bytes(32)
)
_FAILED_LOCK = Lock()
_FAILED_REGISTRY: OrderedDict[tuple[str, str, str], dict[str, list[str]]] = OrderedDict()


class Gate1ReceiptError(ValueError):
    """Raised when a Gate 1 receipt is malformed, forged, or ownership-mismatched."""


def _norm_owner(val: str | None) -> str:
    return (val or "").strip()


def _cap_items(items: list[str], max_count: int) -> list[str]:
    cleaned = sorted({s.strip()[:64] for s in items if s and s.strip()})
    out: list[str] = []
    used = 0
    for item in cleaned[:max_count]:
        b = len(item.encode("utf-8"))
        if used + b > _MAX_ENTRY_BYTES // 2:
            break
        out.append(item)
        used += b
    return out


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
        "expected_labels": _cap_items(expected_labels, _MAX_ENTRY_LABELS),
        "expected_panels": _cap_items(expected_panels, _MAX_ENTRY_PANELS),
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
        existing = _FAILED_REGISTRY.get(key) or {"expected_labels": [], "expected_panels": []}
        merged_labels = _cap_items(existing["expected_labels"] + expected_labels, _MAX_ENTRY_LABELS)
        merged_panels = _cap_items(existing["expected_panels"] + expected_panels, _MAX_ENTRY_PANELS)
        _FAILED_REGISTRY[key] = {"expected_labels": merged_labels, "expected_panels": merged_panels}
        _FAILED_REGISTRY.move_to_end(key)
        while len(_FAILED_REGISTRY) > _MAX_FAILED_REGISTRY:
            _FAILED_REGISTRY.popitem(last=False)


def lookup_failed_candidate(
    sanitized_sha256: str,
    *,
    tenant_id: str | None = None,
    job_id: str | None = None,
) -> dict[str, list[str]] | None:
    key = (_norm_owner(tenant_id), _norm_owner(job_id), sanitized_sha256.lower())
    with _FAILED_LOCK:
        entry = _FAILED_REGISTRY.get(key)
        if entry is None:
            return None
        return {
            "expected_labels": list(entry["expected_labels"]),
            "expected_panels": list(entry["expected_panels"]),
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
        labels.extend(failed["expected_labels"])
        panels.extend(failed["expected_panels"])
    return _cap_items(labels, _MAX_ENTRY_LABELS), _cap_items(panels, _MAX_ENTRY_PANELS)
