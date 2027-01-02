/*
 * vxpg_cow.c — Native PostgreSQL 17 C extension for Virtax CoW microVM forks.
 *
 * Solves PostgreSQL x microVM CoW memory-fork hazards directly inside the engine:
 *
 * 1. Zero-TOCTOU, Zero-Disk-Read In-Memory CoW Scrubbing (vxpg_scrub_shared_buffers):
 *    When Virtax captures a live microVM Point, pages resident in PostgreSQL's
 *    shared_buffers are shared Copy-on-Write across forks via /dev/virtax-memory.
 *    Unset tuple hint bits (HEAP_XMIN_COMMITTED), unset Visibility Map bits
 *    (PD_ALL_VISIBLE / VISIBILITYMAP_ALL_VISIBLE), shared catalog hint bits
 *    (pg_database / pg_authid), and unset B-tree leaf LP_DEAD bits cause read-only
 *    queries on forked branches to fault 4 KiB pages into Private_Dirty RAM.
 *
 *    vxpg_scrub_shared_buffers():
 *      - Flushes pending commit WAL once (XLogFlush) so SetHintBits() never skips
 *        committed tuples due to XLogNeedsFlush().
 *      - Phase 1: Maps permanent/unlogged heap relations, SHARED catalogs
 *        (relisshared -> GLOBALTABLESPACE_OID, InvalidOid), and B-tree indexes
 *        keyed by full RelFileLocator (spcOid, dbOid, relNumber).
 *      - Phase 2: Walks BufferDescriptors (0..NBuffers-1) in RAM to collect
 *        already-resident MAIN_FORKNUM buffers (zero disk reads).
 *      - Phase 3: Re-verifies rel->rd_locator against concurrent TRUNCATE / VACUUM FULL,
 *        then atomically pins each resident buffer via vxpg_pin_if_resident():
 *        holds a temporary BUF_REFCOUNT_ONE guard under BufMappingPartitionLock +
 *        LockBufHdr across ReadBufferExtended() (inside PG_TRY/PG_FINALLY),
 *        eliminating the eviction TOCTOU race and guaranteeing 0 shared_blks_read.
 *      - Scrubs heap hint bits under BUFFER_LOCK_SHARE (fully safe with
 *        data_checksums=on / wal_log_hints=on FPI_FOR_HINT), settles PD_ALL_VISIBLE +
 *        VISIBILITYMAP_ALL_VISIBLE on globally all-visible heap pages for zero-CoW
 *        Index-Only Scans, scrubs shared catalogs, and marks resident B-tree leaf
 *        LP_DEAD items whose resident heap tuples are globally dead (deadlock-free
 *        ConditionalLockBuffer).
 *
 * 2. Complete Post-Fork Userspace PRNG + OpenSSL CSPRNG Reseeding:
 *    Virtax CoW microVM forks preserve the exact Linux PID inside every warm
 *    PostgreSQL backend, so OpenSSL's PID-change DRBG auto-reseed does NOT trigger
 *    and PostgreSQL's pg_global_prng_state + session prng_state remain cloned.
 *    vxpg_bump_fork_epoch() increments a cluster-wide atomic epoch in shared memory;
 *    post_parse_analyze_hook, ExecutorStart_hook, and ProcessUtility_hook detect
 *    the epoch delta in every backend before planning/execution, read fresh kernel
 *    entropy via getrandom(2), mix it into OpenSSL via RAND_add() + RAND_poll(),
 *    and reseed pg_global_prng_state + SQL setseed().
 */

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wunused-parameter"
#include "postgres.h"

#include <fcntl.h>
#include <math.h>
#include <pthread.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/syscall.h>
#endif
#ifdef USE_OPENSSL
#include <openssl/rand.h>
#endif

#include "access/genam.h"
#include "access/heapam.h"
#include "access/htup_details.h"
#include "access/itup.h"
#include "access/nbtree.h"
#include "access/parallel.h"
#include "access/relation.h"
#include "access/skey.h"
#include "access/table.h"
#include "access/tableam.h"
#include "access/transam.h"
#include "access/visibilitymap.h"
#include "access/xact.h"
#include "access/xlog.h"
#include "catalog/indexing.h"
#include "catalog/pg_am.h"
#include "catalog/pg_am_d.h"
#include "catalog/pg_class.h"
#include "catalog/pg_namespace_d.h"
#include "catalog/pg_tablespace_d.h"
#include "commands/explain.h"
#include "common/pg_prng.h"
#include "common/relpath.h"
#include "executor/executor.h"
#include "executor/instrument.h"
#include "executor/nodeCustom.h"
#include "fmgr.h"
#include "lib/stringinfo.h"
#include "libpq/auth.h"
#include "miscadmin.h"
#include "nodes/extensible.h"
#include "optimizer/cost.h"
#include "optimizer/pathnode.h"
#include "optimizer/paths.h"
#include "optimizer/restrictinfo.h"
#include "parser/analyze.h"
#include "port/atomics.h"
#include "storage/buf_internals.h"
#include "storage/bufmgr.h"
#include "storage/bufpage.h"
#include "storage/checksum.h"
#include "storage/ipc.h"
#include "storage/lwlock.h"
#include "storage/procarray.h"
#include "storage/shm_toc.h"
#include "storage/shmem.h"
#include "tcop/utility.h"
#include "utils/builtins.h"
#include "utils/fmgroids.h"
#include "utils/guc.h"
#include "utils/hsearch.h"
#include "utils/rel.h"
#include "utils/relmapper.h"
#include "utils/snapmgr.h"
#include "utils/snapshot.h"
#include "utils/timestamp.h"
#pragma GCC diagnostic pop

PG_MODULE_MAGIC;

void		_PG_init(void);

PG_FUNCTION_INFO_V1(vxpg_scrub_shared_buffers);
PG_FUNCTION_INFO_V1(vxpg_bump_fork_epoch);
PG_FUNCTION_INFO_V1(vxpg_reseed_prng);
PG_FUNCTION_INFO_V1(vxpg_cow_stats);
PG_FUNCTION_INFO_V1(vxpg_pagemap_reset);
PG_FUNCTION_INFO_V1(vxpg_pagemap_breakdown);
PG_FUNCTION_INFO_V1(vxpg_shared_buffer_vaddrs);

#define VXPG_EPOCH_MMAP_PRIMARY  "/dev/shm/vxpg_fork_epoch"
#define VXPG_EPOCH_MMAP_FALLBACK "/tmp/vxpg_fork_epoch"
#define VXPG_PM_SOFT_DIRTY       (UINT64_C(1) << 55)
#define VXPG_PM_PRESENT          (UINT64_C(1) << 63)

typedef struct VxpgCowShmem
{
	pg_atomic_uint64 fork_epoch;
	pg_atomic_uint64 backends_reseeded;
	pg_atomic_uint64 openssl_reseeds;
	pg_atomic_uint64 atfork_auth_reseeds;
	pg_atomic_uint64 client_auth_reseeds;
	pg_atomic_uint64 last_buffers_scanned;
	pg_atomic_uint64 last_heap_buffers_scanned;
	pg_atomic_uint64 last_already_all_visible_pages;
	pg_atomic_uint64 last_shared_catalog_buffers_scanned;
	pg_atomic_uint64 last_shared_catalog_buffers_dirtied;
	pg_atomic_uint64 last_buffers_dirtied;
	pg_atomic_uint64 last_buffers_skipped_evicted;
	pg_atomic_uint64 last_buffers_skipped_rewrite;
	pg_atomic_uint64 last_shared_blks_read;
	pg_atomic_uint64 last_vm_shared_blks_read;
	pg_atomic_uint64 last_tuples_hinted;
	pg_atomic_uint64 last_vm_pages_set;
	pg_atomic_uint64 last_heap_pages_pruned;
	pg_atomic_uint64 last_vm_skipped_lsn_changed;
	pg_atomic_uint64 last_relallvisible_updates;
	pg_atomic_uint64 last_index_pages_scanned;
	pg_atomic_uint64 last_index_tuples_hinted;
	pg_atomic_uint64 last_posting_lists_hinted;
	pg_atomic_uint64 last_relations_visited;
	pg_atomic_uint64 last_elapsed_us;
	pg_atomic_uint64 zero_pin_scans;
	pg_atomic_uint64 zero_pin_blocks;
	pg_atomic_uint64 zero_pin_fallback_blocks;
	pg_atomic_uint64 zero_pin_checksum_retries;
} VxpgCowShmem;

#define VXPG_RELKIND_HEAP  1
#define VXPG_RELKIND_BTREE 2

typedef struct RelFileEntry
{
	RelFileLocator locator;
	Oid			relid;
	uint8		kind;
	bool		is_shared;
} RelFileEntry;

typedef struct ResidentPage
{
	Oid			relid;
	RelFileLocator locator;
	BlockNumber blkno;
	uint8		kind;
	bool		is_shared;
} ResidentPage;

static VxpgCowShmem *vxpg_shmem = NULL;
static volatile uint64 *vxpg_mmap_epoch = NULL;
static uint64 local_fork_epoch = 0;
static uint64 local_crypto_epoch = 0;
static int	vxpg_soft_dirty_support = -1;	/* -1=untested, 0=unsupported, 1=supported */

/* Production toggle for Zero-Pin Checksum-Verified Seqlock CustomScan (breaks PinBuffer CoW barrier). */
static bool vxpg_zero_pin_scan = true;

/* Test-only fault-injection GUCs (all default false) for negative-control verification. */
static bool vxpg_fault_skip_hint_scrub = false;
static bool vxpg_fault_skip_vm_update = false;
static bool vxpg_fault_skip_posting_lists = false;
static bool vxpg_fault_skip_atfork_reseed = false;
static bool vxpg_fault_skip_lsn_recheck = false;
static bool vxpg_fault_disable_zero_pin = false;
static bool vxpg_test_inject_lsn_race = false;

static shmem_request_hook_type prev_shmem_request_hook = NULL;
static shmem_startup_hook_type prev_shmem_startup_hook = NULL;
static ClientAuthentication_hook_type prev_client_auth_hook = NULL;
static post_parse_analyze_hook_type prev_post_parse_analyze_hook = NULL;
static ExecutorStart_hook_type prev_executor_start_hook = NULL;
static ProcessUtility_hook_type prev_process_utility_hook = NULL;
static set_rel_pathlist_hook_type prev_set_rel_pathlist_hook = NULL;

static void
vxpg_init_mmap_epoch(void)
{
	const char *paths[2] = {VXPG_EPOCH_MMAP_PRIMARY, VXPG_EPOCH_MMAP_FALLBACK};

	if (vxpg_mmap_epoch != NULL)
		return;

	for (int i = 0; i < 2; i++)
	{
		int			fd = open(paths[i], O_CREAT | O_RDWR, 0666);

		if (fd < 0)
			continue;
		(void) fchmod(fd, 0666);
		if (ftruncate(fd, 4096) == 0)
		{
			void	   *ptr = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);

			if (ptr != MAP_FAILED)
			{
				vxpg_mmap_epoch = (volatile uint64 *) ptr;
				close(fd);
				return;
			}
		}
		close(fd);
	}
}

static uint64
vxpg_read_current_fork_epoch(void)
{
	uint64		ep = 0;

	if (vxpg_shmem != NULL)
		ep = pg_atomic_read_u64(&vxpg_shmem->fork_epoch);
	if (vxpg_mmap_epoch != NULL)
	{
		uint64		mep = __atomic_load_n(vxpg_mmap_epoch, __ATOMIC_ACQUIRE);

		if (mep > ep)
			ep = mep;
	}
	return ep;
}

static bool
vxpg_kernel_getrandom(void *buf, size_t len)
{
#if defined(__linux__) && defined(SYS_getrandom)
	unsigned char *p = (unsigned char *) buf;
	size_t		done = 0;

	while (done < len)
	{
		long		r = syscall(SYS_getrandom, p + done, len - done, 0);

		if (r <= 0)
			return false;
		done += (size_t) r;
	}
	return true;
#else
	return pg_strong_random(buf, len);
#endif
}

/*
 * Async-safe post-fork cryptographic reseed invoked from pthread_atfork() inside
 * newly forked PostgreSQL backends BEFORE TLS ServerHello.random and BEFORE
 * SCRAM-SHA-256 server nonces are generated (no PG MemoryContext/fmgr calls).
 */
static bool
vxpg_reseed_crypto_only(uint64 *sql_bits_out)
{
	unsigned char os_entropy[48];
	uint64		seed_global = 0;
	uint64		seed_sql_bits = 0;

	if (!vxpg_kernel_getrandom(os_entropy, sizeof(os_entropy)))
	{
		if (!pg_strong_random(os_entropy, sizeof(os_entropy)))
			return false;
	}

#ifdef USE_OPENSSL
	RAND_add(os_entropy, 32, 32.0);
	(void) RAND_poll();
	if (vxpg_shmem != NULL)
		pg_atomic_add_fetch_u64(&vxpg_shmem->openssl_reseeds, 1);
#endif

	memcpy(&seed_global, os_entropy + 32, sizeof(seed_global));
	memcpy(&seed_sql_bits, os_entropy + 40, sizeof(seed_sql_bits));

	pg_prng_seed(&pg_global_prng_state, seed_global);

	if (sql_bits_out != NULL)
		*sql_bits_out = seed_sql_bits;
	return true;
}

static void
vxpg_atfork_child(void)
{
	uint64		cur_epoch;

	if (vxpg_fault_skip_atfork_reseed)
		return;

	cur_epoch = vxpg_read_current_fork_epoch();

	if (cur_epoch != local_crypto_epoch || cur_epoch > 0)
	{
		if (vxpg_reseed_crypto_only(NULL))
		{
			local_crypto_epoch = cur_epoch;
			if (vxpg_shmem != NULL)
				pg_atomic_add_fetch_u64(&vxpg_shmem->atfork_auth_reseeds, 1);
		}
	}
}

static bool
vxpg_reseed_current_backend(void)
{
	uint64		seed_sql_bits = 0;
	double		u01;
	double		seed_float;

	if (!vxpg_reseed_crypto_only(&seed_sql_bits))
		return false;

	local_crypto_epoch = vxpg_read_current_fork_epoch();

	/*
	 * Reseed PostgreSQL 17 SQL pseudorandomfuncs.c private prng_state via
	 * setseed(float8 in [-1.0, 1.0]). Map 53 uniform random bits to [-1, 1).
	 */
	u01 = (double) (seed_sql_bits >> 11) * (1.0 / 9007199254740992.0);
	seed_float = (u01 * 2.0) - 1.0;
	if (seed_float < -1.0)
		seed_float = -1.0;
	if (seed_float > 1.0)
		seed_float = 1.0;
	DirectFunctionCall1(setseed, Float8GetDatum(seed_float));

	return true;
}

static void
vxpg_maybe_reseed_backend(void)
{
	uint64		cur_epoch;

	if (vxpg_fault_skip_atfork_reseed)
		return;

	cur_epoch = vxpg_read_current_fork_epoch();

	if (cur_epoch == 0)
		return;

	if (cur_epoch != local_fork_epoch)
	{
		if (vxpg_reseed_current_backend())
		{
			local_fork_epoch = cur_epoch;
			if (vxpg_shmem != NULL)
				pg_atomic_add_fetch_u64(&vxpg_shmem->backends_reseeded, 1);
		}
	}
}

static void
vxpg_shmem_request(void)
{
	if (prev_shmem_request_hook)
		prev_shmem_request_hook();

	RequestAddinShmemSpace(MAXALIGN(sizeof(VxpgCowShmem)));
}

static void
vxpg_shmem_startup(void)
{
	bool		found;

	if (prev_shmem_startup_hook)
		prev_shmem_startup_hook();

	LWLockAcquire(AddinShmemInitLock, LW_EXCLUSIVE);
	vxpg_shmem = (VxpgCowShmem *) ShmemInitStruct("vxpg_cow_shmem",
												  sizeof(VxpgCowShmem),
												  &found);
	if (!found)
	{
		pg_atomic_init_u64(&vxpg_shmem->fork_epoch, 0);
		pg_atomic_init_u64(&vxpg_shmem->backends_reseeded, 0);
		pg_atomic_init_u64(&vxpg_shmem->openssl_reseeds, 0);
		pg_atomic_init_u64(&vxpg_shmem->atfork_auth_reseeds, 0);
		pg_atomic_init_u64(&vxpg_shmem->client_auth_reseeds, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_buffers_scanned, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_heap_buffers_scanned, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_already_all_visible_pages, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_shared_catalog_buffers_scanned, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_shared_catalog_buffers_dirtied, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_buffers_dirtied, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_buffers_skipped_evicted, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_buffers_skipped_rewrite, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_shared_blks_read, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_vm_shared_blks_read, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_tuples_hinted, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_vm_pages_set, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_heap_pages_pruned, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_vm_skipped_lsn_changed, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_relallvisible_updates, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_index_pages_scanned, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_index_tuples_hinted, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_posting_lists_hinted, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_relations_visited, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_elapsed_us, 0);
		pg_atomic_init_u64(&vxpg_shmem->zero_pin_scans, 0);
		pg_atomic_init_u64(&vxpg_shmem->zero_pin_blocks, 0);
		pg_atomic_init_u64(&vxpg_shmem->zero_pin_fallback_blocks, 0);
		pg_atomic_init_u64(&vxpg_shmem->zero_pin_checksum_retries, 0);
	}
	LWLockRelease(AddinShmemInitLock);
}

static void
vxpg_client_auth(Port *port, int status)
{
	if (!vxpg_fault_skip_atfork_reseed)
	{
		uint64		cur_epoch = vxpg_read_current_fork_epoch();

		if (cur_epoch != local_crypto_epoch)
		{
			if (vxpg_reseed_crypto_only(NULL))
			{
				local_crypto_epoch = cur_epoch;
				if (vxpg_shmem != NULL)
					pg_atomic_add_fetch_u64(&vxpg_shmem->client_auth_reseeds, 1);
			}
		}
		else if (cur_epoch > 0 && vxpg_shmem != NULL)
		{
			/* pthread_atfork already reseeded OpenSSL/pg_global_prng_state before SCRAM/TLS */
			pg_atomic_add_fetch_u64(&vxpg_shmem->client_auth_reseeds, 1);
		}
	}

	if (prev_client_auth_hook)
		prev_client_auth_hook(port, status);
}

static void
vxpg_post_parse_analyze(ParseState *pstate, Query *query, JumbleState *jstate)
{
	/* Catch planner-evaluated random()/gen_random_uuid() before ExecutorStart_hook. */
	vxpg_maybe_reseed_backend();

	if (prev_post_parse_analyze_hook)
		prev_post_parse_analyze_hook(pstate, query, jstate);
}

static void
vxpg_executor_start(QueryDesc *queryDesc, int eflags)
{
	vxpg_maybe_reseed_backend();

	if (prev_executor_start_hook)
		prev_executor_start_hook(queryDesc, eflags);
	else
		standard_ExecutorStart(queryDesc, eflags);
}

static void
vxpg_process_utility(PlannedStmt *pstmt,
					 const char *queryString,
					 bool readOnlyTree,
					 ProcessUtilityContext context,
					 ParamListInfo params,
					 QueryEnvironment *queryEnv,
					 DestReceiver *dest,
					 QueryCompletion *qc)
{
	vxpg_maybe_reseed_backend();

	if (prev_process_utility_hook)
		prev_process_utility_hook(pstmt, queryString, readOnlyTree, context,
								  params, queryEnv, dest, qc);
	else
		standard_ProcessUtility(pstmt, queryString, readOnlyTree, context,
								params, queryEnv, dest, qc);
}

/* -------------------------------------------------------------------------
 * Zero-Pin Checksum-Verified Seqlock CustomScan Provider (VxpgZeroPinScan)
 *
 * Breaks PostgreSQL's 0.78125% (sizeof(BufferDescPadded) / BLCKSZ) PinBuffer()
 * CoW wall on virtax microVM forks without modifying PostgreSQL or virtax:
 *   - Scans BufferDescriptors strictly read-only (0 LockBufHdr, 0 LWLock writes)
 *     to map resident clean blocks for the target relation.
 *   - Copies each clean, all-visible resident heap block into a private 8 KiB
 *     aligned buffer, re-verifies (state, tag) after pg_read_barrier(), and
 *     validates PostgreSQL 17's hardware FNV-1a page checksum via
 *     pg_checksum_page().
 *   - Transparently falls back to standard ReadBufferExtended() + LockBuffer()
 *     + HeapTupleSatisfiesVisibility() for any cold, dirty, non-all-visible,
 *     concurrently modified, or checksum-mismatched block.
 * ------------------------------------------------------------------------- */

#define VXPG_ZERO_PIN_SCAN_NAME   "VxpgZeroPinScan"
#define VXPG_ZERO_PIN_MAX_BLOCKS  1048576U	/* up to 8 GiB direct blk->buf map */
#define VXPG_ZERO_PIN_CHUNK       64U

typedef struct VxpgZeroPinDsm
{
	pg_atomic_uint32 next_block;
	pg_atomic_uint64 worker_zero_pin_blocks;
	pg_atomic_uint64 worker_fallback_blocks;
	pg_atomic_uint64 worker_checksum_retries;
} VxpgZeroPinDsm;

typedef struct VxpgZeroPinScanState
{
	CustomScanState css;
	RelFileLocator locator;
	BlockNumber nblocks;
	int32	   *blk_to_buf;		/* backend-private blkno -> buf_id (-1 = unmapped) */
	bool		allow_zero_pin;

	/* Block iteration (serial or parallel DSM chunked) */
	VxpgZeroPinDsm *dsm;
	bool		dsm_flushed;
	BlockNumber chunk_cur;
	BlockNumber chunk_end;

	/* Current page buffer (backend-private, 8-byte aligned for pg_checksum_page) */
	PGAlignedBlock local_page;
	BlockNumber cur_blkno;
	bool		page_loaded;
	OffsetNumber page_offs[MaxHeapTuplesPerPage];
	int			page_ntups;
	int			page_tup_idx;
	HeapTupleData cur_tup;

	/* Per-scan counters (leader + aggregated parallel workers) */
	uint64		zero_pin_blocks;
	uint64		fallback_blocks;
	uint64		checksum_retries;
	uint64		total_worker_zero_pin_blocks;
	uint64		total_worker_fallback_blocks;
	uint64		total_worker_checksum_retries;
} VxpgZeroPinScanState;

static Plan *vxpg_zero_pin_plan_custom_path(PlannerInfo *root,
											RelOptInfo *rel,
											CustomPath *best_path,
											List *tlist,
											List *clauses,
											List *custom_plans);
static Node *vxpg_zero_pin_create_scan_state(CustomScan *cscan);
static void vxpg_zero_pin_begin(CustomScanState *node, EState *estate, int eflags);
static TupleTableSlot *vxpg_zero_pin_exec(CustomScanState *node);
static void vxpg_zero_pin_end(CustomScanState *node);
static void vxpg_zero_pin_rescan(CustomScanState *node);
static Size vxpg_zero_pin_estimate_dsm(CustomScanState *node, ParallelContext *pcxt);
static void vxpg_zero_pin_init_dsm(CustomScanState *node, ParallelContext *pcxt, void *coordinate);
static void vxpg_zero_pin_reinit_dsm(CustomScanState *node, ParallelContext *pcxt, void *coordinate);
static void vxpg_zero_pin_init_worker(CustomScanState *node, shm_toc *toc, void *coordinate);
static void vxpg_zero_pin_shutdown(CustomScanState *node);
static void vxpg_zero_pin_explain(CustomScanState *node, List *ancestors, ExplainState *es);

static const CustomPathMethods vxpg_zero_pin_path_methods = {
	.CustomName = VXPG_ZERO_PIN_SCAN_NAME,
	.PlanCustomPath = vxpg_zero_pin_plan_custom_path,
	.ReparameterizeCustomPathByChild = NULL,
};

static const CustomScanMethods vxpg_zero_pin_scan_methods = {
	.CustomName = VXPG_ZERO_PIN_SCAN_NAME,
	.CreateCustomScanState = vxpg_zero_pin_create_scan_state,
};

static const CustomExecMethods vxpg_zero_pin_exec_methods = {
	.CustomName = VXPG_ZERO_PIN_SCAN_NAME,
	.BeginCustomScan = vxpg_zero_pin_begin,
	.ExecCustomScan = vxpg_zero_pin_exec,
	.EndCustomScan = vxpg_zero_pin_end,
	.ReScanCustomScan = vxpg_zero_pin_rescan,
	.MarkPosCustomScan = NULL,
	.RestrPosCustomScan = NULL,
	.EstimateDSMCustomScan = vxpg_zero_pin_estimate_dsm,
	.InitializeDSMCustomScan = vxpg_zero_pin_init_dsm,
	.ReInitializeDSMCustomScan = vxpg_zero_pin_reinit_dsm,
	.InitializeWorkerCustomScan = vxpg_zero_pin_init_worker,
	.ShutdownCustomScan = vxpg_zero_pin_shutdown,
	.ExplainCustomScan = vxpg_zero_pin_explain,
};

static void
vxpg_zero_pin_build_map(VxpgZeroPinScanState *state)
{
	BlockNumber nblocks = state->nblocks;
	RelFileLocator loc = state->locator;

	if (state->blk_to_buf != NULL)
	{
		pfree(state->blk_to_buf);
		state->blk_to_buf = NULL;
	}
	if (!state->allow_zero_pin || nblocks == 0 || nblocks > VXPG_ZERO_PIN_MAX_BLOCKS)
		return;

	state->blk_to_buf = (int32 *) palloc(sizeof(int32) * (size_t) nblocks);
	memset(state->blk_to_buf, 0xFF, sizeof(int32) * (size_t) nblocks);

	/*
	 * Strictly read-only scan of BufferDescriptors (ZERO LockBufHdr, ZERO
	 * BufMappingPartitionLock writes -> 0 BufferDesc CoW page faults).
	 */
	for (int i = 0; i < NBuffers; i++)
	{
		BufferDesc *bufHdr = GetBufferDescriptor(i);
		uint32		raw_state;
		BufferTag	tag;

#if PG_VERSION_NUM >= 190000
		raw_state = (uint32) pg_atomic_read_u64(&bufHdr->state);
#else
		raw_state = pg_atomic_read_u32(&bufHdr->state);
#endif
		if ((raw_state & (BM_VALID | BM_TAG_VALID | BM_DIRTY | BM_IO_IN_PROGRESS | BM_LOCKED)) !=
			(BM_VALID | BM_TAG_VALID))
			continue;

		pg_read_barrier();
		tag = bufHdr->tag;
		if (tag.relNumber == loc.relNumber &&
			tag.dbOid == loc.dbOid &&
			tag.spcOid == loc.spcOid &&
			BufTagGetForkNum(&tag) == MAIN_FORKNUM &&
			tag.blockNum < nblocks)
		{
			state->blk_to_buf[tag.blockNum] = i;
		}
	}
}

static bool
vxpg_zero_pin_try_block(VxpgZeroPinScanState *state, BlockNumber blkno)
{
	int32		buf_id;
	BufferDesc *bufHdr;
	uint32		s1;
	uint32		s2;
	BufferTag	tag1;
	BufferTag	tag2;
	Page		page;
	PageHeader	phdr;
	uint16		expected_csum;
	uint16		actual_csum;
	OffsetNumber maxoff;
	OffsetNumber off;
	int			ntups = 0;

	if (!state->allow_zero_pin || state->blk_to_buf == NULL || blkno >= state->nblocks)
		return false;

	buf_id = state->blk_to_buf[blkno];
	if (buf_id < 0 || buf_id >= NBuffers)
		return false;

	bufHdr = GetBufferDescriptor(buf_id);

	/* Pre-copy seqlock check: strictly read-only, zero PinBuffer/LockBufHdr. */
#if PG_VERSION_NUM >= 190000
	s1 = (uint32) pg_atomic_read_u64(&bufHdr->state);
#else
	s1 = pg_atomic_read_u32(&bufHdr->state);
#endif
	if ((s1 & (BM_VALID | BM_TAG_VALID | BM_DIRTY | BM_IO_IN_PROGRESS | BM_LOCKED)) !=
		(BM_VALID | BM_TAG_VALID))
		return false;

	pg_read_barrier();
	tag1 = bufHdr->tag;
	if (tag1.relNumber != state->locator.relNumber ||
		tag1.dbOid != state->locator.dbOid ||
		tag1.spcOid != state->locator.spcOid ||
		BufTagGetForkNum(&tag1) != MAIN_FORKNUM ||
		tag1.blockNum != blkno)
		return false;

	pg_read_barrier();

	/* Copy 8 KiB heap page into backend-private aligned buffer (0 shared writes). */
	memcpy(state->local_page.data,
		   (const char *) BufferBlocks + ((size_t) buf_id * (size_t) BLCKSZ),
		   BLCKSZ);

	/* Post-copy seqlock re-check: verify buffer was neither dirtied nor re-tagged. */
	pg_read_barrier();
	tag2 = bufHdr->tag;
	pg_read_barrier();
#if PG_VERSION_NUM >= 190000
	s2 = (uint32) pg_atomic_read_u64(&bufHdr->state);
#else
	s2 = pg_atomic_read_u32(&bufHdr->state);
#endif
	if ((s2 & (BM_VALID | BM_TAG_VALID | BM_DIRTY | BM_IO_IN_PROGRESS | BM_LOCKED)) !=
		(BM_VALID | BM_TAG_VALID) ||
		tag2.relNumber != state->locator.relNumber ||
		tag2.dbOid != state->locator.dbOid ||
		tag2.spcOid != state->locator.spcOid ||
		BufTagGetForkNum(&tag2) != MAIN_FORKNUM ||
		tag2.blockNum != blkno)
	{
		state->checksum_retries++;
		return false;
	}

	page = (Page) state->local_page.data;
	if (PageIsNew(page) || !PageIsAllVisible(page))
		return false;

	/* Hardware-grade torn-read detector: verify PG17 FNV-1a page checksum. */
	phdr = (PageHeader) page;
	expected_csum = phdr->pd_checksum;
	actual_csum = pg_checksum_page(state->local_page.data, blkno);
	if (actual_csum != expected_csum)
	{
		state->checksum_retries++;
		return false;
	}

	maxoff = PageGetMaxOffsetNumber(page);
	if (maxoff > (OffsetNumber) MaxHeapTuplesPerPage)
	{
		state->checksum_retries++;
		return false;
	}

	for (off = FirstOffsetNumber; off <= maxoff; off = OffsetNumberNext(off))
	{
		ItemId		itemid = PageGetItemId(page, off);
		HeapTupleHeader tuphdr;
		uint16		infomask;

		if (!ItemIdIsNormal(itemid))
			continue;
		if ((size_t) ItemIdGetOffset(itemid) + (size_t) ItemIdGetLength(itemid) > (size_t) BLCKSZ ||
			(size_t) ItemIdGetLength(itemid) < (size_t) SizeofHeapTupleHeader)
		{
			state->checksum_retries++;
			return false;
		}
		tuphdr = (HeapTupleHeader) PageGetItem(page, itemid);
		infomask = tuphdr->t_infomask;

		/*
		 * Every live tuple on a scrubbed all-visible page must carry
		 * HEAP_XMIN_COMMITTED (includes HEAP_XMIN_FROZEN) and HEAP_XMAX_INVALID.
		 * Any locked/in-progress/unsettled tuple falls back cleanly to standard
		 * ReadBufferExtended + HeapTupleSatisfiesVisibility.
		 */
		if (!(infomask & HEAP_XMIN_COMMITTED) || !(infomask & HEAP_XMAX_INVALID))
			return false;

		state->page_offs[ntups++] = off;
	}

	state->page_ntups = ntups;
	state->page_tup_idx = 0;
	state->cur_blkno = blkno;
	state->page_loaded = true;
	state->zero_pin_blocks++;
	pgBufferUsage.shared_blks_hit++;
	return true;
}

static void
vxpg_zero_pin_fallback_block(VxpgZeroPinScanState *state, BlockNumber blkno)
{
	Relation	rel = state->css.ss.ss_currentRelation;
	Snapshot	snapshot = state->css.ss.ps.state->es_snapshot;
	Buffer		buf;
	Page		page;
	OffsetNumber maxoff;
	OffsetNumber off;
	int			ntups = 0;

	buf = ReadBufferExtended(rel, MAIN_FORKNUM, blkno, RBM_NORMAL, NULL);
	LockBuffer(buf, BUFFER_LOCK_SHARE);

	page = BufferGetPage(buf);
	if (!PageIsNew(page))
	{
		maxoff = PageGetMaxOffsetNumber(page);
		for (off = FirstOffsetNumber; off <= maxoff; off = OffsetNumberNext(off))
		{
			ItemId		itemid = PageGetItemId(page, off);
			HeapTupleData loctup;

			if (!ItemIdIsNormal(itemid))
				continue;

			loctup.t_data = (HeapTupleHeader) PageGetItem(page, itemid);
			loctup.t_len = ItemIdGetLength(itemid);
			ItemPointerSet(&loctup.t_self, blkno, off);
			loctup.t_tableOid = RelationGetRelid(rel);

			if (HeapTupleSatisfiesVisibility(&loctup, snapshot, buf))
				state->page_offs[ntups++] = off;
		}
		memcpy(state->local_page.data, (const char *) page, BLCKSZ);
	}

	UnlockReleaseBuffer(buf);

	state->page_ntups = ntups;
	state->page_tup_idx = 0;
	state->cur_blkno = blkno;
	state->page_loaded = true;
	state->fallback_blocks++;
}

static TupleTableSlot *
vxpg_zero_pin_next(ScanState *node)
{
	VxpgZeroPinScanState *state = (VxpgZeroPinScanState *) node;
	TupleTableSlot *slot = node->ss_ScanTupleSlot;
	Relation	rel = node->ss_currentRelation;

	ExecClearTuple(slot);

	for (;;)
	{
		if (state->page_loaded && state->page_tup_idx < state->page_ntups)
		{
			Page		page = (Page) state->local_page.data;
			OffsetNumber off = state->page_offs[state->page_tup_idx++];
			ItemId		itemid = PageGetItemId(page, off);

			state->cur_tup.t_len = ItemIdGetLength(itemid);
			state->cur_tup.t_data = (HeapTupleHeader) PageGetItem(page, itemid);
			ItemPointerSet(&state->cur_tup.t_self, state->cur_blkno, off);
			state->cur_tup.t_tableOid = RelationGetRelid(rel);

			ExecStoreHeapTuple(&state->cur_tup, slot, false);
			return slot;
		}

		/* Advance to next block in current chunk or claim a new parallel chunk */
		state->page_loaded = false;
		if (state->chunk_cur >= state->chunk_end)
		{
			if (state->dsm != NULL)
			{
				uint32		start = pg_atomic_fetch_add_u32(&state->dsm->next_block,
														  VXPG_ZERO_PIN_CHUNK);

				if (start >= state->nblocks)
					return NULL;
				state->chunk_cur = start;
				state->chunk_end = (start + VXPG_ZERO_PIN_CHUNK < state->nblocks)
					? (start + VXPG_ZERO_PIN_CHUNK)
					: state->nblocks;
			}
			else
			{
				if (state->chunk_cur >= state->nblocks)
					return NULL;
				state->chunk_end = state->nblocks;
			}
		}

		{
			BlockNumber blkno = state->chunk_cur++;

			CHECK_FOR_INTERRUPTS();
			if (!vxpg_zero_pin_try_block(state, blkno))
				vxpg_zero_pin_fallback_block(state, blkno);
		}
	}
}

static bool
vxpg_zero_pin_recheck(ScanState *node, TupleTableSlot *slot)
{
	(void) node;
	(void) slot;
	return true;
}

static Plan *
vxpg_zero_pin_plan_custom_path(PlannerInfo *root,
							   RelOptInfo *rel,
							   CustomPath *best_path,
							   List *tlist,
							   List *clauses,
							   List *custom_plans)
{
	CustomScan *cscan = makeNode(CustomScan);

	(void) root;
	cscan->scan.plan.targetlist = tlist;
	cscan->scan.plan.qual = extract_actual_clauses(clauses, false);
	cscan->scan.scanrelid = rel->relid;
	cscan->flags = best_path->flags;
	cscan->custom_plans = custom_plans;
	cscan->custom_scan_tlist = NIL;
	cscan->methods = &vxpg_zero_pin_scan_methods;
	return &cscan->scan.plan;
}

static Node *
vxpg_zero_pin_create_scan_state(CustomScan *cscan)
{
	VxpgZeroPinScanState *state = (VxpgZeroPinScanState *) newNode(sizeof(VxpgZeroPinScanState),
																   T_CustomScanState);

	(void) cscan;
	state->css.methods = &vxpg_zero_pin_exec_methods;
	state->css.slotOps = &TTSOpsHeapTuple;
	return (Node *) state;
}

static void
vxpg_zero_pin_begin(CustomScanState *node, EState *estate, int eflags)
{
	VxpgZeroPinScanState *state = (VxpgZeroPinScanState *) node;
	Relation	rel = node->ss.ss_currentRelation;

	state->dsm = NULL;
	state->dsm_flushed = false;
	state->blk_to_buf = NULL;
	state->page_loaded = false;
	state->page_ntups = 0;
	state->page_tup_idx = 0;
	state->chunk_cur = 0;
	state->chunk_end = 0;
	state->zero_pin_blocks = 0;
	state->fallback_blocks = 0;
	state->checksum_retries = 0;
	state->total_worker_zero_pin_blocks = 0;
	state->total_worker_fallback_blocks = 0;
	state->total_worker_checksum_retries = 0;

	if (eflags & EXEC_FLAG_EXPLAIN_ONLY)
	{
		state->nblocks = 0;
		state->allow_zero_pin = false;
		return;
	}

	state->locator = rel->rd_locator;
	state->nblocks = RelationGetNumberOfBlocks(rel);
	state->allow_zero_pin =
		vxpg_zero_pin_scan &&
		!vxpg_fault_disable_zero_pin &&
		DataChecksumsEnabled() &&
		!IsolationIsSerializable() &&
		estate->es_snapshot != NULL &&
		estate->es_snapshot->snapshot_type == SNAPSHOT_MVCC;

	vxpg_zero_pin_build_map(state);
}

static TupleTableSlot *
vxpg_zero_pin_exec(CustomScanState *node)
{
	return ExecScan(&node->ss,
					(ExecScanAccessMtd) vxpg_zero_pin_next,
					(ExecScanRecheckMtd) vxpg_zero_pin_recheck);
}

static void
vxpg_zero_pin_rescan(CustomScanState *node)
{
	VxpgZeroPinScanState *state = (VxpgZeroPinScanState *) node;

	state->page_loaded = false;
	state->page_ntups = 0;
	state->page_tup_idx = 0;
	state->chunk_cur = 0;
	state->chunk_end = 0;
	ExecScanReScan(&node->ss);
}

static Size
vxpg_zero_pin_estimate_dsm(CustomScanState *node, ParallelContext *pcxt)
{
	(void) node;
	(void) pcxt;
	return MAXALIGN(sizeof(VxpgZeroPinDsm));
}

static void
vxpg_zero_pin_init_dsm(CustomScanState *node, ParallelContext *pcxt, void *coordinate)
{
	VxpgZeroPinScanState *state = (VxpgZeroPinScanState *) node;
	VxpgZeroPinDsm *dsm = (VxpgZeroPinDsm *) coordinate;

	(void) pcxt;
	pg_atomic_init_u32(&dsm->next_block, 0);
	pg_atomic_init_u64(&dsm->worker_zero_pin_blocks, 0);
	pg_atomic_init_u64(&dsm->worker_fallback_blocks, 0);
	pg_atomic_init_u64(&dsm->worker_checksum_retries, 0);
	state->dsm = dsm;
}

static void
vxpg_zero_pin_reinit_dsm(CustomScanState *node, ParallelContext *pcxt, void *coordinate)
{
	VxpgZeroPinDsm *dsm = (VxpgZeroPinDsm *) coordinate;

	(void) node;
	(void) pcxt;
	pg_atomic_write_u32(&dsm->next_block, 0);
}

static void
vxpg_zero_pin_init_worker(CustomScanState *node, shm_toc *toc, void *coordinate)
{
	VxpgZeroPinScanState *state = (VxpgZeroPinScanState *) node;

	(void) toc;
	state->dsm = (VxpgZeroPinDsm *) coordinate;
	state->chunk_cur = 0;
	state->chunk_end = 0;
	state->page_loaded = false;
}

static void
vxpg_zero_pin_shutdown(CustomScanState *node)
{
	VxpgZeroPinScanState *state = (VxpgZeroPinScanState *) node;

	if (state->dsm == NULL)
		return;

	if (IsParallelWorker())
	{
		if (!state->dsm_flushed)
		{
			pg_atomic_fetch_add_u64(&state->dsm->worker_zero_pin_blocks, state->zero_pin_blocks);
			pg_atomic_fetch_add_u64(&state->dsm->worker_fallback_blocks, state->fallback_blocks);
			pg_atomic_fetch_add_u64(&state->dsm->worker_checksum_retries, state->checksum_retries);
			state->dsm_flushed = true;
		}
	}
	else
	{
		state->total_worker_zero_pin_blocks = pg_atomic_read_u64(&state->dsm->worker_zero_pin_blocks);
		state->total_worker_fallback_blocks = pg_atomic_read_u64(&state->dsm->worker_fallback_blocks);
		state->total_worker_checksum_retries = pg_atomic_read_u64(&state->dsm->worker_checksum_retries);
		state->dsm = NULL;
	}
}

static void
vxpg_zero_pin_explain(CustomScanState *node, List *ancestors, ExplainState *es)
{
	VxpgZeroPinScanState *state = (VxpgZeroPinScanState *) node;

	(void) ancestors;
	if (es->analyze)
	{
		uint64		zp = state->zero_pin_blocks + state->total_worker_zero_pin_blocks;
		uint64		fb = state->fallback_blocks + state->total_worker_fallback_blocks;
		uint64		rt = state->checksum_retries + state->total_worker_checksum_retries;

		ExplainPropertyUInteger("Zero-Pin Blocks", NULL, zp, es);
		ExplainPropertyUInteger("Fallback Blocks", NULL, fb, es);
		ExplainPropertyUInteger("Checksum Retries", NULL, rt, es);
	}
}

static void
vxpg_zero_pin_end(CustomScanState *node)
{
	VxpgZeroPinScanState *state = (VxpgZeroPinScanState *) node;

	if (state->dsm != NULL)
		vxpg_zero_pin_shutdown(node);

	if (vxpg_shmem != NULL && !IsParallelWorker())
	{
		uint64		zp = state->zero_pin_blocks + state->total_worker_zero_pin_blocks;
		uint64		fb = state->fallback_blocks + state->total_worker_fallback_blocks;
		uint64		rt = state->checksum_retries + state->total_worker_checksum_retries;

		if (zp > 0 || fb > 0)
		{
			pg_atomic_fetch_add_u64(&vxpg_shmem->zero_pin_scans, 1);
			pg_atomic_fetch_add_u64(&vxpg_shmem->zero_pin_blocks, zp);
			pg_atomic_fetch_add_u64(&vxpg_shmem->zero_pin_fallback_blocks, fb);
			pg_atomic_fetch_add_u64(&vxpg_shmem->zero_pin_checksum_retries, rt);
		}
	}

	if (state->blk_to_buf != NULL)
	{
		pfree(state->blk_to_buf);
		state->blk_to_buf = NULL;
	}
}

static void
vxpg_set_rel_pathlist(PlannerInfo *root,
					  RelOptInfo *rel,
					  Index rti,
					  RangeTblEntry *rte)
{
	Relation	r;
	bool		eligible = false;
	ListCell   *lc;

	if (prev_set_rel_pathlist_hook)
		prev_set_rel_pathlist_hook(root, rel, rti, rte);

	if (!vxpg_zero_pin_scan || vxpg_fault_disable_zero_pin)
		return;
	if (!enable_seqscan || !DataChecksumsEnabled() || IsolationIsSerializable())
		return;
	if (root->parse->commandType != CMD_SELECT ||
		root->parse->rowMarks != NIL ||
		root->parse->hasModifyingCTE)
		return;
	if (rel->reloptkind != RELOPT_BASEREL ||
		rel->rtekind != RTE_RELATION ||
		rte->relkind != RELKIND_RELATION ||
		rte->tablesample != NULL ||
		rel->lateral_relids != NULL)
		return;
	if (rte->relid < FirstNormalObjectId)
		return;

	r = table_open(rte->relid, NoLock);
	if (r->rd_rel->relkind == RELKIND_RELATION &&
		r->rd_rel->relam == HEAP_TABLE_AM_OID &&
		(r->rd_rel->relpersistence == RELPERSISTENCE_PERMANENT ||
		 r->rd_rel->relpersistence == RELPERSISTENCE_UNLOGGED) &&
		r->rd_rel->relallvisible > 0 &&
		r->rd_rel->relpages <= (int32) VXPG_ZERO_PIN_MAX_BLOCKS)
	{
		eligible = true;
	}
	table_close(r, NoLock);

	if (!eligible)
		return;

	/* Propose non-parallel Zero-Pin CustomPath mirroring PG17's SeqScan costing */
	foreach(lc, rel->pathlist)
	{
		Path	   *p = (Path *) lfirst(lc);

		if (p->pathtype == T_SeqScan && p->param_info == NULL)
		{
			CustomPath *cpath = makeNode(CustomPath);

			cpath->path.pathtype = T_CustomScan;
			cpath->path.parent = rel;
			cpath->path.pathtarget = p->pathtarget;
			cpath->path.param_info = NULL;
			cpath->path.parallel_aware = false;
			cpath->path.parallel_safe = p->parallel_safe;
			cpath->path.parallel_workers = 0;
			cpath->path.rows = p->rows;
			cpath->path.startup_cost = p->startup_cost;
			cpath->path.total_cost = p->total_cost * 0.95;
			cpath->path.pathkeys = NIL;
			cpath->flags = CUSTOMPATH_SUPPORT_PROJECTION;
			cpath->custom_paths = NIL;
			cpath->custom_restrictinfo = NIL;
			cpath->custom_private = NIL;
			cpath->methods = &vxpg_zero_pin_path_methods;

			add_path(rel, &cpath->path);
			break;
		}
	}

	/* Propose parallel-aware Zero-Pin CustomPath mirroring PG17's Parallel SeqScan */
	foreach(lc, rel->partial_pathlist)
	{
		Path	   *p = (Path *) lfirst(lc);

		if (p->pathtype == T_SeqScan && p->parallel_aware && p->parallel_workers > 0)
		{
			CustomPath *pcpath = makeNode(CustomPath);

			pcpath->path.pathtype = T_CustomScan;
			pcpath->path.parent = rel;
			pcpath->path.pathtarget = p->pathtarget;
			pcpath->path.param_info = NULL;
			pcpath->path.parallel_aware = true;
			pcpath->path.parallel_safe = true;
			pcpath->path.parallel_workers = p->parallel_workers;
			pcpath->path.rows = p->rows;
			pcpath->path.startup_cost = p->startup_cost;
			pcpath->path.total_cost = p->total_cost * 0.95;
			pcpath->path.pathkeys = NIL;
			pcpath->flags = CUSTOMPATH_SUPPORT_PROJECTION;
			pcpath->custom_paths = NIL;
			pcpath->custom_restrictinfo = NIL;
			pcpath->custom_private = NIL;
			pcpath->methods = &vxpg_zero_pin_path_methods;

			add_partial_path(rel, &pcpath->path);
			break;
		}
	}
}

void
_PG_init(void)
{
	if (!process_shared_preload_libraries_in_progress)
		return;

	vxpg_init_mmap_epoch();
	(void) pthread_atfork(NULL, NULL, vxpg_atfork_child);

	DefineCustomBoolVariable("vxpg_cow.zero_pin_scan",
							 "Enable Zero-Pin Checksum-Verified Seqlock CustomScan on scrubbed all-visible heap tables.",
							 NULL,
							 &vxpg_zero_pin_scan,
							 true,
							 PGC_USERSET,
							 0,
							 NULL, NULL, NULL);
	DefineCustomBoolVariable("vxpg_cow.fault_skip_hint_scrub",
							 "Test-only negative control: skip heap hint-bit settling during scrub.",
							 NULL,
							 &vxpg_fault_skip_hint_scrub,
							 false,
							 PGC_SUSET,
							 0,
							 NULL, NULL, NULL);
	DefineCustomBoolVariable("vxpg_cow.fault_skip_vm_update",
							 "Test-only negative control: skip Visibility Map and relallvisible updates.",
							 NULL,
							 &vxpg_fault_skip_vm_update,
							 false,
							 PGC_SUSET,
							 0,
							 NULL, NULL, NULL);
	DefineCustomBoolVariable("vxpg_cow.fault_skip_posting_lists",
							 "Test-only negative control: skip PG17 B-tree posting-list LP_DEAD marking.",
							 NULL,
							 &vxpg_fault_skip_posting_lists,
							 false,
							 PGC_SUSET,
							 0,
							 NULL, NULL, NULL);
	DefineCustomBoolVariable("vxpg_cow.fault_skip_atfork_reseed",
							 "Test-only negative control: skip post-fork auth/backend CSPRNG reseeding.",
							 NULL,
							 &vxpg_fault_skip_atfork_reseed,
							 false,
							 PGC_SUSET,
							 0,
							 NULL, NULL, NULL);
	DefineCustomBoolVariable("vxpg_cow.fault_skip_lsn_recheck",
							 "Test-only negative control: bypass PageGetLSN re-check across lock upgrade.",
							 NULL,
							 &vxpg_fault_skip_lsn_recheck,
							 false,
							 PGC_SUSET,
							 0,
							 NULL, NULL, NULL);
	DefineCustomBoolVariable("vxpg_cow.fault_disable_zero_pin",
							 "Test-only negative control: disable Zero-Pin CustomScan so PinBuffer dirties BufferDescriptors.",
							 NULL,
							 &vxpg_fault_disable_zero_pin,
							 false,
							 PGC_SUSET,
							 0,
							 NULL, NULL, NULL);
	DefineCustomBoolVariable("vxpg_cow.test_inject_lsn_race",
							 "Test-only negative control: simulate a concurrent page LSN advance before exclusive VM lock.",
							 NULL,
							 &vxpg_test_inject_lsn_race,
							 false,
							 PGC_SUSET,
							 0,
							 NULL, NULL, NULL);
	MarkGUCPrefixReserved("vxpg_cow");

	RegisterCustomScanMethods(&vxpg_zero_pin_scan_methods);

	prev_shmem_request_hook = shmem_request_hook;
	shmem_request_hook = vxpg_shmem_request;

	prev_shmem_startup_hook = shmem_startup_hook;
	shmem_startup_hook = vxpg_shmem_startup;

	prev_client_auth_hook = ClientAuthentication_hook;
	ClientAuthentication_hook = vxpg_client_auth;

	prev_post_parse_analyze_hook = post_parse_analyze_hook;
	post_parse_analyze_hook = vxpg_post_parse_analyze;

	prev_executor_start_hook = ExecutorStart_hook;
	ExecutorStart_hook = vxpg_executor_start;

	prev_process_utility_hook = ProcessUtility_hook;
	ProcessUtility_hook = vxpg_process_utility;

	prev_set_rel_pathlist_hook = set_rel_pathlist_hook;
	set_rel_pathlist_hook = vxpg_set_rel_pathlist;
}

static int
cmp_resident_page(const void *a, const void *b)
{
	const ResidentPage *pa = (const ResidentPage *) a;
	const ResidentPage *pb = (const ResidentPage *) b;

	if (pa->kind < pb->kind)
		return -1;
	if (pa->kind > pb->kind)
		return 1;
	if (pa->relid < pb->relid)
		return -1;
	if (pa->relid > pb->relid)
		return 1;
	if (pa->locator.spcOid < pb->locator.spcOid)
		return -1;
	if (pa->locator.spcOid > pb->locator.spcOid)
		return 1;
	if (pa->locator.dbOid < pb->locator.dbOid)
		return -1;
	if (pa->locator.dbOid > pb->locator.dbOid)
		return 1;
	if (pa->locator.relNumber < pb->locator.relNumber)
		return -1;
	if (pa->locator.relNumber > pb->locator.relNumber)
		return 1;
	if (pa->blkno < pb->blkno)
		return -1;
	if (pa->blkno > pb->blkno)
		return 1;
	return 0;
}

/*
 * Zero-TOCTOU atomic pin-if-resident helper:
 *   1. Acquires BufMappingPartitionLock(LW_SHARED) -> BufTableLookup.
 *   2. Under LockBufHdr, verifies (BM_VALID | BM_TAG_VALID) && !BM_IO_IN_PROGRESS
 *      and atomically adds a temporary BUF_REFCOUNT_ONE guard before unlocking.
 *   3. Releases BufMappingPartitionLock while the guard prevents any evictor from
 *      reclaiming or re-tagging the buffer.
 *   4. Calls ReadBufferExtended(..., RBM_NORMAL, NULL) inside PG_TRY/PG_FINALLY
 *      so PostgreSQL acquires its official PrivateRefCount + ResourceOwner pin with
 *      guaranteed 0 disk reads, then drops the temporary guard under LockBufHdr.
 * Returns InvalidBuffer when the page is no longer validly resident.
 */
static Buffer
vxpg_pin_if_resident(Relation rel, ForkNumber forkNum, BlockNumber blkno, uint64 *shared_blks_read_out)
{
	BufferTag	tag;
	uint32		hashcode;
	LWLock	   *partition_lock;
	int			buf_id;
	BufferDesc *volatile guard_hdr = NULL;
	Buffer		volatile buf = InvalidBuffer;

	InitBufferTag(&tag, &rel->rd_locator, forkNum, blkno);
	hashcode = BufTableHashCode(&tag);
	partition_lock = BufMappingPartitionLock(hashcode);

	LWLockAcquire(partition_lock, LW_SHARED);
	buf_id = BufTableLookup(&tag, hashcode);
	if (buf_id >= 0)
	{
		BufferDesc *bufHdr = GetBufferDescriptor(buf_id);
#if PG_VERSION_NUM >= 190000
		uint64		buf_state;
#else
		uint32		buf_state;
#endif
		buf_state = LockBufHdr(bufHdr);
		if ((buf_state & (BM_VALID | BM_TAG_VALID | BM_IO_IN_PROGRESS)) ==
			(BM_VALID | BM_TAG_VALID) &&
			BUF_STATE_GET_REFCOUNT(buf_state) < BUF_REFCOUNT_MASK)
		{
			buf_state += BUF_REFCOUNT_ONE;
			guard_hdr = bufHdr;
		}
#if PG_VERSION_NUM >= 190000
		UnlockBufHdr(bufHdr);
#else
		UnlockBufHdr(bufHdr, buf_state);
#endif
	}
	LWLockRelease(partition_lock);

	if (guard_hdr == NULL)
		return InvalidBuffer;

	PG_TRY();
	{
		int64		before_read = pgBufferUsage.shared_blks_read;

		buf = ReadBufferExtended(rel, forkNum, blkno, RBM_NORMAL, NULL);
		if (shared_blks_read_out != NULL && pgBufferUsage.shared_blks_read > before_read)
			*shared_blks_read_out += (uint64) (pgBufferUsage.shared_blks_read - before_read);
	}
	PG_FINALLY();
	{
#if PG_VERSION_NUM >= 190000
		uint64		s = LockBufHdr(guard_hdr);

		s -= BUF_REFCOUNT_ONE;
		UnlockBufHdr(guard_hdr);
#else
		uint32		s = LockBufHdr(guard_hdr);

		s -= BUF_REFCOUNT_ONE;
		UnlockBufHdr(guard_hdr, s);
#endif
	}
	PG_END_TRY();

	return buf;
}

/*
 * Check whether every slot on a locked heap page is globally live and older than
 * oldestXmin so marking PD_ALL_VISIBLE + VISIBILITYMAP_ALL_VISIBLE is 100% safe
 * for Index-Only Scans and pg_amcheck.
 */
static bool
vxpg_heap_page_all_visible(Page page,
						   Buffer buf,
						   Oid relid,
						   BlockNumber blkno,
						   TransactionId oldestXmin,
						   TransactionId *cutoff_xid_out)
{
	OffsetNumber maxoff = PageGetMaxOffsetNumber(page);
	TransactionId cutoff_xid = InvalidTransactionId;
	bool		has_live = false;

	if (PageIsAllVisible(page))
		return false;

	for (OffsetNumber off = FirstOffsetNumber;
		 off <= maxoff;
		 off = OffsetNumberNext(off))
	{
		ItemId		lp = PageGetItemId(page, off);
		HeapTupleData htup;
		HTSV_Result res;
		TransactionId xmin;

		if (!ItemIdIsUsed(lp))
			continue;
		/* Be conservative: skip pages with dead/redirected line pointers (let VACUUM prune). */
		if (!ItemIdIsNormal(lp))
			return false;

		htup.t_data = (HeapTupleHeader) PageGetItem(page, lp);
		htup.t_len = ItemIdGetLength(lp);
		htup.t_tableOid = relid;
		ItemPointerSet(&htup.t_self, blkno, off);

		res = HeapTupleSatisfiesVacuum(&htup, oldestXmin, buf);
		if (res != HEAPTUPLE_LIVE)
			return false;

		/* Must have no active/locking/deleting xmax. */
		if (!(htup.t_data->t_infomask & HEAP_XMAX_INVALID))
			return false;

		xmin = HeapTupleHeaderGetXmin(htup.t_data);
		if (!TransactionIdIsNormal(xmin))
		{
			if (xmin != FrozenTransactionId && xmin != BootstrapTransactionId)
				return false;
		}
		else
		{
			if (!TransactionIdPrecedes(xmin, oldestXmin))
				return false;
			if (!TransactionIdIsValid(cutoff_xid) || TransactionIdPrecedes(cutoff_xid, xmin))
				cutoff_xid = xmin;
		}
		has_live = true;
	}

	if (!has_live)
		return false;

	*cutoff_xid_out = cutoff_xid;
	return true;
}

/*
 * Check whether a single heap TID is already resident in shared_buffers and
 * globally dead (deadlock-free via conditional LW_SHARED, zero disk reads).
 * Used for both scalar B-tree leaf tuples and PG17 deduplicated posting lists.
 */
static bool
vxpg_heap_tid_is_resident_dead(Relation heapRel,
							   BlockNumber heapNblocks,
							   ItemPointer tid,
							   TransactionId oldestXmin,
							   uint64 *shared_blks_read)
{
	BlockNumber hblk = ItemPointerGetBlockNumber(tid);
	OffsetNumber hoff = ItemPointerGetOffsetNumber(tid);
	Buffer		hbuf;
	bool		is_dead = false;

	if (hblk >= heapNblocks)
		return false;

	hbuf = vxpg_pin_if_resident(heapRel, MAIN_FORKNUM, hblk, shared_blks_read);
	if (!BufferIsValid(hbuf))
		return false;

	if (LWLockConditionalAcquire(BufferDescriptorGetContentLock(GetBufferDescriptor(hbuf - 1)), LW_SHARED))
	{
		Page		hpage = BufferGetPage(hbuf);

		if (!PageIsNew(hpage) && PageGetSpecialSize(hpage) == 0 &&
			!PageIsAllVisible(hpage) &&
			hoff >= FirstOffsetNumber && hoff <= PageGetMaxOffsetNumber(hpage))
		{
			ItemId		hlp = PageGetItemId(hpage, hoff);

			if (ItemIdIsDead(hlp) || !ItemIdIsUsed(hlp))
			{
				is_dead = true;
			}
			else if (ItemIdIsNormal(hlp))
			{
				HeapTupleData htup;

				htup.t_data = (HeapTupleHeader) PageGetItem(hpage, hlp);
				htup.t_len = ItemIdGetLength(hlp);
				htup.t_tableOid = RelationGetRelid(heapRel);
				ItemPointerSet(&htup.t_self, hblk, hoff);

				if (!HeapTupleIsHotUpdated(&htup) &&
					HeapTupleSatisfiesVacuum(&htup, oldestXmin, hbuf) == HEAPTUPLE_DEAD)
				{
					is_dead = true;
				}
			}
		}
		LWLockRelease(BufferDescriptorGetContentLock(GetBufferDescriptor(hbuf - 1)));
	}

	ReleaseBuffer(hbuf);
	return is_dead;
}

Datum
vxpg_scrub_shared_buffers(PG_FUNCTION_ARGS)
{
	bool		include_shared = (PG_NARGS() >= 1 && !PG_ARGISNULL(0)) ? PG_GETARG_BOOL(0) : true;
	TimestampTz t0;
	TimestampTz t1;
	int64		elapsed_us;
	HASHCTL		hash_ctl;
	HTAB	   *relfile_htab;
	Relation	classRel;
	TableScanDesc scan;
	HeapTuple	tuple;
	ResidentPage *pages = NULL;
	Size		pages_cap = 0;
	Size		pages_len = 0;
	uint64		buffers_scanned = 0;
	uint64		heap_buffers_scanned = 0;
	uint64		already_all_visible_pages = 0;
	uint64		shared_catalog_buffers_scanned = 0;
	uint64		shared_catalog_buffers_dirtied = 0;
	uint64		buffers_dirtied = 0;
	uint64		buffers_skipped_evicted = 0;
	uint64		buffers_skipped_rewrite = 0;
	uint64		tuples_hinted = 0;
	uint64		vm_pages_set = 0;
	uint64		heap_pages_pruned = 0;
	uint64		vm_skipped_lsn_changed = 0;
	uint64		relallvisible_updates = 0;
	uint64		index_pages_scanned = 0;
	uint64		index_tuples_hinted = 0;
	uint64		posting_lists_hinted = 0;
	uint64		relations_visited = 0;
	uint64		shared_blks_read = 0;
	uint64		vm_shared_blks_read = 0;
	Snapshot	snap;
	Size		idx = 0;
	StringInfoData out;

	if (!superuser())
		ereport(ERROR,
				(errcode(ERRCODE_INSUFFICIENT_PRIVILEGE),
				 errmsg("must be superuser to call vxpg_scrub_shared_buffers")));

	t0 = GetCurrentTimestamp();

	/*
	 * Ensure all committed transactions' WAL records are durable before calling
	 * HeapTupleSatisfiesVisibility(), so SetHintBits() never skips hint bits due
	 * to XLogNeedsFlush(commitLSN).
	 */
	XLogFlush(GetXLogInsertRecPtr());

	/*
	 * Phase 1: Build RelFileLocator (spcOid, dbOid, relNumber) -> relid lookup
	 * table for permanent/unlogged heap relations, SHARED catalogs (relisshared),
	 * and B-tree indexes.
	 */
	MemSet(&hash_ctl, 0, sizeof(hash_ctl));
	hash_ctl.keysize = sizeof(RelFileLocator);
	hash_ctl.entrysize = sizeof(RelFileEntry);
	hash_ctl.hcxt = CurrentMemoryContext;
	relfile_htab = hash_create("vxpg_cow_relfiles",
							   512,
							   &hash_ctl,
							   HASH_ELEM | HASH_BLOBS | HASH_CONTEXT);

	classRel = table_open(RelationRelationId, AccessShareLock);
	scan = table_beginscan_catalog(classRel, 0, NULL);
	while ((tuple = heap_getnext(scan, ForwardScanDirection)) != NULL)
	{
		Form_pg_class classForm = (Form_pg_class) GETSTRUCT(tuple);
		RelFileLocator loc;
		RelFileNumber rfn;
		bool		found;
		RelFileEntry *entry;
		uint8		entry_kind = 0;

		if (classForm->relpersistence == RELPERSISTENCE_TEMP)
			continue;
		if (classForm->relisshared && !include_shared)
			continue;

		rfn = classForm->relfilenode;
		if (rfn == InvalidRelFileNumber)
			rfn = RelationMapOidToFilenumber(classForm->oid, classForm->relisshared);
		if (rfn == InvalidRelFileNumber)
			continue;

		if (classForm->relam == HEAP_TABLE_AM_OID &&
			(classForm->relkind == RELKIND_RELATION ||
			 classForm->relkind == RELKIND_TOASTVALUE ||
			 classForm->relkind == RELKIND_MATVIEW))
		{
			entry_kind = VXPG_RELKIND_HEAP;
		}
		else if (!classForm->relisshared &&
				 classForm->relkind == RELKIND_INDEX &&
				 classForm->relam == BTREE_AM_OID)
		{
			entry_kind = VXPG_RELKIND_BTREE;
		}
		else
		{
			continue;
		}

		if (classForm->relisshared)
		{
			loc.spcOid = GLOBALTABLESPACE_OID;
			loc.dbOid = InvalidOid;
		}
		else
		{
			loc.spcOid = (classForm->reltablespace != InvalidOid)
				? classForm->reltablespace
				: MyDatabaseTableSpace;
			loc.dbOid = MyDatabaseId;
		}
		loc.relNumber = rfn;

		entry = (RelFileEntry *) hash_search(relfile_htab,
											 &loc,
											 HASH_ENTER,
											 &found);
		entry->relid = classForm->oid;
		entry->kind = entry_kind;
		entry->is_shared = classForm->relisshared;
	}
	table_endscan(scan);
	table_close(classRel, AccessShareLock);

	/*
	 * Phase 2: Inspect shared BufferDescriptors in RAM (zero disk reads) and
	 * record valid, resident MAIN_FORKNUM buffers belonging to MyDatabaseId or
	 * shared global catalogs (GLOBALTABLESPACE_OID / InvalidOid).
	 */
	pages_cap = (NBuffers < 1024) ? (Size) NBuffers : 1024;
	if (pages_cap < 16)
		pages_cap = 16;
	pages = (ResidentPage *) palloc(sizeof(ResidentPage) * pages_cap);

	for (int i = 0; i < NBuffers; i++)
	{
		BufferDesc *bufHdr;
#if PG_VERSION_NUM >= 190000
		uint64		raw_state;
		uint64		buf_state;
#else
		uint32		raw_state;
		uint32		buf_state;
#endif
		BufferTag	tag;
		RelFileLocator key_loc;
		RelFileEntry *entry;

		CHECK_FOR_INTERRUPTS();

		bufHdr = GetBufferDescriptor(i);
		buffers_scanned++;

		/* Lockless pre-filter: skip empty, in-I/O, or other-DB descriptors before taking LockBufHdr. */
#if PG_VERSION_NUM >= 190000
		raw_state = pg_atomic_read_u64(&bufHdr->state);
#else
		raw_state = pg_atomic_read_u32(&bufHdr->state);
#endif
		if ((raw_state & (BM_VALID | BM_TAG_VALID | BM_IO_IN_PROGRESS)) !=
			(BM_VALID | BM_TAG_VALID))
			continue;
		pg_read_barrier();
		if (bufHdr->tag.dbOid != MyDatabaseId &&
			!(include_shared && bufHdr->tag.dbOid == InvalidOid))
			continue;

		buf_state = LockBufHdr(bufHdr);
		tag = bufHdr->tag;
#if PG_VERSION_NUM >= 190000
		UnlockBufHdr(bufHdr);
#else
		UnlockBufHdr(bufHdr, buf_state);
#endif

		if ((buf_state & (BM_VALID | BM_TAG_VALID | BM_IO_IN_PROGRESS)) !=
			(BM_VALID | BM_TAG_VALID))
			continue;
		if (tag.dbOid != MyDatabaseId &&
			!(include_shared && tag.dbOid == InvalidOid && tag.spcOid == GLOBALTABLESPACE_OID))
			continue;
		if (BufTagGetForkNum(&tag) != MAIN_FORKNUM)
			continue;

		key_loc = BufTagGetRelFileLocator(&tag);
		entry = (RelFileEntry *) hash_search(relfile_htab,
											 &key_loc,
											 HASH_FIND,
											 NULL);
		if (entry == NULL)
			continue;

		if (pages_len == pages_cap)
		{
			pages_cap *= 2;
			pages = (ResidentPage *) repalloc(pages, sizeof(ResidentPage) * pages_cap);
		}
		pages[pages_len].relid = entry->relid;
		pages[pages_len].locator = key_loc;
		pages[pages_len].blkno = tag.blockNum;
		pages[pages_len].kind = entry->kind;
		pages[pages_len].is_shared = entry->is_shared;
		pages_len++;
	}

	hash_destroy(relfile_htab);

	/*
	 * Phase 3: Group resident pages by (kind, relid, RelFileLocator), verify
	 * locator against concurrent rewrites, atomically pin via vxpg_pin_if_resident
	 * (zero TOCTOU / zero disk reads), and scrub:
	 *   - Heap & shared-catalog tuple hint bits (HEAP_XMIN_COMMITTED/INVALID)
	 *   - Visibility Map bits (PD_ALL_VISIBLE + VISIBILITYMAP_ALL_VISIBLE)
	 *   - Resident B-tree leaf LP_DEAD hint bits (deadlock-free)
	 */
	if (pages_len > 1)
		qsort(pages, pages_len, sizeof(ResidentPage), cmp_resident_page);

	snap = ActiveSnapshotSet() ? GetActiveSnapshot() : GetTransactionSnapshot();

	while (idx < pages_len)
	{
		Oid			relid = pages[idx].relid;
		RelFileLocator expected_loc = pages[idx].locator;
		uint8		kind = pages[idx].kind;
		bool		is_shared = pages[idx].is_shared;
		Size		group_end = idx + 1;
		Relation	rel;
		BlockNumber nblocks;
		BlockNumber prev_blk = InvalidBlockNumber;

		while (group_end < pages_len &&
			   pages[group_end].kind == kind &&
			   pages[group_end].relid == relid &&
			   RelFileLocatorEquals(pages[group_end].locator, expected_loc))
			group_end++;

		rel = try_relation_open(relid, AccessShareLock);
		if (rel == NULL)
		{
			buffers_skipped_rewrite += (uint64) (group_end - idx);
			idx = group_end;
			continue;
		}
		if (rel->rd_rel->relpersistence == RELPERSISTENCE_TEMP ||
			!RelFileLocatorEquals(rel->rd_locator, expected_loc))
		{
			buffers_skipped_rewrite += (uint64) (group_end - idx);
			relation_close(rel, AccessShareLock);
			idx = group_end;
			continue;
		}

		if (kind == VXPG_RELKIND_HEAP)
		{
			/*
			 * visibilitymap_set() asserts !InRecovery when WAL-logging via log_heap_visible(),
			 * so never set VM bits on a hot standby still in recovery.
			 */
			bool		can_set_vm = (!is_shared &&
									  !vxpg_fault_skip_hint_scrub &&
									  !vxpg_fault_skip_vm_update &&
									  !RecoveryInProgress() &&
									  (rel->rd_rel->relkind == RELKIND_RELATION ||
									   rel->rd_rel->relkind == RELKIND_MATVIEW));
			bool		rel_needs_wal = RelationNeedsWAL(rel);
			TransactionId oldestXmin = can_set_vm ? GetOldestNonRemovableTransactionId(rel) : InvalidTransactionId;
			Buffer		vmbuf = InvalidBuffer;
			uint64		rel_vm_pages_set = 0;
			uint64		rel_live_tuples = 0;
			uint64		rel_sampled_blocks = 0;

			if (rel->rd_rel->relam != HEAP_TABLE_AM_OID ||
				(rel->rd_rel->relkind != RELKIND_RELATION &&
				 rel->rd_rel->relkind != RELKIND_TOASTVALUE &&
				 rel->rd_rel->relkind != RELKIND_MATVIEW))
			{
				buffers_skipped_rewrite += (uint64) (group_end - idx);
				relation_close(rel, AccessShareLock);
				idx = group_end;
				continue;
			}

			relations_visited++;
			nblocks = RelationGetNumberOfBlocks(rel);

			for (Size j = idx; j < group_end; j++)
			{
				BlockNumber blkno = pages[j].blkno;
				Buffer		buf;
				Page		page;
				bool		vm_candidate = false;
				bool		prune_candidate = false;
				XLogRecPtr	saved_lsn = InvalidXLogRecPtr;
				TransactionId saved_cutoff_xid = InvalidTransactionId;

				CHECK_FOR_INTERRUPTS();

				if (blkno == prev_blk || blkno >= nblocks)
					continue;
				prev_blk = blkno;

				buf = vxpg_pin_if_resident(rel, MAIN_FORKNUM, blkno, &shared_blks_read);
				if (!BufferIsValid(buf))
				{
					buffers_skipped_evicted++;
					continue;
				}

				LockBuffer(buf, BUFFER_LOCK_SHARE);

				page = BufferGetPage(buf);
				if (!PageIsNew(page) && PageGetSpecialSize(page) == 0)
				{
					heap_buffers_scanned++;
					if (is_shared)
						shared_catalog_buffers_scanned++;

					/*
					 * O(1) incremental fast-path: pages already marked PD_ALL_VISIBLE
					 * skip per-tuple visibility checks during sequential and index-only
					 * scans and cannot fault hint bits on CoW forks. If data_checksums=on
					 * and in-RAM pd_checksum is 0 (PG17 FlushBuffer uses PageSetChecksumCopy
					 * without updating shared RAM), stamp pd_checksum once under exclusive
					 * lock so VxpgZeroPinScan can verify this page locklessly after fork.
					 */
					if (!vxpg_fault_skip_hint_scrub && PageIsAllVisible(page))
					{
						bool		need_csum = (!is_shared && DataChecksumsEnabled() &&
												 ((PageHeader) page)->pd_checksum == 0);

						already_all_visible_pages++;
						if (!need_csum)
						{
							UnlockReleaseBuffer(buf);
							continue;
						}
						LockBuffer(buf, BUFFER_LOCK_UNLOCK);
						if (ConditionalLockBuffer(buf))
						{
							page = BufferGetPage(buf);
							if (!PageIsNew(page) && PageGetSpecialSize(page) == 0 &&
								PageIsAllVisible(page) && ((PageHeader) page)->pd_checksum == 0)
							{
								((PageHeader) page)->pd_checksum = pg_checksum_page((char *) page, blkno);
							}
							LockBuffer(buf, BUFFER_LOCK_UNLOCK);
						}
						ReleaseBuffer(buf);
						continue;
					}

					{
						OffsetNumber maxoff = PageGetMaxOffsetNumber(page);
						bool		page_hinted = false;

						if (!vxpg_fault_skip_hint_scrub)
						{
							rel_sampled_blocks++;
							for (OffsetNumber off = FirstOffsetNumber;
								 off <= maxoff;
								 off = OffsetNumberNext(off))
							{
								ItemId		lp = PageGetItemId(page, off);
								HeapTupleData htup;
								uint16		before_mask;
								uint16		after_mask;

								if (!ItemIdIsNormal(lp))
									continue;

								htup.t_data = (HeapTupleHeader) PageGetItem(page, lp);
								htup.t_len = ItemIdGetLength(lp);
								htup.t_tableOid = relid;
								ItemPointerSet(&htup.t_self, blkno, off);

								before_mask = htup.t_data->t_infomask;
								if (HeapTupleSatisfiesVisibility(&htup, snap, buf))
									rel_live_tuples++;
								after_mask = htup.t_data->t_infomask;

								if (after_mask != before_mask)
								{
									tuples_hinted++;
									page_hinted = true;
								}
							}
						}
						if (page_hinted)
						{
							buffers_dirtied++;
							if (is_shared)
								shared_catalog_buffers_dirtied++;
						}

						if (can_set_vm && !PageIsAllVisible(page))
						{
							if (TransactionIdIsValid(((PageHeader) page)->pd_prune_xid))
							{
								prune_candidate = true;
							}
							else if (maxoff >= FirstOffsetNumber &&
									 vxpg_heap_page_all_visible(page, buf, relid, blkno, oldestXmin, &saved_cutoff_xid))
							{
								saved_lsn = PageGetLSN(page);
								vm_candidate = true;
							}
						}
					}
				}

				LockBuffer(buf, BUFFER_LOCK_UNLOCK);

				/*
				 * Eliminate PostgreSQL's second read-only CoW mutation: pages carrying a
				 * committed UPDATE/DELETE pd_prune_xid trigger heap_page_prune_opt() during
				 * a read-only SELECT on a fork, faulting 4 KiB GPAs in virtax_host.ko even
				 * when tuple hint bits are settled. Invoking heap_page_prune_opt() once
				 * pre-capture (pin-only, non-blocking ConditionalLockBufferForCleanup)
				 * settles dead line pointers before Point capture so child reads copy 0 pages.
				 */
				if (prune_candidate)
				{
					heap_page_prune_opt(rel, buf);
					heap_pages_pruned++;
				}

				/*
				 * Set PD_ALL_VISIBLE + VISIBILITYMAP_ALL_VISIBLE following PostgreSQL's
				 * canonical lock order (pin vmbuf BEFORE acquiring exclusive heap lock)
				 * so Index-Only Scans on forked branches avoid heap fetches & CoW faults.
				 * Re-verify !PageIsAllVisible(page) and PageGetLSN(page) == saved_lsn
				 * under BUFFER_LOCK_EXCLUSIVE so concurrent writes or VACUUM during the
				 * share->exclusive lock-upgrade window never produce stale VM bits or
				 * redundant XLOG_HEAP2_VISIBLE WAL records. On WAL-logged relations, an
				 * unchanged PageGetLSN guarantees no tuple modification occurred, so we
				 * reuse saved_cutoff_xid directly without rescanning every tuple.
				 */
				if (vm_candidate)
				{
					{
						int64		vm_before = pgBufferUsage.shared_blks_read;

						visibilitymap_pin(rel, blkno, &vmbuf);
						if (pgBufferUsage.shared_blks_read > vm_before)
							vm_shared_blks_read += (uint64) (pgBufferUsage.shared_blks_read - vm_before);
					}
					if (ConditionalLockBuffer(buf))
					{
						TransactionId cutoff_xid = InvalidTransactionId;

						page = BufferGetPage(buf);
						if (!PageIsNew(page) && PageGetSpecialSize(page) == 0 &&
							!PageIsAllVisible(page))
						{
							XLogRecPtr	effective_saved_lsn = vxpg_test_inject_lsn_race ? (saved_lsn ^ 1) : saved_lsn;
							bool		lsn_ok = vxpg_fault_skip_lsn_recheck || (PageGetLSN(page) == effective_saved_lsn);

							if (!lsn_ok)
							{
								vm_skipped_lsn_changed++;
							}
							else if (rel_needs_wal && !vxpg_fault_skip_lsn_recheck)
							{
								START_CRIT_SECTION();
								PageSetAllVisible(page);
								MarkBufferDirty(buf);
								visibilitymap_set(rel, blkno, buf, InvalidXLogRecPtr,
												  vmbuf, saved_cutoff_xid, VISIBILITYMAP_ALL_VISIBLE);
								END_CRIT_SECTION();
								if (DataChecksumsEnabled())
									((PageHeader) page)->pd_checksum = pg_checksum_page((char *) page, blkno);
								vm_pages_set++;
								rel_vm_pages_set++;
							}
							else if (vxpg_heap_page_all_visible(page, buf, relid, blkno, oldestXmin, &cutoff_xid))
							{
								START_CRIT_SECTION();
								PageSetAllVisible(page);
								MarkBufferDirty(buf);
								visibilitymap_set(rel, blkno, buf, InvalidXLogRecPtr,
												  vmbuf, cutoff_xid, VISIBILITYMAP_ALL_VISIBLE);
								END_CRIT_SECTION();
								if (DataChecksumsEnabled())
									((PageHeader) page)->pd_checksum = pg_checksum_page((char *) page, blkno);
								vm_pages_set++;
								rel_vm_pages_set++;
							}
						}
						LockBuffer(buf, BUFFER_LOCK_UNLOCK);
					}
				}

				ReleaseBuffer(buf);
			}

			if (BufferIsValid(vmbuf))
				ReleaseBuffer(vmbuf);

			/*
			 * Update pg_class.relallvisible, stale relpages, and uninitialized reltuples (< 0)
			 * in-place via systable_inplace_update_* so forked branches choose Index Only Scan
			 * (Heap Fetches: 0) and calibrated Parallel/Seq Scan costs without VACUUM or ANALYZE.
			 */
			if (can_set_vm && rel_vm_pages_set > 0)
			{
				BlockNumber all_visible = 0;
				BlockNumber all_frozen = 0;
				Relation	pg_class_rel;
				ScanKeyData key[1];
				HeapTuple	ctup = NULL;
				void	   *inplace_state = NULL;

				{
					int64		vm_before = pgBufferUsage.shared_blks_read;

					visibilitymap_count(rel, &all_visible, &all_frozen);
					if (pgBufferUsage.shared_blks_read > vm_before)
						vm_shared_blks_read += (uint64) (pgBufferUsage.shared_blks_read - vm_before);
				}
				pg_class_rel = table_open(RelationRelationId, RowExclusiveLock);
				ScanKeyInit(&key[0],
							Anum_pg_class_oid,
							BTEqualStrategyNumber,
							F_OIDEQ,
							ObjectIdGetDatum(relid));
				systable_inplace_update_begin(pg_class_rel, ClassOidIndexId, true,
											  NULL, 1, key, &ctup, &inplace_state);
				if (HeapTupleIsValid(ctup))
				{
					Form_pg_class pgcform = (Form_pg_class) GETSTRUCT(ctup);
					bool		cat_dirty = false;

					if (pgcform->relallvisible < (int32) all_visible)
					{
						pgcform->relallvisible = (int32) all_visible;
						cat_dirty = true;
					}
					if (pgcform->relpages < (int32) nblocks)
					{
						pgcform->relpages = (int32) nblocks;
						cat_dirty = true;
					}
					if (pgcform->reltuples < 0 && rel_sampled_blocks > 0 && nblocks > 0)
					{
						double		density = (double) rel_live_tuples / (double) rel_sampled_blocks;

						pgcform->reltuples = (float4) rint(density * (double) nblocks);
						cat_dirty = true;
					}
					if (cat_dirty)
					{
						systable_inplace_update_finish(inplace_state, ctup);
						relallvisible_updates++;
					}
					else
					{
						systable_inplace_update_cancel(inplace_state);
					}
					heap_freetuple(ctup);
				}
				else if (inplace_state != NULL)
				{
					systable_inplace_update_cancel(inplace_state);
				}
				table_close(pg_class_rel, RowExclusiveLock);
			}
		}
		else if (kind == VXPG_RELKIND_BTREE && !vxpg_fault_skip_hint_scrub)
		{
			Relation	heapRel = NULL;
			TransactionId oldestXmin = InvalidTransactionId;
			BlockNumber heapNblocks = 0;

			if (rel->rd_rel->relkind != RELKIND_INDEX || rel->rd_rel->relam != BTREE_AM_OID || rel->rd_index == NULL)
			{
				buffers_skipped_rewrite += (uint64) (group_end - idx);
				relation_close(rel, AccessShareLock);
				idx = group_end;
				continue;
			}

			heapRel = try_relation_open(rel->rd_index->indrelid, AccessShareLock);
			if (heapRel == NULL)
			{
				relation_close(rel, AccessShareLock);
				idx = group_end;
				continue;
			}

			relations_visited++;
			nblocks = RelationGetNumberOfBlocks(rel);
			heapNblocks = RelationGetNumberOfBlocks(heapRel);
			oldestXmin = GetOldestNonRemovableTransactionId(heapRel);

			for (Size j = idx; j < group_end; j++)
			{
				BlockNumber blkno = pages[j].blkno;
				Buffer		ibuf;
				Page		ipage;
				BTPageOpaque opaque;

				CHECK_FOR_INTERRUPTS();

				if (blkno == prev_blk || blkno >= nblocks || blkno == BTREE_METAPAGE)
					continue;
				prev_blk = blkno;

				ibuf = vxpg_pin_if_resident(rel, MAIN_FORKNUM, blkno, &shared_blks_read);
				if (!BufferIsValid(ibuf))
				{
					buffers_skipped_evicted++;
					continue;
				}

				LockBuffer(ibuf, BUFFER_LOCK_SHARE);
				ipage = BufferGetPage(ibuf);
				if (!PageIsNew(ipage) && PageGetSpecialSize(ipage) == MAXALIGN(sizeof(BTPageOpaqueData)))
				{
					opaque = BTPageGetOpaque(ipage);
					if (!P_ISMETA(opaque) && !P_IGNORE(opaque) && P_ISLEAF(opaque))
					{
						OffsetNumber firstoff = P_FIRSTDATAKEY(opaque);
						OffsetNumber maxoff = PageGetMaxOffsetNumber(ipage);
						bool		idx_hinted = false;

						index_pages_scanned++;

						for (OffsetNumber off = firstoff;
							 off <= maxoff;
							 off = OffsetNumberNext(off))
						{
							ItemId		iid = PageGetItemId(ipage, off);
							IndexTuple	itup;

							if (!ItemIdIsNormal(iid) || ItemIdIsDead(iid))
								continue;

							itup = (IndexTuple) PageGetItem(ipage, iid);
							if (BTreeTupleIsPosting(itup))
							{
								uint16		nposting;
								bool		all_dead;

								if (vxpg_fault_skip_posting_lists)
									continue;
								/*
								 * PG17 deduplicated B-tree posting list: safe to set LP_DEAD
								 * on the index ItemId ONLY when EVERY TID in the posting list
								 * is already resident in shared_buffers and globally dead.
								 */
								nposting = BTreeTupleGetNPosting(itup);
								all_dead = (nposting > 0);

								for (uint16 p = 0; p < nposting && all_dead; p++)
								{
									ItemPointer ptid = BTreeTupleGetPostingN(itup, (int) p);

									if (!vxpg_heap_tid_is_resident_dead(heapRel, heapNblocks, ptid,
																		oldestXmin, &shared_blks_read))
										all_dead = false;
								}

								if (all_dead)
								{
									ItemIdMarkDead(iid);
									opaque->btpo_flags |= BTP_HAS_GARBAGE;
									index_tuples_hinted++;
									posting_lists_hinted++;
									idx_hinted = true;
								}
								continue;
							}

							if (vxpg_heap_tid_is_resident_dead(heapRel, heapNblocks, &itup->t_tid,
															   oldestXmin, &shared_blks_read))
							{
								ItemIdMarkDead(iid);
								opaque->btpo_flags |= BTP_HAS_GARBAGE;
								index_tuples_hinted++;
								idx_hinted = true;
							}
						}

						if (idx_hinted)
						{
							MarkBufferDirtyHint(ibuf, true);
							buffers_dirtied++;
						}
					}
				}
				UnlockReleaseBuffer(ibuf);
			}

			relation_close(heapRel, AccessShareLock);
		}

		relation_close(rel, AccessShareLock);
		idx = group_end;
	}

	if (pages != NULL)
		pfree(pages);

	t1 = GetCurrentTimestamp();
	elapsed_us = (t1 > t0) ? (int64) (t1 - t0) : 0;

	if (vxpg_shmem != NULL)
	{
		pg_atomic_write_u64(&vxpg_shmem->last_buffers_scanned, buffers_scanned);
		pg_atomic_write_u64(&vxpg_shmem->last_heap_buffers_scanned, heap_buffers_scanned);
		pg_atomic_write_u64(&vxpg_shmem->last_already_all_visible_pages, already_all_visible_pages);
		pg_atomic_write_u64(&vxpg_shmem->last_shared_catalog_buffers_scanned, shared_catalog_buffers_scanned);
		pg_atomic_write_u64(&vxpg_shmem->last_shared_catalog_buffers_dirtied, shared_catalog_buffers_dirtied);
		pg_atomic_write_u64(&vxpg_shmem->last_buffers_dirtied, buffers_dirtied);
		pg_atomic_write_u64(&vxpg_shmem->last_buffers_skipped_evicted, buffers_skipped_evicted);
		pg_atomic_write_u64(&vxpg_shmem->last_buffers_skipped_rewrite, buffers_skipped_rewrite);
		pg_atomic_write_u64(&vxpg_shmem->last_shared_blks_read, shared_blks_read);
		pg_atomic_write_u64(&vxpg_shmem->last_vm_shared_blks_read, vm_shared_blks_read);
		pg_atomic_write_u64(&vxpg_shmem->last_tuples_hinted, tuples_hinted);
		pg_atomic_write_u64(&vxpg_shmem->last_vm_pages_set, vm_pages_set);
		pg_atomic_write_u64(&vxpg_shmem->last_heap_pages_pruned, heap_pages_pruned);
		pg_atomic_write_u64(&vxpg_shmem->last_vm_skipped_lsn_changed, vm_skipped_lsn_changed);
		pg_atomic_write_u64(&vxpg_shmem->last_relallvisible_updates, relallvisible_updates);
		pg_atomic_write_u64(&vxpg_shmem->last_index_pages_scanned, index_pages_scanned);
		pg_atomic_write_u64(&vxpg_shmem->last_index_tuples_hinted, index_tuples_hinted);
		pg_atomic_write_u64(&vxpg_shmem->last_posting_lists_hinted, posting_lists_hinted);
		pg_atomic_write_u64(&vxpg_shmem->last_relations_visited, relations_visited);
		pg_atomic_write_u64(&vxpg_shmem->last_elapsed_us, (uint64) elapsed_us);
	}

	initStringInfo(&out);
	appendStringInfo(&out,
					 "{\"buffersScanned\":" UINT64_FORMAT
					 ",\"heapBuffersScanned\":" UINT64_FORMAT
					 ",\"alreadyAllVisiblePages\":" UINT64_FORMAT
					 ",\"sharedCatalogBuffersScanned\":" UINT64_FORMAT
					 ",\"sharedCatalogBuffersDirtied\":" UINT64_FORMAT
					 ",\"buffersDirtied\":" UINT64_FORMAT
					 ",\"buffersSkippedEvicted\":" UINT64_FORMAT
					 ",\"buffersSkippedRewrite\":" UINT64_FORMAT
					 ",\"sharedBlksRead\":" UINT64_FORMAT
					 ",\"heapSharedBlksRead\":" UINT64_FORMAT
					 ",\"vmSharedBlksRead\":" UINT64_FORMAT
					 ",\"tuplesHinted\":" UINT64_FORMAT
					 ",\"visibilityMapPagesSet\":" UINT64_FORMAT
					 ",\"heapPagesPruned\":" UINT64_FORMAT
					 ",\"vmSkippedLsnChanged\":" UINT64_FORMAT
					 ",\"relallvisibleUpdates\":" UINT64_FORMAT
					 ",\"indexPagesScanned\":" UINT64_FORMAT
					 ",\"indexTuplesHinted\":" UINT64_FORMAT
					 ",\"postingListsHinted\":" UINT64_FORMAT
					 ",\"relationsVisited\":" UINT64_FORMAT
					 ",\"elapsedMs\":%.3f"
					 ",\"shmemActive\":%s}",
					 buffers_scanned,
					 heap_buffers_scanned,
					 already_all_visible_pages,
					 shared_catalog_buffers_scanned,
					 shared_catalog_buffers_dirtied,
					 buffers_dirtied,
					 buffers_skipped_evicted,
					 buffers_skipped_rewrite,
					 shared_blks_read,
					 shared_blks_read,
					 vm_shared_blks_read,
					 tuples_hinted,
					 vm_pages_set,
					 heap_pages_pruned,
					 vm_skipped_lsn_changed,
					 relallvisible_updates,
					 index_pages_scanned,
					 index_tuples_hinted,
					 posting_lists_hinted,
					 relations_visited,
					 (double) elapsed_us / 1000.0,
					 (vxpg_shmem != NULL) ? "true" : "false");

	PG_RETURN_DATUM(DirectFunctionCall1(json_in, CStringGetDatum(out.data)));
}

Datum
vxpg_bump_fork_epoch(PG_FUNCTION_ARGS)
{
	uint64		next_epoch = 0;

	(void) fcinfo;

	if (!superuser())
		ereport(ERROR,
				(errcode(ERRCODE_INSUFFICIENT_PRIVILEGE),
				 errmsg("must be superuser to call vxpg_bump_fork_epoch")));

	if (vxpg_shmem != NULL)
	{
		uint64		cur = vxpg_read_current_fork_epoch();

		next_epoch = cur + 1;
		pg_atomic_write_u64(&vxpg_shmem->fork_epoch, next_epoch);
		if (vxpg_mmap_epoch != NULL)
			__atomic_store_n(vxpg_mmap_epoch, next_epoch, __ATOMIC_RELEASE);
		if (!vxpg_fault_skip_atfork_reseed && vxpg_reseed_current_backend())
		{
			local_fork_epoch = next_epoch;
			local_crypto_epoch = next_epoch;
			pg_atomic_add_fetch_u64(&vxpg_shmem->backends_reseeded, 1);
		}
	}
	else
	{
		if (vxpg_mmap_epoch != NULL)
			next_epoch = __atomic_add_fetch(vxpg_mmap_epoch, 1, __ATOMIC_ACQ_REL);
		if (!vxpg_fault_skip_atfork_reseed)
			(void) vxpg_reseed_current_backend();
	}

	PG_RETURN_INT64((int64) next_epoch);
}

Datum
vxpg_reseed_prng(PG_FUNCTION_ARGS)
{
	bool		ok;

	(void) fcinfo;
	ok = vxpg_reseed_current_backend();

	if (ok && vxpg_shmem != NULL)
	{
		uint64		ep = vxpg_read_current_fork_epoch();

		local_fork_epoch = ep;
		local_crypto_epoch = ep;
		pg_atomic_add_fetch_u64(&vxpg_shmem->backends_reseeded, 1);
	}
	PG_RETURN_BOOL(ok);
}

Datum
vxpg_pagemap_reset(PG_FUNCTION_ARGS)
{
	int			fd;
	ssize_t		n;
	long		ps = sysconf(_SC_PAGESIZE);
	size_t		page_size = (ps > 0) ? (size_t) ps : 4096;
	void	   *probe = MAP_FAILED;

	(void) fcinfo;

	if (!superuser())
		ereport(ERROR,
				(errcode(ERRCODE_INSUFFICIENT_PRIVILEGE),
				 errmsg("must be superuser to call vxpg_pagemap_reset")));

	/* Fault a private probe page before clear_refs("4"), then write it after to detect CONFIG_MEM_SOFT_DIRTY. */
	probe = mmap(NULL, page_size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
	if (probe != MAP_FAILED)
		((volatile unsigned char *) probe)[0] = 1;

	fd = open("/proc/self/clear_refs", O_WRONLY);
	if (fd < 0)
	{
		if (probe != MAP_FAILED)
			munmap(probe, page_size);
		PG_RETURN_BOOL(false);
	}

	n = write(fd, "4\n", 2);
	close(fd);

	if (n == 2 && probe != MAP_FAILED)
	{
		int			pm_fd;

		((volatile unsigned char *) probe)[0] = 2;
		pm_fd = open("/proc/self/pagemap", O_RDONLY);
		if (pm_fd >= 0)
		{
			uint64		entry = 0;
			off_t		off = (off_t) (((uintptr_t) probe / page_size) * sizeof(uint64));

			if (pread(pm_fd, &entry, sizeof(entry), off) == (ssize_t) sizeof(entry))
				vxpg_soft_dirty_support = (entry & VXPG_PM_SOFT_DIRTY) ? 1 : 0;
			close(pm_fd);
		}
	}
	if (probe != MAP_FAILED)
		munmap(probe, page_size);

	PG_RETURN_BOOL(n == 2);
}

static bool
vxpg_scan_pagemap_range(int pm_fd,
						uintptr_t start_va,
						size_t len_bytes,
						size_t page_size,
						uint64 *total_pages_out,
						uint64 *present_pages_out,
						uint64 *soft_dirty_pages_out)
{
	uintptr_t	aligned_start = start_va & ~((uintptr_t) page_size - 1);
	uintptr_t	aligned_end = (start_va + len_bytes + page_size - 1) & ~((uintptr_t) page_size - 1);
	uint64		total_pages = (uint64) ((aligned_end - aligned_start) / page_size);
	uint64		present = 0;
	uint64		soft_dirty = 0;
	uint64		buf[512];
	uint64		vpn = (uint64) (aligned_start / page_size);
	uint64		done = 0;

	while (done < total_pages)
	{
		uint64		chunk = total_pages - done;
		off_t		off;
		ssize_t		got;

		if (chunk > 512)
			chunk = 512;
		off = (off_t) ((vpn + done) * sizeof(uint64));
		got = pread(pm_fd, buf, (size_t) (chunk * sizeof(uint64)), off);
		if (got <= 0)
			return false;
		for (size_t i = 0; i < (size_t) got / sizeof(uint64); i++)
		{
			if (buf[i] & VXPG_PM_PRESENT)
				present++;
			if (buf[i] & VXPG_PM_SOFT_DIRTY)
				soft_dirty++;
		}
		done += (uint64) ((size_t) got / sizeof(uint64));
	}

	*total_pages_out = total_pages;
	*present_pages_out = present;
	*soft_dirty_pages_out = soft_dirty;
	return true;
}

Datum
vxpg_pagemap_breakdown(PG_FUNCTION_ARGS)
{
	StringInfoData out;
	long		ps = sysconf(_SC_PAGESIZE);
	size_t		page_size = (ps > 0) ? (size_t) ps : 4096;
	int			pm_fd;
	size_t		blocks_bytes = (size_t) NBuffers * (size_t) BLCKSZ;
	size_t		descs_bytes = (size_t) NBuffers * sizeof(BufferDescPadded);
	uint64		blk_pages = 0, blk_present = 0, blk_dirty = 0;
	uint64		desc_pages = 0, desc_present = 0, desc_dirty = 0;
	bool		ok = false;
	bool		soft_dirty_supported = false;

	(void) fcinfo;

	if (!superuser())
		ereport(ERROR,
				(errcode(ERRCODE_INSUFFICIENT_PRIVILEGE),
				 errmsg("must be superuser to call vxpg_pagemap_breakdown")));

	pm_fd = open("/proc/self/pagemap", O_RDONLY);
	if (pm_fd >= 0 && BufferBlocks != NULL && BufferDescriptors != NULL)
	{
		bool		ok1 = vxpg_scan_pagemap_range(pm_fd, (uintptr_t) BufferBlocks, blocks_bytes, page_size,
												  &blk_pages, &blk_present, &blk_dirty);
		bool		ok2 = vxpg_scan_pagemap_range(pm_fd, (uintptr_t) BufferDescriptors, descs_bytes, page_size,
												  &desc_pages, &desc_present, &desc_dirty);

		ok = ok1 && ok2;
		close(pm_fd);
	}
	else if (pm_fd >= 0)
	{
		close(pm_fd);
	}

	if (vxpg_soft_dirty_support == 1 || (vxpg_soft_dirty_support < 0 && (blk_dirty > 0 || desc_dirty > 0)))
		soft_dirty_supported = true;

	initStringInfo(&out);
	if (soft_dirty_supported)
	{
		appendStringInfo(&out,
						 "{\"supported\":%s"
						 ",\"softDirtySupported\":true"
						 ",\"pageBytes\":%zu"
						 ",\"nBuffers\":%d"
						 ",\"bufferBlocks\":{\"bytes\":%zu,\"pages\":" UINT64_FORMAT ",\"presentPages\":" UINT64_FORMAT ",\"softDirtyPages\":" UINT64_FORMAT ",\"softDirtyMiB\":%.3f}"
						 ",\"bufferDescriptors\":{\"bytes\":%zu,\"pages\":" UINT64_FORMAT ",\"presentPages\":" UINT64_FORMAT ",\"softDirtyPages\":" UINT64_FORMAT ",\"softDirtyMiB\":%.3f}}",
						 ok ? "true" : "false",
						 page_size,
						 NBuffers,
						 blocks_bytes, blk_pages, blk_present, blk_dirty,
						 (double) (blk_dirty * page_size) / (1024.0 * 1024.0),
						 descs_bytes, desc_pages, desc_present, desc_dirty,
						 (double) (desc_dirty * page_size) / (1024.0 * 1024.0));
	}
	else
	{
		appendStringInfo(&out,
						 "{\"supported\":%s"
						 ",\"softDirtySupported\":false"
						 ",\"note\":\"guest kernel lacks CONFIG_MEM_SOFT_DIRTY; use /dev/virtax-control HOLDS GPA attribution\""
						 ",\"pageBytes\":%zu"
						 ",\"nBuffers\":%d"
						 ",\"bufferBlocks\":{\"bytes\":%zu,\"pages\":" UINT64_FORMAT ",\"presentPages\":" UINT64_FORMAT ",\"softDirtyPages\":null,\"softDirtyMiB\":null}"
						 ",\"bufferDescriptors\":{\"bytes\":%zu,\"pages\":" UINT64_FORMAT ",\"presentPages\":" UINT64_FORMAT ",\"softDirtyPages\":null,\"softDirtyMiB\":null}}",
						 ok ? "true" : "false",
						 page_size,
						 NBuffers,
						 blocks_bytes, blk_pages, blk_present,
						 descs_bytes, desc_pages, desc_present);
	}

	PG_RETURN_DATUM(DirectFunctionCall1(json_in, CStringGetDatum(out.data)));
}

typedef struct RelBufEntry
{
	RelFileLocator locator;
	Oid			relid;
	char		relname[NAMEDATALEN];
	int		   *buf_indices;
	int			count;
	int			cap;
} RelBufEntry;

static int
cmp_relbuf_desc(const void *a, const void *b)
{
	const RelBufEntry *ra = *(const RelBufEntry *const *) a;
	const RelBufEntry *rb = *(const RelBufEntry *const *) b;

	if (rb->count != ra->count)
		return (rb->count > ra->count) ? 1 : -1;
	return (ra->relid > rb->relid) ? 1 : ((ra->relid < rb->relid) ? -1 : 0);
}

static void
vxpg_append_json_escaped(StringInfo out, const char *s)
{
	appendStringInfoChar(out, '"');
	for (const char *p = s; *p != '\0'; p++)
	{
		unsigned char c = (unsigned char) *p;

		if (c == '"' || c == '\\')
		{
			appendStringInfoChar(out, '\\');
			appendStringInfoChar(out, (char) c);
		}
		else if (c < 0x20)
		{
			appendStringInfo(out, "\\u%04x", (unsigned int) c);
		}
		else
		{
			appendStringInfoChar(out, (char) c);
		}
	}
	appendStringInfoChar(out, '"');
}

/*
 * vxpg_shared_buffer_vaddrs():
 * Exports postmaster PID, BufferBlocks / BufferDescriptors virtual address ranges,
 * and run-length-encoded resident buffer index ranges per user relation (zero disk
 * reads). Root vxpg-guest resolves these VAs to guest PFNs (GPAs) via
 * /proc/<pid>/pagemap and intersects them directly with host /dev/virtax-control
 * ABI v2 HOLDS dirty page runs — providing hypervisor-verified per-relation CoW
 * attribution even on stock guest kernels without CONFIG_MEM_SOFT_DIRTY.
 */
Datum
vxpg_shared_buffer_vaddrs(PG_FUNCTION_ARGS)
{
	StringInfoData out;
	long		ps = sysconf(_SC_PAGESIZE);
	size_t		page_size = (ps > 0) ? (size_t) ps : 4096;
	size_t		blocks_bytes = (size_t) NBuffers * (size_t) BLCKSZ;
	size_t		descs_bytes = (size_t) NBuffers * sizeof(BufferDescPadded);
	HASHCTL		hash_ctl;
	HTAB	   *rel_htab;
	Relation	classRel;
	TableScanDesc scan;
	HeapTuple	tuple;
	HASH_SEQ_STATUS hseq;
	RelBufEntry *entry;
	RelBufEntry **list = NULL;
	int			list_len = 0;
	int			list_cap = 0;
	int			emit_max = 24;

	(void) fcinfo;

	if (!superuser())
		ereport(ERROR,
				(errcode(ERRCODE_INSUFFICIENT_PRIVILEGE),
				 errmsg("must be superuser to call vxpg_shared_buffer_vaddrs")));

	memset(&hash_ctl, 0, sizeof(hash_ctl));
	hash_ctl.keysize = sizeof(RelFileLocator);
	hash_ctl.entrysize = sizeof(RelBufEntry);
	hash_ctl.hcxt = CurrentMemoryContext;
	rel_htab = hash_create("vxpg_vaddr_rel_htab", 256, &hash_ctl, HASH_ELEM | HASH_BLOBS | HASH_CONTEXT);

	classRel = table_open(RelationRelationId, AccessShareLock);
	scan = table_beginscan_catalog(classRel, 0, NULL);
	while ((tuple = heap_getnext(scan, ForwardScanDirection)) != NULL)
	{
		Form_pg_class cf = (Form_pg_class) GETSTRUCT(tuple);
		RelFileLocator loc;
		bool		found;

		if (cf->relisshared || cf->relpersistence == RELPERSISTENCE_TEMP)
			continue;
		if (cf->relnamespace == PG_CATALOG_NAMESPACE || cf->relnamespace == PG_TOAST_NAMESPACE)
			continue;
		if (cf->relkind != RELKIND_RELATION && cf->relkind != RELKIND_MATVIEW && cf->relkind != RELKIND_INDEX)
			continue;
		if (!RelFileNumberIsValid(cf->relfilenode))
			continue;

		loc.spcOid = (cf->reltablespace != InvalidOid) ? cf->reltablespace : MyDatabaseTableSpace;
		loc.dbOid = MyDatabaseId;
		loc.relNumber = cf->relfilenode;

		entry = (RelBufEntry *) hash_search(rel_htab, &loc, HASH_ENTER, &found);
		if (!found)
		{
			entry->relid = cf->oid;
			strlcpy(entry->relname, NameStr(cf->relname), NAMEDATALEN);
			entry->buf_indices = NULL;
			entry->count = 0;
			entry->cap = 0;
		}
	}
	table_endscan(scan);
	table_close(classRel, AccessShareLock);

	{
		volatile unsigned char pte_sink = 0;

		/*
		 * Fault clean read-only PTEs for BufferDescriptors (0 writes, 0 CoW faults)
		 * so /proc/<BackendPID>/pagemap resolves every BufferDesc GPA even when
		 * VxpgZeroPinScan never wrote to a single BufferDesc page!
		 */
		{
			const volatile unsigned char *desc_ptr = (const volatile unsigned char *) BufferDescriptors;

			for (size_t off = 0; off < descs_bytes; off += page_size)
				pte_sink ^= desc_ptr[off];
		}

		for (int i = 0; i < NBuffers; i++)
		{
			BufferDesc *bufHdr = GetBufferDescriptor(i);
#if PG_VERSION_NUM >= 190000
			uint64		raw_state;
			uint64		raw_state2;
#else
			uint32		raw_state;
			uint32		raw_state2;
#endif
			BufferTag	tag;
			RelFileLocator key_loc;
			const volatile unsigned char *blk_ptr;

			CHECK_FOR_INTERRUPTS();
#if PG_VERSION_NUM >= 190000
			raw_state = pg_atomic_read_u64(&bufHdr->state);
#else
			raw_state = pg_atomic_read_u32(&bufHdr->state);
#endif
			if ((raw_state & (BM_VALID | BM_TAG_VALID)) != (BM_VALID | BM_TAG_VALID))
				continue;
			pg_read_barrier();

			/*
			 * Read-only 1-byte load per 4 KiB page of each resident buffer faults
			 * clean read-only PTEs into this backend's page table (0 writes, 0 CoW
			 * faults) so /proc/<BackendPID>/pagemap resolves every resident GPA even
			 * when postmaster never accessed BufferBlocks after a clean restart.
			 */
			blk_ptr = (const volatile unsigned char *) BufferBlocks + ((size_t) i * (size_t) BLCKSZ);
			for (size_t po = 0; po < (size_t) BLCKSZ; po += page_size)
				pte_sink ^= blk_ptr[po];

			/*
			 * Strictly read-only tag read (ZERO LockBufHdr writes!) so diagnostic
			 * GPA attribution never dirties BufferDescriptors before HOLDS sampling.
			 */
			tag = bufHdr->tag;
			pg_read_barrier();
#if PG_VERSION_NUM >= 190000
			raw_state2 = pg_atomic_read_u64(&bufHdr->state);
#else
			raw_state2 = pg_atomic_read_u32(&bufHdr->state);
#endif
			if ((raw_state2 & (BM_VALID | BM_TAG_VALID)) != (BM_VALID | BM_TAG_VALID))
				continue;
			if (BufTagGetForkNum(&tag) != MAIN_FORKNUM || tag.dbOid != MyDatabaseId)
				continue;

			key_loc = BufTagGetRelFileLocator(&tag);
			entry = (RelBufEntry *) hash_search(rel_htab, &key_loc, HASH_FIND, NULL);
			if (entry == NULL)
				continue;
			if (entry->count >= entry->cap)
			{
				int			new_cap = (entry->cap == 0) ? 64 : (entry->cap * 2);

				entry->buf_indices = (entry->buf_indices == NULL)
					? (int *) palloc(sizeof(int) * new_cap)
					: (int *) repalloc(entry->buf_indices, sizeof(int) * new_cap);
				entry->cap = new_cap;
			}
			entry->buf_indices[entry->count++] = i;
		}
		(void) pte_sink;
	}

	hash_seq_init(&hseq, rel_htab);
	while ((entry = (RelBufEntry *) hash_seq_search(&hseq)) != NULL)
	{
		if (entry->count <= 0)
			continue;
		if (list_len >= list_cap)
		{
			int new_cap = (list_cap == 0) ? 32 : (list_cap * 2);
			list = (list == NULL)
				? (RelBufEntry **) palloc(sizeof(RelBufEntry *) * new_cap)
				: (RelBufEntry **) repalloc(list, sizeof(RelBufEntry *) * new_cap);
			list_cap = new_cap;
		}
		list[list_len++] = entry;
	}
	if (list_len > 1)
		qsort(list, (size_t) list_len, sizeof(RelBufEntry *), cmp_relbuf_desc);

	initStringInfo(&out);
	appendStringInfo(&out,
					 "{\"postmasterPid\":%d"
					 ",\"backendPid\":%d"
					 ",\"pageBytes\":%zu"
					 ",\"blockBytes\":%d"
					 ",\"nBuffers\":%d"
					 ",\"bufferBlocks\":{\"vaStartHex\":\"0x%llx\",\"bytes\":%zu}"
					 ",\"bufferDescriptors\":{\"vaStartHex\":\"0x%llx\",\"bytes\":%zu}"
					 ",\"relations\":[",
					 (int) PostmasterPid,
					 (int) getpid(),
					 page_size,
					 BLCKSZ,
					 NBuffers,
					 (unsigned long long) (uintptr_t) BufferBlocks,
					 blocks_bytes,
					 (unsigned long long) (uintptr_t) BufferDescriptors,
					 descs_bytes);

	for (int r = 0; r < list_len && r < emit_max; r++)
	{
		RelBufEntry *re = list[r];
		int			run_start = re->buf_indices[0];
		int			run_len = 1;
		bool		first_run = true;

		if (r > 0)
			appendStringInfoChar(&out, ',');
		appendStringInfo(&out, "{\"reloid\":%u,\"relname\":", (unsigned int) re->relid);
		vxpg_append_json_escaped(&out, re->relname);
		appendStringInfo(&out, ",\"residentBuffers\":%d,\"bufferRuns\":[", re->count);

		for (int k = 1; k < re->count; k++)
		{
			if (re->buf_indices[k] == run_start + run_len)
			{
				run_len++;
			}
			else
			{
				if (!first_run)
					appendStringInfoChar(&out, ',');
				appendStringInfo(&out, "[%d,%d]", run_start, run_len);
				first_run = false;
				run_start = re->buf_indices[k];
				run_len = 1;
			}
		}
		if (!first_run)
			appendStringInfoChar(&out, ',');
		appendStringInfo(&out, "[%d,%d]]}", run_start, run_len);
	}
	appendStringInfoString(&out, "]}");

	hash_destroy(rel_htab);
	PG_RETURN_DATUM(DirectFunctionCall1(json_in, CStringGetDatum(out.data)));
}

Datum
vxpg_cow_stats(PG_FUNCTION_ARGS)
{
	StringInfoData out;
	uint64		epoch = vxpg_read_current_fork_epoch();
	uint64		reseeded = 0;
	uint64		openssl_reseeds = 0;
	uint64		atfork_auth_reseeds = 0;
	uint64		client_auth_reseeds = 0;
	uint64		scanned = 0;
	uint64		heap_scanned = 0;
	uint64		already_all_vis = 0;
	uint64		shared_cat_scanned = 0;
	uint64		shared_cat_dirtied = 0;
	uint64		dirtied = 0;
	uint64		skipped_evicted = 0;
	uint64		skipped_rewrite = 0;
	uint64		blks_read = 0;
	uint64		vm_blks_read = 0;
	uint64		hinted = 0;
	uint64		vm_set = 0;
	uint64		pruned = 0;
	uint64		vm_skipped_lsn = 0;
	uint64		relallvisible_updates = 0;
	uint64		idx_scanned = 0;
	uint64		idx_hinted = 0;
	uint64		posting_hinted = 0;
	uint64		rels = 0;
	uint64		elapsed_us = 0;
	uint64		zp_scans = 0;
	uint64		zp_blocks = 0;
	uint64		zp_fallback = 0;
	uint64		zp_retries = 0;

	(void) fcinfo;

	if (vxpg_shmem != NULL)
	{
		reseeded = pg_atomic_read_u64(&vxpg_shmem->backends_reseeded);
		openssl_reseeds = pg_atomic_read_u64(&vxpg_shmem->openssl_reseeds);
		atfork_auth_reseeds = pg_atomic_read_u64(&vxpg_shmem->atfork_auth_reseeds);
		client_auth_reseeds = pg_atomic_read_u64(&vxpg_shmem->client_auth_reseeds);
		scanned = pg_atomic_read_u64(&vxpg_shmem->last_buffers_scanned);
		heap_scanned = pg_atomic_read_u64(&vxpg_shmem->last_heap_buffers_scanned);
		already_all_vis = pg_atomic_read_u64(&vxpg_shmem->last_already_all_visible_pages);
		shared_cat_scanned = pg_atomic_read_u64(&vxpg_shmem->last_shared_catalog_buffers_scanned);
		shared_cat_dirtied = pg_atomic_read_u64(&vxpg_shmem->last_shared_catalog_buffers_dirtied);
		dirtied = pg_atomic_read_u64(&vxpg_shmem->last_buffers_dirtied);
		skipped_evicted = pg_atomic_read_u64(&vxpg_shmem->last_buffers_skipped_evicted);
		skipped_rewrite = pg_atomic_read_u64(&vxpg_shmem->last_buffers_skipped_rewrite);
		blks_read = pg_atomic_read_u64(&vxpg_shmem->last_shared_blks_read);
		vm_blks_read = pg_atomic_read_u64(&vxpg_shmem->last_vm_shared_blks_read);
		hinted = pg_atomic_read_u64(&vxpg_shmem->last_tuples_hinted);
		vm_set = pg_atomic_read_u64(&vxpg_shmem->last_vm_pages_set);
		pruned = pg_atomic_read_u64(&vxpg_shmem->last_heap_pages_pruned);
		vm_skipped_lsn = pg_atomic_read_u64(&vxpg_shmem->last_vm_skipped_lsn_changed);
		relallvisible_updates = pg_atomic_read_u64(&vxpg_shmem->last_relallvisible_updates);
		idx_scanned = pg_atomic_read_u64(&vxpg_shmem->last_index_pages_scanned);
		idx_hinted = pg_atomic_read_u64(&vxpg_shmem->last_index_tuples_hinted);
		posting_hinted = pg_atomic_read_u64(&vxpg_shmem->last_posting_lists_hinted);
		rels = pg_atomic_read_u64(&vxpg_shmem->last_relations_visited);
		elapsed_us = pg_atomic_read_u64(&vxpg_shmem->last_elapsed_us);
		zp_scans = pg_atomic_read_u64(&vxpg_shmem->zero_pin_scans);
		zp_blocks = pg_atomic_read_u64(&vxpg_shmem->zero_pin_blocks);
		zp_fallback = pg_atomic_read_u64(&vxpg_shmem->zero_pin_fallback_blocks);
		zp_retries = pg_atomic_read_u64(&vxpg_shmem->zero_pin_checksum_retries);
	}

	initStringInfo(&out);
	appendStringInfo(&out,
					 "{\"shmemActive\":%s"
					 ",\"mmapEpochActive\":%s"
					 ",\"zeroPinScanEnabled\":%s"
					 ",\"forkEpoch\":" UINT64_FORMAT
					 ",\"localForkEpoch\":" UINT64_FORMAT
					 ",\"localCryptoEpoch\":" UINT64_FORMAT
					 ",\"backendsReseeded\":" UINT64_FORMAT
					 ",\"opensslReseeds\":" UINT64_FORMAT
					 ",\"atforkAuthReseeds\":" UINT64_FORMAT
					 ",\"clientAuthReseeds\":" UINT64_FORMAT
					 ",\"lastBuffersScanned\":" UINT64_FORMAT
					 ",\"lastHeapBuffersScanned\":" UINT64_FORMAT
					 ",\"lastAlreadyAllVisiblePages\":" UINT64_FORMAT
					 ",\"lastSharedCatalogBuffersScanned\":" UINT64_FORMAT
					 ",\"lastSharedCatalogBuffersDirtied\":" UINT64_FORMAT
					 ",\"lastBuffersDirtied\":" UINT64_FORMAT
					 ",\"lastBuffersSkippedEvicted\":" UINT64_FORMAT
					 ",\"lastBuffersSkippedRewrite\":" UINT64_FORMAT
					 ",\"lastSharedBlksRead\":" UINT64_FORMAT
					 ",\"lastVmSharedBlksRead\":" UINT64_FORMAT
					 ",\"lastTuplesHinted\":" UINT64_FORMAT
					 ",\"lastVisibilityMapPagesSet\":" UINT64_FORMAT
					 ",\"lastHeapPagesPruned\":" UINT64_FORMAT
					 ",\"lastVmSkippedLsnChanged\":" UINT64_FORMAT
					 ",\"lastRelallvisibleUpdates\":" UINT64_FORMAT
					 ",\"lastIndexPagesScanned\":" UINT64_FORMAT
					 ",\"lastIndexTuplesHinted\":" UINT64_FORMAT
					 ",\"lastPostingListsHinted\":" UINT64_FORMAT
					 ",\"lastRelationsVisited\":" UINT64_FORMAT
					 ",\"lastElapsedMs\":%.3f"
					 ",\"zeroPinScans\":" UINT64_FORMAT
					 ",\"zeroPinBlocks\":" UINT64_FORMAT
					 ",\"zeroPinFallbackBlocks\":" UINT64_FORMAT
					 ",\"zeroPinChecksumRetries\":" UINT64_FORMAT "}",
					 (vxpg_shmem != NULL) ? "true" : "false",
					 (vxpg_mmap_epoch != NULL) ? "true" : "false",
					 (vxpg_zero_pin_scan && !vxpg_fault_disable_zero_pin) ? "true" : "false",
					 epoch,
					 local_fork_epoch,
					 local_crypto_epoch,
					 reseeded,
					 openssl_reseeds,
					 atfork_auth_reseeds,
					 client_auth_reseeds,
					 scanned,
					 heap_scanned,
					 already_all_vis,
					 shared_cat_scanned,
					 shared_cat_dirtied,
					 dirtied,
					 skipped_evicted,
					 skipped_rewrite,
					 blks_read,
					 vm_blks_read,
					 hinted,
					 vm_set,
					 pruned,
					 vm_skipped_lsn,
					 relallvisible_updates,
					 idx_scanned,
					 idx_hinted,
					 posting_hinted,
					 rels,
					 (double) elapsed_us / 1000.0,
					 zp_scans,
					 zp_blocks,
					 zp_fallback,
					 zp_retries);

	PG_RETURN_DATUM(DirectFunctionCall1(json_in, CStringGetDatum(out.data)));
}
