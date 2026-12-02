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
- **Warm start:** el documento ya dice `cleaning.status: "terminado"` → el agente termina sin hacer nada y el recomendador carga el modelo del volumen `recomendador_data` sin entrenar. La fase es `listo` desde el principio.
- **Modelo perdido:** `cleaning.status: "terminado"` pero no hay modelo en el volumen (o el modelo corresponde a otra limpieza) → el recomendador reentrena; la limpieza no se vuelve a correr.

## Mongo — colección `system_state`

Un único documento, `_id: "global"`. Las fechas se guardan como `Date` de BSON (en JSON se muestran como ISO 8601).

```json
{
  "_id": "global",
  "phase": "curando | indexando | listo",
  "cleaning":    { "status": "en_progreso | terminado", "startedAt": "<fecha>", "finishedAt": "<fecha>" },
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
| `cleaning.*` | agente-limpieza | `en_progreso` + `startedAt` al empezar; `terminado` + `finishedAt` al terminar |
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

Los dos proxies responden `503 {"error": "not_ready", "message": "...", "phase": "..."}` si la fase no es `listo`, y `503 {"error": "recommender_unavailable", "message": "..."}` si el recomendador no responde o todavía no cargó el modelo.
