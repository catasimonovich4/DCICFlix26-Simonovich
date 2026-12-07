"""Hybrid recommender on a six-movie catalog built in the test (no Mongo, no saved model)."""

import numpy as np
import pandas as pd
import pytest

from app.collaborative import from_svd, train_svd
from app.config import HybridWeights, SvdParams
from app.content import build_content, min_max, weighted_rating
from app.hybrid import popular, recommend as hybrid_recommend

MOVIES = pd.DataFrame(
    [
        # movie_id, genres, directors, plot, imdb_rating, imdb_votes
        ("inception", ["Action", "Sci-Fi"], ["Christopher Nolan"], "dream heist space", 8.8, 2_000_000),
        ("interstellar", ["Action", "Sci-Fi"], ["Christopher Nolan"], "space time dream", 8.6, 1_800_000),
        ("heat", ["Action", "Crime"], ["Michael Mann"], "heist city crime", 8.3, 600_000),
        ("before-sunrise", ["Drama", "Romance"], ["Richard Linklater"], "love train talk", 8.1, 300_000),
        ("before-sunset", ["Drama", "Romance"], ["Richard Linklater"], "love city talk", 8.1, 250_000),
        ("unknown-drama", ["Drama"], ["Nobody Famous"], "family love", None, None),
    ],
    columns=["movie_id", "genres", "directors", "plot", "imdb_rating", "imdb_votes"],
).assign(title=lambda df: df["movie_id"], year=2000, cast=[[] for _ in range(6)])

WEIGHTS = HybridWeights(svd=0.5, content=0.35, quality=0.15)


def recommend(*args, **kwargs):
    """The hybrid without the MMR rerank (λ = 1): scores in descending order (MMR: test_diversity.py)."""
    return hybrid_recommend(*args, mmr_lambda=1.0, **kwargs)


class FixedScores:
    """Stands in for the SVD part: the same predicted rating for every user."""

    def __init__(self, scores: list[float]):
        self._scores = np.array(scores)
        self.reviewed = np.ones(len(scores), dtype=bool)

    def scores(self, user_id: str) -> np.ndarray:
        return self._scores


def ratings(*pairs: tuple[str, int]) -> pd.DataFrame:
    return pd.DataFrame(pairs, columns=["movie_id", "rating"])


@pytest.fixture(scope="module")
def content():
    return build_content(MOVIES)


def test_weighted_rating_follows_the_imdb_formula():
    movies = pd.DataFrame({"imdb_rating": [8.0, 6.0, None], "imdb_votes": [1000, 100, None]})
    c = 7.0  # mean rating
    m = 100 + 0.8 * (1000 - 100)  # 80th percentile of the votes
    expected = [
        1000 / (1000 + m) * 8.0 + m / (1000 + m) * c,
        100 / (100 + m) * 6.0 + m / (100 + m) * c,
        c,  # no rating or votes: the mean
    ]
    assert weighted_rating(movies) == pytest.approx(expected)


def test_min_max_scales_to_unit_range_and_handles_constants():
    assert min_max(np.array([2.0, 4.0, 6.0])) == pytest.approx([0.0, 0.5, 1.0])
    assert min_max(np.array([3.0, 3.0])) == pytest.approx([0.0, 0.0])


def test_user_without_reviews_gets_the_popular_fallback(content):
    result = recommend(content, FixedScores([5.0] * 6), WEIGHTS, "usr_0001", ratings())
    assert result == popular(content, 1.0, 20)
    assert [item["reason"] for item in result] == [{"type": "popular"}] * 6
    # Best weighted rating first.
    assert result[0]["movieId"] == "inception"
    assert [item["score"] for item in result] == sorted((item["score"] for item in result), reverse=True)


def test_reviews_of_movies_outside_the_catalog_also_fall_back(content):
    result = recommend(content, FixedScores([5.0] * 6), WEIGHTS, "usr_0001", ratings(("deleted-movie", 5)))
    assert result == popular(content, 1.0, 20)


def test_reviewed_movies_are_never_recommended(content):
    seen = ratings(("inception", 5), ("before-sunrise", 2), ("heat", 4))
    result = recommend(content, FixedScores([5.0, 1.0, 5.0, 1.0, 1.0, 1.0]), WEIGHTS, "usr_0001", seen)
    ids = [item["movieId"] for item in result]
    assert set(ids) == {"interstellar", "before-sunset", "unknown-drama"}


def test_score_is_the_weighted_sum_of_the_normalized_parts(content):
    svd = [4.0, 3.0, 2.0, 1.0, 5.0, 2.5]
    result = recommend(content, FixedScores(svd), WEIGHTS, "usr_0001", ratings(("inception", 5)))

    # With six movies every unseen one is a candidate: rows 1–5.
    candidates = np.arange(1, 6)
    profile = content.tfidf[[0]].toarray().ravel()
    similarity = content.tfidf[candidates] @ (profile / np.linalg.norm(profile))
    expected = (
        WEIGHTS.svd * min_max(np.array(svd)[candidates])
        + WEIGHTS.content * min_max(similarity)
        + WEIGHTS.quality * min_max(content.wr_norm[candidates])
    )
    by_id = {content.movie_ids[row]: score for row, score in zip(candidates, expected)}
    assert {item["movieId"]: item["score"] for item in result} == {k: pytest.approx(v, abs=1e-4) for k, v in by_id.items()}
    assert [item["score"] for item in result] == sorted((item["score"] for item in result), reverse=True)


@pytest.mark.parametrize(
    ("weights", "first"),
    [
        (HybridWeights(svd=1, content=0, quality=0), "before-sunset"),  # highest SVD score
        (HybridWeights(svd=0, content=1, quality=0), "interstellar"),  # closest to Inception
        (HybridWeights(svd=0, content=0, quality=1), "interstellar"),  # best weighted rating left
    ],
)
def test_each_weight_drives_the_ranking_on_its_own(content, weights, first):
    svd = FixedScores([1.0, 1.0, 2.0, 1.0, 5.0, 1.0])
    result = recommend(content, svd, weights, "usr_0001", ratings(("inception", 5)))
    assert result[0]["movieId"] == first


def test_reason_names_the_liked_movie_that_explains_the_recommendation(content):
    result = recommend(content, FixedScores([3.0] * 6), WEIGHTS, "usr_0001", ratings(("inception", 5), ("before-sunrise", 1)))
    reasons = {item["movieId"]: item["reason"] for item in result}
    # Same SVD score for all: the content part lifts Interstellar, which shares its director with Inception.
    assert reasons["interstellar"] == {"type": "mismo_director", "movieId": "inception", "director": "Christopher Nolan"}
    # Only movies rated 4–5 explain a recommendation: nothing is "because you liked" Before Sunrise.
    assert all(reason.get("movieId") != "before-sunrise" for reason in reasons.values())


def test_trained_svd_scores_every_catalog_movie_and_knows_its_users(content):
    reviews = pd.DataFrame(
        [
            ("usr_0001", "inception", 5),
            ("usr_0001", "interstellar", 5),
            ("usr_0001", "before-sunrise", 1),
            ("usr_0002", "before-sunrise", 5),
            ("usr_0002", "before-sunset", 5),
            ("usr_0002", "inception", 2),
        ],
        columns=["user_id", "movie_id", "rating"],
    )
    collaborative = from_svd(train_svd(reviews, SvdParams(n_factors=2, n_epochs=20, reg_all=0.05)), content.index)

    assert collaborative.scores("usr_0001").shape == (6,)
    # An unknown user only gets the global mean.
    assert collaborative.scores("usr_9999") == pytest.approx([reviews["rating"].mean()] * 6)

    seen = reviews[reviews["user_id"] == "usr_0001"][["movie_id", "rating"]]
    result = recommend(content, collaborative, WEIGHTS, "usr_0001", seen)
    assert {item["movieId"] for item in result} == {"heat", "before-sunset", "unknown-drama"}
