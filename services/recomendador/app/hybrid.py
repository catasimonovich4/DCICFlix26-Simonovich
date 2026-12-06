"""Hybrid "Recomendadas para vos": SVD + content profile + quality, with the reason of each item."""

import numpy as np
import pandas as pd

from .collaborative import Collaborative
from .config import HybridWeights
from .content import Content, min_max

TOP_RECOMMENDATIONS = 20
_SVD_CANDIDATES = 200
_CONTENT_CANDIDATES = 200
_QUALITY_CANDIDATES = 50
# Below this cosine similarity no rated movie "explains" a recommendation: the reason is "popular".
_MIN_REASON_SIMILARITY = 0.1


def _top(scores: np.ndarray, allowed: np.ndarray, k: int) -> np.ndarray:
    masked = np.where(allowed, scores, -np.inf)
    k = min(k, int(allowed.sum()))
    if k == 0:
        return np.empty(0, dtype=np.int64)
    return np.argpartition(-masked, k - 1)[:k]


def rated(content: Content, ratings: pd.DataFrame) -> tuple[np.ndarray, np.ndarray]:
    """Catalog rows and ratings of a user's reviews (columns movie_id, rating)."""
    pairs = [(content.index[m], r) for m, r in zip(ratings["movie_id"], ratings["rating"]) if m in content.index]
    if not pairs:
        return np.empty(0, dtype=np.int64), np.empty(0)
    rows, values = zip(*pairs)
    return np.array(rows, dtype=np.int64), np.array(values, dtype=np.float64)


def liked_rows(rows: np.ndarray, values: np.ndarray) -> np.ndarray:
    """Movies rated 4–5; if none, those rated at or above the user's own average."""
    liked = rows[values >= 4]
    if liked.size == 0 and values.size:
        liked = rows[values >= values.mean()]
    return liked


def content_scores(content: Content, liked: np.ndarray) -> np.ndarray:
    """Cosine similarity of every movie to the user profile (mean TF-IDF vector of liked movies)."""
    if liked.size == 0:
        return np.zeros(len(content.movie_ids))
    profile = np.asarray(content.tfidf[liked].mean(axis=0)).ravel()
    norm = np.linalg.norm(profile)
    if norm == 0:
        return np.zeros(len(content.movie_ids))
    return content.tfidf @ (profile / norm)


def popular(content: Content, limit: int = TOP_RECOMMENDATIONS) -> list[dict]:
    """Top by weighted rating: what a valid user without reviews receives."""
    return [
        {
            "movieId": content.movie_ids[row],
            "score": round(float(content.wr_norm[row]), 4),
            "reason": {"type": "popular"},
        }
        for row in content.top_wr[:limit]
    ]


def _reasons(content: Content, liked: np.ndarray, recommended: np.ndarray) -> list[dict]:
    if liked.size == 0:
        return [{"type": "popular"}] * len(recommended)
    sims = (content.tfidf[liked] @ content.tfidf[recommended].T).toarray()
    best = sims.argmax(axis=0)
    return [
        {"type": "porque_te_gusto", "movieId": content.movie_ids[liked[best[col]]]}
        if sims[best[col], col] >= _MIN_REASON_SIMILARITY
        else {"type": "popular"}
        for col in range(len(recommended))
    ]


def recommend(
    content: Content,
    collaborative: Collaborative,
    weights: HybridWeights,
    user_id: str,
    ratings: pd.DataFrame,
    limit: int = TOP_RECOMMENDATIONS,
) -> list[dict]:
    """Top `limit` for a user from their ratings (columns movie_id, rating); excludes reviewed movies."""
    reviewed, values = rated(content, ratings)
    if reviewed.size == 0:
        return popular(content, limit)
    allowed = np.ones(len(content.movie_ids), dtype=bool)
    allowed[reviewed] = False

    liked = liked_rows(reviewed, values)
    svd = collaborative.scores(user_id)
    similarity = content_scores(content, liked)
    candidates = np.unique(
        np.concatenate(
            [
                _top(svd, allowed, _SVD_CANDIDATES),
                _top(similarity, allowed, _CONTENT_CANDIDATES),
                content.top_wr[allowed[content.top_wr]][:_QUALITY_CANDIDATES],
            ]
        )
    )
    if candidates.size == 0:
        return []
    score = (
        weights.svd * min_max(svd[candidates])
        + weights.content * min_max(similarity[candidates])
        + weights.quality * min_max(content.wr_norm[candidates])
    )
    order = np.argsort(-score, kind="stable")[:limit]
    best = candidates[order]
    return [
        {"movieId": content.movie_ids[row], "score": round(float(s), 4), "reason": reason}
        for row, s, reason in zip(best, score[order], _reasons(content, liked, best))
    ]
