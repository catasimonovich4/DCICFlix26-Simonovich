"""Offline evaluation of the recommender (run inside the container, not at startup).

    docker compose exec recomendador python evaluate.py

Holds out 20% of each user's reviews, trains on the rest with the same code the service uses and
prints a Markdown report: RMSE of SVD vs a mean + biases baseline, and precision@10 / recall@10
(relevant = held-out rating >= 4) of popularity, SVD, content and the hybrid.
"""

import time

import numpy as np
import pandas as pd
from pymongo import MongoClient
from surprise import BaselineOnly, Dataset, Reader, accuracy

from app import data
from app.collaborative import from_svd, train_svd
from app.config import load_settings
from app.content import build_content
from app.hybrid import content_scores, liked_rows, rated, recommend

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
    hits = {name: [] for name in ("Popularidad (WR)", "Solo SVD", "Solo contenido", "Híbrido")}
    recalls = {name: [] for name in hits}
    train_by_user = dict(tuple(train.groupby("user_id")))
    for user_id, user_test in test.groupby("user_id"):
        relevant = {content.index[m] for m in user_test.loc[user_test["rating"] >= RELEVANT_RATING, "movie_id"]}
        if not relevant:
            continue
        user_train = train_by_user.get(user_id, train.iloc[0:0])
        allowed = np.ones(n_movies, dtype=bool)
        allowed[[content.index[m] for m in user_train["movie_id"]]] = False
        ranked = {
            "Popularidad (WR)": content.top_wr[allowed[content.top_wr]][:K],
            "Solo SVD": top_k(collaborative.scores(user_id), allowed),
            "Solo contenido": top_k(content_scores(content, liked_rows(*rated(content, user_train))), allowed),
            "Híbrido": [
                content.index[item["movieId"]]
                for item in recommend(content, collaborative, settings.hybrid_weights, user_id, user_train, K)
            ],
        }
        for name, rows in ranked.items():
            found = len(relevant.intersection(int(r) for r in rows))
            hits[name].append(found / K)
            recalls[name].append(found / len(relevant))

    users = len(hits["Híbrido"])
    print("## Resultados\n")
    print(f"- Reseñas válidas: {len(reviews)} (entrenamiento {len(train)}, prueba {len(test)}), semilla {SEED}.")
    print(f"- Usuarios evaluados en ranking (con al menos una reseña de prueba con nota ≥ {RELEVANT_RATING}): {users}.")
    print(f"- Catálogo: {n_movies} películas. Tiempo total: {time.perf_counter() - started:.0f} s.\n")
    print("| Modelo | RMSE |\n|---|---|")
    print(f"| Baseline (media + sesgos) | {rmse(baseline, test):.4f} |")
    print(f"| SVD | {rmse(svd, test):.4f} |\n")
    print(f"| Estrategia | precision@{K} | recall@{K} |\n|---|---|---|")
    for name in hits:
        print(f"| {name} | {np.mean(hits[name]):.4f} | {np.mean(recalls[name]):.4f} |")


if __name__ == "__main__":
    main()
