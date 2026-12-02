# DCIC-Flix26 — Contexto para Claude Code

Proyecto final de Tópicos Avanzados de Desarrollo Web (DCIC-UNS, 2026). Plataforma de catálogo de películas con microservicios orquestados por Docker Compose. Entrega: 08/12/2026.

## Regla de oro
Los docentes clonan el repo y corren `docker compose up --build`. **Nada puede requerir un paso manual** (ni migraciones, ni crear colas, ni llamar endpoints a mano). Todo cambio tiene que mantener esto funcionando.

## Arquitectura

| Servicio | Tipo | Responsabilidad | Redes |
|---|---|---|---|
| frontend | propio (React + Vite + TS, servido con Nginx) | UI; Nginx hace de proxy `/api` → gateway | red_front |
| gateway | propio (Node + TS + Fastify) | Único punto de entrada del frontend. Lee de Mongo, publica interacciones en RabbitMQ, delega recomendaciones y chat | red_front, red_back, red_datos |
| ingesta-worker | propio (Node + TS) | Consume la cola de reseñas y persiste en Mongo (ACK manual, DLQ) | red_back, red_datos |
| agente-limpieza | propio (Node + TS) | Sanea el dataset (reglas + LLM) y registra la auditoría. Corre una vez y termina; marca su avance en `system_state`. Sin RabbitMQ | red_back (LLM), red_datos |
| recomendador | propio (Python + FastAPI) — única excepción al stack TS, por scikit-surprise / scikit-learn | Entrena cuando `system_state` indica la limpieza terminada (consulta periódica), guarda el modelo en el volumen `recomendador_data`, sirve recomendaciones en < 100 ms. Sin RabbitMQ | red_back (HTTP desde el gateway), red_datos |
| mongo | imagen oficial | Base de datos `peliculas-proyectos` | red_datos |
| rabbitmq | imagen oficial (management) | Broker de mensajes, solo para la ingesta de reseñas (gateway → ingesta-worker) | red_back |

- El **frontend nunca** está en `red_datos`: no puede resolver ni alcanzar `mongo`.
- `red_datos` es una red `internal: true`.
- Solo el frontend publica un puerto para el usuario. RabbitMQ publica su panel de administración solo para la demo.
- Estado global del sistema: documento en la colección `system_state` de Mongo. El agente de limpieza y el recomendador se coordinan **solo** a través de ese documento (no usan RabbitMQ); también es lo que permite el warm start.
- Contratos (colas, sobre de mensajes, `system_state`, endpoints internos): [`docs/contratos.md`](docs/contratos.md). Cualquier cambio de formato se documenta ahí primero.

## Convenciones (aplicar en todos los servicios)
- TypeScript `strict`, ESM, Node 22 LTS. Código e identificadores en inglés; textos de la UI en español.
- Mongo: driver oficial `mongodb`. RabbitMQ: `amqplib`. HTTP: Fastify. Logs: `pino` en JSON.
- Configuración por variables de entorno **con valores por defecto definidos en `docker-compose.yml`**. Sin `.env` obligatorio.
- Toda conexión a Mongo o RabbitMQ se hace **con reintentos** (backoff), y nunca se asume que la dependencia ya está lista.
- Cada servicio declara las colas y exchanges que usa al conectarse (declaración idempotente).
- Dockerfiles multi-stage, con `.dockerignore` e imagen final mínima. Versiones de imágenes fijas (nunca `latest`).
- Nada de código muerto, dependencias sin uso ni comentarios genéricos. Si agregás una dependencia, justificala.
- Estructura: `services/<nombre-servicio>/`, en kebab-case.

## No tocar
- `dataset/`: provisto por la cátedra (`mongo-init.sh`, `movies.json.gz`, `reviews.json.gz`). No modificar estos archivos. Si algo no funciona con ellos, avisá y proponé alternativas antes de cambiar nada.

## Forma de trabajo
- Las tareas llegan como prompts numerados guardados en `docs/prompts/`.
- Al terminar cada tarea, reportá qué archivos creaste o modificaste, cómo lo verificaste y qué quedó pendiente o con riesgo.
