import logging
import os
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

import joblib
import pandas as pd
from pymongo.database import Database

from . import data
from .collaborative import Collaborative, from_svd, train_svd
from .config import Settings
from .content import Content, build_content, compute_similar, make_content
from .hybrid import recommend

logger = logging.getLogger(__name__)

_MODEL_FILE = "model.joblib"
# Bumped when the stored model or what it serves changes: a model of another format is retrained.
# 2: tops reranked with MMR, reasons by component, similar capped by saga or director.
# 3: reasons with content links first; the SVD only explains a movie without one.
_FORMAT = 3


@dataclass(frozen=True)
class Model:
    version: str
    trained_at: datetime
    # Reviews with createdAt after this instant are not in the trained model (see docs/contratos.md).
    data_watermark: datetime
    # cleaning.finishedAt of the run the model was trained on; a different value means stale data.
    cleaning_finished_at: datetime
    review_count: int
    content: Content
    collaborative: Collaborative
    similar: dict[str, list[dict]]
    # Ready-to-serve responses. The refresh loop replaces single entries (one atomic dict store each).
    user_tops: dict[str, list[dict]]


def recommend_from_db(model: Model, db: Database, settings: Settings, user_id: str) -> list[dict]:
    """Current top of one user from their reviews in Mongo, with the model's learned factors."""
    ratings = data.load_user_reviews(db, user_id)
    return recommend(
        model.content, model.collaborative, settings.hybrid_weights, user_id, ratings, mmr_lambda=settings.mmr_lambda
    )


def _user_tops(content: Content, collaborative: Collaborative, settings: Settings, reviews: pd.DataFrame) -> dict:
    by_user = dict(tuple(reviews.groupby("user_id")))
    empty = reviews.iloc[0:0]
    return {
        user_id: recommend(
            content,
            collaborative,
            settings.hybrid_weights,
            user_id,
            by_user.get(user_id, empty),
            mmr_lambda=settings.mmr_lambda,
        )
        for user_id in data.USER_IDS
    }


def train(db: Database, settings: Settings, cleaning_finished_at: datetime) -> Model:
    # Taken before reading: every review persisted up to here is in the snapshot below.
    watermark = datetime.now(timezone.utc)
    started = time.perf_counter()
    timings: dict[str, int] = {}

    def lap(stage: str, since: float) -> float:
        now = time.perf_counter()
        timings[stage] = round((now - since) * 1000)
        return now

    t = started
    movies = data.load_movies(db)
    reviews = data.load_reviews(db)
    t = lap("load", t)
    content = build_content(movies)
    t = lap("tfidf", t)
    similar = compute_similar(content, settings.similar_weights, settings.similar_max_per_group)
    t = lap("similar", t)
    collaborative = from_svd(train_svd(reviews, settings.svd), content.index)
    t = lap("svd", t)
    user_tops = _user_tops(content, collaborative, settings, reviews)
    lap("user_tops", t)

    trained_at = datetime.now(timezone.utc)
    model = Model(
        version=f"hibrido-{trained_at:%Y%m%d%H%M%S}",
        trained_at=trained_at,
        data_watermark=watermark,
        cleaning_finished_at=cleaning_finished_at,
        review_count=len(reviews),
        content=content,
        collaborative=collaborative,
        similar=similar,
        user_tops=user_tops,
    )
    _save(settings.model_dir, model)
    logger.info(
        "Training finished",
        extra={
            "modelVersion": model.version,
            "movies": len(movies),
            "reviews": len(reviews),
            "vocabulary": len(content.vectorizer.vocabulary_),
            "durationMs": round((time.perf_counter() - started) * 1000),
            "stagesMs": timings,
        },
    )
    return model


def _save(model_dir: Path, model: Model) -> None:
    path = model_dir / _MODEL_FILE
    tmp = path.with_suffix(".tmp")
    joblib.dump(
        {
            "meta": {
                "format": _FORMAT,
                "modelVersion": model.version,
                "trainedAt": model.trained_at,
                "dataWatermark": model.data_watermark,
                "cleaningFinishedAt": model.cleaning_finished_at,
                "reviewCount": model.review_count,
            },
            "vectorizer": model.content.vectorizer,
            "tfidf": model.content.tfidf,
            "movieIds": model.content.movie_ids,
            "wrNorm": model.content.wr_norm,
            "directors": model.content.directors,
            "cast": model.content.cast,
            "sagas": model.content.sagas,
            "similar": model.similar,
            "userTops": model.user_tops,
            "svd": model.collaborative.svd,
        },
        tmp,
    )
    os.replace(tmp, path)


def load(model_dir: Path, cleaning_finished_at: datetime) -> Model | None:
    """Returns the stored model only if it has the current format and was trained on the current cleaning run."""
    path = model_dir / _MODEL_FILE
    if not path.exists():
        return None
    raw = joblib.load(path)
    meta = raw["meta"]
    if meta.get("format") != _FORMAT or meta["cleaningFinishedAt"] != cleaning_finished_at:
        return None
    content = make_content(
        raw["vectorizer"], raw["tfidf"], raw["movieIds"], raw["wrNorm"], raw["directors"], raw["cast"], raw["sagas"]
    )
    return Model(
        version=meta["modelVersion"],
        trained_at=meta["trainedAt"],
        data_watermark=meta["dataWatermark"],
        cleaning_finished_at=meta["cleaningFinishedAt"],
        review_count=meta["reviewCount"],
        content=content,
        collaborative=from_svd(raw["svd"], content.index),
        similar=raw["similar"],
        user_tops=raw["userTops"],
    )
