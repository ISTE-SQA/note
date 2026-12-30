#!/usr/bin/env bash
# Copies the development database from its PostgreSQL 17 volume into the PostgreSQL 19 one that
# `infra/docker-compose.yaml` uses. Run it once, with `npm run dev` stopped:
#
#   scripts/move-dev-postgres.sh
#
# A dump and a restore, because the two major versions cannot open each other's files. The old volume
# keeps everything it has and is still there afterwards; the last line printed is how to remove it. Refuses
# when the new volume already has containers in it.
set -euo pipefail

cd "$(dirname "$0")/.."
compose=(docker compose -f infra/docker-compose.yaml)
project=$("${compose[@]}" config --format json | sed -n 's/^  "name": "\(.*\)",$/\1/p')
old=${project}_postgres-data
reader=${project}-postgres-17-reader

docker volume inspect "$old" > /dev/null 2>&1 || { echo "There is no volume $old: nothing to move."; exit 0; }

# Whatever holds the old volume has to let go of it: two servers on one directory corrupt it.
"${compose[@]}" stop postgres
if [ -n "$(docker ps -q --filter "volume=$old")" ]; then
    echo "A running container still uses $old. Stop it first." >&2
    exit 1
fi
"${compose[@]}" up -d --wait postgres
in_new() { "${compose[@]}" exec -T postgres "$@"; }

rows='select count(*) from container'
if [ "$(in_new psql -U note -d note -Atc "select to_regclass('public.container') is not null")" = t ] &&
    [ "$(in_new psql -U note -d note -Atc "$rows")" != 0 ]; then
    echo "The new database already has containers in it. Nothing was changed." >&2
    exit 1
fi

trap 'docker stop "$reader" > /dev/null 2>&1 || true' EXIT
docker run -d --rm --name "$reader" -v "$old:/var/lib/postgresql/data" postgres:17-alpine > /dev/null
for _ in $(seq 60); do
    docker exec "$reader" pg_isready -h 127.0.0.1 -U note -q && break
    sleep 1
done

in_new dropdb -U note --force note
in_new createdb -U note note
docker exec "$reader" pg_dump -U note -Fc note | in_new pg_restore -U note -d note --exit-on-error
in_new psql -U note -d note -qc analyze

counts="select format('%I.%I', nspname, relname), (xpath('/row/c/text()',
    query_to_xml(format('select count(*) c from %I.%I', nspname, relname), false, true, '')))[1]
    from pg_class c join pg_namespace n on n.oid = relnamespace
    where relkind = 'r' and nspname not in ('pg_catalog', 'information_schema') order by 1"
if ! diff <(docker exec "$reader" psql -U note -d note -Atc "$counts") <(in_new psql -U note -d note -Atc "$counts"); then
    echo "The two databases do not have the same rows (above: < old, > new). The old one is untouched." >&2
    exit 1
fi
echo "Moved to PostgreSQL 19, with the same number of rows in every table."
echo "The old volume is kept. When you no longer want it: docker volume rm $old"
