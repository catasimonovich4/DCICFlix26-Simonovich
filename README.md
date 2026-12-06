# DCIC-Flix26

Plataforma de catálogo de películas basada en microservicios, orquestada con Docker Compose.
Proyecto final de Tópicos Avanzados de Desarrollo Web (DCIC-UNS, 2026).

## Ejecución

1. Colocar en la raíz el archivo `.env` entregado por Moodle (o crearlo a partir de `.env.example`). Sin él, el sistema funciona igual, pero sin la imputación de ratings por LLM.
2. Levantar todo:

   ```bash
   docker compose up --build
   ```

3. Abrir <http://localhost:8080>.

Si el `.env` se agrega después del primer arranque, basta con volver a correr `docker compose up`: el agente de limpieza ejecuta solo el paso pendiente del LLM.

## Arquitectura

## Agente de limpieza

## Motor de recomendaciones

Híbrido: contenido (TF-IDF sobre géneros, directores, actores principales y sinopsis), filtrado colaborativo (SVD de `scikit-surprise`) y calidad (rating ponderado de IMDb). Detalle de endpoints y actualización en segundo plano en [`docs/contratos.md`](docs/contratos.md); métricas offline en [`docs/evaluacion.md`](docs/evaluacion.md).

- Latencia a través del gateway: `scripts/bench-recs.sh` (p50 y p95 de 200 consultas por endpoint).
- Evaluación offline: `docker compose exec recomendador python evaluate.py`.

## Integraciones con LLM

## Ruta de auditoría `/audit`
