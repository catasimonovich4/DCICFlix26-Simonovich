#!/usr/bin/env bash
# Runs the unit tests of every service inside Docker (the "test" stage of each Dockerfile), so the
# host needs neither Node nor Python. The production images are not built or changed.
# Usage: scripts/test-all.sh
set -uo pipefail

cd "$(dirname "$0")/.."

SERVICES=(agente-limpieza asistente-ia gateway ingesta-worker recomendador)
logs=$(mktemp -d)
trap 'rm -rf "$logs"' EXIT
start=$(date +%s)
# Color codes of the test output, removed from the logs (BSD sed does not understand \x1b).
ansi="$(printf '\033')\[[0-9;]*m"

pids=()
for service in "${SERVICES[@]}"; do
  # The services that import packages/catalog-search get it as an additional build context,
  # like in docker-compose.yml.
  extra=()
  case "$service" in
    asistente-ia | gateway) extra=(--build-context catalog-search=packages/catalog-search) ;;
  esac
  # --no-cache-filter runs the tests again even if nothing changed; cacheonly exports no image.
  # ${extra[@]+...} keeps an empty array from failing under `set -u` in bash 3.2 (macOS).
  docker build --target test --no-cache-filter test --output type=cacheonly --progress=plain \
    ${extra[@]+"${extra[@]}"} "services/$service" >"$logs/$service.log" 2>&1 &
  pids+=($!)
done

failures=0
for i in "${!SERVICES[@]}"; do
  service=${SERVICES[$i]}
  wait "${pids[$i]}"
  status=$?
  # Vitest prints "Tests  113 passed (113)"; pytest, "11 passed in 3.15s".
  summary=$(sed -E "s/${ansi}//g" "$logs/$service.log" |
    grep -E 'Tests +[0-9]+|[0-9]+ (passed|failed).* in [0-9.]+s' | tail -1 | sed -E 's/^(#[0-9]+ )?[0-9.]+ +//')
  if [ "$status" -eq 0 ]; then
    printf '\033[32m[PASS]\033[0m %-16s %s\n' "$service" "$summary"
  else
    printf '\033[31m[FAIL]\033[0m %-16s %s\n' "$service" "${summary:-la etapa test no terminó}"
    sed -E "s/${ansi}//g" "$logs/$service.log" | tail -60 | sed 's/^/    /'
    failures=$((failures + 1))
  fi
done

echo
echo "Tiempo total: $(($(date +%s) - start)) s"
if [ "$failures" -eq 0 ]; then
  echo "Resultado: todos los tests pasaron."
else
  echo "Resultado: ${failures} servicio(s) con tests fallidos."
  exit 1
fi
