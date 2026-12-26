package main

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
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

type cowScrubResult struct {
	Mode               string  `json:"mode"`
	BuffersScanned     int64   `json:"buffersScanned,omitempty"`
	HeapBuffersScanned int64   `json:"heapBuffersScanned,omitempty"`
	BuffersDirtied     int64   `json:"buffersDirtied,omitempty"`
	TuplesHinted       int64   `json:"tuplesHinted,omitempty"`
	RelationsVisited   int64   `json:"relationsVisited,omitempty"`
	ElapsedMs          float64 `json:"elapsedMs,omitempty"`
	ShmemActive        bool    `json:"shmemActive,omitempty"`
}

type forkAudit struct {
	MachineID             string   `json:"machineId"`
	WhoIsVerified         bool     `json:"whoIsVerified"`
	TerminatedBackends    int64    `json:"terminatedBackends"`
	DroppedReplSlots      int64    `json:"droppedReplicationSlots"`
	DisabledSubscriptions int64    `json:"disabledSubscriptions"`
	InRecovery            bool     `json:"inRecovery"`
	PostmasterStartTime   string   `json:"postmasterStartTime"`
	WriteProbeOK          bool     `json:"writeProbeOk"`
	PrngEpochBumped       bool     `json:"prngEpochBumped,omitempty"`
	ForkEpoch             int64    `json:"forkEpoch,omitempty"`
	LSN                   string   `json:"lsn"`
	AuditErrors           []string `json:"auditErrors,omitempty"`
}

type queryResult struct {
	Columns    []string `json:"columns"`
	Rows       [][]any  `json:"rows"`
	RowCount   int      `json:"rowCount"`
	DurationMs float64  `json:"durationMs"`
	Error      string   `json:"error,omitempty"`
}

func buildPGConfig(password, database string) (*pgx.ConnConfig, error) {
	if database == "" {
		database = "postgres"
	}
	if password == "" {
		password = "vxpg"
	}
	cfg, err := pgx.ParseConfig("postgres://127.0.0.1:5432/postgres?sslmode=disable")
	if err != nil {
		return nil, err
	}
	cfg.User = "postgres"
	cfg.Password = password
	cfg.Database = database
	cfg.ConnectTimeout = 2 * time.Second
	return cfg, nil
}

func connectPG(ctx context.Context, password, database string) (*pgx.Conn, error) {
	cfg, err := buildPGConfig(password, database)
	if err != nil {
		return nil, err
	}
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

func shouldSkipCheckpoint(prepLSN string, prepAt, now time.Time, maxAge time.Duration, walDelta int64) bool {
	if prepLSN == "" || prepAt.IsZero() {
		return false
	}
	age := now.Sub(prepAt)
	if age < 0 || age > maxAge {
		return false
	}
	return walDelta == 0
}

func quotePGLiteral(val string) string {
	return "'" + strings.ReplaceAll(val, "'", "''") + "'"
}

// rotateRolePassword rotates the postgres superuser password inside the guest VM.
// It is idempotent: if newPassword already authenticates, it returns nil cleanly.
func rotateRolePassword(ctx context.Context, currentPassword, newPassword string) error {
	if newPassword == "" || currentPassword == newPassword {
		return nil
	}
	conn, err := connectPG(ctx, currentPassword, "postgres")
	if err != nil {
		// Check whether password was already rotated on a previous configure pass.
		if c2, err2 := connectPG(ctx, newPassword, "postgres"); err2 == nil {
			_ = c2.Close(ctx)
			return nil
		}
		return err
	}
	defer conn.Close(ctx)
	_, err = conn.Exec(ctx, "ALTER ROLE postgres WITH PASSWORD "+quotePGLiteral(newPassword))
	return err
}

// runCowExtensionScrub invokes the native vxpg_cow.so PostgreSQL 17 C extension
// (vxpg_scrub_shared_buffers) to settle committed/aborted tuple visibility hint bits
// directly in resident shared_buffers with zero extra disk reads.
// Returns (nil, nil) when the vxpg_cow extension is not installed in the database.
func runCowExtensionScrub(ctx context.Context, password string) (*cowScrubResult, error) {
	conn, err := connectPG(ctx, password, "postgres")
	if err != nil {
		return nil, err
	}
	defer conn.Close(ctx)

	var installed bool
	if err := conn.QueryRow(ctx, "SELECT to_regproc('vxpg_scrub_shared_buffers') IS NOT NULL").Scan(&installed); err != nil {
		return nil, err
	}
	if !installed {
		return nil, nil
	}

	var raw string
	if err := conn.QueryRow(ctx, "SELECT vxpg_scrub_shared_buffers()::text").Scan(&raw); err != nil {
		return nil, err
	}
	res := &cowScrubResult{Mode: "extension"}
	if err := json.Unmarshal([]byte(raw), res); err != nil {
		return nil, fmt.Errorf("decode vxpg_scrub_shared_buffers json: %w", err)
	}
	res.Mode = "extension"
	return res, nil
}

// runVacuumFreeze freezes tuple visibility hint bits (HEAP_XMIN_COMMITTED) and builds the
// visibility map on user tables prior to Virtax CoW memory capture. Without freezing, a
// read-only SELECT on every forked VM lazily writes hint bits into shared_buffers, triggering
// 100% CoW page copy-ups across /dev/virtax-memory (measured 20.5x higher Private_Dirty RAM).
func runVacuumFreeze(ctx context.Context, password string, tables []string) ([]string, error) {
	conn, err := connectPG(ctx, password, "postgres")
	if err != nil {
		return nil, err
	}
	defer conn.Close(ctx)

	targets := make([][2]string, 0, len(tables))
	if len(tables) > 0 {
		for _, raw := range tables {
			raw = strings.TrimSpace(raw)
			if raw == "" {
				continue
			}
			parts := strings.SplitN(raw, ".", 2)
			if len(parts) == 2 {
				targets = append(targets, [2]string{parts[0], parts[1]})
			} else {
				targets = append(targets, [2]string{"public", parts[0]})
			}
		}
	} else {
		rows, err := conn.Query(ctx, `
			SELECT schemaname, tablename
			FROM pg_tables
			WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
			  AND tablename <> '_vxpg_lineage'
			ORDER BY schemaname, tablename
		`)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var sch, tbl string
			if err := rows.Scan(&sch, &tbl); err == nil {
				targets = append(targets, [2]string{sch, tbl})
			}
		}
		rows.Close()
	}

	frozen := make([]string, 0, len(targets))
	for _, pair := range targets {
		ident := pgx.Identifier{pair[0], pair[1]}.Sanitize()
		if _, err := conn.Exec(ctx, "VACUUM (FREEZE, ANALYZE) "+ident); err != nil {
			return frozen, fmt.Errorf("vacuum freeze %s.%s: %w", pair[0], pair[1], err)
		}
		frozen = append(frozen, pair[0]+"."+pair[1])
	}
	return frozen, nil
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

// runCheckpointIfDirty checks whether any WAL bytes were generated since a recent PrepareCapture
// CHECKPOINT. When walDelta == 0 within maxAge, it skips the redundant second CHECKPOINT cleanly;
// whenever new WAL arrived (e.g. active concurrent writers), it executes a delta CHECKPOINT.
func runCheckpointIfDirty(ctx context.Context, password, prepLSN string, prepAt time.Time, maxAge time.Duration) (lsn string, skipped bool, err error) {
	conn, err := connectPG(ctx, password, "postgres")
	if err != nil {
		return "", false, err
	}
	defer conn.Close(ctx)

	if prepLSN != "" && !prepAt.IsZero() && time.Since(prepAt) <= maxAge {
		var curLSN string
		var walDelta int64
		qErr := conn.QueryRow(ctx,
			"SELECT pg_current_wal_lsn()::text, pg_wal_lsn_diff(pg_current_wal_lsn(), $1::pg_lsn)::bigint",
			prepLSN,
		).Scan(&curLSN, &walDelta)
		if qErr == nil && shouldSkipCheckpoint(prepLSN, prepAt, time.Now(), maxAge, walDelta) {
			return curLSN, true, nil
		}
	}

	if _, err := conn.Exec(ctx, "CHECKPOINT"); err != nil {
		return "", false, err
	}
	if err := conn.QueryRow(ctx, "SELECT pg_current_wal_lsn()::text").Scan(&lsn); err != nil {
		return "", false, err
	}
	return lsn, false, nil
}

func handleForkHookPG(ctx context.Context, password, machineID string, whoIsVerified bool) (forkAudit, error) {
	audit := forkAudit{
		MachineID:     machineID,
		WhoIsVerified: whoIsVerified,
	}
	conn, err := connectPG(ctx, password, "postgres")
	if err != nil {
		return audit, err
	}
	defer conn.Close(ctx)

	// Terminate inherited client backends from parent point so stale sessions cannot linger.
	var termCount int64
	if err := conn.QueryRow(ctx, `
		SELECT count(*)::bigint FROM (
			SELECT pg_terminate_backend(pid) AS ok
			FROM pg_stat_activity
			WHERE pid <> pg_backend_pid()
			  AND backend_type = 'client backend'
		) t
		WHERE ok
	`).Scan(&termCount); err != nil {
		audit.AuditErrors = append(audit.AuditErrors, "terminate_backends: "+err.Error())
	} else {
		audit.TerminatedBackends = termCount
	}

	// Drop inherited inactive replication slots so forks cannot collide with parent slots.
	slotRows, slotErr := conn.Query(ctx, `SELECT slot_name FROM pg_replication_slots WHERE NOT active`)
	if slotErr != nil {
		audit.AuditErrors = append(audit.AuditErrors, "list_slots: "+slotErr.Error())
	} else {
		var slots []string
		for slotRows.Next() {
			var name string
			if err := slotRows.Scan(&name); err != nil {
				audit.AuditErrors = append(audit.AuditErrors, "scan_slot: "+err.Error())
			} else {
				slots = append(slots, name)
			}
		}
		if err := slotRows.Err(); err != nil {
			audit.AuditErrors = append(audit.AuditErrors, "iter_slots: "+err.Error())
		}
		slotRows.Close()
		for _, slot := range slots {
			if _, err := conn.Exec(ctx, `SELECT pg_drop_replication_slot($1)`, slot); err != nil {
				audit.AuditErrors = append(audit.AuditErrors, fmt.Sprintf("drop_slot(%s): %v", slot, err))
			} else {
				audit.DroppedReplSlots++
			}
		}
	}

	// Disable inherited logical replication subscriptions so forks do not pull from parent upstream.
	subRows, subErr := conn.Query(ctx, `SELECT subname FROM pg_subscription WHERE subenabled`)
	if subErr != nil {
		audit.AuditErrors = append(audit.AuditErrors, "list_subscriptions: "+subErr.Error())
	} else {
		var subs []string
		for subRows.Next() {
			var name string
			if err := subRows.Scan(&name); err != nil {
				audit.AuditErrors = append(audit.AuditErrors, "scan_subscription: "+err.Error())
			} else {
				subs = append(subs, name)
			}
		}
		if err := subRows.Err(); err != nil {
			audit.AuditErrors = append(audit.AuditErrors, "iter_subscriptions: "+err.Error())
		}
		subRows.Close()
		for _, sub := range subs {
			if _, err := conn.Exec(ctx, "ALTER SUBSCRIPTION "+pgx.Identifier{sub}.Sanitize()+" DISABLE"); err != nil {
				audit.AuditErrors = append(audit.AuditErrors, fmt.Sprintf("disable_subscription(%s): %v", sub, err))
			} else {
				audit.DisabledSubscriptions++
			}
		}
	}

	if err := conn.QueryRow(ctx, `SELECT pg_is_in_recovery(), pg_postmaster_start_time()::text, pg_current_wal_lsn()::text`).Scan(
		&audit.InRecovery,
		&audit.PostmasterStartTime,
		&audit.LSN,
	); err != nil {
		return audit, err
	}

	// If the native vxpg_cow C extension is installed, bump its shared-memory fork_epoch
	// so every existing or newly spawned backend reseeds pg_global_prng_state and SQL random()
	// from fresh OS/OpenSSL entropy via ExecutorStart_hook.
	var hasEpochFn bool
	if err := conn.QueryRow(ctx, "SELECT to_regproc('vxpg_bump_fork_epoch') IS NOT NULL").Scan(&hasEpochFn); err == nil && hasEpochFn {
		var epoch int64
		if err := conn.QueryRow(ctx, "SELECT vxpg_bump_fork_epoch()").Scan(&epoch); err != nil {
			audit.AuditErrors = append(audit.AuditErrors, "bump_fork_epoch: "+err.Error())
		} else {
			audit.PrngEpochBumped = true
			audit.ForkEpoch = epoch
		}
	}

	if err := ensureLineageTable(ctx, conn); err != nil {
		audit.AuditErrors = append(audit.AuditErrors, "ensure_lineage_table: "+err.Error())
	} else {
		// Atomic write-and-rollback probe to confirm the forked database accepts writes cleanly.
		if tx, txErr := conn.Begin(ctx); txErr != nil {
			audit.AuditErrors = append(audit.AuditErrors, "write_probe_begin: "+txErr.Error())
		} else {
			_, wErr := tx.Exec(ctx,
				"INSERT INTO _vxpg_lineage (machine_id, event, lsn) VALUES ($1, 'write-probe-rollback', $2)",
				machineID, audit.LSN,
			)
			_ = tx.Rollback(ctx)
			if wErr != nil {
				audit.AuditErrors = append(audit.AuditErrors, "write_probe_exec: "+wErr.Error())
			}
			audit.WriteProbeOK = (wErr == nil && !audit.InRecovery)
		}

		if _, err := conn.Exec(ctx,
			"INSERT INTO _vxpg_lineage (machine_id, event, lsn) VALUES ($1, $2, $3)",
			machineID, "forked-from-point", audit.LSN,
		); err != nil {
			audit.AuditErrors = append(audit.AuditErrors, "insert_lineage: "+err.Error())
		}
	}
	return audit, nil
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

func pgStatusSnapshot(ctx context.Context, password string) (ready bool, lsn string, postmasterStart string, inRecovery bool, activeBackends int64, dbSizeBytes int64, lineage []lineageRow) {
	conn, err := connectPG(ctx, password, "postgres")
	if err != nil {
		return false, "", "", false, 0, 0, nil
	}
	defer conn.Close(ctx)

	if err := conn.QueryRow(ctx, "SELECT pg_current_wal_lsn()::text, pg_postmaster_start_time()::text, pg_is_in_recovery()").Scan(&lsn, &postmasterStart, &inRecovery); err != nil {
		return false, "", "", false, 0, 0, nil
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
	return true, lsn, postmasterStart, inRecovery, activeBackends, dbSizeBytes, lineage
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
