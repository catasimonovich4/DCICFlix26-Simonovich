#!/usr/bin/env bash
# Checks the network isolation required by the project against the running compose stack.
# Usage: scripts/verify-isolation.sh   (with `docker compose up` already running)
set -uo pipefail

cd "$(dirname "$0")/.."
# Git Bash on Windows would otherwise rewrite arguments that look like paths.
export MSYS_NO_PATHCONV=1

GATEWAY_PORT="${GATEWAY_PORT:-3000}"
failures=0

pass() { printf '\033[32m[PASS]\033[0m %s\n' "$1"; }
fail() { printf '\033[31m[FAIL]\033[0m %s\n' "$1"; failures=$((failures + 1)); }

# A stopped container would make the "must not resolve" check pass for the wrong reason.
for service in frontend gateway ingesta-worker asistente-ia; do
  if [ -z "$(docker compose ps --status running --quiet "$service")" ]; then
    printf '\033[31m[ERROR]\033[0m el servicio "%s" no está corriendo; ejecutá `docker compose up` primero.\n' "$service"
    exit 2
  fi
done

if docker compose exec -T frontend getent hosts mongo >/dev/null 2>&1; then
  fail "frontend resuelve el host 'mongo' (debería estar aislado)"
else
  pass "frontend NO resuelve el host 'mongo'"
fi

if docker compose exec -T frontend wget -qO- -T 5 "http://gateway:${GATEWAY_PORT}/health" 2>/dev/null | grep -q '"status":"ok"'; then
  pass "frontend alcanza al gateway (GET /health)"
else
  fail "frontend no alcanza al gateway (GET http://gateway:${GATEWAY_PORT}/health)"
fi

if address=$(docker compose exec -T gateway getent hosts mongo 2>/dev/null); then
  pass "gateway resuelve el host 'mongo' ($(echo "$address" | awk '{print $1}'))"
else
  fail "gateway no resuelve el host 'mongo'"
fi

# The worker lives in red_back + red_datos only: it must not see the public-facing frontend.
if docker compose exec -T ingesta-worker getent hosts frontend >/dev/null 2>&1; then
  fail "ingesta-worker resuelve el host 'frontend' (debería estar aislado)"
else
  pass "ingesta-worker NO resuelve el host 'frontend'"
fi

if docker compose exec -T ingesta-worker getent hosts mongo >/dev/null 2>&1; then
  pass "ingesta-worker resuelve el host 'mongo'"
else
  fail "ingesta-worker no resuelve el host 'mongo'"
fi

# asistente-ia talks to the LLM API and Mongo; it and the frontend must not see each other.
if docker compose exec -T asistente-ia getent hosts frontend >/dev/null 2>&1; then
  fail "asistente-ia resuelve el host 'frontend' (debería estar aislado)"
else
  pass "asistente-ia NO resuelve el host 'frontend'"
fi

if docker compose exec -T frontend getent hosts asistente-ia >/dev/null 2>&1; then
  fail "frontend resuelve el host 'asistente-ia' (debería estar aislado)"
else
  pass "frontend NO resuelve el host 'asistente-ia'"
fi

# ollama (the optional local fallback, Compose profile "ollama") needs internet to download its
# model: red_back only, never red_datos. With the profile off it must not exist at all.
if [ -n "$(docker compose --profile ollama ps --status running --quiet ollama)" ]; then
  if docker compose exec -T frontend getent hosts ollama >/dev/null 2>&1; then
    fail "frontend resuelve el host 'ollama' (debería estar aislado)"
  else
    pass "frontend NO resuelve el host 'ollama'"
  fi

  networks=$(docker inspect --format '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "$(docker compose --profile ollama ps --quiet ollama)")
  if echo "$networks" | grep -q 'red_datos'; then
    fail "ollama está en red_datos (redes: ${networks% })"
  else
    pass "ollama NO está en red_datos (redes: ${networks% })"
  fi

  if docker compose exec -T asistente-ia getent hosts ollama >/dev/null 2>&1; then
    pass "asistente-ia resuelve el host 'ollama'"
  else
    fail "asistente-ia no resuelve el host 'ollama'"
  fi
else
  if [ -n "$(docker compose --profile ollama ps --all --quiet ollama)" ]; then
    fail "el contenedor de ollama existe pero no está corriendo"
  else
    pass "perfil 'ollama' desactivado: el contenedor de ollama no existe"
  fi

  if docker compose exec -T asistente-ia getent hosts ollama >/dev/null 2>&1; then
    fail "asistente-ia resuelve el host 'ollama' con el perfil desactivado"
  else
    pass "asistente-ia NO resuelve el host 'ollama' (sin respaldo local)"
  fi
fi

echo
if [ "$failures" -eq 0 ]; then
  echo "Resultado: todas las verificaciones pasaron."
else
  echo "Resultado: ${failures} verificación(es) fallaron."
  exit 1
fi
