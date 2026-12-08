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
- **Modelo perdido:** `cleaning.status: "terminado"` pero no hay modelo en el volumen (o el modelo corresponde a otra limpieza, o es de un formato anterior) → el recomendador reentrena; la limpieza no se vuelve a correr.
- **Con el sistema `listo`:** el recomendador revisa cada `REFRESH_INTERVAL_S` si hay reseñas nuevas o una limpieza posterior y se actualiza en segundo plano, sin cambiar la fase (ver [Actualización en segundo plano](#actualización-en-segundo-plano)).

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
    },
    "progress": { "step": "imputacion_llm", "current": 12, "total": 54 }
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
| `cleaning.progress` | agente-limpieza | ver [Progreso de la limpieza](#progreso-de-la-limpieza) |
| `phase: "curando"` | agente-limpieza | al empezar la limpieza |
| `phase: "indexando"` | agente-limpieza | al terminar la limpieza |
| `phase: "indexando"` | recomendador | solo al **re**entrenar con la limpieza ya terminada (modelo perdido), para que el sistema no figure `listo` mientras no puede recomendar |
| `recommender.*` | recomendador | `esperando` mientras la limpieza no terminó; `entrenando` durante el entrenamiento de arranque; `listo` con `trainedAt`, `modelVersion` y `dataWatermark`. Un reentrenamiento en segundo plano no pasa por `entrenando`: al terminar actualiza `trainedAt`, `modelVersion` y `dataWatermark` |
| `recommender.dataWatermark` | recomendador | además, cada vez que incorpora reseñas nuevas sin reentrenar |
| `phase: "listo"` | recomendador | al terminar de entrenar o de cargar el modelo |

El gateway **solo lee** `system_state`.

### Progreso de la limpieza

`cleaning.progress` dice en qué paso está la corrida en curso, para que la interfaz muestre el avance del cold start:

- `step`: el nombre del paso, el mismo de `audit_summary.runs[].steps[].step` (`normalizar_peliculas`, `deduplicar_peliculas`, `normalizar_resenas`, `comentarios_basura`, `resenas_huerfanas`, `votos_duplicados`, `imputacion_llm`).
- `current` / `total`: en `imputacion_llm`, lotes enviados al LLM y lotes totales (`total` es `0` si no hay reseñas pendientes); en los pasos de reglas, `null`.

Se escribe al empezar cada paso y después de cada lote del LLM: como mucho una escritura cada `LLM_MIN_INTERVAL_MS`, porque los lotes van espaciados. Se borra al empezar una corrida `completa` y al terminar cualquier corrida. Las corridas `forzada` y `solo_llm` también lo escriben, pero con la fase en `listo` la interfaz no lo muestra. La etapa de entrenamiento no tiene progreso propio: es la fase `indexando`.

### `dataWatermark`

Instante hasta el que las reseñas nuevas ya están reflejadas en las recomendaciones que sirve el recomendador. Se compara con el campo **`createdAt`** de las reseñas (no con `date`: el dataset trae fechas de reseña futuras, hasta 2027).

- Al entrenar vale el momento en que se empezaron a leer los datos: toda reseña persistida antes está en el modelo.
- Cuando el recomendador incorpora reseñas nuevas sin reentrenar, avanza al `createdAt` más reciente que procesó.

### Modelo en disco

El recomendador guarda el modelo en el volumen `recomendador_data`, en `model.joblib` (escrito en un archivo temporal y renombrado, así nunca queda a medio escribir). Contiene el vectorizador TF-IDF, la matriz TF-IDF, los directores, el reparto y la clave de saga de cada película, los similares de cada película, el top 20 de cada usuario, el modelo SVD de Surprise y los metadatos: `format`, `modelVersion`, `trainedAt`, `dataWatermark`, `cleaningFinishedAt` y `reviewCount`.

`format` es la versión del formato del modelo (hoy `2`: tops con MMR, motivos por componente y similares con tope por saga o director). Un modelo de otro formato no se carga: el recomendador reentrena al arrancar, sin volver a correr la limpieza.

`cleaningFinishedAt` es el `cleaning.finishedAt` de la limpieza con la que entrenó: si al arrancar no coincide con el de `system_state` (por ejemplo, se borró solo el volumen de Mongo), el modelo se considera desactualizado y se reentrena. Con el modelo en `model.joblib` intacto, el arranque solo lo carga (warm start).

### Actualización en segundo plano

Una vez `listo`, el recomendador revisa cada `REFRESH_INTERVAL_S` (default 60 s), sin bloquear las consultas:

| Detecta | Hace |
|---|---|
| Reseñas con `createdAt` > `dataWatermark` | Recalcula en el momento el top de cada usuario afectado (perfil de contenido con todas sus reseñas y su vector SVD actual, si lo tiene) y avanza `dataWatermark` |
| `RETRAIN_EVERY_N_REVIEWS` (default 50) o más reseñas con `createdAt` posterior al entrenamiento | Reentrena todo en otro hilo |
| `cleaning.finishedAt` posterior al `cleaningFinishedAt` del modelo (por ejemplo, el paso del LLM se completó en un arranque posterior) | Reentrena todo en otro hilo |

Mientras reentrena sigue sirviendo el modelo anterior y la fase sigue en `listo`. Al terminar reemplaza el modelo en memoria de una sola vez (una única referencia) y lo guarda en el volumen. Los cambios incrementales viven solo en memoria: después de un reinicio se vuelven a aplicar desde el `dataWatermark` del archivo.

Para que esto funcione, **toda reseña nueva debe tener `createdAt`** (ver [Mongo — datos saneados](#mongo--datos-saneados-movies-reviews)). El recomendador crea el índice parcial `createdAt_1` (`partialFilterExpression: { createdAt: { $exists: true } }`) para que esta consulta no recorra la colección.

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
| `reviews` | `rating_imputed` | `true` si la nota la infirió el LLM (la UI la muestra como "nota inferida por IA"); `false` en las reseñas enviadas por la plataforma |
| `reviews` | `comment` | string, o `null` si era basura |
| `reviews` | `date` | `Date`, o `null` si no era interpretable |
| `reviews` | `movie_id` | `ObjectId` de una película existente |
| `reviews` | `createdAt` | `Date` del momento en que se persistió. Ausente en las reseñas del dataset; **obligatorio** en toda reseña nueva (la escribe el ingesta-worker) |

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
| `title_from_duplicate` | movie | título de la copia ganadora → título mejor escrito de otra copia del grupo (mayúsculas y artículo inicial) |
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
  "movies":  { "before": 19842, "after": 19150 },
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
- **Consume:** ingesta-worker, que la persiste en la colección `reviews` con `createdAt` (fecha de persistencia, obligatoria: el recomendador la usa para detectar reseñas nuevas). ACK manual después de escribir en Mongo; un mensaje inválido se rechaza sin reencolar (`nack`, `requeue: false`) y termina en `ingesta.reviews.dlq`.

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
| `comment` | string | texto de la reseña, de 1 a 2000 caracteres (sin espacios al inicio ni al final) |

### Persistencia (ingesta-worker)

- `prefetch` 10 y **ACK manual después de escribir en Mongo**. Si el worker se cae antes del ACK, RabbitMQ reentrega el mensaje: nada se pierde.
- **Upsert por `{ movie_id, user_id }`** (el índice único parcial no admite dos votos del mismo usuario): un voto nuevo del mismo usuario sobre la misma película **reemplaza** al anterior. Como el upsert es idempotente, una reentrega no duplica la reseña.
- Campos que escribe: `user_name` (de una reseña previa del usuario, o `null`), `rating`, `comment`, `date` (= `occurredAt` del sobre), `createdAt` (= momento de la escritura; lo usa el recomendador) y `rating_imputed: false`. Nunca escribe `user_email`.
- **Errores:**
  - mensaje que no es JSON, sobre o `payload` inválido, o película inexistente → `nack` sin reencolar → `ingesta.reviews.dlq`;
  - error de Mongo → hasta 3 reintentos con backoff (0,5 s, 1 s, 2 s) y, si sigue fallando, a la DLQ.

  Cada caso queda en el log con el `id` del mensaje.

## HTTP — recomendador (interno, `red_back`)

Base: `http://recomendador:8000`. Lo llaman el gateway y las herramientas `get_recommendations` y `get_similar` del chat de `asistente-ia`.

| Método y ruta | Respuesta |
|---|---|
| `GET /health` | `200 {"status": "ok"}` desde que arranca el servidor |
| `GET /recommendations/user/{user_id}?limit=20` | `200 [{"movieId", "score", "reason"}]`, el top precalculado del usuario (`limit` 1–20, default 20). `404` si el usuario no está en `usr_0001`…`usr_2000` |
| `GET /similar/{movie_id}?limit=12` | `200 [{"movieId", "score"}]` (`limit` 1–20, default 12). `404` si la película no existe |

Los dos responden `503 {"detail": "..."}` mientras no hay modelo cargado y `422` si `limit` es inválido. Son búsquedas en memoria: no calculan nada en la petición.

- `score`: en las recomendaciones, `α·svd + β·contenido + γ·calidad` con cada componente normalizado a [0, 1] entre los candidatos del usuario; en los similares, `w_sim·coseno + w_q·WR_normalizado`. Pesos en `docker-compose.yml`.
- **Orden de las recomendaciones:** no es el de `score`. Los 100 mejores candidatos por `score` se reordenan con **MMR** (Maximal Marginal Relevance): en cada paso entra el que maximiza `λ·score − (1−λ)·máx_coseno_TF-IDF` con lo ya elegido (`MMR_LAMBDA`, default 0,7; con 1 no se reordena). La lista arranca "sembrada" con el top 10 global por WR, como si ya lo contuviera: esas películas quedan para la fila "Mejor valoradas" y lo que se les parece paga la penalización (detalle y medición en [`docs/evaluacion.md`](evaluacion.md)). El usuario sin reseñas recibe el top por WR reordenado con MMR, sin siembra.
- **Similares:** el top 20 por `score` entre los 100 vecinos más cercanos, con como máximo `SIMILAR_MAX_PER_GROUP` (default 3) películas de una misma saga o de un mismo director. La saga sale del título (hasta el subtítulo y sin número de secuela: *The Godfather: Part II* → `the godfather`); es una heurística, el dataset no trae sagas.
- `reason` (solo en las recomendaciones): se elige al precalcular, **primero por los vínculos de contenido** con las películas que el usuario puntuó alto (4–5 o, si no tiene, desde su propia media), sin importar los pesos. Se evalúa en este orden y gana la primera regla que se cumple:

  | Orden | `type` | Campos extra | Cuándo |
  |---:|---|---|---|
  | 1 | `mismo_director` | `movieId`, `director` | Comparte director con una película que le gustó (la más parecida que lo comparta) |
  | 2 | `mismo_actor` | `movieId`, `actor` | Comparte uno de los 3 actores principales con una película que le gustó |
  | 3 | `porque_te_gusto` | `movieId` | Una película que le gustó tiene coseno TF-IDF ≥ 0,1 con la recomendada (la más parecida) |
  | 4 | `joya_poco_vista` | — | Sin vínculo de contenido y sin reseñas válidas (el SVD no la conoce) |
  | 5 | `gustos_parecidos` | — | Sin vínculo de contenido, y la parte del SVD (`α·svd`) es la que más la subió por encima de la media de los candidatos del usuario |
  | 6 | `popular` | — | Ninguna de las anteriores, o el usuario no tiene reseñas |

  `movieId` es la película que le gustó. El gateway le agrega su `title` (`null` si ya no existe). "Gustos parecidos" va al final a propósito: en este dataset el SVD no supera al baseline de sesgos ([`docs/evaluacion.md`](evaluacion.md)), así que solo explica lo que ningún vínculo de contenido explica.

## Mongo — caché de traducciones (`translations`)

La escribe y la lee solo `asistente-ia`. Un documento por texto e idioma:

```json
{
  "key": "movie:573a1397f29313caabce8347:fullplot",
  "lang": "es",
  "sourceHash": "<sha256 en hexadecimal del texto original>",
  "text": "<traducción>",
  "provider": "gemini",
  "model": "gemini-3.5-flash-lite",
  "translatedAt": "<fecha>"
}
```

- `provider`: `gemini` u `ollama` (el modelo local de respaldo); `model`, el nombre del modelo de ese proveedor. Las entradas anteriores al respaldo no tienen `provider` y se toman como de `gemini`.
- **Política de las entradas de `ollama`:** se sirven solo cuando Gemini no puede traducir. Mientras Gemini responde cuentan como faltantes: se traducen con Gemini y el upsert las reemplaza.

- **Índice único** `key_1_lang_1_unique`: `{ key: 1, lang: 1 }`. Lo crea `asistente-ia` al conectarse.
- Solo se guardan traducciones que pasaron la validación (ver abajo). Al arrancar, `asistente-ia` lee los originales (`plot`, `fullplot`, `comment`) y borra las entradas que no la pasan, por ejemplo las que son el original sin traducir. Informa en el log cuántas revisó y borró, y por qué motivo.
- Una entrada es válida solo si su `sourceHash` coincide con el hash del texto actual; si no, se vuelve a traducir y se reemplaza (upsert por `{ key, lang }`).
- Formato de `key`: `movie:<id>:plot`, `movie:<id>:fullplot` o `review:<id>:comment` (`<id>`: ObjectId en hexadecimal). El modelo local guarda la sinopsis breve que traduce en lugar de un `fullplot` largo bajo su propia clave `movie:<id>:plot`.

## HTTP — asistente-ia (interno, `red_back`)

Base: `http://asistente-ia:3100`. Solo lo llama el gateway.

| Método y ruta | Respuesta |
|---|---|
| `GET /health` | `200 {"status": "ok"}` desde que arranca el servidor |
| `POST /translate` | Cuerpo `{"lang", "items": [{"key", "text"}]}`. `200 {"items": [{"key", "text", "cached", "provider", "sourceKey"?}]}` |
| `POST /chat` | Asistente cinéfilo, ver [abajo](#post-chat-asistente-cinéfilo). `200` con NDJSON |

- `lang`: `es`, `pt`, `fr` o `it` (los originales están en inglés). `items`: de 1 a 25, `key` de hasta 200 caracteres y `text` de 1 a 10 000. Un cuerpo inválido responde `400`.
- `provider`: `gemini` u `ollama`, quién hizo la traducción (también cuando sale de la caché). `sourceKey`: solo cuando se tradujo otro texto en lugar del de `key`; hoy, `movie:<id>:plot` en lugar de un `fullplot` largo (ver [Respaldo local](#respaldo-local-ollama)).
- Las claves con traducción vigente en `translations` salen de la caché (`cached: true`). Un texto que ya está en el idioma pedido (por ejemplo, una reseña nueva escrita en español) no se envía al LLM.
- Las demás van al LLM (`cached: false`): cada texto de más de 800 caracteres (en general el `fullplot`) en una solicitud propia, y todos los cortos juntos en **una sola** solicitud. Salida acotada a 16 384 tokens; si el modelo la corta, se registra en el log.
- **Validación** de cada traducción antes de mostrarla o guardarla. Se rechaza si falta, si es el original (mismas palabras, sin contar puntuación ni mayúsculas), si en un texto de más de 20 palabras comparte más del 60% de las palabras del original, o si sus palabras frecuentes indican otro idioma.
- Una traducción rechazada se reintenta **una vez**, sola y con una consigna que avisa que volvió sin traducir (con temperatura 0,4: a temperatura 0 la misma entrada da la misma respuesta). Si vuelve a fallar, la clave **no aparece** en la respuesta: el cliente muestra el original sin la etiqueta de IA y se intenta de nuevo en la próxima llamada. Las claves repetidas se responden una vez.
- Si Gemini no traduce nada (sin clave, cupo, límite por minuto o API caída), traduce el modelo local cuando corresponde (ver [Respaldo local](#respaldo-local-ollama)).
- `503 {"error": "translation_unavailable", "reason", "message"}` cuando hay algo que traducir y no se puede: `reason` es `no_api_key` (falta `LLM_API_KEY`), `quota_exhausted` (cupo diario agotado), `rate_limited` (el límite por minuto siguió rechazando la solicitud hasta agotar el tiempo disponible), `llm_unavailable` (la API falla, no responde en ~50 s o no devolvió ninguna traducción válida), `local_model_loading` (Gemini falló y el modelo local todavía se está descargando) o `mongo_unavailable`. Con el respaldo desactivado o Ollama sin responder, el motivo es el de Gemini. Lo que ya está en caché se sigue sirviendo con `200`.

### `POST /chat`: asistente cinéfilo

Cuerpo (`400` si no cumple):

```json
{
  "messages": [
    { "role": "user", "content": "¿Qué tienen en común Inception e Interstellar?" }
  ],
  "userId": "usr_0003",
  "movieId": "573a13a3f29313caabd0e371"
}
```

- `messages`: de 1 a 10 turnos (`role`: `user` o `assistant`; `content` de 1 a 1000 caracteres). El último es la pregunta. El servidor no guarda estado: el historial lo manda la interfaz en cada mensaje.
- `userId` (opcional, `usr_NNNN`): el usuario elegido en la interfaz. Solo para él funcionan `get_user_history` y `get_recommendations`.
- `movieId` (opcional): la ficha abierta. "Esta película" se refiere a ella.

El usuario y la película (con su nombre y título, leídos de Mongo) se agregan a las instrucciones del sistema ([`prompts/chat.md`](../services/asistente-ia/prompts/chat.md)).

**Rondas.** Usa *function calling* de Gemini: el modelo decide qué herramientas pedir y `asistente-ia` las ejecuta. Como máximo **3 rondas de herramientas** por mensaje (cada ronda es una solicitud a Gemini, con todas las herramientas que pidió juntas, hasta 6). Si después de la tercera sigue pidiendo, una última solicitud sin herramientas (`functionCallingConfig.mode: NONE`) lo obliga a responder con lo que tiene. Un mensaje cuesta entre **1 y 4 solicitudes**. Todas comparten el presupuesto de ~50 s y la cola del cliente de Gemini (una solicitud a la vez, separadas `LLM_MIN_INTERVAL_MS`).

**Herramientas** (declaraciones en [`prompts/chat-tools.json`](../services/asistente-ia/prompts/chat-tools.json)). Solo leen. Un problema (id inválido, usuario ajeno, recomendador caído) vuelve al modelo como `{ "error": "..." }`, no corta la conversación.

| Herramienta | Devuelve |
|---|---|
| `search_movies({ query?, genre?, year_from?, year_to?, director?, actor?, limit })` | `{ total, movies: [{ id, title, year, genres, directors, cast (4), imdbRating, plot }] }`, hasta 15 (default 8). Misma relevancia que la búsqueda del gateway ([Búsqueda del catálogo](#búsqueda-del-catálogo)), más los filtros, que se cumplen todos. `genre` es un `enum` con los géneros del catálogo. Sin ningún criterio, `error` |
| `get_movie({ id })` | La ficha (`title`, `year`, `runtime`, `rated`, `genres`, `directors`, `writers`, `cast`, `countries`, `languages`, `released`, `awards`, `imdbRating`, `imdbVotes`, `metacritic`, `plot`, `fullplot` hasta 1500 caracteres) y `reviews: { count, averageRating, representative }`: las reseñas con comentario y nota de mejor, del medio y de peor nota (comentarios hasta 300 caracteres) |
| `get_person({ name })` | `{ matchedNames, total, movies: [{ id, title, year, roles: ["director" \| "cast"], imdbRating }] }`: las 25 más votadas donde el nombre (subcadena, al menos 3 letras) aparece en `directors` o `cast`, ordenadas por año |
| `get_user_history({ user_id })` | `{ userId, userName, total, reviews: [{ movieId, title, year, genres, rating, comment }] }`: hasta 30, de mejor a peor nota y, a igual nota, las más recientes. `error` si `user_id` no es el `userId` del cuerpo |
| `get_recommendations({ user_id })` | `{ recommendations: [{ id, title, year, genres, imdbRating, reason: { type, becauseOf?, director?, actor? } }] }`: el top 10 del recomendador con el motivo y el título de la película de referencia. Mismo control de usuario |
| `get_similar({ movie_id })` | `{ similar: [{ id, title, year, genres, imdbRating }] }`: 10 similares del recomendador |

Nunca devuelven `user_email`.

**Películas en la respuesta.** Cada película del catálogo que el modelo menciona va como `[[movie:<id>|Título]]`. Antes de responder, todos los `id` se buscan en `movies` con una sola consulta `$in`: los que existen quedan (en minúscula) y los inexistentes o mal formados se reemplazan por el título en texto plano.

**Respuesta: NDJSON** (`application/x-ndjson`, una línea JSON por evento), para que la interfaz muestre qué está haciendo:

```
{"type":"tool","name":"get_person"}
{"type":"reply","reply":"…[[movie:573a1398f29313caabceb2b3|My Neighbor Totoro]]…","movies":[{"id":"573a1398f29313caabceb2b3","title":"My Neighbor Totoro","year":1988,"poster":"https://…"}],"toolsUsed":["get_person"]}
```

- `tool`: una por herramienta, cuando empieza a ejecutarse.
- `provider`: `{"type": "provider", "provider": "ollama"}`, una vez, cuando Gemini no pudo responder y contesta el modelo local (ver [Respaldo local](#respaldo-local-ollama)). Puede llegar después de líneas `tool` de Gemini.
- `reply`: la última línea. `movies`: las mencionadas que existen, en orden de aparición y sin repetir. `toolsUsed`: los nombres, sin repetir. `provider`: `gemini` u `ollama`.
- **Errores:** si el modelo falla antes de la primera línea, `503 {"error": "chat_unavailable", "reason", "message"}`, con los mismos `reason` que `/translate` (`no_api_key`, `quota_exhausted`, `rate_limited`, `llm_unavailable`, `local_model_loading`, `mongo_unavailable`). Si falla después (el `200` ya se envió), la última línea es `{"type": "error", "error": "chat_unavailable", "reason", "message"}`. Una respuesta vacía del modelo cuenta como `llm_unavailable`.

### Respaldo local (Ollama)

Los servicios `ollama` y `ollama-pull` son opcionales: están en el perfil de Compose `ollama`, desactivado por defecto (`COMPOSE_PROFILES=ollama` o `docker compose --profile ollama up`). Ningún servicio depende de ellos.

Cuando Gemini falla con `no_api_key`, `quota_exhausted`, `rate_limited` o `llm_unavailable`, `asistente-ia` usa el modelo local si:

1. `LLM_FALLBACK` es `ollama` (default; `none` lo desactiva), y
2. `GET http://ollama:11434/api/tags` responde y lista `OLLAMA_MODEL` (un nombre sin tag se compara como `<nombre>:latest`).

Si Ollama responde pero el modelo no está (`ollama-pull` lo sigue descargando): `503` con `reason: "local_model_loading"` y `message: "El modelo local se está descargando, probá en unos minutos."`. Si Ollama no responde, o el host `ollama` no resuelve porque el perfil está apagado: el `503` con el motivo de Gemini (nunca `local_model_loading`). Con el perfil apagado, `asistente-ia` lo avisa una sola vez en el log al arrancar; la resolución del host se guarda y se renueva en segundo plano cada 30 s, así que activar el perfil después no requiere reiniciarlo. Gemini y el modelo local comparten el presupuesto de ~50 s de la solicitud.

Solicitudes a Ollama: `POST /api/chat` con `stream: false`, `keep_alive: "30m"`, `num_ctx: 4096`, una a la vez (cola propia del cliente).

**Traducción.** Un texto por solicitud ([`prompts/translate-local.md`](../services/asistente-ia/prompts/translate-local.md), salida de hasta 600 tokens), en el orden recibido, hasta agotar el presupuesto; lo que no entra no aparece en la respuesta. Solo textos de hasta 800 caracteres: un `fullplot` más largo se reemplaza por el `plot` de la película (leído de Mongo; respuesta con `sourceKey`) y cualquier otro texto largo se omite. Misma validación que con Gemini, sin reintento. Se guarda con `provider: "ollama"`.

**Chat (RAG simple).** Sin *function calling*: `asistente-ia` arma el contexto con las mismas herramientas y hace **una** solicitud ([`prompts/chat-local.md`](../services/asistente-ia/prompts/chat-local.md), salida de hasta 450 tokens), con los últimos 6 turnos y el contexto junto a la pregunta.

- `search_movies` con lo que reconoce del último mensaje: géneros (en español), años o décadas, texto entre comillas o con mayúsculas (títulos, nombres) y hasta 6 palabras de 5 letras o más. Sin nada reconocible, las más votadas. Hasta 12 películas, sin la ficha abierta.
- Con `movieId`: `get_movie` y los 6 primeros de `get_similar` (con `plot` y `directors` leídos de Mongo).
- Con `userId`: `get_user_history` (las 10 mejor calificadas).

Las líneas `tool` del NDJSON se emiten igual, una por herramienta. Antes de validar los `[[movie:…]]`, un enlace con un solo corchete de cada lado se completa; después, cada enlace válido lleva el título del catálogo.

## HTTP — gateway (público, vía Nginx del frontend)

| Método y ruta | Respuesta |
|---|---|
| `GET /api/status` | `200` con `mongo`, `rabbitmq`, `counts`, `phase`, `cleaning` (con `progress` mientras corre la limpieza) y `recommender` (`null` si no hay dato). `rabbitmq` es `true` cuando hay un canal listo para publicar. `counts`: `movies`, `reviews` y `users` (usuarios identificados con al menos una reseña; sale de la misma agregación que `GET /api/users` y se cachea igual); `null` sin Mongo |
| `GET /api/movies?search=&genre=&page=&pageSize=` | `200 {"items", "total", "page", "pageSize"}`. Ítems: `_id`, `title`, `year`, `poster`, `genres`, `imdb.rating`. `genre`: género exacto, combinable con `search`; `page` ≥ 1; `pageSize` 1–50 (default 24). Sin `search`, ordenados por `imdb.votes` descendente. Con `search`, ver [Búsqueda del catálogo](#búsqueda-del-catálogo) |
| `GET /api/genres` | `200 ["Action", ...]`, géneros distintos ordenados. Se cachea en memoria una vez que la fase es `listo` |
| `GET /api/movies/:id` | `200` con el documento completo de la película; `400 {"error": "invalid_id"}` si el id no es un ObjectId; `404 {"error": "not_found"}` si no existe |
| `GET /api/movies/:id/reviews?page=&pageSize=` | `200 {"items", "total", "page", "pageSize"}` con `_id`, `user_id`, `user_name`, `rating`, `rating_imputed`, `anonymous`, `comment`, `date`, `createdAt` (sin `user_email`). Primero las enviadas por la plataforma (`createdAt` descendente), después por `date` descendente; las fechas `null` al final. Mismos `400`/paginado que arriba |
| `GET /api/users?search=` | `200 [{"user_id", "user_name", "reviews"}]`, como máximo 50, de `usr_0001`–`usr_2000`; `search` filtra por id o nombre. Sale de una agregación sobre `reviews` que se cachea en memoria una vez que la fase es `listo` (las cantidades no se actualizan con las reseñas nuevas hasta reiniciar el gateway) |
| `POST /api/reviews` | Cuerpo `{"movieId", "userId", "rating", "comment"}`. Publica `review.nueva` (mensaje persistente, con confirmación del broker) y responde `202 {"id": "<id del mensaje>"}`: la reseña se persiste de forma asincrónica. `503 {"error": "not_ready"}` si la fase no es `listo`; `400 {"error": "invalid_review", "message"}` si `rating` no es entero 1–5, `comment` queda vacío o supera 2000 caracteres, el usuario está fuera del universo o la película no existe; `503 {"error": "broker_unavailable"}` si RabbitMQ no está disponible o no confirma el mensaje. **El gateway no escribe en Mongo** |
| `GET /api/recommendations/user/:userId?limit=` | `200 [<ítem>]` con `reason` (`limit` 1–20, default 20); `404 {"error": "not_found"}` si el usuario no existe |
| `GET /api/movies/:id/similar?limit=` | `200 [<ítem>]` sin `reason` (`limit` 1–20, default 12); `404 {"error": "not_found"}` si la película no existe |
| `POST /api/translate` | Cuerpo `{"lang", "keys": ["movie:<id>:fullplot", "review:<id>:comment", ...]}` (`lang`: `es`, `pt`, `fr` o `it`; de 1 a 25 claves con el formato de [`translations`](#mongo--caché-de-traducciones-translations)). El gateway lee los textos de Mongo (las claves sin texto se omiten) y los envía a `asistente-ia`. `200 {"items": [{"key", "text", "cached"}]}`, `400` si el cuerpo es inválido, `503` con el cuerpo de `asistente-ia` si este no puede traducir, `503 {"error": "translation_unavailable", "reason": "service_unavailable"}` si no responde y `503 {"error": "mongo_unavailable"}`. Funciona en cualquier fase |
| `POST /api/chat` | Ver [Chat](#chat-post-apichat). Solo con la fase `listo` |
| `GET /api/audit/summary` | `200` con el documento `audit_summary` (sin `_id`); `404 {"error": "no_summary"}` si todavía no hay |
| `GET /api/audit/records?rule=&entity=&page=&pageSize=` | `200 {"items": [<audit_log>], "page", "pageSize", "total"}`, ordenado por `_id`. `rule` y `entity` son opcionales; `page` ≥ 1 (default 1); `pageSize` 1–50 (default 50). Un valor inválido responde `400` |

Los endpoints de lectura (catálogo y auditoría) funcionan en cualquier fase y responden `503 {"error": "mongo_unavailable"}` si el gateway todavía no se conectó a Mongo.

Los dos proxies responden `503 {"error": "not_ready", "message": "...", "phase": "..."}` si la fase no es `listo`, y `503 {"error": "recommender_unavailable", "message": "..."}` si el recomendador no responde o todavía no cargó el modelo.

Cada ítem completa la respuesta del recomendador con **una sola** consulta `$in` a `movies` (con proyección); las películas que ya no existen se omiten:

```json
{
  "movieId": "573a1396f29313caabce4a9a", "score": 0.7189,
  "title": "The Godfather", "poster": "https://...", "year": 1972, "genres": ["Crime", "Drama"], "imdb": { "rating": 9.2 },
  "reason": { "type": "porque_te_gusto", "movieId": "573a139af29313caabcef0ad", "title": "Casino" }
}
```

Las dos rutas devuelven el header `Server-Timing` con `recommender`, `mongo` y `total` (ms). Si falla la consulta a Mongo responden `503 {"error": "mongo_unavailable"}`.

### Chat (`POST /api/chat`)

Valida el cuerpo, aplica un límite por cliente y reenvía el stream NDJSON de [`asistente-ia`](#post-chat-asistente-cinéfilo) tal cual (con `X-Accel-Buffering: no`, para que Nginx pase cada línea apenas llega).

- **Mismo cuerpo que `POST /chat`.** `400 {"error": "invalid_chat", "message"}` si no hay entre 1 y 10 mensajes, si alguno no tiene `role` `user`/`assistant` o su texto (sin espacios en los extremos) no tiene entre 1 y 1000 caracteres, si el último no es del usuario, si `userId` está fuera de `usr_0001`–`usr_2000` o si `movieId` no es una película existente. Los textos se reenvían sin los espacios de los extremos.
- **Fase:** `503 {"error": "not_ready", "message", "phase"}` mientras la fase no es `listo`: el chat no compite por el cupo de Gemini con la imputación del agente.
- **Límite por cliente:** `CHAT_MAX_PER_MINUTE` mensajes (default 8) por minuto y dirección IP, en ventana deslizante. La IP sale de `X-Real-IP`, que pone Nginx (la del socket es siempre la de Nginx). Al superarlo: `429 {"error": "too_many_requests", "message", "retryAfter"}` con el header `Retry-After` (segundos). Los mensajes inválidos no cuentan.
- **Errores de `asistente-ia`:** su `503` se reenvía con el mismo cuerpo; si no responde, `503 {"error": "chat_unavailable", "reason": "service_unavailable"}`. Timeout: 55 s.

### Búsqueda del catálogo

`search` es un solo texto que se busca, sin distinguir mayúsculas y como subcadena literal (los caracteres especiales no tienen significado), en `title`, `directors`, `cast` y `genres`; si son 4 dígitos, también coincide con `year`.

- **Orden:** primero las coincidencias en el título, después en director o reparto, después en género o año; dentro de cada grupo, por `imdb.votes` descendente (y `_id`).
- **Motivo:** cada ítem que no coincidió por el título trae `match: { "field": "director" | "cast" | "genre" | "year", "value": "Christopher Nolan" }` (el primer director, actor, género o año que coincidió).

**Enfoque: índice en memoria.** La lógica está en el paquete [`packages/catalog-search`](../packages/catalog-search), que comparten el gateway y la herramienta `search_movies` del chat (cada uno con su propio índice). En el paquete, además del texto, hay filtros por género (exacto, sin distinguir mayúsculas), rango de años, director y actor (subcadenas); el gateway usa solo el de género.

**Índice en el gateway.** Al conectarse a Mongo, el gateway lee de `movies` solo los campos que se buscan o se devuelven (unos pocos MB para ~19 mil películas) y resuelve cada búsqueda recorriéndolos en memoria.

- Un `$or` de expresiones regulares sin ancla y sin distinguir mayúsculas no puede aprovechar índices B-tree: medido en Mongo, con el orden por relevancia calculado en una agregación, tardaba de 105 a 445 ms por consulta (recorre los documentos completos, con `fullplot`, `tomatoes`, etc.).
- Un índice de texto no encuentra subcadenas (`matri`), no exige todas las palabras (`tom hanks` traería cualquier "tom") y ordena por su propio puntaje, no por el criterio de arriba.
- En memoria, el mismo criterio tarda unos milisegundos. Medido con `scripts/bench-search.sh` (50 consultas variadas a través de Nginx y el gateway): **p50 16,7 ms, p95 34,8 ms**, máximo 47 ms.

El índice se reconstruye cuando cambia `cleaning.finishedAt` (por ejemplo, después de una corrida `solo_llm` o `forzada`) y, mientras la fase no es `listo`, como mucho cada 30 s. Una reconstrucción tarda unos 600 ms y la paga la primera búsqueda que la necesita.
