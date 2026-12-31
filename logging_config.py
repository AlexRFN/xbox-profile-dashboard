import logging
import os
from logging.handlers import RotatingFileHandler
from pathlib import Path

from config import LOG_FILE_BYTES, LOG_FILE_KEEP


def log_to_file(folder: Path) -> None:
    """Also write everything to app.log in `folder`: the console is gone once its window is closed."""
    root = logging.getLogger()
    if any(isinstance(h, RotatingFileHandler) for h in root.handlers):
        return
    try:
        folder.mkdir(parents=True, exist_ok=True)
        handler = RotatingFileHandler(
            folder / "app.log", maxBytes=LOG_FILE_BYTES, backupCount=LOG_FILE_KEEP, encoding="utf-8"
        )
    except OSError as e:
        root.warning("No log file: %s", e)
        return
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    root.addHandler(handler)


def configure_logging() -> None:
    """To the console. LOG_LEVEL=DEBUG shows more."""
    handler = logging.StreamHandler()
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)-7s %(name)s: %(message)s", "%H:%M:%S"))

    root = logging.getLogger()
    root.handlers.clear()
    root.addHandler(handler)
    root.setLevel(getattr(logging, os.getenv("LOG_LEVEL", "INFO").upper(), logging.INFO))

    # Quiet noisy third-party loggers
    for name in ("uvicorn.access", "httpx", "httpcore", "apscheduler"):
        logging.getLogger(name).setLevel(logging.WARNING)
