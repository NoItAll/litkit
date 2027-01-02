"""Shared isolated subprocess cleanup helper for PDF extraction and regex grep workers."""
from __future__ import annotations

import os
import signal
import subprocess


def cleanup_subprocess(proc: subprocess.Popen[str], *, wait_timeout: float = 5.0) -> None:
    """Force-kill the child process group if still running, reap it with a bounded wait, and close all pipes."""
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            try:
                proc.kill()
            except OSError:
                pass
        try:
            proc.wait(timeout=wait_timeout)
        except subprocess.TimeoutExpired:
            pass
    for stream in (proc.stdin, proc.stdout, proc.stderr):
        if stream is not None:
            try:
                stream.close()
            except OSError:
                pass
