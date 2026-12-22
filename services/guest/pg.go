package main

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

type tableMetric struct {
	Schema   string `json:"schema"`
	Name     string `json:"name"`
	RowCount int64  `json:"rowCount"`
	Bytes    int64  `json:"bytes"`
}

type lineageRow struct {
	ID        int64  `json:"id"`
	MachineID string `json:"machineId"`
	Event     string `json:"event"`
	LSN       string `json:"lsn"`
	CreatedAt string `json:"createdAt"`
}

type queryResult struct {
	Columns    []string `json:"columns"`
	Rows       [][]any  `json:"rows"`
	RowCount   int      `json:"rowCount"`
	DurationMs float64  `json:"durationMs"`
	Error      string   `json:"error,omitempty"`
}

func pgDSN(password, database string) string {
	if database == "" {
		database = "postgres"
	}
	if password == "" {
		password = "vxpg"
	}
	return fmt.Sprintf("postgres://postgres:%s@127.0.0.1:5432/%s?sslmode=disable", password, database)
}

func connectPG(ctx context.Context, password, database string) (*pgx.Conn, error) {
	cfg, err := pgx.ParseConfig(pgDSN(password, database))
	if err != nil {
		return nil, err
	}
	cfg.ConnectTimeout = 2 * time.Second
	return pgx.ConnectConfig(ctx, cfg)
}

func ensureLineageTable(ctx context.Context, conn *pgx.Conn) error {
	_, err := conn.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS _vxpg_lineage (
			id BIGSERIAL PRIMARY KEY,
			machine_id TEXT NOT NULL,
			event TEXT NOT NULL,
			lsn TEXT NOT NULL,
			created_at TIMESTAMPTZ NOT NULL DEFAULT now()
		)
	`)
	return err
}

func runCheckpoint(ctx context.Context, password string) (string, error) {
	conn, err := connectPG(ctx, password, "postgres")
	if err != nil {
		return "", err
	}
	defer conn.Close(ctx)

	if _, err := conn.Exec(ctx, "CHECKPOINT"); err != nil {
		return "", err
	}
	var lsn string
	if err := conn.QueryRow(ctx, "SELECT pg_current_wal_lsn()::text").Scan(&lsn); err != nil {
		return "", err
	}
	return lsn, nil
}

func handleForkHookPG(ctx context.Context, password, machineID string) (int64, string, error) {
	conn, err := connectPG(ctx, password, "postgres")
	if err != nil {
		return 0, "", err
	}
	defer conn.Close(ctx)

	// Terminate inherited client TCP backends from parent point so stale sockets cannot linger.
	var terminated int64
	_ = conn.QueryRow(ctx, `
		SELECT count(*)::bigint FROM (
			SELECT pg_terminate_backend(pid)
			FROM pg_stat_activity
			WHERE pid <> pg_backend_pid()
			  AND backend_type = 'client backend'
		) t
	`).Scan(&terminated)

	// Reseed PostgreSQL PRNG after CoW memory fork so sibling branches do not produce identical random() streams.
	_, _ = conn.Exec(ctx, `SELECT setseed(((extract(microseconds from clock_timestamp())::bigint % 1000000)::double precision / 500000.0) - 1.0)`)

	var lsn string
	if err := conn.QueryRow(ctx, "SELECT pg_current_wal_lsn()::text").Scan(&lsn); err != nil {
		return terminated, "", err
	}
	if err := ensureLineageTable(ctx, conn); err == nil {
		_, _ = conn.Exec(ctx,
			"INSERT INTO _vxpg_lineage (machine_id, event, lsn) VALUES ($1, $2, $3)",
			machineID, "forked-from-point", lsn,
		)
	}
	return terminated, lsn, nil
}

func handleWakeHookPG(ctx context.Context, password, machineID string) (string, error) {
	conn, err := connectPG(ctx, password, "postgres")
	if err != nil {
		return "", err
	}
	defer conn.Close(ctx)

	var lsn string
	if err := conn.QueryRow(ctx, "SELECT pg_current_wal_lsn()::text").Scan(&lsn); err != nil {
		return "", err
	}
	if err := ensureLineageTable(ctx, conn); err == nil {
		_, _ = conn.Exec(ctx,
			"INSERT INTO _vxpg_lineage (machine_id, event, lsn) VALUES ($1, $2, $3)",
			machineID, "woke-from-hibernate", lsn,
		)
	}
	return lsn, nil
}

func pgStatusSnapshot(ctx context.Context, password string) (ready bool, lsn string, activeBackends int64, dbSizeBytes int64, lineage []lineageRow) {
	conn, err := connectPG(ctx, password, "postgres")
	if err != nil {
		return false, "", 0, 0, nil
	}
	defer conn.Close(ctx)

	if err := conn.QueryRow(ctx, "SELECT pg_current_wal_lsn()::text").Scan(&lsn); err != nil {
		return false, "", 0, 0, nil
	}
	_ = conn.QueryRow(ctx, "SELECT count(*)::bigint FROM pg_stat_activity WHERE backend_type = 'client backend'").Scan(&activeBackends)
	_ = conn.QueryRow(ctx, "SELECT pg_database_size(current_database())::bigint").Scan(&dbSizeBytes)

	rows, err := conn.Query(ctx, `
		SELECT id, machine_id, event, lsn, created_at::text
		FROM _vxpg_lineage
		ORDER BY id DESC
		LIMIT 20
	`)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var r lineageRow
			if err := rows.Scan(&r.ID, &r.MachineID, &r.Event, &r.LSN, &r.CreatedAt); err == nil {
				lineage = append(lineage, r)
			}
		}
	}
	return true, lsn, activeBackends, dbSizeBytes, lineage
}

func pgMetricsSnapshot(ctx context.Context, password string) (dbSizeBytes int64, activeBackends int64, lsn string, tables []tableMetric, err error) {
	conn, err := connectPG(ctx, password, "postgres")
	if err != nil {
		return 0, 0, "", nil, err
	}
	defer conn.Close(ctx)

	_ = conn.QueryRow(ctx, "SELECT pg_database_size(current_database())::bigint").Scan(&dbSizeBytes)
	_ = conn.QueryRow(ctx, "SELECT count(*)::bigint FROM pg_stat_activity WHERE backend_type = 'client backend'").Scan(&activeBackends)
	_ = conn.QueryRow(ctx, "SELECT pg_current_wal_lsn()::text").Scan(&lsn)

	// Fetch exact user table names in public schema (skip internal _vxpg_lineage).
	rows, err := conn.Query(ctx, `
		SELECT schemaname, tablename, pg_total_relation_size(quote_ident(schemaname) || '.' || quote_ident(tablename))::bigint
		FROM pg_tables
		WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
		  AND tablename <> '_vxpg_lineage'
		ORDER BY schemaname, tablename
	`)
	if err != nil {
		return dbSizeBytes, activeBackends, lsn, nil, err
	}
	var names []tableMetric
	for rows.Next() {
		var m tableMetric
		if err := rows.Scan(&m.Schema, &m.Name, &m.Bytes); err == nil {
			names = append(names, m)
		}
	}
	rows.Close()

	for i := range names {
		quoted := pgx.Identifier{names[i].Schema, names[i].Name}.Sanitize()
		var cnt int64
		if err := conn.QueryRow(ctx, "SELECT count(*)::bigint FROM "+quoted).Scan(&cnt); err == nil {
			names[i].RowCount = cnt
		}
	}
	return dbSizeBytes, activeBackends, lsn, names, nil
}

func runSQLQuery(ctx context.Context, password, database, sql string) queryResult {
	start := time.Now()
	conn, err := connectPG(ctx, password, database)
	if err != nil {
		return queryResult{Error: err.Error(), DurationMs: float64(time.Since(start).Microseconds()) / 1000.0}
	}
	defer conn.Close(ctx)

	rows, err := conn.Query(ctx, sql, pgx.QueryExecModeSimpleProtocol)
	if err != nil {
		return queryResult{Error: err.Error(), DurationMs: float64(time.Since(start).Microseconds()) / 1000.0}
	}
	defer rows.Close()

	descs := rows.FieldDescriptions()
	cols := make([]string, len(descs))
	for i, d := range descs {
		cols[i] = d.Name
	}

	outRows := make([][]any, 0)
	for rows.Next() {
		vals, err := rows.Values()
		if err != nil {
			return queryResult{Columns: cols, Rows: outRows, RowCount: len(outRows), Error: err.Error(), DurationMs: float64(time.Since(start).Microseconds()) / 1000.0}
		}
		clean := make([]any, len(vals))
		for i, v := range vals {
			switch tv := v.(type) {
			case []byte:
				clean[i] = string(tv)
			case time.Time:
				clean[i] = tv.Format(time.RFC3339Nano)
			default:
				clean[i] = tv
			}
		}
		outRows = append(outRows, clean)
	}
	if err := rows.Err(); err != nil {
		return queryResult{Columns: cols, Rows: outRows, RowCount: len(outRows), Error: err.Error(), DurationMs: float64(time.Since(start).Microseconds()) / 1000.0}
	}
	return queryResult{
		Columns:    cols,
		Rows:       outRows,
		RowCount:   len(outRows),
		DurationMs: float64(time.Since(start).Microseconds()) / 1000.0,
	}
}
