"""MMR rerank, saga/director cap of the similar movies and choice of the reason (no Mongo, no saved model)."""

import numpy as np
import pandas as pd
import pytest
from scipy import sparse

from app.config import HybridWeights, SimilarWeights
from app.content import build_content, cap_groups, compute_similar, saga_key
from app.hybrid import choose_reason, mmr, recommend

# movie_id, title, genres, directors, cast, plot, imdb_rating, imdb_votes
MOVIES = pd.DataFrame(
    [
        ("saga-1", "Space Saga", ["Sci-Fi"], ["Ann Lee"], ["Tom Ray"], "galaxy empire rebels ship", 8.0, 900_000),
        ("saga-2", "Space Saga II", ["Sci-Fi"], ["Ann Lee"], ["Tom Ray"], "galaxy empire rebels ship", 7.9, 800_000),
        ("saga-3", "Space Saga: The Return", ["Sci-Fi"], ["Bo Kim"], ["Tom Ray"], "galaxy empire rebels ship", 7.8, 700_000),
        ("saga-4", "Space Saga 4", ["Sci-Fi"], ["Cy Diaz"], ["Tom Ray"], "galaxy empire rebels ship", 7.7, 600_000),
        ("lee-1", "Harbor Lights", ["Sci-Fi"], ["Ann Lee"], ["Uma Fox"], "galaxy harbor ship crew", 7.5, 500_000),
        ("lee-2", "Quiet Orbit", ["Sci-Fi"], ["Ann Lee"], ["Vic Hale"], "galaxy orbit ship crew", 7.4, 400_000),
        ("ray-1", "Desert Run", ["Western"], ["Dee Moss"], ["Tom Ray"], "desert horse ship outlaw", 7.0, 300_000),
        ("other", "Garden Party", ["Comedy"], ["Eve Park"], ["Wes Lin"], "garden party family", 6.5, 200_000),
        ("loner", "Untitled", ["Comedy"], ["Fay Gold"], ["Xan Roe"], "garden family wedding", None, None),
    ],
    columns=["movie_id", "title", "genres", "directors", "cast", "plot", "imdb_rating", "imdb_votes"],
).assign(year=2000)


class FixedScores:
    """Stands in for the SVD part: a fixed predicted rating per movie and who has reviews."""

    def __init__(self, scores: list[float], reviewed: list[bool] | None = None):
        self._scores = np.array(scores)
        self.reviewed = np.array(reviewed if reviewed is not None else [True] * len(scores))

    def scores(self, user_id: str) -> np.ndarray:
        return self._scores


@pytest.fixture(scope="module")
def content():
    return build_content(MOVIES)


def mean_pairwise_similarity(vectors: sparse.csr_matrix) -> float:
    similarity = (vectors @ vectors.T).toarray()
    n = similarity.shape[0]
    return (similarity.sum() - np.trace(similarity)) / (n * (n - 1))


# Three near-duplicates with the best relevance, then two different items slightly below.
VECTORS = sparse.csr_matrix(
    np.array([[1, 0, 0], [1, 0.05, 0], [1, 0, 0.05], [0, 1, 0], [0, 0, 1]], dtype=np.float64)
)
VECTORS = sparse.csr_matrix(VECTORS.multiply(1 / np.sqrt(VECTORS.multiply(VECTORS).sum(axis=1))))
RELEVANCE = np.array([0.9, 0.88, 0.86, 0.8, 0.78])


def test_mmr_with_lambda_one_keeps_the_relevance_order():
    rng = np.random.default_rng(7)
    relevance = rng.random(30)
    vectors = sparse.csr_matrix(rng.random((30, 8)))
    assert mmr(relevance, vectors, 1.0, 10).tolist() == np.argsort(-relevance, kind="stable")[:10].tolist()


def test_mmr_with_a_lower_lambda_lowers_the_intra_list_similarity():
    by_relevance = mmr(RELEVANCE, VECTORS, 1.0, 3)
    diversified = mmr(RELEVANCE, VECTORS, 0.5, 3)
    assert by_relevance.tolist() == [0, 1, 2]
    # The most relevant item still goes first; the different ones replace its near-duplicates.
    assert diversified.tolist() == [0, 3, 4]
    assert mean_pairwise_similarity(VECTORS[diversified]) < mean_pairwise_similarity(VECTORS[by_relevance])


def test_mmr_seed_counts_as_already_chosen_but_is_not_returned():
    seed = VECTORS[[0]]  # e.g. the global top: what resembles it pays the redundancy penalty
    chosen = mmr(RELEVANCE, VECTORS, 0.5, 3, seed)
    assert chosen.tolist() == [3, 4, 0]
    # λ = 1 ignores the seed.
    assert mmr(RELEVANCE, VECTORS, 1.0, 3, seed).tolist() == [0, 1, 2]


def test_recommend_with_mmr_returns_a_more_diverse_top(content):
    svd = FixedScores([4.0, 4.0, 4.0, 4.0, 3.0, 3.0, 3.0, 2.0, 2.0])
    weights = HybridWeights(svd=0.5, content=0.35, quality=0.15)
    seen = pd.DataFrame([("saga-1", 5)], columns=["movie_id", "rating"])

    def top(mmr_lambda: float) -> list[int]:
        items = recommend(content, svd, weights, "usr_0001", seen, 4, mmr_lambda=mmr_lambda, mmr_seed=0)
        return [content.index[item["movieId"]] for item in items]

    plain, diversified = top(1.0), top(0.3)
    assert content.index["saga-1"] not in plain + diversified
    assert mean_pairwise_similarity(content.tfidf[diversified]) < mean_pairwise_similarity(content.tfidf[plain])


@pytest.mark.parametrize(
    ("title", "key"),
    [
        ("The Godfather: Part II", "the godfather"),
        ("Rocky III", "rocky"),
        ("Toy Story 2", "toy story"),
        ("Harry Potter and the Chamber of Secrets", "harry potter"),
        ("Star Wars: Episode IV - A New Hope", "star wars"),
        ("Back to the Future Part II", "back to the future"),
        ("Heat", "heat"),
    ],
)
def test_saga_key_strips_subtitles_and_sequel_numbers(title, key):
    assert saga_key(title) == key


def test_cap_groups_keeps_at_most_n_per_saga_and_per_director(content):
    ranked = np.array([content.index[m] for m in ["saga-2", "saga-3", "saga-4", "lee-1", "lee-2", "ray-1", "other"]])
    kept = [content.movie_ids[row] for row in cap_groups(content, ranked, 2, 10)]
    # saga-4 would be the third of the saga; lee-2 the third by Ann Lee (saga-2, lee-1, lee-2).
    assert kept == ["saga-2", "saga-3", "lee-1", "ray-1", "other"]


def test_similar_movies_respect_the_cap(content):
    similar = compute_similar(content, SimilarWeights(similarity=0.85, quality=0.15), max_per_group=1)
    ids = [item["movieId"] for item in similar["saga-1"]]
    sagas = [content.sagas[content.index[m]] for m in ids]
    directors = [name for m in ids for name in content.directors[content.index[m]]]
    assert sagas.count("space saga") <= 1
    assert all(directors.count(name) <= 1 for name in directors)
    assert "saga-1" not in ids


def rows(content, *movie_ids: str) -> np.ndarray:
    return np.array([content.index[m] for m in movie_ids], dtype=np.int64)


@pytest.mark.parametrize(
    ("movie", "liked", "close", "lift", "expected"),
    [
        # A shared director comes first, even when the SVD part lifted the movie most.
        ("lee-1", ("saga-1",), 1, (0.3, 0.1, 0.05), {"type": "mismo_director", "movieId": "saga-1", "director": "Ann Lee"}),
        # ...and even below the similarity threshold.
        ("lee-1", ("saga-1",), 0, (0.3, 0.1, 0.05), {"type": "mismo_director", "movieId": "saga-1", "director": "Ann Lee"}),
        # The director only matches a less similar liked movie: still preferred to the cast.
        ("saga-2", ("ray-1", "lee-2"), 2, (0.0, 0.2, 0.0), {"type": "mismo_director", "movieId": "lee-2", "director": "Ann Lee"}),
        # Shared actor, no shared director.
        ("ray-1", ("saga-1",), 1, (0.3, 0.1, 0.05), {"type": "mismo_actor", "movieId": "saga-1", "actor": "Tom Ray"}),
        # Nothing shared, but a liked movie is similar enough: the most similar one is the reference.
        ("other", ("loner", "saga-1"), 1, (0.5, 0.1, 0.0), {"type": "porque_te_gusto", "movieId": "loner"}),
        # No content link: the SVD explains it only if its part lifted the movie most.
        ("other", ("loner",), 0, (0.3, 0.1, 0.05), {"type": "gustos_parecidos"}),
        ("other", ("loner",), 0, (0.0, 0.2, 0.05), {"type": "popular"}),
        ("other", (), 0, (0.0, 0.05, 0.2), {"type": "popular"}),
    ],
)
def test_choose_reason_puts_content_links_first(content, movie, liked, close, lift, expected):
    assert choose_reason(content, content.index[movie], True, rows(content, *liked), close, *lift) == expected


def test_never_reviewed_movie_without_a_content_link_is_a_hidden_gem(content):
    loner = content.index["loner"]
    # A large SVD lift does not count: the SVD knows nothing of a movie without reviews.
    assert choose_reason(content, loner, False, rows(content, "saga-1"), 0, 0.5, 0.2, 0.0) == {"type": "joya_poco_vista"}
    assert choose_reason(content, loner, False, rows(content), 0, 0.0, 0.0, 0.2) == {"type": "joya_poco_vista"}


def test_never_reviewed_movie_with_a_content_link_is_explained_by_it(content):
    loner = content.index["loner"]
    reason = choose_reason(content, loner, False, rows(content, "other"), 1, 0.5, 0.2, 0.0)
    assert reason == {"type": "porque_te_gusto", "movieId": "other"}


def test_recommend_explains_by_content_before_the_svd(content):
    reviewed = [True] * 8 + [False]  # nobody reviewed "loner"
    svd = FixedScores([3.0] * 8 + [1.0], reviewed)
    seen = pd.DataFrame([("saga-1", 5)], columns=["movie_id", "rating"])
    items = recommend(content, svd, HybridWeights(svd=0.3, content=0.45, quality=0.25), "usr_0001", seen, mmr_lambda=0.7)
    reasons = {item["movieId"]: item["reason"] for item in items}
    assert reasons["saga-2"] == {"type": "mismo_director", "movieId": "saga-1", "director": "Ann Lee"}
    assert reasons["ray-1"] == {"type": "mismo_actor", "movieId": "saga-1", "actor": "Tom Ray"}
    assert reasons["loner"] == {"type": "joya_poco_vista"}
    # "other" shares nothing with Space Saga: whatever explains it, it is not a content reason.
    assert reasons["other"]["type"] in {"gustos_parecidos", "popular"}
