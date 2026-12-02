# Prompt 01 — Infraestructura base, redes y esqueleto

Leé `CLAUDE.md` antes de empezar. El objetivo de esta tarea es dejar la base del proyecto levantando con `docker compose up --build`: MongoDB con el dataset cargado, RabbitMQ, las tres redes, un gateway mínimo y un frontend mínimo. Todavía **no** implementes ingesta, agente de limpieza ni recomendador.

## 1. Estructura del repo
```
docker-compose.yml
README.md                 (esqueleto con secciones vacías: ejecución, arquitectura, limpieza, recomendador, LLM, /audit)
.gitignore
dataset/                  (ya existe, NO modificar)
services/gateway/
services/frontend/
scripts/
docs/prompts/
```

## 2. docker-compose.yml
- **Redes:** `red_front`, `red_back`, `red_datos` (`red_datos` con `internal: true`).
- **Volúmenes nombrados:** `mongo_data`, `rabbitmq_data`.
- **mongo:** imagen oficial con versión fija. Montá `./dataset` en `/docker-entrypoint-initdb.d`. Solo en `red_datos`. Sin puertos publicados.
  - Healthcheck: no alcanza con que Mongo responda a un ping. Tiene que verificar que el dataset terminó de cargarse, por ejemplo que exista el índice `{movie_id: 1, user_id: 1}` en `reviews` (es lo último que crea el script de init).
  - Atención: el script de la cátedra descomprime y borra archivos **dentro** de `/docker-entrypoint-initdb.d`, así que el montaje necesita permisos de escritura para el usuario de Mongo. Verificá que funcione. Si falla por permisos (pasa típicamente con hosts Linux), **no modifiques el script**: explicame el problema y proponé alternativas.
- **rabbitmq:** imagen oficial `*-management` con versión fija. Solo en `red_back`. Publicá el puerto 15672 (panel) para la demo. Healthcheck con `rabbitmq-diagnostics`.
- **gateway:** se construye desde `services/gateway`. Redes `red_front`, `red_back` y `red_datos`. `depends_on` con `condition: service_healthy` para mongo y rabbitmq. Sin puertos publicados.
- **frontend:** se construye desde `services/frontend`. **Solo** `red_front`. Publicá el puerto `8080:80`. Depende del gateway.

## 3. Gateway (Node 22 + TypeScript + Fastify)
- `GET /health` → `{ status: "ok" }` (también se usa como healthcheck del contenedor).
- `GET /api/status` → `{ mongo: boolean, rabbitmq: boolean, counts: { movies, reviews } }`.
- Conexión a Mongo y a RabbitMQ con reintentos y backoff. Aunque el healthcheck de Mongo haya pasado, puede haber un reinicio interno al final del init, así que el cliente tiene que tolerar desconexiones.
- Configuración por variables de entorno con defaults en el compose (`MONGO_URL`, `MONGO_DB=peliculas-proyectos`, `RABBITMQ_URL`, `PORT`).
- Dockerfile multi-stage (build de TS → runtime con solo las dependencias de producción).

## 4. Frontend (React + Vite + TypeScript, servido con Nginx)
- Una página simple "DCIC-Flix26" que consulte `/api/status` y muestre si Mongo y RabbitMQ están conectados y cuántas películas y reseñas hay.
- Nginx sirve el build estático y hace de proxy `/api/` → `http://gateway:<PORT>/api/`. Configurá el fallback de SPA (`try_files ... /index.html`), que después va a hacer falta para la ruta `/audit`.
- Dockerfile multi-stage (build con Node → Nginx).

## 5. Script de verificación — `scripts/verify-isolation.sh`
Debe comprobar y mostrar con claridad PASS/FAIL de:
1. Desde el contenedor `frontend`, el host `mongo` **no** se resuelve.
2. Desde el contenedor `frontend`, el `gateway` **sí** responde (`/health`).
3. Desde el contenedor `gateway`, `mongo` **sí** se resuelve.

Usá las herramientas que estén disponibles en cada imagen (`getent`, `nslookup`, `wget`, etc.); revisalo antes de asumir.

## 6. Verificación que tenés que hacer y reportarme
1. `docker compose down -v && docker compose up --build`: todo levanta sin intervención manual.
2. `/api/status` muestra 19842 películas y 61488 reseñas.
3. `scripts/verify-isolation.sh` da PASS en todo.
4. **Warm start:** `docker compose down` (sin `-v`) y `docker compose up`. Mongo **no** vuelve a importar el dataset; mostrá en los logs cómo se ve.
5. Reportá archivos creados, decisiones tomadas (versiones de imágenes, etc.) y cualquier riesgo que detectes.
