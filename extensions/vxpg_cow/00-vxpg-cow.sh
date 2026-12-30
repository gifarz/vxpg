#!/bin/sh
set -eu

# Preload vxpg_cow on real postmaster startup after initdb completes.
if ! grep -q "vxpg_cow" "$PGDATA/postgresql.conf" 2>/dev/null; then
  echo "shared_preload_libraries = 'vxpg_cow'" >> "$PGDATA/postgresql.conf"
  sync "$PGDATA/postgresql.conf" 2>/dev/null || sync
fi

# Install vxpg_cow + independent Postgres oracles (amcheck, pageinspect, pg_buffercache)
# into BOTH template1 (so every future CREATE DATABASE inherits them) and $POSTGRES_DB.
for db in template1 "$POSTGRES_DB"; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$db" <<-EOSQL
    CREATE EXTENSION IF NOT EXISTS vxpg_cow;
    CREATE EXTENSION IF NOT EXISTS amcheck;
    CREATE EXTENSION IF NOT EXISTS pageinspect;
    CREATE EXTENSION IF NOT EXISTS pg_buffercache;
EOSQL
done
