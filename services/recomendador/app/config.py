import os
from dataclasses import dataclass
from pathlib import Path


def _require_env(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise RuntimeError(f"Missing required environment variable {name}")
    return value


@dataclass(frozen=True)
class Settings:
    port: int
    mongo_url: str
    mongo_db: str
    model_dir: Path
    state_poll_interval_s: float
    training_stub_delay_s: float
    log_level: str


def load_settings() -> Settings:
    return Settings(
        port=int(_require_env("PORT")),
        mongo_url=_require_env("MONGO_URL"),
        mongo_db=_require_env("MONGO_DB"),
        model_dir=Path(_require_env("MODEL_DIR")),
        state_poll_interval_s=float(_require_env("STATE_POLL_INTERVAL_S")),
        training_stub_delay_s=float(_require_env("TRAINING_STUB_DELAY_S")),
        log_level=os.environ.get("LOG_LEVEL", "info"),
    )
