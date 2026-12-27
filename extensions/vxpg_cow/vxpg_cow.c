/*
 * vxpg_cow.c — Native PostgreSQL 17 C extension for Virtax CoW microVM forks.
 *
 * Solves two PostgreSQL x microVM memory-fork problems directly in-engine:
 *
 * 1. Zero-disk-read in-memory hint-bit scrubbing (vxpg_scrub_shared_buffers):
 *    When Virtax captures a live microVM Point, pages resident in PostgreSQL's
 *    shared_buffers are shared Copy-on-Write across forks via /dev/virtax-memory.
 *    If recently committed tuples lack HEAP_XMIN_COMMITTED / HEAP_XMIN_INVALID
 *    hint bits, the very first read-only SELECT on every fork lazily sets those
 *    bits in shared_buffers, faulting 4 KiB pages into Private_Dirty RAM across
 *    all forks.
 *
 *    Rather than paying a full-table VACUUM (FREEZE) disk scan + WAL freeze
 *    penalty before capture, vxpg_scrub_shared_buffers():
 *      - Flushes pending commit WAL once (XLogFlush) so SetHintBits() never
 *        skips committed tuples due to XLogNeedsFlush().
 *      - Phase 1: Maps permanent/unlogged heap relations in MyDatabaseId keyed
 *        by full RelFileLocator (spcOid, dbOid, relNumber) so tablespaces never
 *        collide and concurrent TRUNCATE / VACUUM FULL rewrites are detected.
 *      - Phase 2: Walks BufferDescriptors (0..NBuffers-1) in RAM to collect
 *        already-resident MAIN_FORKNUM heap blocks for MyDatabaseId.
 *      - Phase 3: Re-verifies rel->rd_locator == expected_locator after opening
 *        each relation, re-checks buffer residency via BufTableLookup under
 *        BufMappingPartitionLock (+ BM_VALID / !BM_IO_IN_PROGRESS check) right
 *        before ReadBufferExtended so evicted blocks are skipped without disk
 *        reads, instruments pgBufferUsage.shared_blks_read directly, and runs
 *        PostgreSQL's own HeapTupleSatisfiesVisibility() under BUFFER_LOCK_SHARE
 *        (fully safe with data_checksums=on / wal_log_hints=on FPI_FOR_HINT).
 *
 * 2. Post-fork userspace PRNG re-seeding across all backends (fork_epoch +
 *    ExecutorStart_hook + ProcessUtility_hook):
 *    Virtax reseeds the guest Linux kernel's /dev/urandom on fork, but
 *    PostgreSQL's userspace PRNG states (pg_global_prng_state and
 *    pseudorandomfuncs.c's session prng_state) can remain cloned across warm
 *    processes. Calling vxpg_bump_fork_epoch() from HOOK_AFTER_START_FROM_POINT
 *    increments an atomic cluster-wide shared-memory epoch; both
 *    ExecutorStart_hook (DML/queries) and ProcessUtility_hook (DO $$ blocks &
 *    utility statements) detect the epoch delta in every existing or newly
 *    spawned backend across all databases and reseed from pg_strong_random().
 */

#include "postgres.h"

#include <math.h>
#include <stdlib.h>

#include "access/heapam.h"
#include "access/htup_details.h"
#include "access/relation.h"
#include "access/table.h"
#include "access/tableam.h"
#include "access/xlog.h"
#include "catalog/pg_am.h"
#include "catalog/pg_class.h"
#include "common/pg_prng.h"
#include "common/relpath.h"
#include "executor/executor.h"
#include "executor/instrument.h"
#include "fmgr.h"
#include "lib/stringinfo.h"
#include "miscadmin.h"
#include "port/atomics.h"
#include "storage/buf_internals.h"
#include "storage/bufmgr.h"
#include "storage/bufpage.h"
#include "storage/ipc.h"
#include "storage/lwlock.h"
#include "storage/shmem.h"
#include "tcop/utility.h"
#include "utils/builtins.h"
#include "utils/hsearch.h"
#include "utils/snapmgr.h"
#include "utils/timestamp.h"

PG_MODULE_MAGIC;

void		_PG_init(void);

PG_FUNCTION_INFO_V1(vxpg_scrub_shared_buffers);
PG_FUNCTION_INFO_V1(vxpg_bump_fork_epoch);
PG_FUNCTION_INFO_V1(vxpg_reseed_prng);
PG_FUNCTION_INFO_V1(vxpg_cow_stats);

typedef struct VxpgCowShmem
{
	pg_atomic_uint64 fork_epoch;
	pg_atomic_uint64 backends_reseeded;
	pg_atomic_uint64 last_buffers_scanned;
	pg_atomic_uint64 last_heap_buffers_scanned;
	pg_atomic_uint64 last_buffers_dirtied;
	pg_atomic_uint64 last_buffers_skipped_evicted;
	pg_atomic_uint64 last_buffers_skipped_rewrite;
	pg_atomic_uint64 last_shared_blks_read;
	pg_atomic_uint64 last_tuples_hinted;
	pg_atomic_uint64 last_relations_visited;
	pg_atomic_uint64 last_elapsed_us;
} VxpgCowShmem;

typedef struct RelFileEntry
{
	RelFileLocator locator;
	Oid			relid;
} RelFileEntry;

typedef struct ResidentPage
{
	Oid			relid;
	RelFileLocator locator;
	BlockNumber blkno;
} ResidentPage;

static VxpgCowShmem *vxpg_shmem = NULL;
static uint64 local_fork_epoch = 0;

static shmem_request_hook_type prev_shmem_request_hook = NULL;
static shmem_startup_hook_type prev_shmem_startup_hook = NULL;
static ExecutorStart_hook_type prev_executor_start_hook = NULL;
static ProcessUtility_hook_type prev_process_utility_hook = NULL;

static bool
vxpg_reseed_current_backend(void)
{
	uint64		seed_global = 0;
	uint64		seed_sql_bits = 0;
	double		u01;
	double		seed_float;

	if (!pg_strong_random(&seed_global, sizeof(seed_global)))
		return false;
	if (!pg_strong_random(&seed_sql_bits, sizeof(seed_sql_bits)))
		return false;

	/* 1. Reseed PostgreSQL internal process-wide PRNG state. */
	pg_prng_seed(&pg_global_prng_state, seed_global);

	/*
	 * 2. Reseed PostgreSQL 17 SQL pseudorandomfuncs.c private prng_state via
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
	if (vxpg_shmem == NULL)
		return;

	uint64		cur_epoch = pg_atomic_read_u64(&vxpg_shmem->fork_epoch);

	if (cur_epoch != local_fork_epoch)
	{
		if (vxpg_reseed_current_backend())
		{
			local_fork_epoch = cur_epoch;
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
		pg_atomic_init_u64(&vxpg_shmem->last_buffers_scanned, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_heap_buffers_scanned, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_buffers_dirtied, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_buffers_skipped_evicted, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_buffers_skipped_rewrite, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_shared_blks_read, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_tuples_hinted, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_relations_visited, 0);
		pg_atomic_init_u64(&vxpg_shmem->last_elapsed_us, 0);
	}
	LWLockRelease(AddinShmemInitLock);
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

void
_PG_init(void)
{
	if (!process_shared_preload_libraries_in_progress)
		return;

	prev_shmem_request_hook = shmem_request_hook;
	shmem_request_hook = vxpg_shmem_request;

	prev_shmem_startup_hook = shmem_startup_hook;
	shmem_startup_hook = vxpg_shmem_startup;

	prev_executor_start_hook = ExecutorStart_hook;
	ExecutorStart_hook = vxpg_executor_start;

	prev_process_utility_hook = ProcessUtility_hook;
	ProcessUtility_hook = vxpg_process_utility;
}

static int
cmp_resident_page(const void *a, const void *b)
{
	const ResidentPage *pa = (const ResidentPage *) a;
	const ResidentPage *pb = (const ResidentPage *) b;

	if (pa->relid < pb->relid)
		return -1;
	if (pa->relid > pb->relid)
		return 1;
	if (pa->locator.spcOid < pb->locator.spcOid)
		return -1;
	if (pa->locator.spcOid > pb->locator.spcOid)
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
 * Check whether (locator, MAIN_FORKNUM, blkno) is still validly resident in
 * shared_buffers without triggering any disk I/O. Follows PostgreSQL's canonical
 * lock ordering: BufMappingPartitionLock (LW_SHARED) -> LockBufHdr -> unlock.
 */
static bool
vxpg_buffer_is_still_resident(const RelFileLocator *locator, BlockNumber blkno)
{
	BufferTag	tag;
	uint32		hashcode;
	LWLock	   *partition_lock;
	int			buf_id;
	bool		resident = false;

	InitBufferTag(&tag, locator, MAIN_FORKNUM, blkno);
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
			(BM_VALID | BM_TAG_VALID))
		{
			resident = true;
		}
#if PG_VERSION_NUM >= 190000
		UnlockBufHdr(bufHdr);
#else
		UnlockBufHdr(bufHdr, buf_state);
#endif
	}
	LWLockRelease(partition_lock);

	return resident;
}

Datum
vxpg_scrub_shared_buffers(PG_FUNCTION_ARGS)
{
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
	uint64		buffers_dirtied = 0;
	uint64		buffers_skipped_evicted = 0;
	uint64		buffers_skipped_rewrite = 0;
	uint64		tuples_hinted = 0;
	uint64		relations_visited = 0;
	uint64		shared_blks_read = 0;
	Snapshot	snap;
	Size		idx = 0;
	StringInfoData out;

	if (!superuser())
		ereport(ERROR,
				(errcode(ERRCODE_INSUFFICIENT_PRIVILEGE),
				 errmsg("must be superuser to call vxpg_scrub_shared_buffers")));

	t0 = GetCurrentTimestamp();

	/*
	 * Ensure all committed transactions' WAL records are durable before
	 * calling HeapTupleSatisfiesVisibility(), so PostgreSQL's SetHintBits()
	 * never skips hint-bit updates due to XLogNeedsFlush(commitLSN).
	 */
	XLogFlush(GetXLogInsertRecPtr());

	/*
	 * Phase 1: Build RelFileLocator (spcOid, dbOid, relNumber) -> relid lookup
	 * table for permanent/unlogged heap relations (tables, TOAST tables,
	 * materialized views) in MyDatabaseId. Indexes, sequences, temp tables, and
	 * non-heap AMs are strictly excluded.
	 */
	MemSet(&hash_ctl, 0, sizeof(hash_ctl));
	hash_ctl.keysize = sizeof(RelFileLocator);
	hash_ctl.entrysize = sizeof(RelFileEntry);
	hash_ctl.hcxt = CurrentMemoryContext;
	relfile_htab = hash_create("vxpg_cow_relfiles",
							   256,
							   &hash_ctl,
							   HASH_ELEM | HASH_BLOBS | HASH_CONTEXT);

	classRel = table_open(RelationRelationId, AccessShareLock);
	scan = table_beginscan_catalog(classRel, 0, NULL);
	while ((tuple = heap_getnext(scan, ForwardScanDirection)) != NULL)
	{
		Form_pg_class classForm = (Form_pg_class) GETSTRUCT(tuple);
		RelFileLocator loc;
		bool		found;
		RelFileEntry *entry;

		if (classForm->relisshared)
			continue;
		if (classForm->relpersistence == RELPERSISTENCE_TEMP)
			continue;
		if (classForm->relam != HEAP_TABLE_AM_OID)
			continue;
		if (classForm->relkind != RELKIND_RELATION &&
			classForm->relkind != RELKIND_TOASTVALUE &&
			classForm->relkind != RELKIND_MATVIEW)
			continue;
		if (classForm->relfilenode == InvalidRelFileNumber)
			continue;

		loc.spcOid = (classForm->reltablespace != InvalidOid)
			? classForm->reltablespace
			: MyDatabaseTableSpace;
		loc.dbOid = MyDatabaseId;
		loc.relNumber = classForm->relfilenode;

		entry = (RelFileEntry *) hash_search(relfile_htab,
											 &loc,
											 HASH_ENTER,
											 &found);
		entry->relid = classForm->oid;
	}
	table_endscan(scan);
	table_close(classRel, AccessShareLock);

	/*
	 * Phase 2: Inspect shared BufferDescriptors in RAM (zero disk reads) and
	 * record only valid, permanent, MAIN_FORKNUM heap blocks in MyDatabaseId.
	 */
	pages_cap = (NBuffers < 1024) ? (Size) NBuffers : 1024;
	if (pages_cap < 16)
		pages_cap = 16;
	pages = (ResidentPage *) palloc(sizeof(ResidentPage) * pages_cap);

	for (int i = 0; i < NBuffers; i++)
	{
		BufferDesc *bufHdr;
#if PG_VERSION_NUM >= 190000
		uint64		buf_state;
#else
		uint32		buf_state;
#endif
		BufferTag	tag;
		RelFileLocator key_loc;
		RelFileEntry *entry;

		CHECK_FOR_INTERRUPTS();

		bufHdr = GetBufferDescriptor(i);
		buf_state = LockBufHdr(bufHdr);
		tag = bufHdr->tag;
#if PG_VERSION_NUM >= 190000
		UnlockBufHdr(bufHdr);
#else
		UnlockBufHdr(bufHdr, buf_state);
#endif
		buffers_scanned++;

		if ((buf_state & (BM_VALID | BM_TAG_VALID | BM_IO_IN_PROGRESS)) !=
			(BM_VALID | BM_TAG_VALID))
			continue;
		if (tag.dbOid != MyDatabaseId)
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
		pages_len++;
	}

	hash_destroy(relfile_htab);

	/*
	 * Phase 3: Group resident pages by (relid, RelFileLocator) & block number,
	 * re-verify relation locator against concurrent TRUNCATE / VACUUM FULL,
	 * re-check shared_buffers residency via BufTableLookup immediately before
	 * pinning so evicted blocks are skipped without disk reads, and invoke
	 * PostgreSQL's own HeapTupleSatisfiesVisibility() under BUFFER_LOCK_SHARE.
	 */
	if (pages_len > 1)
		qsort(pages, pages_len, sizeof(ResidentPage), cmp_resident_page);

	snap = ActiveSnapshotSet() ? GetActiveSnapshot() : GetTransactionSnapshot();

	while (idx < pages_len)
	{
		Oid			relid = pages[idx].relid;
		RelFileLocator expected_loc = pages[idx].locator;
		Size		group_end = idx + 1;
		Relation	rel;
		BlockNumber nblocks;
		BlockNumber prev_blk = InvalidBlockNumber;

		while (group_end < pages_len &&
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
		if (rel->rd_rel->relam != HEAP_TABLE_AM_OID ||
			rel->rd_rel->relpersistence == RELPERSISTENCE_TEMP ||
			(rel->rd_rel->relkind != RELKIND_RELATION &&
			 rel->rd_rel->relkind != RELKIND_TOASTVALUE &&
			 rel->rd_rel->relkind != RELKIND_MATVIEW) ||
			!RelFileLocatorEquals(rel->rd_locator, expected_loc))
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

			CHECK_FOR_INTERRUPTS();

			if (blkno == prev_blk || blkno >= nblocks)
				continue;
			prev_blk = blkno;

			/*
			 * Re-verify the block is still validly resident in shared_buffers
			 * immediately before pinning so evicted blocks under memory pressure
			 * are skipped instead of being synchronously read back from disk.
			 * Measure pgBufferUsage.shared_blks_read strictly around
			 * ReadBufferExtended() (excluding relcache catalog opens).
			 */
			if (!vxpg_buffer_is_still_resident(&rel->rd_locator, blkno))
			{
				buffers_skipped_evicted++;
				continue;
			}

			{
				int64		before_read = pgBufferUsage.shared_blks_read;

				buf = ReadBufferExtended(rel, MAIN_FORKNUM, blkno, RBM_NORMAL, NULL);
				if (pgBufferUsage.shared_blks_read > before_read)
					shared_blks_read += (uint64) (pgBufferUsage.shared_blks_read - before_read);
			}
			LockBuffer(buf, BUFFER_LOCK_SHARE);

			page = BufferGetPage(buf);
			if (!PageIsNew(page) && PageGetSpecialSize(page) == 0)
			{
				OffsetNumber maxoff = PageGetMaxOffsetNumber(page);
				bool		page_hinted = false;

				heap_buffers_scanned++;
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
					(void) HeapTupleSatisfiesVisibility(&htup, snap, buf);
					after_mask = htup.t_data->t_infomask;

					if (after_mask != before_mask)
					{
						tuples_hinted++;
						page_hinted = true;
					}
				}
				if (page_hinted)
					buffers_dirtied++;
			}

			UnlockReleaseBuffer(buf);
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
		pg_atomic_write_u64(&vxpg_shmem->last_buffers_dirtied, buffers_dirtied);
		pg_atomic_write_u64(&vxpg_shmem->last_buffers_skipped_evicted, buffers_skipped_evicted);
		pg_atomic_write_u64(&vxpg_shmem->last_buffers_skipped_rewrite, buffers_skipped_rewrite);
		pg_atomic_write_u64(&vxpg_shmem->last_shared_blks_read, shared_blks_read);
		pg_atomic_write_u64(&vxpg_shmem->last_tuples_hinted, tuples_hinted);
		pg_atomic_write_u64(&vxpg_shmem->last_relations_visited, relations_visited);
		pg_atomic_write_u64(&vxpg_shmem->last_elapsed_us, (uint64) elapsed_us);
	}

	initStringInfo(&out);
	appendStringInfo(&out,
					 "{\"buffersScanned\":" UINT64_FORMAT
					 ",\"heapBuffersScanned\":" UINT64_FORMAT
					 ",\"buffersDirtied\":" UINT64_FORMAT
					 ",\"buffersSkippedEvicted\":" UINT64_FORMAT
					 ",\"buffersSkippedRewrite\":" UINT64_FORMAT
					 ",\"sharedBlksRead\":" UINT64_FORMAT
					 ",\"tuplesHinted\":" UINT64_FORMAT
					 ",\"relationsVisited\":" UINT64_FORMAT
					 ",\"elapsedMs\":%.3f"
					 ",\"shmemActive\":%s}",
					 buffers_scanned,
					 heap_buffers_scanned,
					 buffers_dirtied,
					 buffers_skipped_evicted,
					 buffers_skipped_rewrite,
					 shared_blks_read,
					 tuples_hinted,
					 relations_visited,
					 (double) elapsed_us / 1000.0,
					 (vxpg_shmem != NULL) ? "true" : "false");

	PG_RETURN_DATUM(DirectFunctionCall1(json_in, CStringGetDatum(out.data)));
}

Datum
vxpg_bump_fork_epoch(PG_FUNCTION_ARGS)
{
	uint64		next_epoch = 0;

	if (!superuser())
		ereport(ERROR,
				(errcode(ERRCODE_INSUFFICIENT_PRIVILEGE),
				 errmsg("must be superuser to call vxpg_bump_fork_epoch")));

	if (vxpg_shmem != NULL)
	{
		next_epoch = pg_atomic_add_fetch_u64(&vxpg_shmem->fork_epoch, 1);
		if (vxpg_reseed_current_backend())
		{
			local_fork_epoch = next_epoch;
			pg_atomic_add_fetch_u64(&vxpg_shmem->backends_reseeded, 1);
		}
	}
	else
	{
		(void) vxpg_reseed_current_backend();
	}

	PG_RETURN_INT64((int64) next_epoch);
}

Datum
vxpg_reseed_prng(PG_FUNCTION_ARGS)
{
	bool		ok = vxpg_reseed_current_backend();

	if (ok && vxpg_shmem != NULL)
	{
		local_fork_epoch = pg_atomic_read_u64(&vxpg_shmem->fork_epoch);
		pg_atomic_add_fetch_u64(&vxpg_shmem->backends_reseeded, 1);
	}
	PG_RETURN_BOOL(ok);
}

Datum
vxpg_cow_stats(PG_FUNCTION_ARGS)
{
	StringInfoData out;
	uint64		epoch = 0;
	uint64		reseeded = 0;
	uint64		scanned = 0;
	uint64		heap_scanned = 0;
	uint64		dirtied = 0;
	uint64		skipped_evicted = 0;
	uint64		skipped_rewrite = 0;
	uint64		blks_read = 0;
	uint64		hinted = 0;
	uint64		rels = 0;
	uint64		elapsed_us = 0;

	if (vxpg_shmem != NULL)
	{
		epoch = pg_atomic_read_u64(&vxpg_shmem->fork_epoch);
		reseeded = pg_atomic_read_u64(&vxpg_shmem->backends_reseeded);
		scanned = pg_atomic_read_u64(&vxpg_shmem->last_buffers_scanned);
		heap_scanned = pg_atomic_read_u64(&vxpg_shmem->last_heap_buffers_scanned);
		dirtied = pg_atomic_read_u64(&vxpg_shmem->last_buffers_dirtied);
		skipped_evicted = pg_atomic_read_u64(&vxpg_shmem->last_buffers_skipped_evicted);
		skipped_rewrite = pg_atomic_read_u64(&vxpg_shmem->last_buffers_skipped_rewrite);
		blks_read = pg_atomic_read_u64(&vxpg_shmem->last_shared_blks_read);
		hinted = pg_atomic_read_u64(&vxpg_shmem->last_tuples_hinted);
		rels = pg_atomic_read_u64(&vxpg_shmem->last_relations_visited);
		elapsed_us = pg_atomic_read_u64(&vxpg_shmem->last_elapsed_us);
	}

	initStringInfo(&out);
	appendStringInfo(&out,
					 "{\"shmemActive\":%s"
					 ",\"forkEpoch\":" UINT64_FORMAT
					 ",\"localForkEpoch\":" UINT64_FORMAT
					 ",\"backendsReseeded\":" UINT64_FORMAT
					 ",\"lastBuffersScanned\":" UINT64_FORMAT
					 ",\"lastHeapBuffersScanned\":" UINT64_FORMAT
					 ",\"lastBuffersDirtied\":" UINT64_FORMAT
					 ",\"lastBuffersSkippedEvicted\":" UINT64_FORMAT
					 ",\"lastBuffersSkippedRewrite\":" UINT64_FORMAT
					 ",\"lastSharedBlksRead\":" UINT64_FORMAT
					 ",\"lastTuplesHinted\":" UINT64_FORMAT
					 ",\"lastRelationsVisited\":" UINT64_FORMAT
					 ",\"lastElapsedMs\":%.3f}",
					 (vxpg_shmem != NULL) ? "true" : "false",
					 epoch,
					 local_fork_epoch,
					 reseeded,
					 scanned,
					 heap_scanned,
					 dirtied,
					 skipped_evicted,
					 skipped_rewrite,
					 blks_read,
					 hinted,
					 rels,
					 (double) elapsed_us / 1000.0);

	PG_RETURN_DATUM(DirectFunctionCall1(json_in, CStringGetDatum(out.data)));
}
