package main

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

type tableMetric struct {
	Schema        string `json:"schema"`
	Name          string `json:"name"`
	RowCount      int64  `json:"rowCount"`
	Bytes         int64  `json:"bytes"`
	SchemaHash    string `json:"schemaHash,omitempty"`
	WriteSig      string `json:"writeSig,omitempty"`
	RelPages      int64  `json:"relPages,omitempty"`
	RelAllVisible int64  `json:"relAllVisible,omitempty"`
}

type lineageRow struct {
	ID        int64  `json:"id"`
	MachineID string `json:"machineId"`
	Event     string `json:"event"`
	LSN       string `json:"lsn"`
	CreatedAt string `json:"createdAt"`
}

type cowScrubResult struct {
	Mode                        string   `json:"mode"`
	DatabasesScrubbed           []string `json:"databasesScrubbed,omitempty"`
	BuffersScanned              int64    `json:"buffersScanned,omitempty"`
	HeapBuffersScanned          int64    `json:"heapBuffersScanned,omitempty"`
	AlreadyAllVisiblePages      int64    `json:"alreadyAllVisiblePages,omitempty"`
	SharedCatalogBuffersScanned int64    `json:"sharedCatalogBuffersScanned,omitempty"`
	SharedCatalogBuffersDirtied int64    `json:"sharedCatalogBuffersDirtied,omitempty"`
	BuffersDirtied              int64    `json:"buffersDirtied,omitempty"`
	BuffersSkippedEvicted       int64    `json:"buffersSkippedEvicted,omitempty"`
	BuffersSkippedRewrite       int64    `json:"buffersSkippedRewrite,omitempty"`
	SharedBlksRead              int64    `json:"sharedBlksRead"`
	HeapSharedBlksRead          int64    `json:"heapSharedBlksRead"`
	VmSharedBlksRead            int64    `json:"vmSharedBlksRead,omitempty"`
	TuplesHinted                int64    `json:"tuplesHinted,omitempty"`
	VisibilityMapPagesSet       int64    `json:"visibilityMapPagesSet,omitempty"`
	HeapPagesPruned             int64    `json:"heapPagesPruned,omitempty"`
	RelallvisibleUpdates        int64    `json:"relallvisibleUpdates,omitempty"`
	IndexPagesScanned           int64    `json:"indexPagesScanned,omitempty"`
	IndexTuplesHinted           int64    `json:"indexTuplesHinted,omitempty"`
	PostingListsHinted          int64    `json:"postingListsHinted,omitempty"`
	RelationsVisited            int64    `json:"relationsVisited,omitempty"`
	ElapsedMs                   float64  `json:"elapsedMs,omitempty"`
	ShmemActive                 bool     `json:"shmemActive,omitempty"`
}

type forkAudit struct {
	MachineID             string   `json:"machineId"`
	WhoIsVerified         bool     `json:"whoIsVerified"`
	TerminatedBackends    int64    `json:"terminatedBackends"`
	TerminatedWalsenders  int64    `json:"terminatedWalsenders,omitempty"`
	DroppedReplSlots      int64    `json:"droppedReplicationSlots"`
	DisabledSubscriptions int64    `json:"disabledSubscriptions"`
	InRecovery            bool     `json:"inRecovery"`
	PostmasterStartTime   string   `json:"postmasterStartTime"`
	WriteProbeOK          bool     `json:"writeProbeOk"`
	PrngEpochBumped       bool     `json:"prngEpochBumped,omitempty"`
	ForkEpoch             int64    `json:"forkEpoch,omitempty"`
	ArchiveFenced         bool     `json:"archiveFenced,omitempty"`
	LineageDatabases      []string `json:"lineageDatabases,omitempty"`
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

// listUserDatabases returns all connectable non-template databases in deterministic order
// (with "postgres" first) so hint-bit scrubbing and VACUUM FREEZE cover user databases
// created via CREATE DATABASE, not only the default "postgres" database.
func listUserDatabases(ctx context.Context, password string) ([]string, error) {
	conn, err := connectPG(ctx, password, "postgres")
	if err != nil {
		return nil, err
	}
	defer conn.Close(ctx)

	rows, err := conn.Query(ctx, `
		SELECT datname
		FROM pg_database
		WHERE datallowconn AND NOT datistemplate
		ORDER BY CASE WHEN datname = 'postgres' THEN 0 ELSE 1 END, datname
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var dbs []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err == nil && name != "" {
			dbs = append(dbs, name)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(dbs) == 0 {
		dbs = []string{"postgres"}
	}
	return dbs, nil
}

// runCowExtensionScrub invokes the native vxpg_cow.so PostgreSQL 17 C extension
// (vxpg_scrub_shared_buffers) concurrently (bounded parallelism = 4) across ALL
// connectable non-template databases to settle committed/aborted tuple visibility
// hint bits, Visibility Map bits, and B-tree leaf/posting-list LP_DEAD hints directly
// in resident shared_buffers with zero extra disk reads.
// Returns (nil, nil) when the vxpg_cow extension is not available in the PostgreSQL image.
func runCowExtensionScrub(ctx context.Context, password string) (*cowScrubResult, error) {
	dbs, err := listUserDatabases(ctx, password)
	if err != nil {
		return nil, err
	}

	type dbScrubOutcome struct {
		db        string
		res       *cowScrubResult
		installed bool
		err       error
	}

	outcomes := make([]dbScrubOutcome, len(dbs))
	sem := make(chan struct{}, 4)
	var wg sync.WaitGroup

	for i, dbName := range dbs {
		wg.Add(1)
		go func(idx int, db string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			conn, err := connectPG(ctx, password, db)
			if err != nil {
				outcomes[idx] = dbScrubOutcome{db: db, err: fmt.Errorf("connect db %s for vxpg_cow scrub: %w", db, err)}
				return
			}
			defer conn.Close(ctx)

			var installed bool
			if checkErr := conn.QueryRow(ctx, "SELECT to_regproc('vxpg_scrub_shared_buffers') IS NOT NULL").Scan(&installed); checkErr != nil {
				outcomes[idx] = dbScrubOutcome{db: db, err: checkErr}
				return
			}
			if !installed {
				var available bool
				_ = conn.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vxpg_cow')").Scan(&available)
				if available {
					if _, extErr := conn.Exec(ctx, "CREATE EXTENSION IF NOT EXISTS vxpg_cow"); extErr == nil {
						installed = true
					}
				}
			}
			if !installed {
				outcomes[idx] = dbScrubOutcome{db: db, installed: false}
				return
			}

			var raw string
			includeShared := idx == 0
			if scrubErr := conn.QueryRow(ctx, "SELECT vxpg_scrub_shared_buffers($1)::text", includeShared).Scan(&raw); scrubErr != nil {
				// Backward-compatible fallback for older 0-arg vxpg_cow--0.1.sql builds.
				if scrubErr2 := conn.QueryRow(ctx, "SELECT vxpg_scrub_shared_buffers()::text").Scan(&raw); scrubErr2 != nil {
					outcomes[idx] = dbScrubOutcome{db: db, installed: true, err: fmt.Errorf("vxpg_scrub_shared_buffers in db %s: %w", db, scrubErr)}
					return
				}
			}
			var one cowScrubResult
			if decErr := json.Unmarshal([]byte(raw), &one); decErr != nil {
				outcomes[idx] = dbScrubOutcome{db: db, installed: true, err: fmt.Errorf("decode vxpg_scrub_shared_buffers json (%s): %w", db, decErr)}
				return
			}
			outcomes[idx] = dbScrubOutcome{db: db, installed: true, res: &one}
		}(i, dbName)
	}
	wg.Wait()

	agg := &cowScrubResult{Mode: "extension"}
	anyScrubbed := false
	for _, out := range outcomes {
		if out.err != nil {
			return nil, out.err
		}
		if !out.installed || out.res == nil {
			continue
		}
		one := out.res
		anyScrubbed = true
		agg.DatabasesScrubbed = append(agg.DatabasesScrubbed, out.db)
		if one.BuffersScanned > agg.BuffersScanned {
			agg.BuffersScanned = one.BuffersScanned
		}
		agg.HeapBuffersScanned += one.HeapBuffersScanned
		agg.AlreadyAllVisiblePages += one.AlreadyAllVisiblePages
		agg.SharedCatalogBuffersScanned += one.SharedCatalogBuffersScanned
		agg.SharedCatalogBuffersDirtied += one.SharedCatalogBuffersDirtied
		agg.BuffersDirtied += one.BuffersDirtied
		agg.BuffersSkippedEvicted += one.BuffersSkippedEvicted
		agg.BuffersSkippedRewrite += one.BuffersSkippedRewrite
		agg.SharedBlksRead += one.SharedBlksRead
		agg.HeapSharedBlksRead += one.HeapSharedBlksRead
		agg.VmSharedBlksRead += one.VmSharedBlksRead
		agg.TuplesHinted += one.TuplesHinted
		agg.VisibilityMapPagesSet += one.VisibilityMapPagesSet
		agg.HeapPagesPruned += one.HeapPagesPruned
		agg.RelallvisibleUpdates += one.RelallvisibleUpdates
		agg.IndexPagesScanned += one.IndexPagesScanned
		agg.IndexTuplesHinted += one.IndexTuplesHinted
		agg.PostingListsHinted += one.PostingListsHinted
		agg.RelationsVisited += one.RelationsVisited
		agg.ElapsedMs += one.ElapsedMs
		if one.ShmemActive {
			agg.ShmemActive = true
		}
	}

	if !anyScrubbed {
		return nil, nil
	}
	sort.Slice(agg.DatabasesScrubbed, func(i, j int) bool {
		if agg.DatabasesScrubbed[i] == "postgres" {
			return true
		}
		if agg.DatabasesScrubbed[j] == "postgres" {
			return false
		}
		return agg.DatabasesScrubbed[i] < agg.DatabasesScrubbed[j]
	})
	return agg, nil
}

// runVacuumFreeze freezes tuple visibility hint bits (HEAP_XMIN_COMMITTED) and builds the
// visibility map on user tables across all connectable non-template databases prior to
// Virtax CoW memory capture.
func runVacuumFreeze(ctx context.Context, password string, tables []string) ([]string, error) {
	if len(tables) > 0 {
		// Group explicit table specs: "db.schema.table", "schema.table", or "table"
		byDB := make(map[string][][2]string)
		dbOrder := make([]string, 0)
		for _, raw := range tables {
			raw = strings.TrimSpace(raw)
			if raw == "" {
				continue
			}
			parts := strings.Split(raw, ".")
			db, sch, tbl := "postgres", "public", raw
			if len(parts) == 3 {
				db, sch, tbl = parts[0], parts[1], parts[2]
			} else if len(parts) == 2 {
				sch, tbl = parts[0], parts[1]
			}
			if _, seen := byDB[db]; !seen {
				dbOrder = append(dbOrder, db)
			}
			byDB[db] = append(byDB[db], [2]string{sch, tbl})
		}

		frozen := make([]string, 0, len(tables))
		for _, db := range dbOrder {
			conn, err := connectPG(ctx, password, db)
			if err != nil {
				return frozen, err
			}
			for _, pair := range byDB[db] {
				ident := pgx.Identifier{pair[0], pair[1]}.Sanitize()
				if _, err := conn.Exec(ctx, "VACUUM (FREEZE, ANALYZE) "+ident); err != nil {
					_ = conn.Close(ctx)
					return frozen, fmt.Errorf("vacuum freeze %s.%s.%s: %w", db, pair[0], pair[1], err)
				}
				if db == "postgres" {
					frozen = append(frozen, pair[0]+"."+pair[1])
				} else {
					frozen = append(frozen, db+"."+pair[0]+"."+pair[1])
				}
			}
			_ = conn.Close(ctx)
		}
		return frozen, nil
	}

	dbs, err := listUserDatabases(ctx, password)
	if err != nil {
		return nil, err
	}

	frozen := make([]string, 0)
	for _, db := range dbs {
		conn, err := connectPG(ctx, password, db)
		if err != nil {
			return frozen, err
		}
		rows, err := conn.Query(ctx, `
			SELECT schemaname, tablename
			FROM pg_tables
			WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
			  AND tablename <> '_vxpg_lineage'
			ORDER BY schemaname, tablename
		`)
		if err != nil {
			_ = conn.Close(ctx)
			return frozen, err
		}
		var targets [][2]string
		for rows.Next() {
			var sch, tbl string
			if err := rows.Scan(&sch, &tbl); err == nil {
				targets = append(targets, [2]string{sch, tbl})
			}
		}
		rows.Close()

		for _, pair := range targets {
			ident := pgx.Identifier{pair[0], pair[1]}.Sanitize()
			if _, err := conn.Exec(ctx, "VACUUM (FREEZE, ANALYZE) "+ident); err != nil {
				_ = conn.Close(ctx)
				return frozen, fmt.Errorf("vacuum freeze %s.%s.%s: %w", db, pair[0], pair[1], err)
			}
			if db == "postgres" {
				frozen = append(frozen, pair[0]+"."+pair[1])
			} else {
				frozen = append(frozen, db+"."+pair[0]+"."+pair[1])
			}
		}
		_ = conn.Close(ctx)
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

	// Terminate inherited client backends AND active walsenders from parent point so
	// stale sessions cannot linger and forked VMs never stream WAL to parent standbys.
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

	var termWalsenders int64
	if err := conn.QueryRow(ctx, `
		SELECT count(*)::bigint FROM (
			SELECT pg_terminate_backend(pid) AS ok
			FROM pg_stat_activity
			WHERE pid <> pg_backend_pid()
			  AND backend_type = 'walsender'
		) t
		WHERE ok
	`).Scan(&termWalsenders); err != nil {
		audit.AuditErrors = append(audit.AuditErrors, "terminate_walsenders: "+err.Error())
	} else {
		audit.TerminatedWalsenders = termWalsenders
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

	// Layer-1 Fork Archive Fence: unconditionally fence off-cluster S3/R2 WAL archival on
	// every forked VM BEFORE clients connect so a fork can NEVER overwrite or poison primary's
	// production WAL timeline in object storage.
	var dataDir string
	if err := conn.QueryRow(ctx, `SHOW data_directory`).Scan(&dataDir); err == nil && dataDir != "" {
		fencePath := strings.TrimRight(dataDir, "/") + "/.vxpg_fork_fenced"
		fenceContent := fmt.Sprintf("fenced=1 machine=%s", machineID)
		copySQL := fmt.Sprintf("COPY (SELECT %s) TO %s", quotePGLiteral(fenceContent), quotePGLiteral(fencePath))
		if _, fErr := conn.Exec(ctx, copySQL); fErr != nil {
			audit.AuditErrors = append(audit.AuditErrors, "archive_fence_file: "+fErr.Error())
		} else {
			audit.ArchiveFenced = true
		}
	}
	if _, err := conn.Exec(ctx, `ALTER SYSTEM SET archive_command = '/bin/true # vxpg-fork-fenced'`); err != nil {
		audit.AuditErrors = append(audit.AuditErrors, "archive_fence_cmd: "+err.Error())
	} else {
		_, _ = conn.Exec(ctx, `SELECT pg_reload_conf()`)
		audit.ArchiveFenced = true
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
		} else {
			audit.LineageDatabases = append(audit.LineageDatabases, "postgres")
		}
	}

	// Also stamp _vxpg_lineage in every non-template user database (e.g. appdb) so lineage
	// provenance is visible inside application databases without switching to "postgres".
	if userDBs, dbErr := listUserDatabases(ctx, password); dbErr == nil {
		for _, db := range userDBs {
			if db == "postgres" {
				continue
			}
			uconn, uErr := connectPG(ctx, password, db)
			if uErr != nil {
				continue
			}
			if ensureLineageTable(ctx, uconn) == nil {
				if _, insErr := uconn.Exec(ctx,
					"INSERT INTO _vxpg_lineage (machine_id, event, lsn) VALUES ($1, $2, $3)",
					machineID, "forked-from-point", audit.LSN,
				); insErr == nil {
					audit.LineageDatabases = append(audit.LineageDatabases, db)
				}
			}
			_ = uconn.Close(ctx)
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

	// O(1) catalog + write-counter + schema-fingerprint metrics query (zero full-table SELECT count(*) scans).
	rows, err := conn.Query(ctx, `
		SELECT
			n.nspname AS schemaname,
			c.relname AS tablename,
			GREATEST(0, COALESCE(s.n_live_tup, CASE WHEN c.reltuples >= 0 THEN c.reltuples::bigint ELSE 0 END))::bigint AS est_rows,
			pg_total_relation_size(c.oid)::bigint AS total_bytes,
			COALESCE((
				SELECT md5(string_agg(a.attname || ':' || a.atttypid::text || ':' || a.attnotnull::text || ':' || a.attnum::text, ',' ORDER BY a.attnum))
				FROM pg_attribute a
				WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
			), '') AS schema_hash,
			COALESCE(s.n_tup_ins, 0)::text || '/' || COALESCE(s.n_tup_upd, 0)::text || '/' || COALESCE(s.n_tup_del, 0)::text || '/' || c.relfilenode::text AS write_sig,
			c.relpages::bigint,
			c.relallvisible::bigint
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
		WHERE c.relkind IN ('r', 'p', 'm')
		  AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
		  AND c.relname <> '_vxpg_lineage'
		ORDER BY n.nspname, c.relname
	`)
	if err != nil {
		return dbSizeBytes, activeBackends, lsn, nil, err
	}
	defer rows.Close()

	var names []tableMetric
	for rows.Next() {
		var m tableMetric
		if err := rows.Scan(&m.Schema, &m.Name, &m.RowCount, &m.Bytes, &m.SchemaHash, &m.WriteSig, &m.RelPages, &m.RelAllVisible); err == nil {
			names = append(names, m)
		}
	}
	return dbSizeBytes, activeBackends, lsn, names, rows.Err()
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
