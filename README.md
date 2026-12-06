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

### Arrancar sin LLM (para cuidar el cupo de Gemini)

Un cold start completo hace unas 54 solicitudes a Gemini. Para probar desde cero sin gastar cupo y sin tocar el `.env`, se le indica a Compose que no lea ese archivo:

```bash
# Bash (Linux, macOS, Git Bash)
docker compose --env-file /dev/null down -v
docker compose --env-file /dev/null up --build
```

```powershell
# PowerShell
docker compose --env-file NUL down -v
docker compose --env-file NUL up --build
```

La limpieza corre todas las reglas y deja el paso del LLM `omitido`. Mientras se quiera seguir sin LLM, los `up` siguientes también llevan `--env-file`: el primer arranque normal (con el `.env`) ejecuta el paso pendiente y consume el cupo.

Para reiniciar sin perder la base limpia, usar `docker compose down` / `up` o `docker compose restart <servicio>`; `down -v` borra los volúmenes y obliga a limpiar de nuevo.

## Arquitectura

## Agente de limpieza

## Motor de recomendaciones

Híbrido: contenido (TF-IDF sobre géneros, directores, actores principales y sinopsis), filtrado colaborativo (SVD de `scikit-surprise`) y calidad (rating ponderado de IMDb). Detalle de endpoints y actualización en segundo plano en [`docs/contratos.md`](docs/contratos.md); métricas offline en [`docs/evaluacion.md`](docs/evaluacion.md).

- Latencia a través del gateway: `scripts/bench-recs.sh` (p50 y p95 de 200 consultas por endpoint).
- Evaluación offline: `docker compose exec recomendador python evaluate.py`.

## Integraciones con LLM

## Ruta de auditoría `/audit`
