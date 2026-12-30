export type BranchPhase = "running" | "hibernated" | "stopped" | "paused" | "waking" | "unknown";

export interface PointRecord {
  id: string;
  name: string;
  branchName: string;
  parentMachineId: string;
  bootDiskId: string;
  createdAt: string;
  cowDepth?: number;
  prepareMs?: number;
  captureMs?: number;
  lsn?: string;
  note?: string;
}

export interface BranchTapPolicy {
  mode: "pg-only" | "observe";
  allowedPort?: number;
  allowOutboundPg?: boolean;
}

export interface BranchSyncWal {
  mode?: "hot-standby" | "wal-disk";
  walDiskId?: string;
  walMachineId: string;
  walWorkerNode: string;
  walIp?: string;
  replNetworkId: string;
  slotName: string;
  baselinePointId?: string;
  primaryReplNetName?: string;
  enabledAt: string;
}

export interface BranchArchiveConfig {
  endpoint: string;
  bucket: string;
  prefix: string;
  region?: string;
  archiveIp?: string;
  archivePort?: number;
  baseBackupSha256?: string;
  baseBackupBytes?: number;
  enabledAt: string;
}

export interface BranchRecord {
  name: string;
  machineId: string;
  networkId: string;
  isolatedNetwork?: boolean;
  egressAllowed?: boolean;
  secretStoreId?: string;
  secretName?: string;
  workerNode?: string;
  parentBranch: string | null;
  sourcePointId: string | null;
  cowDepth?: number;
  lastCompactedAt?: string;
  cpus: number;
  memoryMiB: number;
  autoHibernateSec: number;
  createdAt: string;
  lastPhase: BranchPhase;
  lastActivityAt: string;
  lastGuestIp?: string;
  lastLsn?: string;
  bootMs?: number;
  captureMs?: number;
  forkMs?: number;
  lastWakeMs?: number;
  lastHibernateMs?: number;
  password: string;
  guestServiceEnabled: boolean;
  promotedFrom?: string;
  previousMachineId?: string;
  tapPolicy?: BranchTapPolicy;
  syncWal?: BranchSyncWal;
  archive?: BranchArchiveConfig;
  forkSnapshotXmax?: string;
  forkLsn?: string;
  forkedAt?: string;
  deltaSlotName?: string;
}

export interface TemplateRecord {
  networkId: string;
  baseDiskId: string;
  pointId: string;
  pointDiskId: string;
  image: string;
  cpus: number;
  memoryMiB: number;
  password: string;
  pinned: boolean;
  guestServiceEnabled: boolean;
  createdAt: string;
  coldBootMs: number;
  captureMs: number;
}

export interface PendingOp {
  id: string;
  kind: "fork" | "promote" | "rollback" | "move" | "failover" | "compact" | "merge";
  startedAt: string;
  branch: string;
  source?: string;
  target?: string;
  step: string;
  createdMachineIds: string[];
  createdDiskIds: string[];
  createdPointIds: string[];
  createdNetworkIds?: string[];
  createdSecretRefs?: Array<{ storeId: string; name: string }>;
}

export interface ClusterState {
  version: 1;
  template: TemplateRecord | null;
  branches: Record<string, BranchRecord>;
  points: Record<string, PointRecord>;
  pendingOps?: Record<string, PendingOp>;
}

export interface ForkAudit {
  machineId: string;
  whoIsVerified: boolean;
  terminatedBackends: number;
  terminatedWalsenders?: number;
  droppedReplicationSlots: number;
  disabledSubscriptions: number;
  inRecovery: boolean;
  postmasterStartTime: string;
  writeProbeOk: boolean;
  prngEpochBumped?: boolean;
  forkEpoch?: number;
  lineageDatabases?: string[];
  lsn: string;
  auditErrors?: string[];
}

export interface HookEvent {
  moment: string;
  at: string;
  durationMs: number;
  lsn?: string;
  detail?: string;
  error?: string;
  forkAudit?: ForkAudit;
}

export interface LineageRow {
  id: number;
  machineId: string;
  event: string;
  lsn: string;
  createdAt: string;
}

export interface GuestStatusResponse {
  machineId: string;
  branchName?: string;
  configured: boolean;
  pgReady: boolean;
  lsn: string;
  postmasterStartTime?: string;
  inRecovery?: boolean;
  activeBackends: number;
  dbSizeBytes: number;
  hookHistory: HookEvent[] | null;
  lineageRows: LineageRow[] | null;
  lastForkAudit?: ForkAudit | null;
  via?: "guest-service" | "exec-fallback";
}

export interface GuestQueryResponse {
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  durationMs: number;
  error?: string;
}

export interface TableMetric {
  schema: string;
  name: string;
  rowCount: number;
  bytes: number;
  schemaHash?: string;
  writeSig?: string;
  relPages?: number;
  relAllVisible?: number;
}

export interface GpaPageRun {
  fromPage: number;
  pages: number;
}

export interface RelationGpaSummary {
  reloid: number;
  relname: string;
  residentBuffers: number;
  gpaPages: number;
  gpaRuns: GpaPageRun[];
}

export interface SharedBufferGpaReport {
  supported: boolean;
  error?: string;
  postmasterPid?: number;
  resolvedPid?: number;
  pageBytes?: number;
  blockBytes?: number;
  nBuffers?: number;
  bufferBlocksPages?: number;
  bufferBlocksRuns?: GpaPageRun[];
  bufferDescPages?: number;
  bufferDescRuns?: GpaPageRun[];
  relations?: RelationGpaSummary[];
}

export interface GuestMetricsResponse {
  machineId: string;
  dbSizeBytes: number;
  activeBackends: number;
  lsn: string;
  tables: TableMetric[];
  sharedBufferGpa?: SharedBufferGpaReport;
  error?: string;
}

export interface ProxyEvent {
  at: string;
  type:
    | "connect"
    | "disconnect"
    | "cancel"
    | "session-pin"
    | "wake-start"
    | "wake-done"
    | "wake-error"
    | "auto-hibernate"
    | "branch"
    | "rollback"
    | "promote"
    | "move"
    | "failover"
    | "autonomous-failover"
    | "fork-offload"
    | "compact"
    | "merge"
    | "shadow-start"
    | "shadow-stop"
    | "shadow-divergence"
    | "shadow-gate-blocked"
    | "error";
  branch?: string;
  detail: string;
  durationMs?: number;
}

export interface BenchmarkMetric {
  label: string;
  runsMs: number[];
  medianMs: number;
  minMs: number;
  maxMs: number;
  notes?: string;
}

export interface BenchmarkReport {
  timestamp: string;
  commit?: string;
  serviceImagesTag?: string;
  serviceImages?: {
    guest?: string;
    host?: string;
  };
  environment?: string;
  clusterBuild: string;
  clusterRules: number;
  image: string;
  metrics: BenchmarkMetric[];
}
