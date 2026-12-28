"""Process-wide global heavy-load concurrency quota for 1 GiB py-tools container.

Fixes R3-P1-03:
- Shares the exact `_pdf_pending_tasks` lifecycle with `PdfBodyBudget` and
  `_run_pdf_thread`: if a request coroutine is cancelled while an `asyncio.shield`
  compute thread is still executing, the global heavy slot is held until ALL
  underlying compute tasks actually finish (guaranteed single release).
"""

from __future__ import annotations

import asyncio
from starlette.responses import JSONResponse

GLOBAL_HEAVY_CONCURRENCY = 3
GLOBAL_HEAVY_WAIT_SEC = 20.0

_HEAVY_PREFIXES = ("/pdf/", "/v2/pdf/", "/image/", "/v2/image/", "/v2/diagram/", "/math/")
_HEAVY_EXACT = frozenset({"/annotate", "/docx/extract", "/diagram/render"})

_loop: asyncio.AbstractEventLoop | None = None
_semaphore: asyncio.Semaphore | None = None


def get_global_heavy_semaphore() -> asyncio.Semaphore:
    global _loop, _semaphore
    loop = asyncio.get_running_loop()
    if _loop is not loop or _semaphore is None:
        _loop = loop
        _semaphore = asyncio.Semaphore(GLOBAL_HEAVY_CONCURRENCY)
    return _semaphore


class GlobalHeavyQuotaMiddleware:
    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path = scope["path"]
        # Lexical features share the independent /embed/local budget.
        if path == "/math/features" or not (path in _HEAVY_EXACT or path.startswith(_HEAVY_PREFIXES)):
            return await self.app(scope, receive, send)

        sem = get_global_heavy_semaphore()
        try:
            await asyncio.wait_for(sem.acquire(), timeout=GLOBAL_HEAVY_WAIT_SEC)
        except TimeoutError:
            await JSONResponse(
                {"detail": "global heavy compute quota busy; retry later", "error_code": "SANDBOX_BUSY"},
                status_code=503,
            )(scope, receive, send)
            return

        owns_pending_list = "_pdf_pending_tasks" not in scope
        if owns_pending_list:
            scope["_pdf_pending_tasks"] = []
        deferred = False
        try:
            await self.app(scope, receive, send)
        finally:
            pending_ref = scope.get("_pdf_pending_tasks") or []
            pending = [t for t in pending_ref if not t.done()]
            if owns_pending_list:
                scope.pop("_pdf_pending_tasks", None)
            if pending:
                deferred = True
                remaining = len(pending)
                released = False

                def _on_done(_fut: object) -> None:
                    nonlocal remaining, released
                    remaining -= 1
                    if remaining <= 0 and not released:
                        released = True
                        sem.release()

                for task in pending:
                    task.add_done_callback(_on_done)
            if not deferred:
                sem.release()
