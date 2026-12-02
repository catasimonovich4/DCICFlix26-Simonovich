import json
import os
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

from pymongo import DESCENDING
from pymongo.database import Database

_MODEL_FILE = "model.json"


@dataclass(frozen=True)
class Model:
    version: str
    trained_at: datetime
    data_watermark: datetime | None
    # cleaning.finishedAt of the run the model was trained on; a different value means stale data.
    cleaning_finished_at: datetime


def _to_iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


def _from_iso(value: str | None) -> datetime | None:
    return datetime.fromisoformat(value) if value else None


def load(model_dir: Path, cleaning_finished_at: datetime) -> Model | None:
    """Returns the stored model only if it was trained on the current cleaning run."""
    path = model_dir / _MODEL_FILE
    if not path.exists():
        return None
    raw = json.loads(path.read_text())
    model = Model(
        version=raw["version"],
        trained_at=datetime.fromisoformat(raw["trainedAt"]),
        data_watermark=_from_iso(raw["dataWatermark"]),
        cleaning_finished_at=datetime.fromisoformat(raw["cleaningFinishedAt"]),
    )
    return model if model.cleaning_finished_at == cleaning_finished_at else None


def _save(model_dir: Path, model: Model) -> None:
    path = model_dir / _MODEL_FILE
    tmp = path.with_suffix(".tmp")
    tmp.write_text(
        json.dumps(
            {
                "version": model.version,
                "trainedAt": _to_iso(model.trained_at),
                "dataWatermark": _to_iso(model.data_watermark),
                "cleaningFinishedAt": _to_iso(model.cleaning_finished_at),
            }
        )
    )
    os.replace(tmp, path)


def train(db: Database, model_dir: Path, cleaning_finished_at: datetime, stub_delay_s: float) -> Model:
    """Stub: waits, then stores a placeholder model. The real training replaces the body."""
    latest = db.reviews.find_one({}, {"date": 1}, sort=[("date", DESCENDING)])
    time.sleep(stub_delay_s)
    trained_at = datetime.now(timezone.utc)
    model = Model(
        version=f"stub-{trained_at:%Y%m%d%H%M%S}",
        trained_at=trained_at,
        data_watermark=latest["date"] if latest else None,
        cleaning_finished_at=cleaning_finished_at,
    )
    _save(model_dir, model)
    return model
