# Prompt 02 — Contratos, `system_state` y ciclo de vida de punta a punta (esqueleto)

Leé `CLAUDE.md` antes de empezar. El objetivo es tener el **ciclo de vida completo funcionando de punta a punta**, cold start y warm start, aunque la limpieza y el recomendador todavía sean esqueletos (*stubs*). En los próximos prompts se reemplaza la lógica de cada stub por la real, sin tocar la coordinación.

**Decisión de diseño (acordada con el profesor):** el agente de limpieza y el recomendador **no usan RabbitMQ**. Se coordinan solo a través de Mongo (documento `system_state` y colecciones de datos). RabbitMQ se usa **únicamente** para el flujo asincrónico de reseñas: gateway → cola → ingesta-worker.

## 1. Contratos — `docs/contratos.md`
Documentá lo siguiente y agregá una referencia a este archivo en `CLAUDE.md`. Actualizá también la tabla de arquitectura de `CLAUDE.md` para que agente-limpieza y recomendador no figuren con RabbitMQ.

**RabbitMQ (solo ingesta de reseñas; se implementa en un prompt posterior, ahora solo se documenta)**
- Exchange `flix.reviews`, tipo `direct`, durable.
- Cola `ingesta.reviews` (durable), con routing key `review.nueva`.
- Dead letter exchange `flix.dlx` → cola `ingesta.reviews.dlq`.
- Mensajes persistentes, en JSON, con este sobre:
  ```json
  { "id": "<uuid>", "type": "review.nueva", "version": 1, "occurredAt": "<ISO>", "payload": { } }
  ```
- Detallá el `payload` de `review.nueva` (`movie_id`, `user_id`, `rating` 1–5, `comment`), quién lo publica (gateway) y quién lo consume (ingesta-worker).

**Mongo — colección `system_state`, documento `_id: "global"`**
```json
{
  "_id": "global",
  "phase": "curando | indexando | listo",
  "cleaning":    { "status": "en_progreso | terminado", "startedAt": "...", "finishedAt": "..." },
  "recommender": { "status": "esperando | entrenando | listo", "trainedAt": "...", "modelVersion": "...", "dataWatermark": "..." },
  "updatedAt": "..."
}
```
- Si el documento no existe, la fase es `iniciando`.
- Dejá documentado quién escribe cada campo: `cleaning` y la fase `curando`/`indexando` → agente; `recommender` y la fase `listo` → recomendador. El gateway solo lee.
- `dataWatermark`: fecha de la reseña más reciente que el recomendador ya incorporó a su modelo. Más adelante la va a usar para detectar reseñas nuevas consultando Mongo periódicamente. Ahora solo se documenta y se guarda al entrenar.

## 2. agente-limpieza (Node + TS) — stub
- Al arrancar, lee `system_state`:
  - Si `cleaning.status === "terminado"`: loguea "datos ya saneados, nada que hacer" y termina con código 0 (warm start).
  - Si no: pone `phase: "curando"` y `cleaning.status: "en_progreso"`. Simula la limpieza con una espera configurable (`CLEANING_STUB_DELAY_S`, default 15). Después marca `cleaning.status: "terminado"` y `phase: "indexando"`.
- No se conecta a RabbitMQ ni lo tiene como dependencia.
- El stub tiene que quedar claramente aislado en una función (por ejemplo, `runCleaning()`), porque en el próximo prompt se reemplaza por la limpieza real.
- En el compose: `restart: "no"` (el servicio termina cuando completa su trabajo). Depende solo de mongo sano. Redes `red_back` (después la va a necesitar para llegar al LLM) y `red_datos`.

## 3. recomendador (Python 3.12 + FastAPI) — stub
- Dependencias mínimas: `fastapi`, `uvicorn` y `pymongo`. **Nada de librerías AMQP.**
- Volumen nombrado `recomendador_data` para guardar el modelo.
- **Al arrancar:**
  1. Si `cleaning.status === "terminado"` **y** el archivo del modelo existe en el volumen → cargarlo y marcar `listo` (warm start, sin entrenar).
  2. Si `cleaning.status === "terminado"` pero el modelo **no** existe → entrenar.
  3. Si la limpieza no terminó → quedar en `esperando` y consultar `system_state` cada `STATE_POLL_INTERVAL_S` (default 3) hasta que termine. Ahí entrena.
- La consulta periódica tiene que correr en segundo plano: el servidor HTTP responde desde el primer momento (`/health` OK y los endpoints de recomendación con `503` mientras no esté listo).
- "Entrenar" (stub) = esperar unos segundos, escribir un archivo de modelo falso, guardar `trainedAt` y `dataWatermark`, y poner `recommender.status: "listo"` y `phase: "listo"`.
- Endpoints:
  - `GET /health`
  - `GET /recommendations/user/{user_id}`
  - `GET /similar/{movie_id}`

  Los dos últimos responden `503` si no está `listo` y una lista vacía (stub) si lo está.
- Healthcheck del contenedor. Sin puertos publicados. Depende solo de mongo sano. Redes `red_back` (para que el gateway lo llame por HTTP) y `red_datos`.

## 4. gateway
- `GET /api/status` agrega `phase` y el detalle de `cleaning` y `recommender` leído de `system_state` (o `iniciando` si el documento no existe).
- `GET /api/recommendations/user/:userId` y `GET /api/movies/:id/similar` hacen de proxy al recomendador. Si el sistema no está `listo`, responden `503` con un mensaje claro.

## 5. frontend
- Consulta `/api/status` cada 3 s mientras la fase no sea `listo`. Cuando llega a `listo`, deja de consultar.
- Banner visible según la fase:
  - `iniciando` / `curando`: "Estamos curando el catálogo…"
  - `indexando`: "Preparando recomendaciones…"
  - `listo`: sin banner.
- Sección "Recomendadas para vos" y botón "Calificar" como placeholders: deshabilitados con una leyenda mientras no esté `listo`, y habilitados cuando lo esté. Todavía no hace falta que funcionen.
- El estado tiene que vivir en un solo lugar (un hook o contexto, por ejemplo `useSystemStatus`), porque lo van a usar varias pantallas.

## 6. Verificación que tenés que hacer y reportarme
1. **Cold start** (`down -v` + `up --build`): mostrá la secuencia de fases que devuelve `/api/status` en el tiempo (`iniciando → curando → indexando → listo`) y que el frontend habilita todo sin recargar la página.
2. **Warm start** (`down` + `up`): `phase` es `listo` desde la primera consulta. El agente loguea que no hay nada que hacer y el recomendador carga el modelo sin entrenar.
3. **Modelo perdido:** borrá solo el volumen `recomendador_data` y levantá todo. El recomendador tiene que reentrenar y no tiene que volver a correr la limpieza.
4. **Orden de arranque:** levantá el recomendador **después** de que el agente terminó (por ejemplo, frenándolo y arrancándolo a mano después). Tiene que llegar a `listo` igual.
5. `scripts/verify-isolation.sh` sigue dando PASS.
6. Confirmá que ni el agente ni el recomendador tienen código, dependencias ni variables de entorno de RabbitMQ.
7. Reportá archivos creados o modificados, decisiones tomadas y riesgos.
