"""Lightweight dual-listener launcher for Hongbi py-tools (TCP :8010 + optional UDS).

Always serves HTTP on TCP (--host/--port, default 0.0.0.0:8010) with
--limit-concurrency 64 for backwards compatibility with the legacy Node stack.
When HONGBI_PY_UDS (or --uds) is set (e.g. /run/py-tools/py.sock), concurrently
serves the same FastAPI app over that Unix Domain Socket for zero-overhead
backend-go IPC.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import os
from pathlib import Path
import signal
import stat

import uvicorn

from app import app as asgi_app, configure_runtime_thread_limits

DEFAULT_UDS_MODE = 0o660


def _resolve_uds_mode() -> int:
    raw = os.environ.get('HONGBI_PY_UDS_MODE', '').strip()
    if not raw:
        return DEFAULT_UDS_MODE
    try:
        parsed = int(raw, 8)
    except ValueError:
        return DEFAULT_UDS_MODE
    return parsed if 0o600 <= parsed <= 0o666 else DEFAULT_UDS_MODE


class _ManagedServer(uvicorn.Server):
    """Uvicorn Server whose signal handling is coordinated externally."""

    def __init__(self, config: uvicorn.Config, *, uds_mode: int = DEFAULT_UDS_MODE) -> None:
        super().__init__(config)
        self._uds_mode = uds_mode

    @contextlib.contextmanager
    def capture_signals(self):
        yield

    def install_signal_handlers(self) -> None:
        return

    async def startup(self, sockets=None) -> None:
        await super().startup(sockets=sockets)
        if self.config.uds:
            try:
                os.chmod(self.config.uds, self._uds_mode)
            except OSError:
                pass


def _prepare_uds_path(uds_path: str) -> Path:
    path = Path(uds_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() or path.is_symlink():
        st = os.lstat(path)
        if not stat.S_ISSOCK(st.st_mode):
            raise RuntimeError(f'Refusing to overwrite non-socket path for HONGBI_PY_UDS: {uds_path}')
        path.unlink()
    return path


def _cleanup_uds_path(path: Path | None) -> None:
    if path is None:
        return
    try:
        if path.exists() and stat.S_ISSOCK(os.lstat(path).st_mode):
            path.unlink()
    except OSError:
        pass


def build_servers(
    *,
    host: str = '0.0.0.0',
    port: int = 8010,
    limit_concurrency: int = 64,
    uds_path: str = '',
    app_obj: object = asgi_app,
) -> tuple[list[_ManagedServer], Path | None]:
    tcp_cfg = uvicorn.Config(
        app_obj,
        host=host,
        port=port,
        limit_concurrency=limit_concurrency,
        log_level='info',
    )
    servers: list[_ManagedServer] = [_ManagedServer(tcp_cfg)]
    prepared_uds: Path | None = None
    clean_uds = uds_path.strip()
    if clean_uds:
        prepared_uds = _prepare_uds_path(clean_uds)
        uds_cfg = uvicorn.Config(
            app_obj,
            uds=str(prepared_uds),
            limit_concurrency=limit_concurrency,
            lifespan='off',
            log_level='info',
        )
        servers.append(_ManagedServer(uds_cfg, uds_mode=_resolve_uds_mode()))
    return servers, prepared_uds


async def serve_all(
    *,
    host: str = '0.0.0.0',
    port: int = 8010,
    limit_concurrency: int = 64,
    uds_path: str = '',
) -> None:
    servers, prepared_uds = build_servers(
        host=host,
        port=port,
        limit_concurrency=limit_concurrency,
        uds_path=uds_path,
    )
    loop = asyncio.get_running_loop()
    configure_runtime_thread_limits(loop)

    def _trigger_exit() -> None:
        for srv in servers:
            srv.should_exit = True

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _trigger_exit)
        except NotImplementedError:
            pass

    try:
        await asyncio.gather(*(srv.serve() for srv in servers))
    finally:
        _cleanup_uds_path(prepared_uds)


def main() -> None:
    parser = argparse.ArgumentParser(description='Run Hongbi py-tools HTTP/UDS server')
    parser.add_argument('--host', default=os.environ.get('HONGBI_PY_HOST', '0.0.0.0'))
    parser.add_argument('--port', type=int, default=int(os.environ.get('HONGBI_PY_PORT', '8010')))
    parser.add_argument(
        '--limit-concurrency',
        type=int,
        default=int(os.environ.get('HONGBI_PY_LIMIT_CONCURRENCY', '64')),
    )
    parser.add_argument('--uds', default=os.environ.get('HONGBI_PY_UDS', ''))
    args = parser.parse_args()
    asyncio.run(
        serve_all(
            host=args.host,
            port=args.port,
            limit_concurrency=args.limit_concurrency,
            uds_path=args.uds,
        )
    )


if __name__ == '__main__':
    main()
