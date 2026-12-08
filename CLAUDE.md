# DCIC-Flix26 — Contexto para Claude Code

Proyecto final de Tópicos Avanzados de Desarrollo Web (DCIC-UNS, 2026). Plataforma de catálogo de películas con microservicios orquestados por Docker Compose. Entrega: 08/12/2026.

## Regla de oro
Los docentes clonan el repo y corren `docker compose up --build`. **Nada puede requerir un paso manual** (ni migraciones, ni crear colas, ni llamar endpoints a mano). Todo cambio tiene que mantener esto funcionando.

## Arquitectura

| Servicio | Tipo | Responsabilidad | Redes |
|---|---|---|---|
| frontend | propio (React + Vite + TS, servido con Nginx) | UI; Nginx hace de proxy `/api` → gateway | red_front |
| gateway | propio (Node + TS + Fastify) | Único punto de entrada del frontend. Lee de Mongo, publica interacciones en RabbitMQ, delega recomendaciones, traducción y chat (`POST /api/chat`: solo en fase `listo`, límite por cliente) | red_front, red_back, red_datos |
| ingesta-worker | propio (Node + TS) | Consume `ingesta.reviews` (prefetch 10) y persiste cada reseña con un upsert por `{ movie_id, user_id }` y `createdAt`; ACK manual después de escribir, mensajes inválidos y fallas persistentes de Mongo a la DLQ. Healthcheck HTTP interno, sin puertos publicados | red_back, red_datos |
| agente-limpieza | propio (Node + TS) | Sanea el dataset (reglas + LLM de Gemini por API externa) y registra la auditoría (`audit_log`, `audit_summary`). Corre una vez y termina; marca su avance en `system_state`. Sin RabbitMQ | red_back (salida a la API de Gemini), red_datos |
| recomendador | propio (Python + FastAPI) — única excepción al stack TS, por scikit-surprise / scikit-learn | Recomendador híbrido (TF-IDF de contenido + SVD de Surprise + calidad por WR de IMDb; pesos 0,3 / 0,45 / 0,25, el SVD con el menor porque empata con el baseline de sesgos), con el top de cada usuario reordenado por diversidad (MMR) y un motivo por recomendación, elegido primero por los vínculos de contenido (director, actor, similitud) y con "gustos parecidos" solo para lo que no tiene ninguno. Entrena cuando `system_state` indica la limpieza terminada (consulta periódica), guarda el modelo en el volumen `recomendador_data` y sirve tops precalculados en < 100 ms. Con el sistema `listo` incorpora reseñas nuevas (`createdAt`) y reentrena en segundo plano. Evaluación offline: `evaluate.py` → `docs/evaluacion.md`. Sin RabbitMQ | red_back (HTTP desde el gateway), red_datos |
| asistente-ia | propio (Node + TS + Fastify) | Traduce sinopsis y reseñas de la ficha con Gemini (`POST /translate`, interno). Caché en la colección `translations` (índice único `{ key, lang }` + hash del original); lo que falta de una página va en una solicitud (más otra por cada texto de más de 800 caracteres). Cada traducción se valida (no puede ser el original ni estar en otro idioma) antes de guardarla; al arrancar se purgan de la caché las que no pasan. También el chat cinéfilo (`POST /chat`): *function calling* con herramientas de solo lectura sobre Mongo y el recomendador, hasta 3 rondas por mensaje, respuesta en NDJSON y `[[movie:<id>|Título]]` validados contra Mongo. Si Gemini falla (sin clave, cupo, límite por minuto, API caída), el perfil `ollama` está activo y el modelo ya está descargado, responde el modelo local (`LLM_FALLBACK=ollama`): traducción de textos cortos de a uno (el `plot` en lugar de un `fullplot` largo, caché con `provider: "ollama"` que Gemini reemplaza al volver) y chat con RAG simple en una sola llamada; mientras el modelo se descarga, `503 local_model_loading`. Sin respaldo (perfil apagado: el host `ollama` no resuelve, un aviso en el log al arrancar), `503` con el motivo de Gemini y la UI muestra el original. Sin puertos publicados | red_back (salida a la API de Gemini, HTTP a `ollama`), red_datos |
| ollama | imagen oficial (`ollama/ollama`) | **Opcional**: perfil de Compose `ollama`, desactivado por defecto (`COMPOSE_PROFILES=ollama` o `--profile ollama`), porque la imagen pesa ~3,5 GB y Compose la descargaría antes de arrancar. Modelo local `qwen2.5:1.5b` (`OLLAMA_MODEL`) en CPU, respaldo de `asistente-ia`. Volumen `ollama_data`, `mem_limit: 3g`, sin puertos publicados. Nadie depende de él para arrancar | red_back |
| ollama-pull | imagen oficial (`ollama/ollama`) | **Opcional** (perfil `ollama`). Descarga el modelo cuando `ollama` está sano y termina (`restart: "no"`); con `LLM_FALLBACK=none` no descarga. **Ningún servicio depende de que termine** | red_back (salida a internet) |
| dataset-prep | imagen oficial (`busybox`) | Copia `./dataset` (montado de solo lectura) al volumen `mongo_initdb` con dueño uid/gid 999: `mongo-init.sh` descomprime y borra archivos en su carpeta, y en hosts Linux no podría escribir en el montaje directo del clon. Corre en cada arranque (< 1 s) y termina; `mongo` espera a que termine bien | ninguna (`network_mode: none`) |
| mongo | imagen oficial | Base de datos `peliculas-proyectos`. Monta `mongo_initdb` en `/docker-entrypoint-initdb.d` y solo lo importa si su volumen de datos está vacío | red_datos |
| rabbitmq | imagen oficial (management) | Broker de mensajes, solo para la ingesta de reseñas (gateway → ingesta-worker) | red_back |

- El **frontend nunca** está en `red_datos`: no puede resolver ni alcanzar `mongo`.
- `red_datos` es una red `internal: true`.
- Solo el frontend publica un puerto para el usuario. RabbitMQ publica su panel de administración solo para la demo.
- Estado global del sistema: documento en la colección `system_state` de Mongo. El agente de limpieza y el recomendador se coordinan **solo** a través de ese documento (no usan RabbitMQ); también es lo que permite el warm start.
- Contratos (colas, sobre de mensajes, `system_state`, datos saneados, auditoría, endpoints): [`docs/contratos.md`](docs/contratos.md). Cualquier cambio de formato se documenta ahí primero.

## LLM
- Proveedor principal: **API de Google Gemini, nivel gratuito** (clave de Google AI Studio, sin tarjeta), con el SDK oficial `@google/genai`.
- Respaldo: **Ollama** (`qwen2.5:1.5b` en CPU), **solo** para la traducción y el chat de `asistente-ia`, cuando Gemini no puede responder. El agente de limpieza **no** lo usa (imputar ~2.100 reseñas en CPU llevaría demasiado). Es **opcional**: perfil de Compose `ollama`, apagado por defecto; `LLM_FALLBACK=none` lo desactiva aun con el perfil. El primer arranque con el perfil descarga la imagen (~3,5 GB, antes de levantar el stack) y el modelo (~1 GB, en segundo plano); nada espera la descarga del modelo.
- Modelo por defecto: `gemini-3.5-flash-lite` (`LLM_MODEL`). Los límites del nivel gratuito (RPM/TPM/RPD) se ven en el panel de AI Studio y son por proyecto; el cupo diario se reinicia a la medianoche del Pacífico.
- La clave **no** va en el repo: los docentes reciben el `.env` por Moodle y lo colocan en la raíz. `.env.example` (versionado) lista `LLM_API_KEY`, `LLM_MODEL`, `COMPOSE_PROFILES=ollama` (comentado), `LLM_FALLBACK`, `OLLAMA_MODEL` y, comentadas con su default, el resto de las variables que interpola el compose; `.env` está en `.gitignore`.
- El compose pasa las variables con interpolación y default (`LLM_API_KEY: ${LLM_API_KEY:-}`). **Nunca** `env_file:` obligatorio: el proyecto tiene que levantar sin `.env`.
- Sin clave, o si la API falla de forma persistente, el agente completa las reglas, marca `cleaning.steps.llm` como `omitido` o `fallido` y termina la limpieza igual. En el próximo arranque con clave corre **solo** el paso pendiente (detalle en `docs/contratos.md`).
- Respetar el nivel gratuito: una solicitud a la vez, espaciadas `LLM_MIN_INTERVAL_MS`, en lotes de `LLM_BATCH_SIZE` reseñas; ante un 429, esperar el `retryDelay` de la respuesta; si se agota el cupo diario, el paso queda `fallido` sin perder lo ya imputado.
- Las instrucciones para el modelo van en archivos propios (`services/agente-limpieza/prompts/`, `services/asistente-ia/prompts/`), no mezcladas en el código.
- `asistente-ia` usa la misma clave y el mismo cupo que el agente (el respaldo local no consume cupo). Cada ficha traducida a un idioma nuevo cuesta **1 o 2 solicitudes** (2 si la sinopsis es larga), más una por cada traducción rechazada que se reintenta; lo cacheado, 0. En el catálogo no se traduce nada.
- `CLEANING_FORCE=true` vuelve a correr la limpieza aunque `system_state` diga `terminado` (sirve para probar la idempotencia: sobre datos limpios produce 0 cambios).

## Convenciones (aplicar en todos los servicios)
- TypeScript `strict`, ESM, Node 22 LTS. Código e identificadores en inglés; textos de la UI en español.
- Mongo: driver oficial `mongodb`. RabbitMQ: `amqplib`. HTTP: Fastify. Logs: `pino` en JSON.
- Configuración por variables de entorno **con valores por defecto definidos en `docker-compose.yml`**. Sin `.env` obligatorio.
- Toda conexión a Mongo o RabbitMQ se hace **con reintentos** (backoff), y nunca se asume que la dependencia ya está lista.
- Cada servicio declara las colas y exchanges que usa al conectarse (declaración idempotente).
- Dockerfiles multi-stage, con `.dockerignore` e imagen final mínima. Versiones de imágenes fijas (nunca `latest`).
- Nada de código muerto, dependencias sin uso ni comentarios genéricos. Si agregás una dependencia, justificala.
- Estructura: `services/<nombre-servicio>/`, en kebab-case. Código compartido entre servicios en `packages/<nombre>/` (hoy `catalog-search`), que entra a cada build como contexto adicional del compose.

## No tocar
- `dataset/`: provisto por la cátedra (`mongo-init.sh`, `movies.json.gz`, `reviews.json.gz`). No modificar estos archivos. Si algo no funciona con ellos, avisá y proponé alternativas antes de cambiar nada.

## Forma de trabajo
- Las tareas llegan como prompts numerados guardados en `docs/prompts/`.
- Al terminar cada tarea, reportá qué archivos creaste o modificaste, cómo lo verificaste y qué quedó pendiente o con riesgo.

## Flujo de Git
- `master` es **producción**; `develop` es la rama de **integración**. Todo cambio entra primero a `develop`.
- **Al empezar cada tarea**, crear la rama desde `develop` actualizado:
  ```
  git checkout develop && git pull
  git checkout -b feat/<nombre-de-la-tarea>
  ```
- Commits chicos y lógicos, uno por tema, con mensajes en español en formato Conventional Commits (`feat(servicio): ...`, `fix(...)`, `docs: ...`, `chore: ...`, `build(...)`).
- **Al terminar:** `git push -u origin feat/<nombre-de-la-tarea>` y reportar la lista de commits más una descripción sugerida para el PR, con `develop` como base.
- **Prohibido:**
  - push, merge o commits directos a `develop` o `master`;
  - `--force`;
  - rebase de ramas ya publicadas;
  - abrir, aprobar o mergear PRs. **Los PRs los hace la usuaria.**
- **Si la rama tiene conflictos con `develop`:** mergear `develop` en la rama (`git merge develop`, nunca rebase), resolver los conflictos, verificar que todo siga funcionando y hacer push.
- **Nunca** commitear `.env` ni `docker-compose.override.yml`. Antes de cada commit, revisar `git diff --cached` buscando claves (`AIza`, `LLM_API_KEY=` con valor). Si aparece una clave, frenar y avisar.

## Cupo del LLM (Gemini, nivel gratuito)
- Cada cold start completo consume unas **54 solicitudes** a Gemini, y el cupo diario es limitado y compartido con la evaluación de los docentes.
- **Evitar `docker compose down -v`.** Para reiniciar, usar `docker compose down` / `up` o `docker compose restart <servicio>`, que mantienen la base limpia.
- Si una verificación **necesita** un cold start, hacerlo **sin LLM**: desactivarlo para esa corrida sin modificar `.env`, con `docker compose --env-file /dev/null ...` (Bash) o `--env-file NUL` (PowerShell). El paso queda `omitido` y las reglas se prueban igual. Detalle en el README.
  - Los `up` siguientes de esa base también van con `--env-file`: el primer arranque con clave corre el paso pendiente y consume las ~54 solicitudes.
- Un cold start **con** LLM solo se hace si la usuaria lo pide explícitamente. Reportar siempre cuántas solicitudes a Gemini consumió cada verificación.
