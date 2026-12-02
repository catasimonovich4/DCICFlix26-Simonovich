import logging
import time

from pymongo import MongoClient
from pymongo.database import Database
from pymongo.errors import PyMongoError

from . import model as model_store
from . import system_state
from .config import Settings
from .model import Model

logger = logging.getLogger(__name__)

_INITIAL_DELAY_S = 0.5
_MAX_DELAY_S = 10.0


class Runtime:
    """In-memory model shared with the HTTP handlers; None until trained or loaded."""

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
    """Waits for cleaning to finish (polling system_state), then loads or trains the model."""
    db = _connect(settings)
    waiting_announced = False
    while True:
        try:
            cleaning = system_state.read_cleaning(db)
            if cleaning.get("status") == "terminado":
                finished_at = cleaning["finishedAt"]
                model = model_store.load(settings.model_dir, finished_at)
                if model:
                    logger.info("Model loaded from volume, no training needed", extra={"modelVersion": model.version})
                else:
                    logger.info("No model for the current cleaning run, training")
                    system_state.mark_training(db)
                    model = model_store.train(db, settings.model_dir, finished_at, settings.training_stub_delay_s)
                    logger.info("Model trained", extra={"modelVersion": model.version})
                system_state.mark_ready(db, model)
                runtime.model = model
                return
            if not waiting_announced:
                system_state.mark_waiting(db)
                waiting_announced = True
                logger.info("Cleaning not finished yet, waiting", extra={"pollIntervalS": settings.state_poll_interval_s})
        # Any failure (Mongo down, volume not writable) is logged and the step retried on the next poll.
        except Exception:
            logger.exception("Lifecycle step failed, retrying")
        time.sleep(settings.state_poll_interval_s)
