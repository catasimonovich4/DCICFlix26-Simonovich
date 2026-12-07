"""Content-based part: TF-IDF over a per-movie "soup", IMDb weighted rating and similar movies."""

import re
from collections import Counter
from dataclasses import dataclass

import numpy as np
import pandas as pd
from scipy import sparse
from sklearn.feature_extraction.text import TfidfVectorizer

from .config import SimilarWeights

TOP_SIMILAR = 20
# Similar movies are reranked with the quality term among this many nearest neighbours only:
# over the whole catalog a well-rated but unrelated movie could outrank a weak true match.
_SIMILAR_POOL = 100
# Rows of the similarity product computed at once; bounds the dense block to ~40 MB (float32).
_BLOCK_ROWS = 500
_TOP_CAST = 3
_NON_WORD = re.compile(r"\W+")
# Saga key: the title up to its subtitle ("The Godfather: Part II", "Harry Potter and the …",
# "Star Wars: Episode IV - …") without a trailing sequel number ("Rocky III", "Toy Story 2").
_SUBTITLE = re.compile(r":|\s+[-–—]\s+|\s+and\s+the\s+", re.IGNORECASE)
_SEQUEL = re.compile(r"(?:\s+(?:part|chapter|episode|vol\.?|volume))?\s+(?:\d+|[ivx]+)$", re.IGNORECASE)


@dataclass(frozen=True)
class Content:
    vectorizer: TfidfVectorizer
    tfidf: sparse.csr_matrix  # one L2-normalized row per movie
    movie_ids: list[str]
    index: dict[str, int]  # movie_id -> row
    wr_norm: np.ndarray  # weighted rating scaled to [0, 1]
    top_wr: np.ndarray  # rows sorted by weighted rating, best first
    directors: list[list[str]]
    cast: list[list[str]]
    sagas: list[str]  # saga_key of each title; the movie id when it has none


def _token(name: str) -> str:
    """'Christopher Nolan' -> 'ChristopherNolan', 'Sci-Fi' -> 'SciFi': one token per name."""
    return _NON_WORD.sub("", name)


def saga_key(title: str) -> str:
    """'The Godfather: Part II' -> 'the godfather', 'Rocky III' -> 'rocky' (a heuristic, no saga field)."""
    base = _SEQUEL.sub("", _SUBTITLE.split(title, maxsplit=1)[0].strip())
    return " ".join(_NON_WORD.sub(" ", base.lower()).split())


def _soup(movie: pd.Series) -> str:
    genres = [_token(g) for g in movie["genres"]]
    people = [_token(p) for p in movie["directors"]] + [_token(p) for p in movie["cast"][:_TOP_CAST]]
    # Genres twice: they weigh more than any single person or plot word.
    return " ".join(genres + genres + people + [movie["plot"]])


def weighted_rating(movies: pd.DataFrame) -> np.ndarray:
    """IMDb formula WR = v/(v+m)·R + m/(v+m)·C; movies without R or v get C."""
    rating = movies["imdb_rating"].astype("float64")
    votes = movies["imdb_votes"].astype("float64")
    c = float(rating.mean())
    m = float(votes.quantile(0.8))
    wr = (votes / (votes + m)) * rating + (m / (votes + m)) * c
    return wr.fillna(c).to_numpy()


def min_max(values: np.ndarray) -> np.ndarray:
    low, high = float(values.min()), float(values.max())
    if high == low:
        return np.zeros_like(values, dtype=np.float64)
    return (values - low) / (high - low)


def make_content(
    vectorizer: TfidfVectorizer,
    tfidf: sparse.csr_matrix,
    movie_ids: list[str],
    wr_norm: np.ndarray,
    directors: list[list[str]],
    cast: list[list[str]],
    sagas: list[str],
) -> Content:
    """Assembles Content from its stored parts, deriving the lookup structures."""
    return Content(
        vectorizer=vectorizer,
        tfidf=tfidf,
        movie_ids=movie_ids,
        index={movie_id: row for row, movie_id in enumerate(movie_ids)},
        wr_norm=wr_norm,
        top_wr=np.argsort(-wr_norm, kind="stable"),
        directors=directors,
        cast=cast,
        sagas=sagas,
    )


def build_content(movies: pd.DataFrame) -> Content:
    vectorizer = TfidfVectorizer(stop_words="english", min_df=2, norm="l2", dtype=np.float32)
    tfidf = vectorizer.fit_transform(movies.apply(_soup, axis=1)).tocsr()
    return make_content(
        vectorizer,
        tfidf,
        movies["movie_id"].tolist(),
        min_max(weighted_rating(movies)),
        [list(people) for people in movies["directors"]],
        [list(people) for people in movies["cast"]],
        [(saga_key(title) if title else "") or movie_id for title, movie_id in zip(movies["title"], movies["movie_id"])],
    )


def cap_groups(content: Content, ranked: np.ndarray, max_per_group: int, limit: int) -> np.ndarray:
    """First `limit` rows of `ranked` keeping at most `max_per_group` of one saga or one director."""
    counts: Counter[str] = Counter()
    kept: list[int] = []
    for row in ranked:
        groups = [f"saga:{content.sagas[row]}"] + [f"director:{name}" for name in content.directors[row]]
        if any(counts[group] >= max_per_group for group in groups):
            continue
        counts.update(groups)
        kept.append(int(row))
        if len(kept) == limit:
            break
    return np.array(kept, dtype=np.int64)


def compute_similar(content: Content, weights: SimilarWeights, max_per_group: int) -> dict[str, list[dict]]:
    """Top 20 per movie by w_sim·cosine + w_q·WR_norm, block by block (never the full n×n matrix),
    with at most `max_per_group` movies of the same saga or director."""
    tfidf, ids, wr_norm = content.tfidf, content.movie_ids, content.wr_norm
    transposed = tfidf.T.tocsc()
    pool_size = min(_SIMILAR_POOL, tfidf.shape[0] - 1)
    similar: dict[str, list[dict]] = {}
    for start in range(0, tfidf.shape[0], _BLOCK_ROWS):
        block = (tfidf[start : start + _BLOCK_ROWS] @ transposed).toarray()
        for offset, sims in enumerate(block):
            row = start + offset
            sims[row] = -1.0  # never similar to itself
            pool = np.argpartition(-sims, pool_size - 1)[:pool_size]
            scores = weights.similarity * sims[pool] + weights.quality * wr_norm[pool]
            best = cap_groups(content, pool[np.argsort(-scores, kind="stable")], max_per_group, TOP_SIMILAR)
            final = weights.similarity * sims[best] + weights.quality * wr_norm[best]
            similar[ids[row]] = [
                {"movieId": ids[other], "score": round(float(score), 4)} for other, score in zip(best, final)
            ]
    return similar
