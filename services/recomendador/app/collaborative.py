"""Collaborative part: Surprise SVD, scored for a user against the whole catalog with NumPy."""

from dataclasses import dataclass

import numpy as np
import pandas as pd
from surprise import SVD, Dataset, Reader

from .config import SvdParams

_RANDOM_STATE = 42


@dataclass(frozen=True)
class UserFactors:
    bias: float
    factors: np.ndarray


@dataclass(frozen=True)
class Collaborative:
    svd: SVD
    global_mean: float
    # Aligned with the catalog rows of Content; zeros for movies nobody reviewed, so their
    # estimate falls back to the biases only (global mean + user bias).
    item_bias: np.ndarray
    item_factors: np.ndarray
    # True for the movies with at least one trainable review: the only ones the SVD knows.
    reviewed: np.ndarray
    users: dict[str, UserFactors]

    def scores(self, user_id: str) -> np.ndarray:
        """mu + bu + bi + qi·pu for every movie of the catalog (no per-movie predict())."""
        user = self.users.get(user_id)
        if user is None:
            return np.full(len(self.item_bias), self.global_mean)
        return self.global_mean + user.bias + self.item_bias + self.item_factors @ user.factors


def train_svd(reviews: pd.DataFrame, params: SvdParams) -> SVD:
    dataset = Dataset.load_from_df(reviews[["user_id", "movie_id", "rating"]], Reader(rating_scale=(1, 5)))
    svd = SVD(
        n_factors=params.n_factors,
        n_epochs=params.n_epochs,
        reg_all=params.reg_all,
        random_state=_RANDOM_STATE,
    )
    return svd.fit(dataset.build_full_trainset())


def from_svd(svd: SVD, catalog_index: dict[str, int]) -> Collaborative:
    """Maps the learned parameters (pu, qi, bu, bi, global mean) onto the catalog rows."""
    trainset = svd.trainset
    item_bias = np.zeros(len(catalog_index))
    item_factors = np.zeros((len(catalog_index), svd.n_factors))
    reviewed = np.zeros(len(catalog_index), dtype=bool)
    for inner in trainset.all_items():
        row = catalog_index.get(trainset.to_raw_iid(inner))
        if row is not None:
            item_bias[row] = svd.bi[inner]
            item_factors[row] = svd.qi[inner]
            reviewed[row] = True
    users = {
        trainset.to_raw_uid(inner): UserFactors(bias=float(svd.bu[inner]), factors=svd.pu[inner])
        for inner in trainset.all_users()
    }
    return Collaborative(
        svd=svd,
        global_mean=float(trainset.global_mean),
        item_bias=item_bias,
        item_factors=item_factors,
        reviewed=reviewed,
        users=users,
    )
