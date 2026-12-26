"""Non-blocking, wall-clock-bounded subprocess runner with process-group cleanup.

Guarantees:
- Wall-clock deadline is established BEFORE process spawn and stdin writes.
- stdin, stdout, and stderr are driven concurrently via non-blocking I/O + selectors
  so neither stdin blocking nor stderr backpressure can hang past deadline.
- stdout and stderr have independent hard byte caps.
- Process group is unconditionally killed (`killpg(SIGKILL)`) and reaped on timeout,
  error, or normal completion so no orphan/zombie subprocess survives.
"""

from __future__ import annotations

from dataclasses import dataclass
import errno
import os
import selectors
import signal
import subprocess
import time

DEFAULT_MAX_STDERR_BYTES = 16 * 1024


@dataclass(frozen=True)
class SubprocessResult:
    stdout: bytes
    stderr: bytes
    returncode: int
    elapsed_ms: float
    timed_out: bool = False
    stdout_overflow: bool = False
    stderr_overflow: bool = False


def _kill_and_reap_group(proc: subprocess.Popen[bytes]) -> None:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        pass
    try:
        proc.kill()
    except (ProcessLookupError, OSError):
        pass
    try:
        proc.wait(timeout=1.5)
    except subprocess.TimeoutExpired:
        try:
            proc.wait(timeout=0.5)
        except subprocess.TimeoutExpired:
            pass


def run_bounded_subprocess(
    cmd: list[str],
    payload: bytes,
    *,
    timeout: float,
    max_stdout_bytes: int,
    max_stderr_bytes: int = DEFAULT_MAX_STDERR_BYTES,
    env: dict[str, str] | None = None,
) -> SubprocessResult:
    """Spawn `cmd` in its own process group and enforce wall-clock + byte caps."""
    t0 = time.monotonic()
    deadline = t0 + max(0.05, float(timeout))

    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env={} if env is None else env,
        close_fds=True,
        start_new_session=True,
    )
    sel = selectors.DefaultSelector()
    stdout_buf = bytearray()
    stderr_buf = bytearray()
    stdin_view = memoryview(payload)
    stdin_off = 0
    timed_out = False
    stdout_overflow = False
    stderr_overflow = False

    try:
        assert proc.stdin is not None and proc.stdout is not None and proc.stderr is not None
        for pipe in (proc.stdin, proc.stdout, proc.stderr):
            os.set_blocking(pipe.fileno(), False)

        if len(stdin_view) > 0:
            sel.register(proc.stdin, selectors.EVENT_WRITE, "stdin")
        else:
            proc.stdin.close()
        sel.register(proc.stdout, selectors.EVENT_READ, "stdout")
        sel.register(proc.stderr, selectors.EVENT_READ, "stderr")

        while sel.get_map():
            rem = deadline - time.monotonic()
            if rem <= 0:
                timed_out = True
                break
            events = sel.select(timeout=min(rem, 0.25))
            if not events:
                continue
            for key, _ in events:
                tag = key.data
                fd = key.fd
                if tag == "stdin":
                    try:
                        written = os.write(fd, stdin_view[stdin_off : stdin_off + 65536])
                        stdin_off += written
                        if stdin_off >= len(stdin_view):
                            sel.unregister(key.fileobj)
                            key.fileobj.close()  # type: ignore[union-attr]
                    except BlockingIOError:
                        continue
                    except (BrokenPipeError, OSError):
                        sel.unregister(key.fileobj)
                        try:
                            key.fileobj.close()  # type: ignore[union-attr]
                        except OSError:
                            pass
                elif tag == "stdout":
                    try:
                        chunk = os.read(fd, 65536)
                    except BlockingIOError:
                        continue
                    except OSError as exc:
                        if exc.errno == errno.EAGAIN:
                            continue
                        chunk = b""
                    if not chunk:
                        sel.unregister(key.fileobj)
                        key.fileobj.close()  # type: ignore[union-attr]
                    else:
                        if len(stdout_buf) + len(chunk) > max_stdout_bytes:
                            stdout_overflow = True
                            break
                        stdout_buf.extend(chunk)
                elif tag == "stderr":
                    try:
                        chunk = os.read(fd, 8192)
                    except BlockingIOError:
                        continue
                    except OSError as exc:
                        if exc.errno == errno.EAGAIN:
                            continue
                        chunk = b""
                    if not chunk:
                        sel.unregister(key.fileobj)
                        key.fileobj.close()  # type: ignore[union-attr]
                    else:
                        if len(stderr_buf) + len(chunk) > max_stderr_bytes:
                            stderr_overflow = True
                            break
                        stderr_buf.extend(chunk)
            if stdout_overflow or stderr_overflow:
                break

        if timed_out or stdout_overflow or stderr_overflow:
            _kill_and_reap_group(proc)
        else:
            rem = deadline - time.monotonic()
            if rem <= 0:
                timed_out = True
                _kill_and_reap_group(proc)
            else:
                try:
                    proc.wait(timeout=rem)
                except subprocess.TimeoutExpired:
                    timed_out = True
                    _kill_and_reap_group(proc)
            # Clean any lingering descendants in the process group even after leader exit
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError, OSError):
                pass

        return SubprocessResult(
            stdout=bytes(stdout_buf),
            stderr=bytes(stderr_buf),
            returncode=proc.returncode if proc.returncode is not None else -9,
            elapsed_ms=(time.monotonic() - t0) * 1000.0,
            timed_out=timed_out,
            stdout_overflow=stdout_overflow,
            stderr_overflow=stderr_overflow,
        )
    finally:
        for key in list(sel.get_map().values()):
            try:
                sel.unregister(key.fileobj)
            except Exception:
                pass
            try:
                key.fileobj.close()  # type: ignore[union-attr]
            except Exception:
                pass
        sel.close()
        _kill_and_reap_group(proc)
