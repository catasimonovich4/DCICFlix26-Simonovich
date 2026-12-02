import threading
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import uvicorn
from fastapi import FastAPI, HTTPException

from . import lifecycle
from .config import load_settings
from .log import setup_logging

settings = load_settings()
setup_logging(settings.log_level)
runtime = lifecycle.Runtime()


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    # Background thread: the HTTP server answers (/health, 503s) while waiting for cleaning or training.
    threading.Thread(target=lifecycle.run, args=(settings, runtime), name="lifecycle", daemon=True).start()
    yield


app = FastAPI(title="recomendador", lifespan=lifespan)


def _require_model() -> None:
    if runtime.model is None:
        raise HTTPException(status_code=503, detail="El modelo de recomendaciones todavía no está listo")


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/recommendations/user/{user_id}")
def recommendations_for_user(user_id: str) -> dict:
    _require_model()
    return {"user_id": user_id, "items": []}


@app.get("/similar/{movie_id}")
def similar_movies(movie_id: str) -> dict:
    _require_model()
    return {"movie_id": movie_id, "items": []}


if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=settings.port, log_config=None)
