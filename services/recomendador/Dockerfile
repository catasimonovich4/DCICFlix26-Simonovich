FROM python:3.12.16-slim-trixie AS build
ENV PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_NO_CACHE_DIR=1
RUN python -m venv /venv
COPY requirements.txt ./
RUN /venv/bin/pip install -r requirements.txt

# Only built with `docker build --target test` (scripts/test-all.sh); the final image copies /venv
# from the build stage, so pytest never reaches it.
FROM build AS test-deps
COPY requirements-dev.txt ./
RUN /venv/bin/pip install -r requirements-dev.txt

FROM test-deps AS test
ENV SURPRISE_DATA_FOLDER=/tmp/surprise_data
WORKDIR /srv
COPY app ./app
COPY tests ./tests
RUN /venv/bin/python -m pytest -q tests

FROM python:3.12.16-slim-trixie
# Surprise creates its builtin-datasets folder on import; the app user has no home directory.
ENV PATH=/venv/bin:$PATH PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 \
    SURPRISE_DATA_FOLDER=/tmp/surprise_data
RUN useradd --system --no-create-home app \
    && mkdir /data && chown app:app /data
WORKDIR /srv
COPY --from=build /venv /venv
COPY app ./app
COPY evaluate.py ./
USER app
CMD ["python", "-m", "app.main"]
