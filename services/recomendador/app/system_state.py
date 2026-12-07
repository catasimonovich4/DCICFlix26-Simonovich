"""Reads and writes of the `system_state` document. Shape and write ownership: docs/contratos.md."""

from datetime import datetime, timezone
from typing import Any

from pymongo.database import Database

from .model import Model

_STATE_ID = "global"


def read_cleaning(db: Database) -> dict[str, Any]:
    state = db.system_state.find_one({"_id": _STATE_ID}, {"cleaning": 1}) or {}
    return state.get("cleaning") or {}


def _update(db: Database, fields: dict[str, Any]) -> None:
    fields["updatedAt"] = datetime.now(timezone.utc)
    db.system_state.update_one({"_id": _STATE_ID}, {"$set": fields}, upsert=True)


def mark_waiting(db: Database) -> None:
    _update(db, {"recommender.status": "esperando"})


def mark_training(db: Database) -> None:
    # Cleaning is already finished here; on a retrain (lost model) the phase must stop saying "listo".
    _update(db, {"recommender.status": "entrenando", "phase": "indexando"})


def mark_ready(db: Database, model: Model) -> None:
    _update(
        db,
        {
            "recommender.status": "listo",
            "recommender.trainedAt": model.trained_at,
            "recommender.modelVersion": model.version,
            "recommender.dataWatermark": model.data_watermark,
            "phase": "listo",
        },
    )


def mark_watermark(db: Database, watermark: datetime) -> None:
    """New reviews were folded into the served recommendations without retraining."""
    _update(db, {"recommender.dataWatermark": watermark})
