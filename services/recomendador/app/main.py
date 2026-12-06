import threading
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated

import uvicorn
from fastapi import FastAPI, HTTPException, Query

from . import lifecycle
from .config import load_settings
from .content import TOP_SIMILAR
from .hybrid import TOP_RECOMMENDATIONS
from .log import setup_logging
from .model import Model

settings = load_settings()
setup_logging(settings.log_level)
runtime = lifecycle.Runtime()


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    # Background thread: the HTTP server answers (/health, 503s) while waiting for cleaning or training.
    threading.Thread(target=lifecycle.run, args=(settings, runtime), name="lifecycle", daemon=True).start()
    yield


app = FastAPI(title="recomendador", lifespan=lifespan)


def _current_model() -> Model:
    model = runtime.model
    if model is None:
        raise HTTPException(status_code=503, detail="El modelo de recomendaciones todavía no está listo")
    return model


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


# async handlers: pure in-memory lookups, no need for the threadpool.
@app.get("/recommendations/user/{user_id}")
async def recommendations_for_user(
    user_id: str, limit: Annotated[int, Query(ge=1, le=TOP_RECOMMENDATIONS)] = TOP_RECOMMENDATIONS
) -> list[dict]:
    top = _current_model().user_tops.get(user_id)
    if top is None:
        raise HTTPException(status_code=404, detail="Usuario desconocido")
    return top[:limit]


@app.get("/similar/{movie_id}")
async def similar_movies(movie_id: str, limit: Annotated[int, Query(ge=1, le=TOP_SIMILAR)] = 12) -> list[dict]:
    similar = _current_model().similar.get(movie_id)
    if similar is None:
        raise HTTPException(status_code=404, detail="Película desconocida")
    return similar[:limit]


if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=settings.port, log_config=None)
