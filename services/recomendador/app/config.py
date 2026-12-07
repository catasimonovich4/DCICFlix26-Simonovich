import os
from dataclasses import dataclass
from pathlib import Path


def _require_env(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise RuntimeError(f"Missing required environment variable {name}")
    return value


@dataclass(frozen=True)
class SimilarWeights:
    similarity: float
    quality: float


@dataclass(frozen=True)
class HybridWeights:
    svd: float
    content: float
    quality: float


@dataclass(frozen=True)
class SvdParams:
    n_factors: int
    n_epochs: int
    reg_all: float


@dataclass(frozen=True)
class Settings:
    port: int
    mongo_url: str
    mongo_db: str
    model_dir: Path
    state_poll_interval_s: float
    refresh_interval_s: float
    retrain_every_n_reviews: int
    similar_weights: SimilarWeights
    similar_max_per_group: int
    hybrid_weights: HybridWeights
    mmr_lambda: float
    svd: SvdParams
    log_level: str


def load_settings() -> Settings:
    return Settings(
        port=int(_require_env("PORT")),
        mongo_url=_require_env("MONGO_URL"),
        mongo_db=_require_env("MONGO_DB"),
        model_dir=Path(_require_env("MODEL_DIR")),
        state_poll_interval_s=float(_require_env("STATE_POLL_INTERVAL_S")),
        refresh_interval_s=float(_require_env("REFRESH_INTERVAL_S")),
        retrain_every_n_reviews=int(_require_env("RETRAIN_EVERY_N_REVIEWS")),
        similar_weights=SimilarWeights(
            similarity=float(_require_env("SIMILAR_W_SIM")),
            quality=float(_require_env("SIMILAR_W_QUALITY")),
        ),
        similar_max_per_group=int(_require_env("SIMILAR_MAX_PER_GROUP")),
        hybrid_weights=HybridWeights(
            svd=float(_require_env("HYBRID_ALPHA")),
            content=float(_require_env("HYBRID_BETA")),
            quality=float(_require_env("HYBRID_GAMMA")),
        ),
        mmr_lambda=float(_require_env("MMR_LAMBDA")),
        svd=SvdParams(
            n_factors=int(_require_env("SVD_N_FACTORS")),
            n_epochs=int(_require_env("SVD_N_EPOCHS")),
            reg_all=float(_require_env("SVD_REG_ALL")),
        ),
        log_level=os.environ.get("LOG_LEVEL", "info"),
    )
