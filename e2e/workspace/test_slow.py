import os
import time
from pathlib import Path

from tryke import test

ROOT = Path(__file__).parent


@test
def slow():
    """Publish "<worker pid> <server pid>", then block while `hold` exists."""
    tmp = ROOT / "pids.tmp"
    tmp.write_text(f"{os.getpid()} {os.getppid()}")
    tmp.replace(ROOT / "pids")
    deadline = time.monotonic() + 30
    while (ROOT / "hold").exists() and time.monotonic() < deadline:
        time.sleep(0.01)
