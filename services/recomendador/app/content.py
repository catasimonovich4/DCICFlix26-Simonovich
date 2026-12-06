"""Content-based part: TF-IDF over a per-movie "soup", IMDb weighted rating and similar movies."""

import re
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


@dataclass(frozen=True)
class Content:
    vectorizer: TfidfVectorizer
    tfidf: sparse.csr_matrix  # one L2-normalized row per movie
    movie_ids: list[str]
    index: dict[str, int]  # movie_id -> row
    wr_norm: np.ndarray  # weighted rating scaled to [0, 1]
    top_wr: np.ndarray  # rows sorted by weighted rating, best first


def _token(name: str) -> str:
    """'Christopher Nolan' -> 'ChristopherNolan', 'Sci-Fi' -> 'SciFi': one token per name."""
    return _NON_WORD.sub("", name)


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
    vectorizer: TfidfVectorizer, tfidf: sparse.csr_matrix, movie_ids: list[str], wr_norm: np.ndarray
) -> Content:
    """Assembles Content from its stored parts, deriving the lookup structures."""
    return Content(
        vectorizer=vectorizer,
        tfidf=tfidf,
        movie_ids=movie_ids,
        index={movie_id: row for row, movie_id in enumerate(movie_ids)},
        wr_norm=wr_norm,
        top_wr=np.argsort(-wr_norm, kind="stable"),
    )


def build_content(movies: pd.DataFrame) -> Content:
    vectorizer = TfidfVectorizer(stop_words="english", min_df=2, norm="l2", dtype=np.float32)
    tfidf = vectorizer.fit_transform(movies.apply(_soup, axis=1)).tocsr()
    return make_content(vectorizer, tfidf, movies["movie_id"].tolist(), min_max(weighted_rating(movies)))


def compute_similar(content: Content, weights: SimilarWeights) -> dict[str, list[dict]]:
    """Top 20 per movie by w_sim·cosine + w_q·WR_norm, block by block (never the full n×n matrix)."""
    tfidf, ids, wr_norm = content.tfidf, content.movie_ids, content.wr_norm
    transposed = tfidf.T.tocsc()
    similar: dict[str, list[dict]] = {}
    for start in range(0, tfidf.shape[0], _BLOCK_ROWS):
        block = (tfidf[start : start + _BLOCK_ROWS] @ transposed).toarray()
        for offset, sims in enumerate(block):
            row = start + offset
            sims[row] = -1.0  # never similar to itself
            pool = np.argpartition(-sims, _SIMILAR_POOL)[:_SIMILAR_POOL]
            scores = weights.similarity * sims[pool] + weights.quality * wr_norm[pool]
            best = pool[np.argsort(-scores, kind="stable")[:TOP_SIMILAR]]
            final = weights.similarity * sims[best] + weights.quality * wr_norm[best]
            similar[ids[row]] = [
                {"movieId": ids[other], "score": round(float(score), 4)} for other, score in zip(best, final)
            ]
    return similar
