#!/usr/bin/env bash
# Latency of the catalog search through the gateway (via the frontend's Nginx, like the UI).
# Usage: scripts/bench-search.sh   (with `docker compose up` running)
# Sends 50 varied searches (title, director, actor, genre, year, combined with a genre filter,
# broad and empty results) over one keep-alive connection; exits 1 if p95 reaches 300 ms.
set -uo pipefail

BASE_URL="${BASE_URL:-http://localhost:8080}"
LIMIT_MS=300

queries=(
  "matrix" "toy story" "godfather" "star wars" "lord of the rings" "alien" "batman" "love" "the" "night"
  "nolan" "spielberg" "tarantino" "scorsese" "kubrick" "hitchcock" "coppola" "miyazaki" "fincher" "almod"
  "tom hanks" "meryl streep" "de niro" "dicaprio" "scarlett johansson" "denzel" "cate blanchett" "brad pitt" "kate winslet" "morgan freeman"
  "comedy" "drama" "horror" "sci-fi" "western" "animation" "documentary" "film-noir"
  "1994" "1972" "2001" "2015" "1950"
  "tom hanks&genre=Drama" "nolan&genre=Action" "love&genre=Comedy" "2010&genre=Horror" "the&genre=Western"
  "zzzz-sin-resultados" "a"
)

urls=()
for q in "${queries[@]}"; do
  search="${q%%&*}"
  extra=""
  [ "$search" != "$q" ] && extra="&${q#*&}"
  urls+=("${BASE_URL}/api/movies?search=$(printf '%s' "$search" | sed 's/ /%20/g')${extra}")
done

# Warm-up: opens the connections and makes sure the gateway's search index is built.
curl -s -o /dev/null "${BASE_URL}/api/movies?search=warmup"

args=()
for url in "${urls[@]}"; do args+=(-o /dev/null -w '%{http_code} %{time_total}\n' "$url"); done
results=$(curl -s "${args[@]}")

errors=$(echo "$results" | awk '$1 != 200' | wc -l)
read -r p50 p95 max < <(echo "$results" | awk '{print $2 * 1000}' | sort -n | awk '
  { v[NR] = $1 }
  END {
    i50 = int(NR * 0.50 + 0.999999); i95 = int(NR * 0.95 + 0.999999)
    printf "%.1f %.1f %.1f\n", v[i50], v[i95], v[NR]
  }')
printf 'GET /api/movies?search=  n=%s  p50=%s ms  p95=%s ms  max=%s ms  errores=%s\n' \
  "$(echo "$results" | wc -l)" "$p50" "$p95" "$max" "$errors"

if [ "$errors" -gt 0 ] || awk -v p="$p95" -v l="$LIMIT_MS" 'BEGIN { exit !(p >= l) }'; then
  printf '\033[31m[FAIL]\033[0m p95 >= %s ms o respuestas distintas de 200\n' "$LIMIT_MS"
  exit 1
fi
printf '\033[32m[PASS]\033[0m p95 < %s ms\n' "$LIMIT_MS"
