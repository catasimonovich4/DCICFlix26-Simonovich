#!/usr/bin/env bash
# Checks that the cleaned dataset has none of the known anomalies left.
# Usage: scripts/verify-clean.sh   (with `docker compose up` running and the cleaning finished)
set -uo pipefail

cd "$(dirname "$0")/.."
# Git Bash on Windows would otherwise rewrite arguments that look like paths.
export MSYS_NO_PATHCONV=1

if [ -z "$(docker compose ps --status running --quiet mongo)" ]; then
  printf '\033[31m[ERROR]\033[0m el servicio "mongo" no está corriendo; ejecutá `docker compose up` primero.\n'
  exit 2
fi

# Each check prints "<count>|<description>"; a check passes when the count of offending documents is 0.
read -r -d '' QUERIES <<'JS'
const identified = /^usr_(000[1-9]|00[1-9]\d|0[1-9]\d\d|1\d\d\d|2000)$/;
const checks = [
  ['años no numéricos', db.movies.countDocuments({ year: { $exists: true, $ne: null, $not: { $type: 'number' } } })],
  ['duraciones no numéricas o negativas', db.movies.countDocuments({ runtime: { $exists: true, $ne: null, $not: { $type: 'number', $gte: 0 } } })],
  ['géneros guardados como string (o sin arreglo)', db.movies.countDocuments({ genres: { $not: { $type: 'array' } } })],
  ['títulos con espacios sobrantes', db.movies.countDocuments({ title: /^\s|\s$|\s\s/ })],
  ['imdb.rating / imdb.votes como string', db.movies.countDocuments({ $or: [{ 'imdb.rating': { $type: 'string' } }, { 'imdb.votes': { $type: 'string' } }] })],
  ['ratings fuera de 1–5', db.reviews.countDocuments({ rating: { $ne: null, $nin: [1, 2, 3, 4, 5] } })],
  ['ratings guardados como string', db.reviews.countDocuments({ rating: { $type: 'string' } })],
  ['fechas como string o número', db.reviews.countDocuments({ date: { $type: ['string', 'int', 'long', 'double'] } })],
  ['reseñas huérfanas', db.reviews.aggregate([
    { $lookup: { from: 'movies', localField: 'movie_id', foreignField: '_id', as: 'movie' } },
    { $match: { movie: { $size: 0 } } },
    { $count: 'n' },
  ]).toArray()[0]?.n ?? 0],
  ['votos duplicados de usuarios identificados', db.reviews.aggregate([
    { $match: { user_id: { $type: 'string' } } },
    { $group: { _id: { movie: '$movie_id', user: '$user_id' }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
    { $count: 'n' },
  ]).toArray()[0]?.n ?? 0],
  ['user_id fuera de usr_0001–usr_2000 sin marcar como anónima', db.reviews.countDocuments({
    user_id: { $not: identified },
    $nor: [{ user_id: null, anonymous: true }],
  })],
  ['índice único parcial {movie_id, user_id} en reviews', db.reviews.getIndexes().some((i) =>
    i.unique && i.key.movie_id === 1 && i.key.user_id === 1 && i.partialFilterExpression) ? 0 : 1],
];
checks.forEach(([name, count]) => print(`${count}|${name}`));
JS

if ! output=$(docker compose exec -T mongo mongosh --quiet peliculas-proyectos --eval "$QUERIES"); then
  printf '\033[31m[ERROR]\033[0m no se pudo consultar Mongo.\n'
  exit 2
fi

failures=0
while IFS='|' read -r count name; do
  [ -z "$name" ] && continue
  if [ "$count" = "0" ]; then
    printf '\033[32m[PASS]\033[0m %s\n' "$name"
  else
    printf '\033[31m[FAIL]\033[0m %s: %s\n' "$name" "$count"
    failures=$((failures + 1))
  fi
done <<< "$(printf '%s' "$output" | tr -d '\r')"

echo
if [ "$failures" -eq 0 ]; then
  echo "Resultado: todas las verificaciones pasaron."
else
  echo "Resultado: ${failures} verificación(es) fallaron."
  exit 1
fi
