"""HMAC-signed Gate 1 audit receipts and failed-candidate audit registry (R3-P1-01).

Prevents a candidate SVG that failed Gate 1 (e.g. missing_label:A) from sneaking
into /v2/pdf/render-svg by omitting expected_labels or expected_panels:
1. Passing Gate 1 candidates receive an HMAC-SHA256 signed `gate1_receipt` binding
   `(sha256, policy_version, expected_labels, expected_panels, passed, zero_tofu)`.
2. Failed Gate 1 candidates have their `(sha256 -> expected_labels, expected_panels)`
   recorded in a bounded LRU registry so subsequent /v2/pdf/render-svg calls for the
   same SVG inherit the original audit requirements even if omitted by the caller.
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

_MAX_FAILED_REGISTRY = 4096
_SIGNING_KEY: bytes = (
    os.environ.get("HONGBI_GATE1_RECEIPT_SECRET", "").encode("utf-8") or secrets.token_bytes(32)
)
_FAILED_LOCK = Lock()
_FAILED_REGISTRY: OrderedDict[str, dict[str, list[str]]] = OrderedDict()


class Gate1ReceiptError(ValueError):
    """Raised when a Gate 1 receipt is malformed, forged, or mismatched."""


def issue_gate1_receipt(
    *,
    sanitized_sha256: str,
    policy_version: str,
    expected_labels: list[str],
    expected_panels: list[str],
) -> str:
    payload = {
        "sha256": sanitized_sha256.lower(),
        "policy_version": policy_version,
        "expected_labels": sorted({s.strip() for s in expected_labels if s.strip()}),
        "expected_panels": sorted({s.strip() for s in expected_panels if s.strip()}),
        "passed": True,
        "zero_tofu": True,
    }
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
    sig = hmac.new(_SIGNING_KEY, body, hashlib.sha256).hexdigest()
    b64_body = base64.urlsafe_b64encode(body).decode("ascii")
    return f"v1.{b64_body}.{sig}"


def verify_gate1_receipt(receipt: str) -> dict[str, Any]:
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
    return parsed


def record_failed_candidate(
    sanitized_sha256: str,
    *,
    expected_labels: list[str],
    expected_panels: list[str],
) -> None:
    key = sanitized_sha256.lower()
    with _FAILED_LOCK:
        existing = _FAILED_REGISTRY.get(key) or {"expected_labels": [], "expected_panels": []}
        merged_labels = sorted(set(existing["expected_labels"]) | {s.strip() for s in expected_labels if s.strip()})
        merged_panels = sorted(set(existing["expected_panels"]) | {s.strip() for s in expected_panels if s.strip()})
        _FAILED_REGISTRY[key] = {"expected_labels": merged_labels, "expected_panels": merged_panels}
        _FAILED_REGISTRY.move_to_end(key)
        while len(_FAILED_REGISTRY) > _MAX_FAILED_REGISTRY:
            _FAILED_REGISTRY.popitem(last=False)


def lookup_failed_candidate(sanitized_sha256: str) -> dict[str, list[str]] | None:
    with _FAILED_LOCK:
        entry = _FAILED_REGISTRY.get(sanitized_sha256.lower())
        if entry is None:
            return None
        return {
            "expected_labels": list(entry["expected_labels"]),
            "expected_panels": list(entry["expected_panels"]),
        }
