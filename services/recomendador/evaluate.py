"""Offline evaluation of the recommender (run inside the container, not at startup).

    docker compose exec recomendador python evaluate.py

Holds out 20% of each user's reviews, trains on the rest with the same code the service uses and
prints a Markdown report: RMSE of SVD vs a mean + biases baseline, then for popularity, SVD, content,
the hybrid and the hybrid + MMR (with and without the seed): precision@10 / recall@10 (relevant = held-out rating >= 4), catalog
coverage, share of never-reviewed movies, intra-list diversity, novelty and personalization, plus the
reasons the service would give.
"""

import time
from collections import Counter

import numpy as np
import pandas as pd
from pymongo import MongoClient
from scipy import sparse
from surprise import BaselineOnly, Dataset, Reader, accuracy

from app import data
from app.collaborative import from_svd, train_svd
from app.config import load_settings
from app.content import Content, build_content
from app.hybrid import MMR_SEED, content_scores, liked_rows, rated, recommend

TEST_FRACTION = 0.2
K = 10
RELEVANT_RATING = 4
SEED = 42


def split(reviews: pd.DataFrame) -> tuple[pd.DataFrame, pd.DataFrame]:
    test = reviews.groupby("user_id", group_keys=False).sample(frac=TEST_FRACTION, random_state=SEED)
    return reviews.drop(test.index), test


def rmse(algo, test: pd.DataFrame) -> float:
    testset = list(test[["user_id", "movie_id", "rating"]].itertuples(index=False, name=None))
    return accuracy.rmse(algo.test(testset), verbose=False)


def top_k(scores: np.ndarray, allowed: np.ndarray) -> np.ndarray:
    masked = np.where(allowed, scores, -np.inf)
    best = np.argpartition(-masked, K)[:K]
    return best[np.argsort(-masked[best])]


def intra_list_diversity(content: Content, rows: np.ndarray) -> float:
    """1 − mean cosine similarity (TF-IDF) over the pairs of one list."""
    vectors = content.tfidf[rows]
    similarity = (vectors @ vectors.T).toarray()
    n = len(rows)
    return 1 - (similarity.sum() - np.trace(similarity)) / (n * (n - 1))


def personalization(lists: list[np.ndarray], n_movies: int) -> float:
    """1 − mean share of a top K that two users have in common, over every pair of users."""
    users = len(lists)
    matrix = sparse.csr_matrix(
        (np.ones(users * K), (np.repeat(np.arange(users), K), np.concatenate(lists))), shape=(users, n_movies)
    )
    overlap = (matrix @ matrix.T).toarray()
    pairs = users * (users - 1)
    return 1 - (overlap.sum() - np.trace(overlap)) / (pairs * K)


def dataset_profile(movies: pd.DataFrame, reviews: pd.DataFrame) -> None:
    per_movie = reviews["movie_id"].value_counts()
    counts = [int((per_movie == n).sum()) for n in (1, 2, 3)]
    by_rating = reviews.merge(movies[["movie_id", "imdb_rating"]], on="movie_id")
    buckets = pd.cut(by_rating["imdb_rating"], [0, 2.95, 4.95, 6.95, 8.95, 10], labels=["1–2", "3–4", "5–6", "7–8", "9"])
    means = by_rating.groupby(buckets, observed=True)["rating"].mean()
    print("| Medición | Valor |\n|---|---|")
    print(f"| Películas con 1 / 2 / 3 reseñas válidas | {' / '.join(map(str, counts))} (de {len(per_movie)} reseñadas) |")
    print(f"| Reseñas en las 100 películas más reseñadas | {per_movie.iloc[:100].sum()} de {len(reviews)} |")
    print(f"| Desvío de la nota media entre usuarios | {reviews.groupby('user_id')['rating'].mean().std():.2f} |")
    print(f"| Nota media según `imdb.rating` | {' · '.join(f'{m:.1f} ({b})' for b, m in means.items())} |\n")


def main() -> None:
    started = time.perf_counter()
    settings = load_settings()
    db = MongoClient(settings.mongo_url, tz_aware=True)[settings.mongo_db]
    movies = data.load_movies(db)
    reviews = data.load_reviews(db)
    train, test = split(reviews)

    content = build_content(movies)
    svd = train_svd(train, settings.svd)
    collaborative = from_svd(svd, content.index)
    dataset = Dataset.load_from_df(train[["user_id", "movie_id", "rating"]], Reader(rating_scale=(1, 5)))
    baseline = BaselineOnly(verbose=False).fit(dataset.build_full_trainset())

    n_movies = len(content.movie_ids)
    train_users = train["user_id"].nunique()
    reviewers = np.zeros(n_movies)
    for movie_id, n in train["movie_id"].value_counts().items():
        reviewers[content.index[movie_id]] = n
    # Share of users who reviewed each movie, +1 smoothed so never-reviewed movies stay finite.
    self_information = -np.log2((reviewers + 1) / (train_users + 1))
    service_reasons: Counter[str] = Counter()

    def hybrid(user_id: str, user_train: pd.DataFrame, mmr_lambda: float, mmr_seed: int = MMR_SEED) -> np.ndarray:
        items = recommend(
            content, collaborative, settings.hybrid_weights, user_id, user_train, K, mmr_lambda=mmr_lambda, mmr_seed=mmr_seed
        )
        if mmr_lambda == settings.mmr_lambda and mmr_seed == MMR_SEED:
            service_reasons.update(item["reason"]["type"] for item in items)
        return np.array([content.index[item["movieId"]] for item in items])

    mmr = f"λ={settings.mmr_lambda:g}"
    names = [
        "Popularidad (WR)",
        "Solo SVD",
        "Solo contenido",
        "Híbrido",
        f"Híbrido + MMR sin siembra ({mmr})",
        f"Híbrido + MMR ({mmr}, siembra {MMR_SEED})",
    ]
    lists: dict[str, list[np.ndarray]] = {name: [] for name in names}
    precision: dict[str, list[float]] = {name: [] for name in names}
    recall: dict[str, list[float]] = {name: [] for name in names}
    train_by_user = dict(tuple(train.groupby("user_id")))
    for user_id, user_test in test.groupby("user_id"):
        relevant = {content.index[m] for m in user_test.loc[user_test["rating"] >= RELEVANT_RATING, "movie_id"]}
        if not relevant:
            continue
        user_train = train_by_user.get(user_id, train.iloc[0:0])
        allowed = np.ones(n_movies, dtype=bool)
        allowed[[content.index[m] for m in user_train["movie_id"]]] = False
        ranked = [
            content.top_wr[allowed[content.top_wr]][:K],
            top_k(collaborative.scores(user_id), allowed),
            top_k(content_scores(content, liked_rows(*rated(content, user_train))), allowed),
            hybrid(user_id, user_train, 1.0),
            hybrid(user_id, user_train, settings.mmr_lambda, 0),
            hybrid(user_id, user_train, settings.mmr_lambda),
        ]
        for name, rows in zip(names, ranked):
            found = len(relevant.intersection(int(r) for r in rows))
            lists[name].append(rows)
            precision[name].append(found / K)
            recall[name].append(found / len(relevant))

    print("## Resultados\n")
    print(f"- Reseñas válidas: {len(reviews)} (entrenamiento {len(train)}, prueba {len(test)}), semilla {SEED}.")
    print(f"- Usuarios evaluados (con al menos una reseña de prueba con nota ≥ {RELEVANT_RATING}): {len(lists[names[0]])}.")
    print(f"- Catálogo: {n_movies} películas, {int((reviewers == 0).sum())} sin reseñas en entrenamiento.")
    print(f"- Tiempo total: {time.perf_counter() - started:.0f} s.\n")
    print("| Modelo | RMSE |\n|---|---|")
    print(f"| Baseline (media + sesgos) | {rmse(baseline, test):.4f} |")
    print(f"| SVD | {rmse(svd, test):.4f} |\n")
    print(
        f"| Estrategia | precision@{K} | recall@{K} | Cobertura | Sin reseñas | Diversidad | Novedad | Personalización |\n"
        "|---|---|---|---|---|---|---|---|"
    )
    for name in names:
        all_rows = np.concatenate(lists[name])
        coverage = len(np.unique(all_rows)) / n_movies
        unreviewed = float(np.mean(reviewers[all_rows] == 0))
        diversity = float(np.mean([intra_list_diversity(content, rows) for rows in lists[name]]))
        novelty = float(np.mean(self_information[all_rows]))
        print(
            f"| {name} | {np.mean(precision[name]):.4f} | {np.mean(recall[name]):.4f} | {coverage:.1%} "
            f"| {unreviewed:.1%} | {diversity:.3f} | {novelty:.2f} | {personalization(lists[name], n_movies):.3f} |"
        )
    total = sum(service_reasons.values())
    print(f"\nMotivos en los top {K} del servicio (híbrido + MMR, siembra {MMR_SEED}):\n")
    print("| Motivo | Recomendaciones |\n|---|---|")
    for reason, count in service_reasons.most_common():
        print(f"| `{reason}` | {count} ({count / total:.1%}) |")
    print("\n## Características del dataset\n")
    dataset_profile(movies, reviews)


if __name__ == "__main__":
    main()
