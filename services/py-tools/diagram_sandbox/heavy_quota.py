"""Process-wide global heavy-load concurrency quota for 1 GiB py-tools container.

Guards all compute-heavy endpoints (PDF, DOCX, image, legacy diagram, math,
diagram sandbox, and Typst SVG->PDF) under a single shared semaphore so concurrent
heavy workloads stay strictly within 1 GiB RAM and 64 PID limits.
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
        if not (path in _HEAVY_EXACT or path.startswith(_HEAVY_PREFIXES)):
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
        try:
            await self.app(scope, receive, send)
        finally:
            sem.release()
