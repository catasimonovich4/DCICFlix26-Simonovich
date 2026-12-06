# Contratos entre servicios

Este documento es la fuente de verdad de los mensajes, documentos y endpoints que comparten los servicios. Cualquier cambio de formato se refleja acá antes de implementarlo.

## Coordinación del ciclo de vida

El agente de limpieza y el recomendador **no usan RabbitMQ**: se coordinan solo a través de Mongo (documento `system_state` y colecciones de datos). RabbitMQ se usa únicamente para el flujo asincrónico de reseñas (gateway → cola → ingesta-worker).

```
            agente-limpieza                         recomendador
 (sin doc)  ───────────────►  curando  ───────────►  indexando  ──────────────►  listo
 iniciando   arranca la         limpieza     termina    espera a que         entrena o carga
             limpieza                        limpieza   cleaning=terminado   el modelo
```

- **Cold start:** no hay documento → el agente limpia (`curando` → `indexando`) → el recomendador, que consultaba `system_state` periódicamente, entrena y marca `listo`.
- **Warm start:** el documento ya dice `cleaning.status: "terminado"` → el agente termina sin hacer nada y el recomendador carga el modelo del volumen `recomendador_data` sin entrenar. La fase es `listo` desde el principio. Si el paso del LLM había quedado `omitido` o `fallido` y ahora hay clave, el agente corre **solo** ese paso, sin cambiar la fase (ver [Pasos de la limpieza](#pasos-de-la-limpieza-y-corridas-posteriores)).
- **Modelo perdido:** `cleaning.status: "terminado"` pero no hay modelo en el volumen (o el modelo corresponde a otra limpieza) → el recomendador reentrena; la limpieza no se vuelve a correr.

## Mongo — colección `system_state`

Un único documento, `_id: "global"`. Las fechas se guardan como `Date` de BSON (en JSON se muestran como ISO 8601).

```json
{
  "_id": "global",
  "phase": "curando | indexando | listo",
  "cleaning": {
    "status": "en_progreso | terminado",
    "startedAt": "<fecha>",
    "finishedAt": "<fecha>",
    "steps": {
      "rules": "pendiente | en_progreso | terminado",
      "llm":   "pendiente | en_progreso | terminado | omitido | fallido"
    }
  },
  "recommender": { "status": "esperando | entrenando | listo", "trainedAt": "<fecha>", "modelVersion": "<string>", "dataWatermark": "<fecha>" },
  "updatedAt": "<fecha>"
}
```

- Si el documento no existe, o existe pero todavía no tiene `phase`, la fase es **`iniciando`**. `iniciando` nunca se escribe: es lo que reporta el gateway cuando falta el dato.
- Cada servicio actualiza solo sus campos con `$set` (nunca reemplaza el documento) y siempre con `upsert: true`, porque cualquiera de los dos puede ser el primero en escribir.
- `updatedAt` lo actualiza cualquiera que escriba.

### Quién escribe cada campo

| Campo | Escribe | Cuándo |
|---|---|---|
| `cleaning.*` | agente-limpieza | `en_progreso` + `startedAt` al empezar; `terminado` + `finishedAt` al terminar; `steps.*` al empezar y terminar cada paso; `finishedAt` de nuevo si una corrida posterior cambia datos |
| `phase: "curando"` | agente-limpieza | al empezar la limpieza |
| `phase: "indexando"` | agente-limpieza | al terminar la limpieza |
| `phase: "indexando"` | recomendador | solo al **re**entrenar con la limpieza ya terminada (modelo perdido), para que el sistema no figure `listo` mientras no puede recomendar |
| `recommender.*` | recomendador | `esperando` mientras la limpieza no terminó; `entrenando` durante el entrenamiento; `listo` con `trainedAt`, `modelVersion` y `dataWatermark` |
| `phase: "listo"` | recomendador | al terminar de entrenar o de cargar el modelo |

El gateway **solo lee** `system_state`.

### `dataWatermark`

Fecha (`date`) de la reseña más reciente que el recomendador ya incorporó a su modelo. Se calcula y se guarda al entrenar. Más adelante el recomendador la va a usar para detectar reseñas nuevas consultando Mongo periódicamente (`reviews.date > dataWatermark`).

### Modelo en disco

El recomendador guarda el modelo en el volumen `recomendador_data`. Junto con el modelo guarda el `cleaning.finishedAt` de la limpieza con la que entrenó: si al arrancar no coincide con el de `system_state` (por ejemplo, se borró solo el volumen de Mongo), el modelo se considera desactualizado y se reentrena.

### Pasos de la limpieza y corridas posteriores

La limpieza tiene dos pasos: `rules` (reglas determinísticas, siempre se completan) y `llm` (imputación de ratings con Gemini). El paso `llm` termina en:

- `terminado`: se procesaron todas las reseñas pendientes (las que el modelo no pudo calificar quedan con `rating: null` y se auditan como `rating_imputation_failed`).
- `omitido`: no hay `LLM_API_KEY`.
- `fallido`: la API falló de forma persistente (clave inválida, cupo diario agotado, caída). Lo ya imputado queda guardado.

En los dos últimos casos la limpieza **termina igual** (`status: "terminado"`, fase `indexando`) para que el sistema quede usable.

Al arrancar, el agente decide qué hacer:

| `cleaning` | Condición | Corrida |
|---|---|---|
| no existe o `en_progreso` | — | `completa`: reglas + LLM, con las transiciones de fase de siempre |
| `terminado` | `CLEANING_FORCE=true` | `forzada`: reglas + LLM (este último solo si hay clave). Sobre datos ya limpios produce 0 cambios |
| `terminado` | `steps.llm` ≠ `terminado` y hay `LLM_API_KEY` | `solo_llm`: solo el paso del LLM, sobre las reseñas que siguen con `rating: null` |
| `terminado` | otro caso | ninguna (warm start) |

Las corridas `forzada` y `solo_llm` **no tocan `phase` ni `cleaning.status`**: el sistema sigue `listo` mientras corren (cambiar la fase competiría con el recomendador, que ya cargó su modelo). Si cambiaron algún documento, actualizan `cleaning.finishedAt`; así el recomendador detecta en su próximo arranque que su modelo corresponde a otra limpieza y reentrena con las notas nuevas.

## Mongo — datos saneados (`movies`, `reviews`)

Después de la limpieza, los servicios pueden asumir:

| Colección | Campo | Garantía |
|---|---|---|
| `movies` | `title` | string sin espacios al inicio, al final ni repetidos |
| `movies` | `year` | entero entre 1880 y el año actual + 1, o `null` |
| `movies` | `runtime` | entero ≥ 0 (minutos), `null` o ausente |
| `movies` | `genres` | arreglo de strings, sin duplicados (puede ser `[]`) |
| `movies` | `imdb.rating` / `imdb.votes` | número 0–10 / entero ≥ 0, o `null` |
| `reviews` | `user_id` | `usr_0001` … `usr_2000`, o `null` en las reseñas anónimas |
| `reviews` | `anonymous` | `true` en las reseñas anónimas (ausente en las demás). No participan en la personalización ni en el selector de usuario, pero se muestran en la ficha de la película |
| `reviews` | `rating` | entero 1–5, o `null` si no se pudo determinar |
| `reviews` | `rating_imputed` | `true` si la nota la infirió el LLM (la UI la muestra como "nota inferida por IA") |
| `reviews` | `comment` | string, o `null` si era basura |
| `reviews` | `date` | `Date`, o `null` si no era interpretable |
| `reviews` | `movie_id` | `ObjectId` de una película existente |

**Índice único parcial** en `reviews`: `movie_id_1_user_id_1_unique`, `{ movie_id: 1, user_id: 1 }` con `partialFilterExpression: { user_id: { $type: "string" } }`. Garantiza un solo voto por usuario identificado y película; las reseñas anónimas (`user_id: null`) quedan fuera. Una segunda inserción del mismo usuario para la misma película falla con el error de clave duplicada (código `11000`): el ingesta-worker debe tratarlo como un voto que ya existe. El agente lo crea antes de borrar el índice no único `movie_id_1_user_id_1` de `mongo-init.sh`, así siempre hay un índice con esas claves (el healthcheck de mongo lo busca).

## Mongo — auditoría de la limpieza

Las escribe el agente de limpieza; el gateway solo las lee.

### `audit_log`: un documento por corrección

```json
{
  "entity": "movie | review",
  "entityId": "<ObjectId en hexadecimal>",
  "rule": "year_normalized",
  "before": "<valor anterior: cualquier tipo>",
  "after": "<valor nuevo: cualquier tipo, o \"eliminada\">",
  "reason": "justificación del LLM o null",
  "at": "<fecha>"
}
```

| `rule` | Entidad | `before` → `after` |
|---|---|---|
| `title_trimmed`, `year_normalized`, `runtime_normalized`, `genres_normalized` | movie | valor del campo → valor normalizado |
| `imdb_normalized` | movie | `{ rating?, votes? }` → mismos campos normalizados |
| `movie_deduplicated` | movie | `{ movieId }` (copia eliminada) → `{ winnerId, reviewsReassigned }` |
| `review_anonymized` | review | `{ user_id }` → `{ user_id: null, anonymous: true }` |
| `rating_normalized`, `rating_out_of_range`, `date_normalized` | review | valor del campo → valor normalizado |
| `junk_comment` | review | `{ comment }` → `{ comment: null }`, o `{ comment, rating }` → `"eliminada"` |
| `orphan_review_removed` | review | `{ movie_id }` → `"eliminada"` |
| `duplicate_vote_resolved` | review | `{ user_id, movie_id, rating, date }` → `{ keptReviewId }` |
| `rating_imputed_llm` | review | `{ rating: null, comment }` → `{ rating }`; `reason`: justificación del modelo |
| `rating_imputation_failed` | review | `{ rating: null, comment }` → `null`. Solo queda el último intento de cada reseña |

Índices: `{ rule: 1, entity: 1, _id: 1 }` y `{ entity: 1, _id: 1 }`.

### `audit_summary`: documento único `_id: "global"`

```json
{
  "_id": "global",
  "totals": { "year_normalized": 411, "...": 0 },
  "movies":  { "before": 19842, "after": 19151 },
  "reviews": { "before": 61488, "after": 60665 },
  "runs": [
    {
      "mode": "completa | solo_llm | forzada",
      "startedAt": "<fecha>", "finishedAt": "<fecha>", "durationMs": 4350,
      "changes": 8674,
      "llm": "terminado | omitido | fallido | null",
      "steps": [{ "step": "normalizar_peliculas", "durationMs": 542, "changes": 2482 }]
    }
  ],
  "updatedAt": "<fecha>"
}
```

- `totals`: registros de `audit_log` por regla, de todas las corridas.
- `before` se escribe en la corrida `completa` (dataset crudo); `after`, en cada corrida.
- `runs`: las últimas 20 corridas, en orden. `steps[].changes` cuenta documentos modificados o eliminados; `llm` es `null` si la corrida no ejecutó ese paso.

## RabbitMQ — ingesta de reseñas

> Se implementa en un prompt posterior; por ahora solo se documenta.

| Recurso | Nombre | Tipo / propiedades |
|---|---|---|
| Exchange | `flix.reviews` | `direct`, durable |
| Cola | `ingesta.reviews` | durable, enlazada a `flix.reviews` con routing key `review.nueva`, argumento `x-dead-letter-exchange: flix.dlx` |
| Dead letter exchange | `flix.dlx` | `direct`, durable |
| Cola de dead letters | `ingesta.reviews.dlq` | durable, enlazada a `flix.dlx` con routing key `review.nueva` |

Ambos servicios declaran estos recursos al conectarse (declaración idempotente, con los mismos argumentos).

### Sobre de los mensajes

Mensajes persistentes (`deliveryMode: 2`), `contentType: application/json`:

```json
{ "id": "<uuid>", "type": "review.nueva", "version": 1, "occurredAt": "<ISO 8601>", "payload": { } }
```

- `id`: UUID v4 generado por el publicador; sirve para deduplicar.
- `type`: coincide con la routing key.
- `version`: versión del formato de `payload`; un cambio incompatible incrementa este número.
- `occurredAt`: momento en que el usuario envió la reseña.

### `review.nueva`

- **Publica:** gateway, al recibir una reseña del frontend (ya validada).
- **Consume:** ingesta-worker, que la persiste en la colección `reviews`. ACK manual después de escribir en Mongo; un mensaje inválido se rechaza sin reencolar (`nack`, `requeue: false`) y termina en `ingesta.reviews.dlq`.

```json
{
  "id": "0b7c6f0e-6f1a-4d55-9a53-1f0f4e2b9c11",
  "type": "review.nueva",
  "version": 1,
  "occurredAt": "2026-12-02T18:30:00.000Z",
  "payload": {
    "movie_id": "573a1397f29313caabce8475",
    "user_id": "usr_0937",
    "rating": 4,
    "comment": "Muy buena."
  }
}
```

| Campo | Tipo | Reglas |
|---|---|---|
| `movie_id` | string | `ObjectId` de `movies` en hexadecimal (24 caracteres); el worker lo convierte a `ObjectId` |
| `user_id` | string | identificador del usuario (formato del dataset: `usr_NNNN`) |
| `rating` | entero | 1 a 5 |
| `comment` | string | texto de la reseña |

## HTTP — recomendador (interno, `red_back`)

Base: `http://recomendador:8000`. Solo lo llama el gateway.

| Método y ruta | Respuesta |
|---|---|
| `GET /health` | `200 {"status": "ok"}` desde que arranca el servidor |
| `GET /recommendations/user/{user_id}` | `200 {"user_id": "...", "items": []}` si está listo; `503 {"detail": "..."}` si no |
| `GET /similar/{movie_id}` | `200 {"movie_id": "...", "items": []}` si está listo; `503 {"detail": "..."}` si no |

## HTTP — gateway (público, vía Nginx del frontend)

| Método y ruta | Respuesta |
|---|---|
| `GET /api/status` | `200` con `mongo`, `rabbitmq`, `counts`, `phase`, `cleaning` y `recommender` (`null` si no hay dato) |
| `GET /api/recommendations/user/:userId` | proxy a `/recommendations/user/{user_id}` |
| `GET /api/movies/:id/similar` | proxy a `/similar/{movie_id}` |
| `GET /api/audit/summary` | `200` con el documento `audit_summary` (sin `_id`); `404 {"error": "no_summary"}` si todavía no hay |
| `GET /api/audit/records?rule=&entity=&page=&pageSize=` | `200 {"items": [<audit_log>], "page", "pageSize", "total"}`, ordenado por `_id`. `rule` y `entity` son opcionales; `page` ≥ 1 (default 1); `pageSize` 1–50 (default 50). Un valor inválido responde `400` |

Los endpoints de auditoría responden `503 {"error": "mongo_unavailable"}` si el gateway todavía no se conectó a Mongo.

Los dos proxies responden `503 {"error": "not_ready", "message": "...", "phase": "..."}` si la fase no es `listo`, y `503 {"error": "recommender_unavailable", "message": "..."}` si el recomendador no responde o todavía no cargó el modelo.
