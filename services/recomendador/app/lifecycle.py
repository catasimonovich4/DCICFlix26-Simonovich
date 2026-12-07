import logging
import time
from concurrent.futures import Future, ThreadPoolExecutor, wait
from datetime import datetime

from pymongo import MongoClient
from pymongo.database import Database
from pymongo.errors import PyMongoError

from . import data, system_state
from . import model as model_store
from .config import Settings
from .model import Model

logger = logging.getLogger(__name__)

_INITIAL_DELAY_S = 0.5
_MAX_DELAY_S = 10.0


class Runtime:
    """In-memory model shared with the HTTP handlers; None until trained or loaded.

    `model` is only ever rebound to a fully built Model, so a request sees either the old one
    or the new one, never a half-loaded state.
    """

    def __init__(self) -> None:
        self.model: Model | None = None


def _connect(settings: Settings) -> Database:
    attempt = 1
    while True:
        # tz_aware: dates read back from Mongo compare equal to the ones stored in the model file.
        client: MongoClient = MongoClient(settings.mongo_url, serverSelectionTimeoutMS=2000, tz_aware=True)
        try:
            client.admin.command("ping")
            logger.info("Connected to MongoDB", extra={"attempt": attempt})
            return client[settings.mongo_db]
        except PyMongoError as err:
            client.close()
            delay = min(_INITIAL_DELAY_S * 2 ** (attempt - 1), _MAX_DELAY_S)
            logger.warning("MongoDB not reachable, retrying", extra={"attempt": attempt, "delay": delay, "err": str(err)})
            time.sleep(delay)
            attempt += 1


def run(settings: Settings, runtime: Runtime) -> None:
    """Waits for cleaning to finish (polling system_state), loads or trains the model, then keeps it fresh."""
    db = _connect(settings)
    waiting_announced = False
    while True:
        try:
            cleaning = system_state.read_cleaning(db)
            if cleaning.get("status") == "terminado":
                data.ensure_created_at_index(db)
                finished_at = cleaning["finishedAt"]
                model = model_store.load(settings.model_dir, finished_at)
                if model:
                    logger.info("Model loaded from volume, no training needed", extra={"modelVersion": model.version})
                else:
                    logger.info("No model of the current format for the current cleaning run, training")
                    system_state.mark_training(db)
                    model = model_store.train(db, settings, finished_at)
                system_state.mark_ready(db, model)
                runtime.model = model
                break
            if not waiting_announced:
                system_state.mark_waiting(db)
                waiting_announced = True
                logger.info("Cleaning not finished yet, waiting", extra={"pollIntervalS": settings.state_poll_interval_s})
        # Any failure (Mongo down, volume not writable) is logged and the step retried on the next poll.
        except Exception:
            logger.exception("Lifecycle step failed, retrying")
        time.sleep(settings.state_poll_interval_s)
    _Refresher(db, settings, runtime).loop()


class _Refresher:
    """Folds new reviews into the served tops and retrains in the background when needed.

    Runs on the lifecycle thread; full retrains run on a second thread and are swapped in here,
    so the swap and the incremental updates never interleave. Requests only read `runtime.model`.
    """

    def __init__(self, db: Database, settings: Settings, runtime: Runtime) -> None:
        self.db = db
        self.settings = settings
        self.runtime = runtime
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="retrain")
        self.retrain: Future[Model] | None = None
        assert runtime.model is not None
        # Latest createdAt already reflected in the served tops; restarts from the trained snapshot.
        self.watermark: datetime = runtime.model.data_watermark

    def loop(self) -> None:
        while True:
            if self.retrain:
                # Wakes up early when the retrain finishes, to swap the model in right away.
                wait([self.retrain], timeout=self.settings.refresh_interval_s)
            else:
                time.sleep(self.settings.refresh_interval_s)
            try:
                self._swap_if_retrained()
                self._refresh()
            except Exception:
                logger.exception("Refresh step failed, retrying on the next interval")

    def _swap_if_retrained(self) -> None:
        if not (self.retrain and self.retrain.done()):
            return
        future, self.retrain = self.retrain, None
        try:
            model = future.result()
        except Exception:
            logger.exception("Background retrain failed, still serving the previous model")
            return
        self.runtime.model = model
        self.watermark = model.data_watermark
        system_state.mark_ready(self.db, model)
        logger.info("Retrained model swapped in", extra={"modelVersion": model.version})

    def _refresh(self) -> None:
        model = self.runtime.model
        assert model is not None
        finished_at = system_state.read_cleaning(self.db).get("finishedAt")
        if finished_at and finished_at > model.cleaning_finished_at:
            self._start_retrain(finished_at, "cleaning changed the data")
        self._fold_new_reviews(model)
        pending = data.count_reviews_since(self.db, model.data_watermark)
        if pending >= self.settings.retrain_every_n_reviews:
            self._start_retrain(model.cleaning_finished_at, f"{pending} new reviews since training")

    def _start_retrain(self, cleaning_finished_at: datetime, reason: str) -> None:
        if self.retrain:
            return
        logger.info("Starting background retrain, serving the current model meanwhile", extra={"reason": reason})
        self.retrain = self.executor.submit(model_store.train, self.db, self.settings, cleaning_finished_at)

    def _fold_new_reviews(self, model: Model) -> None:
        reviews = data.new_reviews_since(self.db, self.watermark)
        if not reviews:
            return
        started = time.perf_counter()
        users = sorted({r["user_id"] for r in reviews} & model.user_tops.keys())
        for user_id in users:
            model.user_tops[user_id] = model_store.recommend_from_db(model, self.db, self.settings, user_id)
        self.watermark = max(r["createdAt"] for r in reviews)
        system_state.mark_watermark(self.db, self.watermark)
        logger.info(
            "New reviews folded into recommendations",
            extra={
                "reviews": len(reviews),
                "users": len(users),
                "sampleUsers": users[:10],
                "durationMs": round((time.perf_counter() - started) * 1000),
            },
        )
