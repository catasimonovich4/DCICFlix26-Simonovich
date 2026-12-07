"""Hybrid "Recomendadas para vos": SVD + content profile + quality, reranked with MMR, with the reason of each item."""

import numpy as np
import pandas as pd
from scipy import sparse

from .collaborative import Collaborative
from .config import HybridWeights
from .content import Content, min_max

TOP_RECOMMENDATIONS = 20
_SVD_CANDIDATES = 200
_CONTENT_CANDIDATES = 200
_QUALITY_CANDIDATES = 50
# MMR reorders the best candidates by hybrid score only: further down the relevance is too low
# for diversity to bring them back, and the pairwise similarities stay a small dense block.
_MMR_POOL = 100
# Every personal list starts as if it already held the global top by weighted rating: those hits
# are left to "Popular entre todos", and what resembles them pays the MMR redundancy penalty. Plain
# MMR alone favours them, since they look like nothing else in a list built around one taste.
MMR_SEED = 10
# Below this cosine similarity no rated movie "explains" a recommendation.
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


def mmr(
    relevance: np.ndarray,
    vectors: sparse.csr_matrix,
    mmr_lambda: float,
    limit: int,
    seed: sparse.csr_matrix | None = None,
) -> np.ndarray:
    """Maximal Marginal Relevance: positions of `limit` items, each step taking the one that maximizes
    λ·relevance − (1−λ)·max cosine similarity to the items already taken (and to the `seed` rows,
    taken beforehand but not returned). λ = 1 keeps the relevance order."""
    limit = min(limit, len(relevance))
    similarity = (vectors @ vectors.T).toarray()
    if seed is None or seed.shape[0] == 0:
        closest = np.zeros(len(relevance))
    else:
        closest = (vectors @ seed.T).toarray().max(axis=1)
    available = np.ones(len(relevance), dtype=bool)
    chosen: list[int] = []
    for _ in range(limit):
        gain = np.where(available, mmr_lambda * relevance - (1 - mmr_lambda) * closest, -np.inf)
        pick = int(np.argmax(gain))  # first maximum: ties keep the relevance order
        chosen.append(pick)
        available[pick] = False
        closest = np.maximum(closest, similarity[pick])
    return np.array(chosen, dtype=np.int64)


def popular(content: Content, mmr_lambda: float, limit: int = TOP_RECOMMENDATIONS) -> list[dict]:
    """Top by weighted rating, diversified with MMR: what a valid user without reviews receives."""
    pool = content.top_wr[:_MMR_POOL]
    best = pool[mmr(content.wr_norm[pool], content.tfidf[pool], mmr_lambda, limit)]
    return [
        {"movieId": content.movie_ids[row], "score": round(float(content.wr_norm[row]), 4), "reason": {"type": "popular"}}
        for row in best
    ]


def choose_reason(
    content: Content, row: int, reviewed: bool, references: np.ndarray, svd: float, similarity: float, quality: float
) -> dict:
    """Picks the explanation from the part that lifted the movie most and what it shares with the
    liked movies in `references` (most similar first). See `reason` in docs/contratos.md."""
    if not reviewed:
        # Nobody reviewed it, so the SVD knows nothing of it: it came by content or by quality.
        if similarity > quality and references.size:
            return {"type": "joya_poco_vista", "movieId": content.movie_ids[references[0]]}
        return {"type": "popular"}
    if svd >= max(similarity, quality):
        return {"type": "gustos_parecidos"}
    if similarity <= quality or references.size == 0:
        return {"type": "popular"}
    for ref in references:
        shared = [name for name in content.directors[row] if name in content.directors[ref]]
        if shared:
            return {"type": "mismo_director", "movieId": content.movie_ids[ref], "director": shared[0]}
    for ref in references:
        shared = [name for name in content.cast[row] if name in content.cast[ref]]
        if shared:
            return {"type": "mismo_actor", "movieId": content.movie_ids[ref], "actor": shared[0]}
    return {"type": "porque_te_gusto", "movieId": content.movie_ids[references[0]]}


def recommend(
    content: Content,
    collaborative: Collaborative,
    weights: HybridWeights,
    user_id: str,
    ratings: pd.DataFrame,
    limit: int = TOP_RECOMMENDATIONS,
    *,
    mmr_lambda: float,
    mmr_seed: int = MMR_SEED,
) -> list[dict]:
    """Top `limit` for a user from their ratings (columns movie_id, rating); excludes reviewed movies."""
    reviewed, values = rated(content, ratings)
    if reviewed.size == 0:
        return popular(content, mmr_lambda, limit)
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
    parts = np.column_stack(
        [
            weights.svd * min_max(svd[candidates]),
            weights.content * min_max(similarity[candidates]),
            weights.quality * min_max(content.wr_norm[candidates]),
        ]
    )
    score = parts.sum(axis=1)
    pool = np.argsort(-score, kind="stable")[:_MMR_POOL]
    seed = content.tfidf[content.top_wr[:mmr_seed]]
    order = pool[mmr(score[pool], content.tfidf[candidates[pool]], mmr_lambda, limit, seed)]
    best = candidates[order]

    # What lifted each movie above the other candidates: each part minus its mean among them.
    lift = parts[order] - parts.mean(axis=0)
    liked_similarity = (content.tfidf[liked] @ content.tfidf[best].T).toarray()
    items = []
    for col, row in enumerate(best):
        sims = liked_similarity[:, col]
        close = np.flatnonzero(sims >= _MIN_REASON_SIMILARITY)
        references = liked[close[np.argsort(-sims[close], kind="stable")]]
        reason = choose_reason(content, int(row), bool(collaborative.reviewed[row]), references, *lift[col])
        items.append({"movieId": content.movie_ids[row], "score": round(float(score[order[col]]), 4), "reason": reason})
    return items
