"""Reads of the cleaned `movies` and `reviews` collections (guarantees in docs/contratos.md)."""

from datetime import datetime

import pandas as pd
from pymongo.database import Database

# The user universe of the dataset: usr_0001 … usr_2000.
USER_IDS = [f"usr_{n:04d}" for n in range(1, 2001)]

# Reviews used for personalization: identified users and an integer 1–5 rating (LLM-imputed included).
TRAINABLE_REVIEW = {"user_id": {"$type": "string"}, "rating": {"$in": [1, 2, 3, 4, 5]}}

_MOVIE_FIELDS = {
    "title": 1,
    "year": 1,
    "genres": 1,
    "directors": 1,
    "cast": 1,
    "plot": 1,
    "imdb.rating": 1,
    "imdb.votes": 1,
}
_REVIEW_FIELDS = {"_id": 0, "user_id": 1, "movie_id": 1, "rating": 1}


def load_movies(db: Database) -> pd.DataFrame:
    rows = []
    for doc in db.movies.find({}, _MOVIE_FIELDS):
        imdb = doc.get("imdb") or {}
        rows.append(
            {
                "movie_id": str(doc["_id"]),
                "title": doc.get("title"),
                "year": doc.get("year"),
                "genres": doc.get("genres") or [],
                "directors": doc.get("directors") or [],
                "cast": doc.get("cast") or [],
                "plot": doc.get("plot") or "",
                "imdb_rating": imdb.get("rating"),
                "imdb_votes": imdb.get("votes"),
            }
        )
    return pd.DataFrame(rows)


def _to_frame(cursor) -> pd.DataFrame:
    rows = [{"user_id": d["user_id"], "movie_id": str(d["movie_id"]), "rating": int(d["rating"])} for d in cursor]
    return pd.DataFrame(rows, columns=["user_id", "movie_id", "rating"])


def load_reviews(db: Database) -> pd.DataFrame:
    return _to_frame(db.reviews.find(TRAINABLE_REVIEW, _REVIEW_FIELDS))


def load_user_reviews(db: Database, user_id: str) -> pd.DataFrame:
    return _to_frame(db.reviews.find({**TRAINABLE_REVIEW, "user_id": user_id}, _REVIEW_FIELDS))


def new_reviews_since(db: Database, watermark: datetime) -> list[dict]:
    """Trainable reviews persisted by the ingesta-worker after `watermark` (field `createdAt`)."""
    return list(
        db.reviews.find(
            {**TRAINABLE_REVIEW, "createdAt": {"$gt": watermark}},
            {"_id": 0, "user_id": 1, "createdAt": 1},
        )
    )


def count_reviews_since(db: Database, watermark: datetime) -> int:
    return db.reviews.count_documents({**TRAINABLE_REVIEW, "createdAt": {"$gt": watermark}})


def ensure_created_at_index(db: Database) -> None:
    # Partial: the dataset's reviews have no createdAt, only the ones the ingesta-worker persists.
    db.reviews.create_index(
        "createdAt",
        name="createdAt_1",
        partialFilterExpression={"createdAt": {"$exists": True}},
    )
