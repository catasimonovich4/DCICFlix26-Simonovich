# Prompt — Reglas permanentes de Git y del cupo del LLM

Agregá a `CLAUDE.md` estas dos secciones (redactadas como reglas, sin perder nada de lo que ya hay) e incluilas en un commit dentro de la rama de la tarea en curso.

## Flujo de Git

- `master` es **producción**. `develop` es la rama de **integración**. Todo cambio entra primero a `develop`.
- **Al empezar cada tarea:**
  ```
  git checkout develop && git pull
  git checkout -b feat/<nombre-de-la-tarea>
  ```
- Hacé commits chicos y lógicos, con mensajes en español en formato Conventional Commits (`feat(servicio): ...`, `fix(...)`, `docs: ...`, `chore: ...`, `build(...)`).
- **Al terminar:** `git push -u origin feat/<nombre-de-la-tarea>` y reportá la lista de commits más una descripción sugerida para el PR, con `develop` como base.
- **Prohibido:**
  - push, merge o commits directos a `develop` o `master`;
  - `--force`;
  - rebase de ramas ya publicadas;
  - abrir, aprobar o mergear PRs. **Los PRs los hace la usuaria.**
- **Si la rama tiene conflictos con `develop`:** mergeá `develop` en la rama (`git merge develop`, no rebase), resolvé los conflictos, verificá que todo siga funcionando y hacé push.
- **Nunca** commitear `.env`, `docker-compose.override.yml` ni `dataset/*.json`. Antes de cada commit, revisar `git diff --cached` buscando claves (`AIza`, `LLM_API_KEY=` con valor). Si aparece una clave, frená y avisá.

## Cupo del LLM (Gemini, nivel gratuito)

- Cada cold start completo consume unas **54 solicitudes** a Gemini, y el cupo diario es limitado y compartido con la evaluación de los docentes.
- **Evitar `docker compose down -v`.** Para reiniciar, usar `docker compose down` / `up` o `docker compose restart <servicio>`, que mantienen la base limpia.
- Si una verificación **necesita** un cold start, hacerlo **sin LLM**: desactivarlo para esa corrida sin modificar `.env` (por ejemplo, sobreescribiendo la variable desde la línea de comandos). El paso queda `omitido` y las reglas se prueban igual. Documentá en el README cómo se hace.
- Un cold start **con** LLM solo se hace si la usuaria lo pide explícitamente. Reportá siempre cuántas solicitudes a Gemini consumió cada verificación.
