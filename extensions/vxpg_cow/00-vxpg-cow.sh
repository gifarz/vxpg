#!/bin/sh
set -eu

# Preload vxpg_cow and enable logical delta tracking + commit timestamps on real postmaster startup.
if ! grep -q "vxpg_cow" "$PGDATA/postgresql.conf" 2>/dev/null; then
  cat >> "$PGDATA/postgresql.conf" <<'EOF'
shared_preload_libraries = 'vxpg_cow'
wal_level = logical
max_replication_slots = 16
max_wal_senders = 16
track_commit_timestamp = on
EOF
  sync "$PGDATA/postgresql.conf" 2>/dev/null || sync
fi

# Install vxpg_cow + amcheck into BOTH template1 (so every future CREATE DATABASE
# inherits them automatically) and the default database ($POSTGRES_DB).
for db in template1 "$POSTGRES_DB"; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$db" <<-EOSQL
    CREATE EXTENSION IF NOT EXISTS vxpg_cow;
    CREATE EXTENSION IF NOT EXISTS amcheck;
EOSQL
done
