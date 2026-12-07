# Prompt 03 — Agente de limpieza real, LLM externo y auditoría

Leé `CLAUDE.md` y `docs/contratos.md` antes de empezar. El objetivo es reemplazar el stub `runCleaning()` del `agente-limpieza` por la limpieza real, integrar un LLM por API externa para imputar ratings y exponer la auditoría en la ruta `/audit` del frontend. **No toques la coordinación del ciclo de vida** (`system_state`, warm start), salvo lo que se indica abajo.

## 0. Cambios de arquitectura

- **No se usa Ollama.** El LLM es la **API de Google Gemini en su nivel gratuito** (clave creada en Google AI Studio, sin tarjeta), usada con el SDK oficial `@google/genai`. Antes de implementar, revisá la documentación oficial actual para elegir el modelo Flash / Flash-Lite disponible en el nivel gratuito con los límites más amplios, y dejalo como default de `LLM_MODEL`. Reportá qué modelo elegiste y sus límites (RPM, TPM, RPD). Sacá cualquier referencia a Ollama de `CLAUDE.md`, `docs/contratos.md` y el compose.
- La clave **no** va en el repo: los docentes reciben el `.env` real por Moodle y lo colocan en la raíz del proyecto. Crear un `.env.example` versionado con las variables vacías: `LLM_API_KEY=` y `LLM_MODEL=` (con un comentario indicando el modelo elegido). El archivo `.env` va en `.gitignore`.
- En la sección de ejecución del `README.md`, agregá: "Colocar en la raíz el archivo `.env` entregado por Moodle (o crearlo a partir de `.env.example`). Sin él, el sistema funciona igual, pero sin la imputación de ratings por LLM".
- En el compose, pasá las variables con interpolación y defaults (`LLM_API_KEY: ${LLM_API_KEY:-}`). **El proyecto tiene que levantar aunque no exista `.env`**: no uses `env_file:` obligatorio.
- Si falta la clave o la API falla de forma persistente, el agente **no se cae**:
  - completa todas las reglas determinísticas;
  - marca el paso del LLM como `omitido` o `fallido`;
  - termina la limpieza igual, para que el sistema quede usable.

  En el próximo arranque con la clave cargada, debe ejecutar **solo** el paso pendiente del LLM. Para eso, agregá a `system_state.cleaning` el estado por paso (`steps: { rules: "terminado", llm: "omitido" | "terminado" | ... }`) y documentalo en los contratos.

- Actualizá `CLAUDE.md` con todo esto.

## 1. Estructura del código

- Una función por regla, cada una en su módulo (por ejemplo, `rules/movies/*.ts`, `rules/reviews/*.ts`, `llm/*.ts`), orquestadas en orden por un pipeline.
- Escrituras en lote (`bulkWrite`) por bloques, nunca documento por documento.
- **Idempotente:** volver a correr el pipeline sobre datos ya limpios produce 0 cambios.
- Agregá una variable `CLEANING_FORCE` (default `false`) que fuerce a correr el pipeline aunque `system_state` diga `terminado`. Se usa para probar la idempotencia.

## 2. Pipeline (en este orden)

### Paso 1 — Normalizar películas

| Regla                | Corrección                                                                                                                                                                              |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `title_trimmed`      | Quitar espacios al inicio y al final, y colapsar espacios internos múltiples.                                                                                                           |
| `year_normalized`    | Si es string, extraer el primer número de 4 dígitos (`"1981è"` → 1981, `"circa 1934"` → 1934). Válido si está entre 1880 y el año actual + 1; si no, `null`.                            |
| `runtime_normalized` | `"100 min"` / `"122"` → entero. **Negativos → valor absoluto** (verificado con casos reales: _Small Time Crooks_ −94 → 94, _Chinatown_ −130 → 130). Valores no interpretables → `null`. |
| `genres_normalized`  | String → split por `,`, `/` o `\|`, trim de cada uno, sin vacíos ni duplicados. Si falta el campo → `[]`.                                                                               |
| `imdb_normalized`    | `imdb.rating` string → número; `""` o fuera de 0–10 → `null`. `imdb.votes` string → entero; `""` → `null`.                                                                              |

### Paso 2 — Deduplicar películas (`movie_deduplicated`)

- **Clave:** título normalizado en minúsculas + año + primer director (si existe).
- **Ganadora:** la copia con más campos no nulos.
- **Antes** de eliminar las perdedoras, reasignar sus reseñas (`movie_id`) a la ganadora. Registrar en la auditoría el id perdedor, el ganador y cuántas reseñas se reasignaron.

### Paso 3 — Normalizar reseñas

| Regla                 | Corrección                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `review_anonymized`   | Las reseñas con `user_id` vacío (`""`, 228) o `usr_0000` (231) son reseñas **anónimas**: todas tienen `user_name: "Anonymous"` y un mismo email, y no corresponden a una persona. **No se eliminan**: se normalizan a `user_id: null` y `anonymous: true`, y se conservan como reseñas de la comunidad (se muestran en la ficha de la película). No participan en la personalización ni en el selector de usuario. Cualquier otro `user_id` fuera de `usr_0001`–`usr_2000` se trata igual. |
| `rating_normalized`   | String numérico → entero (`"4"` → 4).                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `rating_out_of_range` | Rating fuera de 1–5 o no interpretable (`10`, `-1`, `0`, `6`, `100`, `999`…) → `null`. Así esas reseñas pasan al paso del LLM.                                                                                                                                                                                                                                                                                                                                                             |
| `date_normalized`     | `{$date}` ya válido → sin cambios. `"YYYY-MM-DD"` → ISODate. `"DD/MM/YYYY"` → ISODate, **interpretado siempre como día/mes/año**. Número → timestamp Unix (segundos; si es mayor que 1e12, milisegundos). Texto relativo o no interpretable (`"yesterday"`) → `null`.                                                                                                                                                                                                                      |

### Paso 4 — Comentarios basura (`junk_comment`)

- **Basura:** vacío o solo espacios, solo signos de puntuación (`"..."`, `"???"`), solo dígitos (`"1234"`), o una de estas palabras sin distinguir mayúsculas: `none`, `test`, `asdf`, `idk`, `n/a`, `null`.
- **No son basura** los comentarios cortos pero legítimos (`"ok"`, `"good"`, `"nice"`, etc.).
- Con rating válido (1–5): conservar la reseña y poner `comment: null`.
- Sin rating **y** con comentario basura: eliminar la reseña completa (no hay nota ni texto del cual inferirla).
- Las reseñas sin rating pero con comentario legítimo **no se tocan en este paso**: van al paso 7 para que el LLM infiera la nota.

### Paso 5 — Reseñas huérfanas (`orphan_review_removed`)

Eliminar las reseñas cuyo `movie_id` no existe en `movies`. Va **después** de la reasignación del paso 2.

### Paso 6 — Votos duplicados (`duplicate_vote_resolved`)

Mismo `user_id` + `movie_id` (**excluyendo las anónimas**): conservar la de fecha más reciente (las fechas `null` pierden) y eliminar las demás. Al terminar, crear un **índice único parcial** `{movie_id: 1, user_id: 1}` en `reviews`, con `partialFilterExpression: { user_id: { $type: "string" } }` para que no afecte a las anónimas. Documentalo en los contratos (el worker de ingesta lo va a usar).

### Paso 7 — Imputación de ratings con LLM (`rating_imputed_llm`)

- **Entrada:** reseñas con `rating: null` y `comment` no nulo.
- Enviar en lotes de ~40 reseñas por llamada (para usar pocas solicitudes del cupo gratuito), pidiendo una respuesta **JSON estricta**: `[{ "id": "...", "rating": 1-5, "justification": "..." }]`. La justificación es breve, en español, y explica el tono del texto.
- Validar cada ítem: entero entre 1 y 5 y con un id que pertenezca al lote. Reintentar una vez si la respuesta no es válida.
- **Respetar los límites del nivel gratuito:** una solicitud a la vez, espaciadas según el límite de solicitudes por minuto del modelo (configurable con `LLM_MIN_INTERVAL_MS`). Ante un error 429, esperar el tiempo que indique la respuesta (`retryDelay`) o usar backoff, y reintentar. Si se agota el cupo diario, marcar el paso como `fallido` sin perder lo ya imputado: el próximo arranque continúa desde las reseñas pendientes.
- En la reseña guardar `rating` y `rating_imputed: true` (la UI lo va a mostrar como "nota inferida por IA").
- Las reseñas que fallan quedan con `rating: null` y se registran como `rating_imputation_failed`.
- Las instrucciones para el modelo (el prompt) van en un archivo propio dentro del servicio, no mezcladas en el código.

### Paso 8 — Cierre

- Índices finales.
- Guardar el resumen de la auditoría.
- Actualizar `system_state`: `cleaning.status: "terminado"` y `phase: "indexando"`, como ya hace el stub.

## 3. Auditoría

- Colección `audit_log`, un documento por corrección:
  ```json
  {
    "entity": "movie|review",
    "entityId": "...",
    "rule": "year_normalized",
    "before": "...",
    "after": "...",
    "reason": "justificación del LLM o null",
    "at": "ISODate"
  }
  ```
  Insertar en lote.
- Colección `audit_summary` (documento único): totales por regla, cantidad de películas y reseñas antes y después, y duración de cada paso.
- Documentá los dos esquemas en `docs/contratos.md`.

## 4. Gateway

- `GET /api/audit/summary`
- `GET /api/audit/records?rule=&entity=&page=&pageSize=`: paginado, con `pageSize` de 50 como máximo.

## 5. Frontend — ruta `/audit` (sin enlace en la navegación)

- Tablero de métricas macro: una tarjeta por regla con su total, y películas y reseñas antes/después.
- Tabla paginada de registros, con filtro por regla y entidad. Al expandir un registro, se ve el antes/después y, si es una imputación del LLM, el comentario original y la justificación.
- Si la limpieza todavía está en curso, mostrarlo con el mismo hook `useSystemStatus`.

## 6. Verificación que tenés que hacer y reportarme

1. **Cold start sin `.env`:** levanta, aplica las reglas, el paso del LLM queda `omitido` y el sistema llega a `listo`.
2. **Con la clave cargada** y `docker compose up`: el agente corre **solo** el paso del LLM pendiente.
3. **Cold start completo con la clave:** tabla de totales por regla, comparados con este diagnóstico previo del dataset crudo:

   | Anomalía                             | Diagnóstico previo                              |
   | ------------------------------------ | ----------------------------------------------- |
   | Años como string                     | 321                                             |
   | Duraciones como string / negativas   | 255 / 78                                        |
   | Géneros como string                  | 378                                             |
   | Títulos con espacios                 | 417                                             |
   | Ratings como string                  | 873                                             |
   | Ratings fuera de rango               | ~1.211                                          |
   | Ratings `null`                       | 928                                             |
   | Fechas como string / número          | 733 / 177                                       |
   | Reseñas anónimas (`""` + `usr_0000`) | 459                                             |
   | Huérfanas                            | ~350                                            |
   | Votos duplicados                     | ~458                                            |
   | Películas duplicadas                 | ~701 por título+año, menos al sumar el director |

   Explicá cualquier diferencia importante.

4. **Script `scripts/verify-clean.sh`:** consulta Mongo (vía `docker compose exec mongo mongosh`) y comprueba con PASS/FAIL que no queden años o duraciones no numéricas, géneros como string, ratings fuera de 1–5, fechas como string, huérfanas, votos duplicados de usuarios identificados, ni `user_id` fuera de rango que no estén marcados como anónimos.
5. **Idempotencia:** con `CLEANING_FORCE=true`, una segunda corrida produce 0 cambios.
6. Tiempo total de la limpieza y del paso del LLM.
7. `/audit` funcionando, con capturas o una descripción de lo que se ve.
8. `verify-isolation.sh` sigue dando PASS.
9. Archivos creados o modificados, decisiones tomadas y riesgos.
