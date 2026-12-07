#!/usr/bin/env bash
# Latency of the recommendation endpoints through the gateway (via the frontend's Nginx, like the UI).
# Usage: scripts/bench-recs.sh   (with `docker compose up` running and the phase in "listo")
# Sends N requests to each endpoint over one keep-alive connection and reports p50/p95;
# exits 1 if a p95 reaches 100 ms or a request does not answer 200.
set -uo pipefail

cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1

BASE_URL="${BASE_URL:-http://localhost:8080}"
N="${N:-200}"
LIMIT_MS=100
failures=0

movie_ids=$(docker compose exec -T mongo mongosh --quiet peliculas-proyectos --eval \
  "db.movies.aggregate([{\$sample:{size:${N}}},{\$project:{_id:1}}]).forEach(d => print(d._id.toHexString()))" | tr -d '\r')
if [ "$(echo "$movie_ids" | wc -l)" -lt "$N" ]; then
  echo "No se pudieron leer ${N} películas de Mongo" >&2
  exit 2
fi

# Prints "<http_code> <seconds>" per request; one curl process reuses the connection.
measure() {
  local args=()
  while read -r url; do args+=(-o /dev/null -w '%{http_code} %{time_total}\n' "$url"); done
  curl -s "${args[@]}"
}

report() {
  local name="$1" results="$2"
  local errors p50 p95
  errors=$(echo "$results" | awk '$1 != 200' | wc -l)
  read -r p50 p95 < <(echo "$results" | awk '{print $2 * 1000}' | sort -n | awk '
    { v[NR] = $1 }
    END {
      i50 = int(NR * 0.50 + 0.999999); i95 = int(NR * 0.95 + 0.999999)
      printf "%.1f %.1f\n", v[i50], v[i95]
    }')
  printf '%-40s n=%s  p50=%6s ms  p95=%6s ms  errores=%s\n' "$name" "$(echo "$results" | wc -l)" "$p50" "$p95" "$errors"
  if [ "$errors" -gt 0 ] || awk -v p="$p95" -v l="$LIMIT_MS" 'BEGIN { exit !(p >= l) }'; then
    failures=$((failures + 1))
  fi
}

# Warm-up: the first request opens connections in Nginx, the gateway and the recommender.
curl -s -o /dev/null "${BASE_URL}/api/recommendations/user/usr_0001"

users=$(for i in $(seq 1 "$N"); do printf '%s/api/recommendations/user/usr_%04d\n' "$BASE_URL" "$(( (i * 7) % 2000 + 1 ))"; done)
report "GET /api/recommendations/user/:userId" "$(echo "$users" | measure)"

similar=$(echo "$movie_ids" | sed "s#^#${BASE_URL}/api/movies/#; s#\$#/similar#")
report "GET /api/movies/:id/similar" "$(echo "$similar" | measure)"

if [ "$failures" -gt 0 ]; then
  printf '\033[31m[FAIL]\033[0m p95 >= %s ms o respuestas distintas de 200\n' "$LIMIT_MS"
  exit 1
fi
printf '\033[32m[PASS]\033[0m p95 < %s ms en los dos endpoints\n' "$LIMIT_MS"
