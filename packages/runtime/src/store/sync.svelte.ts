import { baselineVersion, directivesReachBehind, installBaseline, loadArchivedHistory, REPLAY_DIRECTIVES } from '../history/baseline.js';
import { forgetChangedPages, waitForPageUpdates } from '../runtime/page-data.svelte.js';
import { pageVisible } from '../runtime/visibility.js';
import { announceInvalidation, onInvalidation } from '../runtime/invalidation.js';
import { measurementMetadata } from '../utils/perf.js';
import { launch } from './launch-history.js';
import { invalidate } from '$app/navigation';
import { db, refreshQueryStatistics, requireActiveContext, type ActiveContext } from '../db/index.js';
import {
    clearActiveProjections,
    handleIncomingStoredEvents,
    rebuildReadModel,
} from '../event/index.js';
import { projectionsCurrent } from '../event/rebuild.js';
import { seedForkFromSource } from './fork-seed.js';
import {
    AuthenticationError,
    EntityVersionChainError,
    IdempotencyMismatchError,
    getLedgerClient,
    LedgerServiceError,
    NotFoundError,
    VersionConflictError,
    loadLedgerConfig,
    type AppendEventsRequest,
    type AppendEventsResponse,
    type StoredEvent,
} from '../ledger/index.js';
import {
    AccessSessionExpiredError,
    requestAccessReauthentication,
} from '../access/session.js';
import { notifyEventsChanged } from './events.svelte.js';
import { markWorkspaceMoved, movedDestination, movedWorkspace } from './moved.svelte.js';
import { get as getKv, del as delKv } from '../db/kv.js';
import {
    getPendingCount,
    getNextRetryAt,
    getNextPendingBatch,
    getAcceptedEntityEdits,
    getReadyOperation,
    markOperationFailed,
    parkOperationForConflict,
    markOperationSyncedIn,
    markOperationSyncing,
    persistOperation,
    pruneSettledLocalState,
    prepareAppendRequest,
    rejectBatch,
    supersedeOperation,
    type DurableOperation,
    type PendingBatchEvent,
} from './outbox.js';
import {
    activateLogContext,
    deactivateLogContext,
    getActiveContext,
    getLedgerCacheKey,
} from './local-context.js';
import { activateCurrentReadTarget } from '../runtime/read-coordinator.js';
import { withTiming } from '../utils/perf.js';
import { deriveSyncPhase, type SyncPhase } from './sync-state.js';
import { refreshEntitySyncState } from './entity-sync-state.svelte.js';
import { onLocalCommandCommitted } from '../commands/index.js';
import {
    SerialTaskQueue,
    CoalescedTaskQueue,
    RETRY_BASE_DELAY_MS,
    classifyRealtimeVersion,
    computeRetryDeadline,
    isTransientSyncFailure,
    withExclusiveSyncLock,
    type SyncTrigger,
} from './sync-coordinator.js';
import { pagesAffectedBy, refreshTargetsFor } from './sync-invalidation.js';
import { describeClashes, findClashes, type EntityClash } from './conflict-merge.js';
import {
    holdTabLock,
    onTabChange,
    postTabChange,
    realtimeLockName,
    scopeKey,
    syncCycleLockName,
    withTabLock,
    type TabChange,
    type TabChangeKind,
} from './tab-coordination.js';
import { appendEventsForBatch, MAX_BATCH_SIZE } from './outbox-request.js';
import { loadDynamicEntityTypes } from '../event/dynamic-entities.js';
import { ensureHistoryIndex } from '../history/action-index.js';
const UPLOAD_DEBOUNCE_MS = 100;
const REALTIME_INVALIDATION_DEBOUNCE_MS = 150;
const REALTIME_HEALTH_RECOVERY_MS = 5_000;

/** Background work that must not compete with the first page's queries: run it once the browser is idle. */
function whenIdle(task: () => void): void {
    const idle = (globalThis as { requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number })
        .requestIdleCallback;
    if (idle) idle(task, { timeout: 5_000 });
    else setTimeout(task, 0);
}

export type SyncLogType =
    | 'upload'
    | 'download'
    | 'ws_receive'
    | 'ws_ready'
    | 'ws_close'
    | 'ws_error'
    | 'ws_resync'
    | 'drain'
    | 'error';

export interface SyncLogEntry {
    id: string;
    timestamp: Date;
    type: SyncLogType;
    message: string;
    details?: string;
}

export const syncLog = $state<{ entries: SyncLogEntry[]; hasMore: boolean }>({
    entries: [],
    hasMore: false,
});

export let syncStatus = $state({
    isOnline: typeof navigator === 'undefined' ? true : navigator.onLine,
    isLedgerReachable: null as boolean | null,
    isSyncing: false,
    hasCompletedSync: false,
    hasError: false,
    /** The last failure was Ledger being unreachable; uploads keep retrying. */
    waitingForLedger: false,
    errorMessage: null as string | null,
    lastSyncedAt: null as Date | null,
    pendingUploads: 0,
    tenantId: null as string | null,
    logId: null as string | null,
    needsAttention: 0,
});

export function getSyncPhase(): SyncPhase {
    return deriveSyncPhase(syncStatus);
}

// An empty page cannot disprove a gap already reported by Ledger. Retain the
// announced position through failed HTTP recovery and across manual retries.
const recoveryHeads = new Map<string, { head: number; cursorAhead: boolean }>();
let catchUpRevision = 0;
let caughtUpScope: string | null = null;
let eventSocket: import('../ledger/socket.js').EventSocket | null = null;
let uploadDebounceTimeout: ReturnType<typeof setTimeout> | null = null;
let syncInProgress = false;
let syncRequestedWhileRunning = false;
let synchronizationSuspended = false;
let logTransitionActive = false;
let logTransitionQueue: Promise<unknown> = Promise.resolve();
let syncIdleWaiters: Array<() => void> = [];
let retryWakeupTimeout: ReturnType<typeof setTimeout> | null = null;
let syncFailureCount = 0;
let realtimeHealthTimeout: ReturnType<typeof setTimeout> | null = null;
let realtimeHealthy = false;
let realtimeStopRequested = false;
let accessProbeInFlight = false;
let suspendedForAccessExpiry = false;
const realtimeEventQueue = new SerialTaskQueue();
// One visible tab per log owns the live connection to Ledger. The others hold
// no socket: they hear about ingested events over the tab channel.
let realtimeLeaseKey: string | null = null;
let releaseRealtimeLeaseLock: (() => void) | null = null;
let realtimeLeaseAcquired = false;
let openingRealtime: Promise<void> | null = null;
let realtimeGeneration = 0;
const pendingRealtimeEvents: StoredEvent[] = [];
const SYNC_LOG_PAGE_SIZE = 50;
/** The persisted sync log is a diagnostic trail, not history: keep the newest entries. */
const SYNC_LOG_RETAINED_ENTRIES = 1_000;
const SYNC_LOG_TRIM_EVERY = 100;
let syncLogWrites = 0;

export { getLedgerClient };

async function getSelectedLogId(): Promise<string | null> {
    const selection = await getKv<{ logId: string }>(await getLedgerCacheKey('selected-log'));
    return selection?.logId || null;
}

async function ensureSelectedContext(): Promise<string> {
    // Prefer this tab's session context so another tab's log switch cannot redirect sync/writes.
    const active = await getActiveContext();
    if (active?.logId) {
        syncStatus.tenantId = active.tenantId;
        syncStatus.logId = active.logId;
        return active.logId;
    }

    const logId = await getSelectedLogId();
    if (!logId) throw new Error('No Ledger log selected');
    await activateLogContext(logId);
    const context = await requireActiveContext();
    syncStatus.tenantId = context.tenantId;
    syncStatus.logId = context.logId;
    return logId;
}

export const accessSessionState = $state({ expired: false });

function setSyncError(error: unknown): void {
    syncStatus.hasError = true;
    syncStatus.waitingForLedger = isTransientSyncFailure(error);
    accessSessionState.expired = error instanceof AccessSessionExpiredError;
    if (error instanceof AccessSessionExpiredError) {
        // Reauthentication is automatic when online: the page navigates to a
        // cache-busted app URL so the edge can render the Access login flow.
        // Offline, the toast's "Sign in again" action is the way back.
        syncStatus.errorMessage = syncStatus.isOnline
            ? 'Your sign-in session expired. Redirecting to sign in…'
            : 'Your sign-in session expired. Sign in again to continue.';
    } else if (error instanceof AuthenticationError) {
        syncStatus.errorMessage = 'Ledger authentication failed. Local changes remain on this device.';
    } else if (error instanceof NotFoundError) {
        syncStatus.errorMessage = 'The selected Ledger log is no longer available.';
    } else if (error instanceof Error) {
        syncStatus.errorMessage = error.message;
    } else {
        syncStatus.errorMessage = 'Synchronization failed';
    }
    console.error('[Sync]', error);
}

function markLedgerUnreachable(error: unknown): void {
    syncStatus.isLedgerReachable = false;
    setSyncError(error);
}

function clearSyncError(): void {
    syncStatus.hasError = false;
    syncStatus.waitingForLedger = false;
    syncStatus.errorMessage = null;
    accessSessionState.expired = false;
}

function markLedgerReachable(): void {
    syncStatus.isLedgerReachable = true;
    clearSyncError();
}

export async function addSyncLogEntry(
    type: SyncLogType,
    message: string,
    details?: string,
): Promise<void> {
    const entry: SyncLogEntry = {
        id: crypto.randomUUID(),
        timestamp: new Date(),
        type,
        message,
        details,
    };
    syncLog.entries = [entry, ...syncLog.entries].slice(0, 100);
    try {
        await db.insertInto('sync_logs').values({
            id: entry.id,
            timestamp: entry.timestamp.getTime(),
            type,
            message,
            details: details ?? null,
        }).execute();
        // Trim now and then rather than on every entry: the log may run a little over its size between trims.
        if (syncLogWrites++ % SYNC_LOG_TRIM_EVERY === 0) {
            await db.deleteFrom('sync_logs')
                .where('id', 'in', db.selectFrom('sync_logs').select('id')
                    .orderBy('timestamp', 'desc').limit(-1).offset(SYNC_LOG_RETAINED_ENTRIES))
                .execute();
        }
    } catch (error) {
        console.error('[SyncLog] Failed to persist entry', error);
    }
}

export async function loadSyncLog(limit = SYNC_LOG_PAGE_SIZE, offset = 0): Promise<void> {
    const rows = await db.selectFrom('sync_logs').selectAll()
        .orderBy('timestamp', 'desc').limit(limit + 1).offset(offset).execute();
    const entries = rows.slice(0, limit).map((row) => ({
        id: row.id,
        timestamp: new Date(row.timestamp),
        type: normalizePersistedSyncLogType(row.type),
        message: row.message,
        details: row.details ?? undefined,
    }));
    syncLog.entries = offset === 0 ? entries : [...syncLog.entries, ...entries];
    syncLog.hasMore = rows.length > limit;
}

export async function loadMoreSyncLog(): Promise<void> {
    await loadSyncLog(SYNC_LOG_PAGE_SIZE, syncLog.entries.length);
}

function normalizePersistedSyncLogType(type: string): SyncLogType {
    const legacy: Record<string, SyncLogType> = {
        sse_receive: 'ws_receive',
        sse_open: 'ws_ready',
        sse_close: 'ws_close',
        sse_error: 'ws_error',
    };
    return legacy[type] ?? type as SyncLogType;
}

export async function clearSyncLog(): Promise<void> {
    await db.deleteFrom('sync_logs').execute();
    syncLog.entries = [];
    syncLog.hasMore = false;
}

export async function getSyncLogCount(): Promise<number> {
    const result = await db.selectFrom('sync_logs')
        .select((eb) => eb.fn.count('id').as('count')).executeTakeFirst();
    return Number(result?.count ?? 0);
}

/** `eventTypes`: what a commit or ingest applied; left out, receivers refresh every page. */
function announceChange(kind: TabChangeKind, eventTypes?: Iterable<string>): void {
    const types = eventTypes ? [...new Set(eventTypes)] : undefined;
    void requireActiveContext()
        .then((context) => postTabChange({
            kind, tenantId: context.tenantId, logId: context.logId, ...(types ? { eventTypes: types } : {}),
        }))
        .catch(() => undefined);
}

let remoteChangePending = false;

/** Event types applied since the last refresh, or 'all' once anything needs every page refreshed. */
let pendingRefresh: Set<string> | 'all' = new Set();

/** Record what the next refresh must cover. Every schedule or flush of the refresh queue follows a call to this. */
function markRefresh(eventTypes: Iterable<string> | 'all'): void {
    if (pendingRefresh === 'all') return;
    if (eventTypes === 'all') {
        pendingRefresh = 'all';
        return;
    }
    for (const type of eventTypes) pendingRefresh.add(type);
}

const syncRefreshQueue = new CoalescedTaskQueue(async () => {
    const pending = pendingRefresh;
    pendingRefresh = new Set();
    await updatePendingCount();
    try {
        await invalidateViews(refreshTargetsFor(pending));
    } finally {
        notifyEventsChanged({ routesInvalidated: true });
    }
}, REALTIME_INVALIDATION_DEBOUNCE_MS);

function scheduleRemoteRefresh(): void {
    remoteChangePending = false;
    void syncRefreshQueue.schedule().catch(setSyncError);
}

/** Another tab changed this log's data: refresh now if visible, on return otherwise. */
async function handleTabChange(change: TabChange): Promise<void> {
    const context = await getActiveContext();
    if (!context || context.tenantId !== change.tenantId || context.logId !== change.logId) return;
    if (change.kind === 'rebuild' || change.kind === 'schema') {
        // The registry of runtime-defined entities lives in memory per tab.
        await loadDynamicEntityTypes();
    }
    markRefresh(change.kind === 'rebuild' || change.kind === 'schema' || !change.eventTypes ? 'all' : change.eventTypes);
    if (!pageVisible()) {
        remoteChangePending = true;
        return;
    }
    scheduleRemoteRefresh();
}

if (typeof window !== 'undefined') {
    // Every refresh by key (sync, other tabs, log tools, undo) also retires recently visited pages that show it.
    onInvalidation((keys) => forgetChangedPages(pagesAffectedBy(keys)));
    onTabChange((change) => {
        void handleTabChange(change).catch((error) => console.warn('[Sync] Could not apply a change from another tab', error));
    });
}

async function invalidateViews(targets: readonly string[]): Promise<void> {
    await withTiming('ui', 'invalidateTargets', async () => {
        announceInvalidation(targets);
        await Promise.all(targets.map((target) => invalidate(target)));
        await waitForPageUpdates();
    }, { ...measurementMetadata(), kind: 'refresh', baselineMetric: 'invalidationCost', route: typeof location === 'undefined' ? '' : location.pathname, targetCount: targets.length });
}

function scheduleRealtimeInvalidation(): void {
    void syncRefreshQueue.schedule().catch(setSyncError);
}

async function assertActiveScope(context: ActiveContext): Promise<void> {
    const active = await requireActiveContext();
    if (logTransitionActive || scopeKey(active) !== scopeKey(context) || active.principalId !== context.principalId || active.ledgerOrigin !== context.ledgerOrigin) {
        throw new DOMException('Selected log changed during sync', 'AbortError');
    }
}

async function getLocalHeadVersion(context?: ActiveContext): Promise<number> {
    context ??= await requireActiveContext();
    const row = await db.selectFrom('log_sync_state')
        .select('downloaded_head_version')
        .where('tenant_id', '=', context.tenantId)
        .where('log_id', '=', context.logId)
        .executeTakeFirst();
    return row?.downloaded_head_version ?? 0;
}

let pendingCountRun: Promise<void> | null = null;
let pendingCountRequested = false;

/**
 * Saves, uploads, refreshes and the end of each cycle all ask for fresh counts, often at once. Callers that arrive
 * while a refresh runs share it and get one more pass after it, so every caller still sees counts read after its call.
 */
function updatePendingCount(): Promise<void> {
    pendingCountRequested = true;
    pendingCountRun ??= (async () => {
        try {
            while (pendingCountRequested) {
                pendingCountRequested = false;
                await readPendingCount();
            }
        } finally {
            pendingCountRun = null;
        }
    })();
    return pendingCountRun;
}

async function readPendingCount(): Promise<void> {
    try {
        syncStatus.pendingUploads = await getPendingCount();
        const context = await requireActiveContext();
        const attention = await db.selectFrom('outbox_operations')
            .select((eb) => eb.fn.count('id').as('count'))
            .where('tenant_id', '=', context.tenantId)
            .where('log_id', '=', context.logId)
            .where('status', '=', 'needs_attention').executeTakeFirst();
        syncStatus.needsAttention = Number(attention?.count ?? 0);
        await refreshEntitySyncState();
    } catch {
        syncStatus.pendingUploads = 0;
        syncStatus.needsAttention = 0;
    }
}

function clearRetryWakeup(): void {
    if (retryWakeupTimeout) clearTimeout(retryWakeupTimeout);
    retryWakeupTimeout = null;
}

async function scheduleRetryWakeup(): Promise<void> {
    clearRetryWakeup();
    if (!syncStatus.isOnline) return;
    const operationRetry = await getNextRetryAt();
    const cycleRetry = syncFailureCount > 0 ? computeRetryDeadline(syncFailureCount) : null;
    const nextRetryAt = operationRetry && cycleRetry
        ? new Date(Math.min(operationRetry.getTime(), cycleRetry.getTime()))
        : operationRetry ?? cycleRetry;
    if (!nextRetryAt) return;
    const delay = Math.max(0, nextRetryAt.getTime() - Date.now());
    retryWakeupTimeout = setTimeout(() => {
        retryWakeupTimeout = null;
        void runSyncCoordinator('retry_deadline');
    }, delay);
}

async function suspendForAccessSessionExpiry(error: AccessSessionExpiredError): Promise<void> {
    if (synchronizationSuspended) return;
    synchronizationSuspended = true;
    suspendedForAccessExpiry = true;
    syncRequestedWhileRunning = false;
    clearRetryWakeup();
    if (uploadDebounceTimeout) clearTimeout(uploadDebounceTimeout);
    uploadDebounceTimeout = null;
    realtimeHealthy = false;
    syncStatus.isLedgerReachable = false;
    setSyncError(error);
    await closeRealtime();
    requestAccessReauthentication();
}

function probeAccessAfterRealtimeFailure(): void {
    if (accessProbeInFlight || synchronizationSuspended || !syncStatus.isOnline) return;
    if (!pageVisible()) return;
    accessProbeInFlight = true;
    void getLedgerClient().getSession()
        .catch(async (error) => {
            if (error instanceof AccessSessionExpiredError) {
                await suspendForAccessSessionExpiry(error);
            }
        })
        .finally(() => {
            accessProbeInFlight = false;
        });
}

function scheduleRealtimeHealthRecovery(): void {
    if (realtimeStopRequested || logTransitionActive || synchronizationSuspended || realtimeHealthTimeout
        || !syncStatus.isOnline || !pageVisible()) return;
    realtimeHealthTimeout = setTimeout(() => {
        realtimeHealthTimeout = null;
        if (!realtimeHealthy) {
            void runSyncCoordinator('ws_error').finally(() => {
                if (!realtimeHealthy) scheduleRealtimeHealthRecovery();
            });
        }
    }, REALTIME_HEALTH_RECOVERY_MS);
}

function clearRealtimeHealthRecovery(): void {
    if (realtimeHealthTimeout) clearTimeout(realtimeHealthTimeout);
    realtimeHealthTimeout = null;
}

export async function loadStoredLogSnapshot(
    logId: string | null,
    storedEvents: StoredEvent[],
): Promise<void> {
    if (!logId) {
        const active = await getActiveContext();
        if (active) await clearActiveProjections();
        await deactivateLogContext();
        syncStatus.logId = null;
        syncStatus.tenantId = null;
        syncStatus.lastSyncedAt = null;
        syncStatus.hasCompletedSync = false;
        syncStatus.isLedgerReachable = null;
        await updatePendingCount();
        notifyEventsChanged();
        return;
    }

    await activateLogContext(logId);
    syncStatus.hasCompletedSync = false;
    syncStatus.isLedgerReachable = null;
    const context = await requireActiveContext();
    if (storedEvents.length > 0) await handleIncomingStoredEvents(storedEvents);
    // A new fork copies its shared history from the source on this device instead of downloading it again.
    const seeded = storedEvents.length === 0 && await seedForkFromSource(context);
    // A log whose projections are current (rebuilt under this build, kept up by ingestion since) opens as it is.
    if (seeded || storedEvents.length > 0 || !await projectionsCurrent(context)) {
        await rebuildReadModel();
    } else {
        // The registry of runtime-defined entities is per tab and per log.
        await loadDynamicEntityTypes();
    }
    // Route invalidation reads through the active target. Activate the rebuilt
    // log first so a guarded log transition cannot deadlock waiting on itself.
    await activateCurrentReadTarget();
    syncStatus.lastSyncedAt = null;
    await updatePendingCount();
    markRefresh('all');
    await syncRefreshQueue.flush();
    clearSyncError();
}

/** Fewer retained local facts than this are not worth a baseline install on an up-to-date device. */
const ADOPT_MIN_SURPLUS = 256;
/**
 * A device behind a snapshot downloads what it missed while that is under this share of the snapshot's rows: the
 * snapshot is downloaded whole and rebuilds every record, however little changed.
 */
const GAP_DOWNLOAD_SHARE = 0.25;
/** A download at least this large refreshes the query planner's statistics afterwards. */
const LARGE_DOWNLOAD_EVENTS = 2_048;

/**
 * Local replay directives the baseline cannot stand in for: one still waiting to upload, or one accepted after the
 * snapshot that reaches back into history the snapshot folds away. Directives the snapshot already includes do not
 * matter; installing it replaces them.
 */
async function localDirectivesBlockBaseline(context: { tenantId: string; logId: string }, through: number): Promise<boolean> {
    const rows = await db.selectFrom('raw_events').select(['type', 'payload', 'log_version'])
        .where('tenant_id', '=', context.tenantId).where('log_id', '=', context.logId)
        .where('type', 'in', [...REPLAY_DIRECTIVES])
        .where(eb => eb.or([eb('log_version', 'is', null), eb('log_version', '>', through)])).execute();
    if (rows.some(row => row.log_version === null)) return true;
    return rows.length > 0 && await directivesReachBehind(context, through, rows);
}

/** Ledger's maintenance state (snapshots) changes rarely; ask for it at most this often per log. */
const MAINTENANCE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const maintenanceCheckedAt = new Map<string, number>();

/** Kept in `schema_meta` too, so a reload within the hour does not ask again. */
function maintenanceCheckKey(context: { tenantId: string; logId: string }): string {
    return `maintenance-checked:${context.tenantId}:${context.logId}`;
}

async function lastMaintenanceCheck(context: { tenantId: string; logId: string }): Promise<number> {
    const remembered = maintenanceCheckedAt.get(maintenanceCheckKey(context));
    if (remembered !== undefined) return remembered;
    const stored = await db.selectFrom('schema_meta').select('value')
        .where('key', '=', maintenanceCheckKey(context)).executeTakeFirst();
    const checkedAt = Number(stored?.value ?? 0) || 0;
    maintenanceCheckedAt.set(maintenanceCheckKey(context), checkedAt);
    return checkedAt;
}

async function recordMaintenanceCheck(context: { tenantId: string; logId: string }): Promise<void> {
    const now = Date.now();
    maintenanceCheckedAt.set(maintenanceCheckKey(context), now);
    const value = String(now);
    await db.insertInto('schema_meta').values({ key: maintenanceCheckKey(context), value })
        .onConflict((conflict) => conflict.column('key').doUpdateSet({ value })).execute();
}

async function maintenanceDue(context: { tenantId: string; logId: string }, cursor: number): Promise<boolean> {
    if (cursor === 0) return true;
    const age = Date.now() - await lastMaintenanceCheck(context);
    // A clock correction must not suppress maintenance until a future timestamp.
    return !Number.isFinite(age) || age < 0 || age >= MAINTENANCE_CHECK_INTERVAL_MS;
}

async function download(options: { checkMaintenance?: boolean } = {}): Promise<number> {
    return withTiming('sync', 'download', async () => {
        const logId = await ensureSelectedContext();
        const context = await requireActiveContext();
        let cursor = await getLocalHeadVersion(context);
        // The launch's first download is the one that shows how it started (developer page, Launch history).
        const firstOfLaunch = launch.claimFirstDownload();
        if (firstOfLaunch) launch.note({ logVersionAtStart: warmReplay?.cursor ?? cursor });
        // A new device, a socket sent back to HTTP (possibly below an archived prefix), or an hour since the last
        // look: only then does a download ask whether a newer snapshot exists.
        const due = options.checkMaintenance || await maintenanceDue(context, cursor);
        await assertActiveScope(context);
        const maintenance = due ? await getLedgerClient().getLogMaintenance(logId) : null;
        await assertActiveScope(context);
        if (due) await recordMaintenanceCheck(context);
        let installedBaseline = false;
        const checkpoint = maintenance?.checkpoint;
        const baseline = checkpoint ? await baselineVersion(context) : 0;
        // What an install stores: finished records where the snapshot has them, otherwise the events behind them.
        const snapshotRows = checkpoint?.records?.count ?? checkpoint?.eventCount ?? 0;
        // Ledger serves archived events too, so a short gap never needs the snapshot. Past that, adopt a newer snapshot
        // even when this device is caught up, so its accepted prefix shrinks to it, but only when that saves real work.
        // Accepted versions have no gaps, so the events the snapshot would replace here need no counting.
        if (checkpoint && baseline < checkpoint.throughVersion
            && (cursor === 0 || checkpoint.throughVersion - cursor > snapshotRows * GAP_DOWNLOAD_SHARE
                || checkpoint.throughVersion - baseline > snapshotRows + ADOPT_MIN_SURPLUS)
            && !await localDirectivesBlockBaseline(context, checkpoint.throughVersion)) {
            const installStarted = performance.now();
            const reachedFrom = cursor;
            await installBaseline(checkpoint, context);
            installedBaseline = true;
            cursor = await getLocalHeadVersion(context);
            if (firstOfLaunch) {
                launch.step('Snapshot install + rebuild', installStarted);
                if (reachedFrom === 0) launch.path('full-download', `The local database had no events, so the snapshot through v${checkpoint.throughVersion} and everything after it were downloaded and projected.`);
                else launch.path('snapshot-install', `The Ledger had a newer snapshot (through v${checkpoint.throughVersion}) than this device's baseline, and the device was at v${reachedFrom}, so it installed the snapshot and rebuilt every projection.`);
            }
        }
        let downloaded = 0;
        const downloadedTypes = new Set<string>();
        const pagesStarted = performance.now();
        // While a full page is projected, the next one is already on its way; it is used only when projection ended
        // exactly where the prefetch started.
        let prefetched: { after: number; page: Promise<StoredEvent[]> } | null = null;
        while (true) {
            await assertActiveScope(context);
            const storedEvents: StoredEvent[] = prefetched?.after === cursor
                ? await prefetched.page
                : await getLedgerClient().getEventPage(logId, cursor, 512);
            prefetched = null;
            await assertActiveScope(context);
            if (storedEvents.length === 0) break;
            if (storedEvents.length === 512) {
                const after: number = storedEvents.at(-1)!.version;
                const page = getLedgerClient().getEventPage(logId, after, 512);
                void page.catch(() => undefined);
                prefetched = { after, page };
            }
            await handleIncomingStoredEvents(storedEvents, {}, context);
            const next = await getLocalHeadVersion(context);
            if (next <= cursor || next < storedEvents.at(-1)!.version) throw new Error('Ledger download did not fill the next event-log position');
            cursor = next;
            downloaded += storedEvents.length;
            for (const event of storedEvents) downloadedTypes.add(event.type);
            eventSocket?.acknowledge(cursor);
            if (storedEvents.length < 512) break;
        }
        const recovery = recoveryHeads.get(scopeKey(context));
        if (recovery) {
            // A cursor ahead of Ledger must never be repaired by dropping local data.
            const head = recovery.cursorAhead ? (await getLedgerClient().getLog(logId)).headVersion : recovery.head;
            await assertActiveScope(context);
            if (recovery.cursorAhead && cursor > head) throw new Error('Local history is ahead of Ledger');
            const required = Math.max(head, recovery.head);
            if (cursor < required) throw new Error(`Ledger replay stopped at ${cursor} before the reported head ${required}`);
            if (recoveryHeads.get(scopeKey(context)) === recovery) recoveryHeads.delete(scopeKey(context));
        }
        catchUpRevision += 1;
        caughtUpScope = scopeKey({ tenantId: context.tenantId, logId });
        if (firstOfLaunch) {
            if (downloaded > 0) launch.step(`Download ${downloaded} events`, pagesStarted);
            if (!installedBaseline && cursor > 0 && launch.record.logVersionAtStart === 0) {
                launch.path('full-download', `The local database had no events, so all ${downloaded} were downloaded.`);
            }
            launch.note({ downloaded: downloaded + (warmReplay?.received ?? 0) });
            launch.finish();
        }
        // A large catch-up changes table sizes the most; give the planner current statistics.
        if (installedBaseline || downloaded >= LARGE_DOWNLOAD_EVENTS) await refreshQueryStatistics();
        // Build Log history's index in the background, so opening the panel does not wait for it.
        whenIdle(() => void ensureHistoryIndex((query) => query.execute(db), context)
            .catch((error) => console.warn('[Sync] Could not prepare Log history', error)));
        if (downloaded === 0 && !installedBaseline) return 0;
        await addSyncLogEntry('download', installedBaseline ? `Loaded snapshot and ${downloaded} events` : `Downloaded ${downloaded} events`, `Through version ${cursor}`);
        // A snapshot replaces the read model wholesale; otherwise only pages showing what arrived refresh.
        markRefresh(installedBaseline ? 'all' : downloadedTypes);
        await syncRefreshQueue.flush();
        announceChange('ingest', installedBaseline ? undefined : downloadedTypes);
        return downloaded;
    });
}

async function currentVersionsFor(events: PendingBatchEvent[]): Promise<Map<string, number>> {
    const versions = new Map<string, number>();
    const entityIds = [...new Set(events.map((event) => event.entityId))];
    if (entityIds.length === 0) return versions;
    const context = await requireActiveContext();
    // One read per chunk instead of one per entity; SQLite's default variable limit is far above the chunk.
    for (let start = 0; start < entityIds.length; start += 500) {
        const rows = await db.selectFrom('entity_versions')
            .select(['entity_id', 'current_version'])
            .where('tenant_id', '=', context.tenantId)
            .where('log_id', '=', context.logId)
            .where('entity_id', 'in', entityIds.slice(start, start + 500))
            .execute();
        for (const row of rows) if (row.current_version !== null) versions.set(row.entity_id, row.current_version);
    }
    return versions;
}

async function restoreConflictHistory(context: ActiveContext, entityId: string, base: number): Promise<void> {
    const claim = await db.selectFrom('checkpoint_claims').select('current_version')
        .where('tenant_id', '=', context.tenantId).where('log_id', '=', context.logId)
        .where('entity_id', '=', entityId).where('current_version', '>', base).executeTakeFirst();
    if (claim) await loadArchivedHistory(context);
}

async function prepareNextOperation(
    rebaseCount = 0,
    chained: ReadonlyMap<string, number> = new Map(),
    included: readonly string[] = [],
): Promise<DurableOperation | null> {
    const context = await requireActiveContext();
    for (;;) {
        const batch = await getNextPendingBatch(included);
        if (!batch) return null;
        const versions = await currentVersionsFor(batch.events);
        const observed = batch.observed;
        if (batch.events.length > MAX_BATCH_SIZE) {
            const request = appendEventsForBatch(batch.events, versions, crypto.randomUUID());
            await persistOperation(batch.id, request, rebaseCount, context, {
                code: 'batch_too_large', message: `This action exceeds Ledger's ${MAX_BATCH_SIZE}-event limit.`,
            });
            continue;
        }
        if (observed) {
            const clashes: EntityClash[] = [];
            for (const [entityId, current] of versions) {
                const base = observed[entityId];
                if (base === undefined || base >= current) continue;
                await restoreConflictHistory(context, entityId, base);
                const mine = batch.events.filter(event => event.entityId === entityId);
                const theirs = await getAcceptedEntityEdits(entityId, base, mine[0]!.localSequence);
                clashes.push(...findClashes(entityId, mine, theirs));
            }
            if (clashes.length > 0) {
                const bases = new Map(Object.entries(observed).filter(([, version]) => version > 0));
                await persistOperation(batch.id, prepareAppendRequest(batch.events, bases), rebaseCount, context, {
                    code: 'edit_conflict', message: describeClashes(clashes), clashes,
                });
                continue;
            }
        }
        // Earlier requests in the same transmitted batch count as accepted before this one.
        for (const [entityId, version] of chained) versions.set(entityId, version);
        const request = prepareAppendRequest(batch.events, versions);
        if (await getLedgerClient().getActionMetadataSupport()) request.actionId = batch.events[0]!.id;
        return persistOperation(batch.id, request, rebaseCount, context);
    }
}

type OperationResult = 'synced' | 'continue';

/** Automatic merges attempted for one batch while other devices keep writing. */
const MAX_AUTOMATIC_REBASES = 5;

/**
 * What of this batch's edits clashes with edits other devices had accepted for
 * the same records since the versions the batch was prepared against.
 */
async function findBatchClashes(context: ActiveContext, operation: DurableOperation): Promise<EntityClash[]> {
    const byEntity = new Map<string, DurableOperation['request']['events']>();
    for (const event of operation.request.events) {
        byEntity.set(event.entityId, [...byEntity.get(event.entityId) ?? [], event]);
    }
    const clashes: EntityClash[] = [];
    for (const [entityId, events] of byEntity) {
        const base = events[0]?.baseEntityVersion;
        // A record this batch creates has no history to clash with.
        if (base === undefined || base === null) continue;
        await restoreConflictHistory(context, entityId, base);
        const theirs = await getAcceptedEntityEdits(entityId, base);
        if (theirs.length === 0) continue;
        const mine = events.map((event) => ({ type: event.type, payload: event.payload }));
        clashes.push(...findClashes(entityId, mine, theirs));
    }
    return clashes;
}

/** Show the records a local batch's change recomputed; without them (`null`) the whole read model is rebuilt. */
async function refreshAfterBatchChange(reprojected: string[] | null): Promise<void> {
    if (!reprojected) return rebuildReadModel();
    markRefresh(reprojected);
    scheduleRealtimeInvalidation();
    announceChange('ingest', reprojected);
}

/**
 * Send one operation, or apply the answer a batched append already got for it (`answer`), with the same handling
 * either way.
 */
async function executeOperation(context: ActiveContext, operation: DurableOperation, answer?: AppendEventsResponse | Error): Promise<OperationResult> {
    const { logId } = context;
    await assertActiveScope(context);
    await markOperationSyncing(operation.id);
    let accepted = false;
    let applied = false;
    try {
        if (answer instanceof Error) throw answer;
        const response = answer ?? await getLedgerClient().appendEvents(logId, operation.request);
        accepted = true;
        // An append response contains only this request's events, not intervening
        // writes from other devices. Ingest/re-project it, then catch up any gap.
        // The accepted events, their projection and the operation's synced state commit in one transaction.
        await assertActiveScope(context);
        await handleIncomingStoredEvents(response.events, {
            inTransaction: (tx) => markOperationSyncedIn(tx, context, operation),
        }, context);
        applied = true;
        const through = await getLocalHeadVersion(context);
        eventSocket?.acknowledge(through);
        if (through < response.newVersion) {
            rememberGap(scopeKey(context), response.newVersion);
            await download();
        }
        if (realtimeHealthy) confirmSync();
        await addSyncLogEntry('upload', `Uploaded ${response.events.length} events`, `requestId: ${operation.requestId}`);
        announceChange('ingest', response.events.map((event) => event.type));
        return 'synced';
    } catch (error) {
        await assertActiveScope(context);
        const message = error instanceof Error ? error.message : String(error);
        if (accepted) {
            if (!applied) await markOperationFailed(operation, 'local_apply_failed', message);
            throw error; // An accepted append must never become a rejected local action.
        }
        if (operation.request.expectedLogVersion !== undefined && error instanceof LedgerServiceError
            && (error.code === 'stale_restore_preview' || error instanceof VersionConflictError)) {
            await rejectBatch(operation, 'stale_restore_preview', 'The log changed. Preview the restore again.');
            return 'continue';
        }
        if (error instanceof VersionConflictError) {
            // The other devices' events are needed to tell a merge from a clash.
            await download();
            const clashes = await findBatchClashes(context, operation);
            if (clashes.length > 0) {
                await parkOperationForConflict(operation, clashes);
                return 'continue';
            }
            if (operation.rebaseCount >= MAX_AUTOMATIC_REBASES) {
                await markOperationFailed(operation, error.code ?? 'entity_conflict', message, true);
                return 'continue';
            }
            // Different fields, or the same values: send the batch again on top.
            await refreshAfterBatchChange(await supersedeOperation(operation));
            await prepareNextOperation(operation.rebaseCount + 1);
            return 'continue';
        }
        // A retry cannot change these answers, so park the batch now instead
        // of spending its retries on a guaranteed conflict.
        const alreadyAccepted = error instanceof LedgerServiceError && error.statusCode === 409
            && (error.code === 'event_already_accepted' || error.code === 'action_already_accepted');
        if (error instanceof EntityVersionChainError || error instanceof IdempotencyMismatchError || alreadyAccepted) {
            await markOperationFailed(operation, error.code ?? 'sync_invariant', message, true);
            return 'continue';
        }
        const moved = movedDestination(error);
        if (moved) {
            // Not a bad change: the workspace lives elsewhere now. Keep the request, stop sending, tell the person.
            await markWorkspaceMoved(moved.destination);
            await markOperationFailed(operation, 'tenant_moved', message, false);
            throw error;
        }
        if (error instanceof AccessSessionExpiredError) {
            // The operation remains in its durable, retryable state. Access
            // expiry is not a bad local change and must not require repair
            // after the user signs in again.
            throw error;
        }
        if (error instanceof AuthenticationError || error instanceof NotFoundError) {
            await markOperationFailed(operation, error.code ?? 'client_error', message, true);
            throw error;
        }
        if (error instanceof LedgerServiceError && [400, 422].includes(error.statusCode ?? 0)) {
            await refreshAfterBatchChange(await rejectBatch(operation, error.code ?? 'invalid_event_envelope', message));
            return 'continue';
        }
        // Ledger being unreachable never needs a person; any other answer
        // would repeat on every attempt, so park it now.
        await markOperationFailed(
            operation,
            error instanceof LedgerServiceError ? error.code ?? 'ledger_error' : 'network_error',
            message,
            !isTransientSyncFailure(error),
        );
        throw error instanceof Error ? error : new Error(message);
    }
}

/** At most this many operations, and about this many request bytes, go in one batched append. */
const APPEND_BATCH_OPERATIONS = 32;
const APPEND_BATCH_BYTES = 512 * 1024;

/** The entity versions an append leaves if Ledger accepts it, added to `versions`. */
function chainVersions(versions: Map<string, number>, request: AppendEventsRequest): void {
    for (const event of request.events) {
        const base = event.baseEntityVersion ?? versions.get(event.entityId);
        versions.set(event.entityId, (base ?? 0) + 1);
    }
}

/**
 * The operations to send with this one: further waiting batches, prepared now on the versions the earlier ones will
 * leave. Only when Ledger accepts batched appends, and never with a restore (it needs the log exactly as previewed).
 */
async function collectAppendBatch(first: DurableOperation): Promise<DurableOperation[]> {
    const batch = [first];
    if (first.request.expectedLogVersion !== undefined) return batch;
    if (!await getLedgerClient().getAppendBatchSupport()) return batch;
    const versions = new Map<string, number>();
    chainVersions(versions, first.request);
    let bytes = JSON.stringify(first.request).length;
    while (batch.length < APPEND_BATCH_OPERATIONS && bytes < APPEND_BATCH_BYTES) {
        const next = await prepareNextOperation(0, versions, batch.map(operation => operation.batchId));
        if (!next) break;
        batch.push(next);
        chainVersions(versions, next.request);
        bytes += JSON.stringify(next.request).length;
    }
    return batch;
}

/** Send several operations in one request and apply each answer in order; stop where Ledger stopped. */
async function executeOperationBatch(context: ActiveContext, batch: DurableOperation[]): Promise<OperationResult> {
    const { logId } = context;
    await assertActiveScope(context);
    let answers: Awaited<ReturnType<ReturnType<typeof getLedgerClient>['appendEventBatches']>>;
    try {
        answers = await getLedgerClient().appendEventBatches(logId, batch.map((operation) => operation.request));
    } catch (error) {
        // No answer at all (network, server fault): the first operation takes the failure; the others stay queued
        // and are resent unchanged, where Ledger replays anything it had accepted.
        return executeOperation(context, batch[0]!, error instanceof Error ? error : new Error(String(error)));
    }
    for (const [index, operation] of batch.entries()) {
        const answer = answers[index];
        if (!answer) break; // Not tried: it stays queued for the next pass.
        const result = await executeOperation(context, operation, answer.ok ? answer.response : answer.error);
        if (result !== 'synced') return result;
    }
    return 'synced';
}

async function drainDurableOutbox(): Promise<void> {
    // A moved workspace keeps its queue for export; sending would only repeat the 410.
    if (movedWorkspace.value) return;
    const context = await requireActiveContext();
    const acquired = await withExclusiveSyncLock(
        `stor:outbox:${context.tenantId}:${context.logId}`,
        async () => {
            let logged = false;
            while (!logTransitionActive) {
                const operation = await getReadyOperation() ?? await prepareNextOperation();
                if (!operation) break;
                if (!logged) await addSyncLogEntry('drain', 'Draining durable outbox');
                logged = true;
                const batch = await collectAppendBatch(operation);
                if (batch.length > 1) await executeOperationBatch(context, batch);
                else await executeOperation(context, operation);
            }
        },
    );
    // The cycle refreshes pending counts once when it ends (sync()).
    await scheduleRetryWakeup();
    if (!acquired && !retryWakeupTimeout && syncStatus.isOnline) {
        retryWakeupTimeout = setTimeout(() => {
            retryWakeupTimeout = null;
            void runSyncCoordinator('retry_deadline');
        }, RETRY_BASE_DELAY_MS);
    }
}

/**
 * Applies every event delivered since the last drain in one ingestion, so a
 * batch appended elsewhere costs one transaction instead of one per event.
 */
async function handleRealtimeEvents(): Promise<void> {
    const delivered = pendingRealtimeEvents.splice(0).sort((a, b) => a.version - b.version);
    const socket = eventSocket;
    if (!socket) return;
    try {
        const localHead = await getLocalHeadVersion();
        let head = localHead;
        const batch: StoredEvent[] = [];
        for (const storedEvent of delivered) {
            const disposition = classifyRealtimeVersion(head, storedEvent.version);
            if (disposition === 'duplicate') continue;
            if (disposition === 'resynchronize') {
                await resynchronizeRealtime(delivered.at(-1)!.version, 'gap_too_large');
                return;
            }
            batch.push(storedEvent);
            head = storedEvent.version;
        }
        if (batch.length === 0) {
            eventSocket?.acknowledge(localHead);
            return;
        }
        await handleIncomingStoredEvents(batch);
        eventSocket?.acknowledge(await getLocalHeadVersion());
        if (warmReplay) warmReplay.received += batch.length;
        // An intermediate replay batch proves connectivity, not that replay is complete.
        if (socket === eventSocket && realtimeHealthy) confirmSync();
        const last = batch.at(-1)!;
        await addSyncLogEntry('ws_receive', batch.length === 1
            ? `Received event v${last.version}: ${last.type}`
            : `Received ${batch.length} events through v${last.version}`);
        const types = batch.map((event) => event.type);
        markRefresh(types);
        scheduleRealtimeInvalidation();
        announceChange('ingest', types);
    } catch (error) {
        setSyncError(error);
        restartRealtimeAfterFailure(socket);
        await addSyncLogEntry('error', 'Failed to process WebSocket event', error instanceof Error ? error.message : String(error));
    }
}

function enqueueRealtimeEvent(storedEvent: StoredEvent): void {
    pendingRealtimeEvents.push(storedEvent);
    // A drain is already queued; it takes every event delivered before it runs.
    if (pendingRealtimeEvents.length > 1) return;
    void realtimeEventQueue
        .enqueue(handleRealtimeEvents)
        .catch((error) => {
            void addSyncLogEntry(
                'error',
                'Failed to process queued WebSocket event',
                error instanceof Error ? error.message : String(error),
            );
            setSyncError(error);
        });
}

async function handleRealtimeReady(socket: NonNullable<typeof eventSocket>, headVersion: number): Promise<void> {
    const context = await requireActiveContext();
    const localHead = await getLocalHeadVersion(context);
    if (socket !== eventSocket || !socket.isReady()) return;
    const recovery = recoveryHeads.get(scopeKey(context));
    if (localHead < headVersion || recovery) {
        await resynchronizeRealtime(headVersion, 'gap_too_large');
        return;
    }
    socket.acknowledge(localHead);
    realtimeHealthy = true;
    clearRealtimeHealthRecovery();
    if (warmReplay && launch.claimFirstDownload()) {
        launch.note({ logVersionAtStart: warmReplay.cursor, downloaded: warmReplay.received });
        launch.finish();
    }
    confirmSync();
    await addSyncLogEntry('ws_ready', `WebSocket ready at version ${headVersion}`);
}

function restartRealtimeAfterFailure(socket: typeof eventSocket): void {
    if (!socket || socket !== eventSocket) return;
    realtimeHealthy = false;
    eventSocket = null;
    socket.close();
    finishWarmReplay();
    if (!logTransitionActive) scheduleRealtimeHealthRecovery();
}

function rememberGap(scope: string, head: number, cursorAhead = false): void {
    const previous = recoveryHeads.get(scope);
    syncStatus.hasCompletedSync = false;
    recoveryHeads.set(scope, {
        head: Math.max(head, previous?.head ?? 0),
        cursorAhead: cursorAhead || !!previous?.cursorAhead,
    });
}

async function resynchronizeRealtime(
    headVersion: number,
    reason: import('../ledger/socket.js').SocketResyncReason,
): Promise<void> {
    const socket = eventSocket;
    if (!socket) return;
    realtimeHealthy = false;
    syncStatus.hasCompletedSync = false;
    socket.pause();
    await addSyncLogEntry('ws_resync', `Resynchronizing through version ${headVersion}`, reason);
    try {
        const scope = scopeKey(await requireActiveContext());
        rememberGap(scope, headVersion, reason === 'cursor_ahead');
        await download({ checkMaintenance: true });
        const localHead = await getLocalHeadVersion();
        if (socket !== eventSocket) return;
        confirmSync();
        socket.resetAfterVersion(localHead);
        if (!realtimeStopRequested && syncStatus.isOnline && pageVisible()) await socket.open();
    } catch (error) {
        setSyncError(error);
        restartRealtimeAfterFailure(socket);
    }
}

async function initializeRealtime(catchUpScope: string | null = null): Promise<void> {
    if (!loadLedgerConfig().enableRealtime) return;
    await ensureSelectedContext();
    const context = await requireActiveContext();
    const key = scopeKey(context);
    if (releaseRealtimeLeaseLock && realtimeLeaseKey === key) {
        // Already ours or queued behind another tab; retry a connection that
        // failed to open.
        if (realtimeLeaseAcquired) await openRealtime(catchUpScope);
        return;
    }
    releaseRealtimeLease();
    const generation = ++realtimeGeneration;
    realtimeLeaseKey = key;
    releaseRealtimeLeaseLock = holdTabLock(realtimeLockName(context), async () => {
        if (generation !== realtimeGeneration) return;
        realtimeLeaseAcquired = true;
        try {
            await openRealtime(catchUpScope);
        } catch (error) {
            setSyncError(error);
            fallBackFromWarmSocket();
            scheduleRealtimeHealthRecovery();
        }
    });
}

function releaseRealtimeLease(): void {
    realtimeGeneration += 1;
    releaseRealtimeLeaseLock?.();
    releaseRealtimeLeaseLock = null;
    realtimeLeaseKey = null;
    realtimeLeaseAcquired = false;
}

async function openRealtime(catchUpScope: string | null = null): Promise<void> {
    if (eventSocket || openingRealtime || logTransitionActive) return;
    const generation = realtimeGeneration;
    openingRealtime = (async () => {
        const logId = await ensureSelectedContext();
        // A completed coordinator catch-up already supplies this scope's cursor.
        // Ordered socket replay covers the connection gap; oversized gaps still
        // return to HTTP through resynchronizeRealtime.
        const scope = scopeKey(await requireActiveContext());
        const warm = warmReplay?.scope === scope && !warmReplay.fallback;
        if (catchUpScope !== scope && !warm) await download();
        await getLedgerClient().getWorkspaceRestoreSupport();
        // The lease may have been given up while this was waiting on the network.
        if (generation !== realtimeGeneration) return;
        await connectRealtime(logId, generation);
    })();
    try {
        await openingRealtime;
    } finally {
        openingRealtime = null;
    }
    // A newer lease may have been granted while this one was opening.
    if (generation !== realtimeGeneration && realtimeLeaseAcquired && !eventSocket) await openRealtime();
}

async function connectRealtime(logId: string, generation: number): Promise<void> {
    const socket = getLedgerClient().createEventSocket(logId, await getLocalHeadVersion());
    if (generation !== realtimeGeneration) return;
    eventSocket = socket;
    if (warmReplay) clearTimeout(warmReplay.leaseDeadline);
    socket.on('open', () => {
        if (socket === eventSocket) syncStatus.isLedgerReachable = true;
    });
    socket.on('event', (event) => {
        if (socket === eventSocket) enqueueRealtimeEvent(event);
    });
    socket.on('ready', (headVersion) => {
        void realtimeEventQueue.enqueue(() => handleRealtimeReady(socket, headVersion)).catch((error) => {
            restartRealtimeAfterFailure(socket);
            setSyncError(error);
        });
    });
    socket.on('resync_required', (headVersion, reason) => {
        void realtimeEventQueue
            .enqueue(async () => {
                if (socket === eventSocket) await resynchronizeRealtime(headVersion, reason);
            })
            .catch(setSyncError);
    });
    socket.on('error', (error: Error) => {
        if (socket !== eventSocket) return;
        syncStatus.hasCompletedSync = false;
        realtimeHealthy = false;
        fallBackFromWarmSocket();
        syncStatus.isLedgerReachable = false;
        void addSyncLogEntry('ws_error', 'WebSocket error', error.message);
        probeAccessAfterRealtimeFailure();
        scheduleRealtimeHealthRecovery();
    });
    socket.on('close', () => {
        if (socket !== eventSocket) return;
        syncStatus.hasCompletedSync = false;
        realtimeHealthy = false;
        fallBackFromWarmSocket();
        void addSyncLogEntry('ws_close', 'WebSocket disconnected');
        if (!realtimeStopRequested) {
            probeAccessAfterRealtimeFailure();
            scheduleRealtimeHealthRecovery();
        }
    });
    await socket.open();
    if (generation !== realtimeGeneration && eventSocket === socket) await closeSocket();
}

async function closeRealtime(): Promise<void> {
    wakeCycle = null;
    finishWarmReplay();
    clearRealtimeHealthRecovery();
    releaseRealtimeLease();
    await closeSocket();
}

async function closeSocket(): Promise<void> {
    if (!eventSocket) return;
    const socket = eventSocket;
    eventSocket = null;
    realtimeStopRequested = true;
    realtimeHealthy = false;
    clearRealtimeHealthRecovery();
    socket.close();
    await realtimeEventQueue.idle();
    realtimeStopRequested = false;
}

/** A follower can wait indefinitely for the realtime lease. Give it its own HTTP check
 * if it cannot start a socket promptly. Once connected, EventSocket owns the deadline. */
function beginWarmReplay(scope: string, cursor: number) {
    let resolve!: () => void;
    const completion = new Promise<void>(done => { resolve = done; });
    syncStatus.hasCompletedSync = false;
    return { scope, cursor, received: 0, fallback: false, completion, resolve,
        leaseDeadline: setTimeout(fallBackFromWarmSocket, 1_000) };
}

let warmReplay: ReturnType<typeof beginWarmReplay> | null = null;

function finishWarmReplay(): void {
    if (!warmReplay) return;
    clearTimeout(warmReplay.leaseDeadline);
    warmReplay.resolve();
    warmReplay = null;
    syncStatus.isSyncing = syncInProgress;
}

function confirmSync(): void {
    if (!syncStatus.isOnline || synchronizationSuspended || logTransitionActive) return;
    if (syncStatus.tenantId && syncStatus.logId && recoveryHeads.has(scopeKey({
        tenantId: syncStatus.tenantId, logId: syncStatus.logId,
    }))) return;
    syncStatus.lastSyncedAt = new Date();
    syncStatus.hasCompletedSync = true;
    markLedgerReachable();
    finishWarmReplay();
}

function isWakeTrigger(trigger: SyncTrigger): boolean {
    return trigger === 'startup' || trigger === 'visible' || trigger === 'online';
}

/**
 * At launch or on resume, a device that already holds the log can catch up through the socket alone: it opens at the local
 * cursor, replays what is missing in order and reports ready, and falls back to HTTP when the gap is too large. That
 * saves the event-page request before the socket opens. Not when realtime is off, the device holds nothing yet, a
 * snapshot check is due, or saves wait to upload (their acknowledgement wants the log caught up first).
 */
async function warmReplayCursor(trigger: SyncTrigger, context: ActiveContext): Promise<number> {
    if (!isWakeTrigger(trigger) || syncStatus.hasError || !loadLedgerConfig().enableRealtime || !syncStatus.isOnline || !pageVisible()) return 0;
    if (eventSocket || realtimeHealthy || warmReplay || recoveryHeads.has(scopeKey(context))) return 0;
    const cursor = await getLocalHeadVersion(context);
    if (cursor === 0 || await maintenanceDue(context, cursor)) return 0;
    return await getPendingCount() === 0 ? cursor : 0;
}

/** The socket failed before a warm start's replay finished: catch up over HTTP now, not after the recovery delay. */
function fallBackFromWarmSocket(): void {
    if (!warmReplay || warmReplay.fallback) return;
    warmReplay.fallback = true;
    void runSyncCoordinator('ws_error').catch(setSyncError);
}

export async function sync(trigger: SyncTrigger = 'manual'): Promise<void> {
    if (synchronizationSuspended || logTransitionActive) return;
    if (syncInProgress) {
        syncRequestedWhileRunning = true;
        return;
    }
    const generation = realtimeGeneration;
    syncInProgress = true;
    syncStatus.isSyncing = true;
    try {
        do {
            syncRequestedWhileRunning = false;
            try {
                await withTiming('sync', 'fullSyncCycle', async () => {
                    await ensureSelectedContext();
                    const context = await requireActiveContext();
                    // One cycle per log across tabs: a tab that waits its turn
                    // finds the earlier cycle's downloads and uploads done.
                    await withTabLock(syncCycleLockName(context), async () => {
                        const cursor = await warmReplayCursor(trigger, context);
                        if (cursor) {
                            // A hide, disconnect or log switch can cancel this wake during the SQLite reads.
                            if (generation !== realtimeGeneration || !syncStatus.isOnline || !pageVisible()
                                || synchronizationSuspended || logTransitionActive) return;
                            warmReplay = beginWarmReplay(scopeKey(context), cursor);
                            return;
                        }
                        const needsDownload = trigger === 'manual' || syncStatus.hasError || !realtimeHealthy
                            || !eventSocket?.isReady() || recoveryHeads.has(scopeKey(context));
                        if (needsDownload) await download();
                        if (syncStatus.isOnline) await drainDurableOutbox();
                        if (needsDownload) confirmSync();
                        syncFailureCount = 0;
                    });
                }, { trigger });
            } catch (error) {
                if (error instanceof DOMException && error.name === 'AbortError') return;
                finishWarmReplay();
                markLedgerUnreachable(error);
                syncFailureCount = isTransientSyncFailure(error) ? syncFailureCount + 1 : 0;
                if (error instanceof AccessSessionExpiredError) {
                    await suspendForAccessSessionExpiry(error);
                    return;
                }
            }
        } while (!logTransitionActive && syncRequestedWhileRunning && syncStatus.isOnline);
    } finally {
        try {
            if (!synchronizationSuspended && !logTransitionActive) {
                await updatePendingCount();
                await scheduleRetryWakeup();
                await pruneSettledStateNowAndThen();
            }
        } finally {
            syncInProgress = false;
            syncStatus.isSyncing = warmReplay !== null;
            syncIdleWaiters.splice(0).forEach((resolve) => resolve());
            if (syncRequestedWhileRunning && !logTransitionActive && !synchronizationSuspended && syncStatus.isOnline) {
                void runSyncCoordinator('local_commit');
            }
        }
    }
}

const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
let lastPrunedAt = 0;

/** At most hourly, after a sync cycle: drop settled bookkeeping (see pruneSettledLocalState). */
async function pruneSettledStateNowAndThen(): Promise<void> {
    if (Date.now() - lastPrunedAt < PRUNE_INTERVAL_MS) return;
    lastPrunedAt = Date.now();
    try {
        await pruneSettledLocalState();
    } catch (error) {
        console.warn('[Sync] Could not prune settled local state', error);
    }
}

// Browsers can deliver visibility and online together. Share the same replay
// and its confirmation, without holding up saves, manual sync or HTTP recovery.
let wakeCycle: Promise<void> | null = null;

export async function runSyncCoordinator(trigger: SyncTrigger): Promise<void> {
    if (!isWakeTrigger(trigger) || !syncStatus.isOnline || !pageVisible()) return coordinateSync(trigger);
    if (wakeCycle) return wakeCycle;
    const cycle = coordinateSync(trigger);
    wakeCycle = cycle;
    try {
        await cycle;
    } finally {
        if (wakeCycle === cycle) wakeCycle = null;
    }
}

async function coordinateSync(trigger: SyncTrigger): Promise<void> {
    if (synchronizationSuspended || logTransitionActive) return;
    // Another tab changed the data while this one was hidden.
    if (remoteChangePending && pageVisible()) {
        scheduleRemoteRefresh();
    }
    if (!syncStatus.isOnline) {
        await updatePendingCount();
        return;
    }
    if (
        trigger !== 'manual' &&
        !pageVisible()
    ) {
        await updatePendingCount();
        clearRetryWakeup();
        return;
    }

    const generation = realtimeGeneration;
    // A previous wake may still be unwinding after the tab went offline.
    // Wait for it before opening a socket or deciding whether HTTP is needed.
    if (isWakeTrigger(trigger) && syncInProgress) {
        await new Promise<void>(resolve => syncIdleWaiters.push(resolve));
        if (generation !== realtimeGeneration || synchronizationSuspended || logTransitionActive
            || !pageVisible() || !syncStatus.isOnline) return;
    }
    const beforeCatchUp = catchUpRevision;
    await sync(trigger);
    if (!synchronizationSuspended && !logTransitionActive && generation === realtimeGeneration && pageVisible()) {
        await initializeRealtime(catchUpRevision !== beforeCatchUp && !syncStatus.hasError ? caughtUpScope : null);
        // Release the cycle lock before waiting so recovery and local saves can proceed.
        if (isWakeTrigger(trigger)) await warmReplay?.completion;
    }
}

/** `eventTypes`: what was committed, so other tabs refresh only pages showing it; left out, they refresh all. */
export function signalLocalChange(eventTypes?: Iterable<string>): void {
    const types = eventTypes ? [...eventTypes] : undefined;
    // Recently visited pages that show what was saved must not come back with what they showed before.
    forgetChangedPages(pagesAffectedBy(refreshTargetsFor(types ?? 'all')));
    notifyEventsChanged();
    void updatePendingCount();
    announceChange('commit', types);
    if (import.meta.env.VITE_E2E === '1') return;
    if (synchronizationSuspended || typeof window === 'undefined' || !syncStatus.isOnline) return;
    if (uploadDebounceTimeout) clearTimeout(uploadDebounceTimeout);
    uploadDebounceTimeout = setTimeout(() => {
        uploadDebounceTimeout = null;
        void runSyncCoordinator('local_commit');
    }, UPLOAD_DEBOUNCE_MS);
}

onLocalCommandCommitted((_result, events) => signalLocalChange(events.map((event) => event.type)));

export async function startRealtime(): Promise<void> {
    await initializeRealtime();
}

/** Finish work for the old log before a caller changes the tab's active context. */
export function withLogSyncPaused<T>(change: () => Promise<T>): Promise<T> {
    const running = logTransitionQueue.catch(() => undefined).then(async () => {
        logTransitionActive = true;
        syncFailureCount = 0;
        try {
            await stopRealtime();
            await openingRealtime?.catch(() => undefined);
            await realtimeEventQueue.idle();
            if (syncInProgress) await new Promise<void>(resolve => syncIdleWaiters.push(resolve));
            return await change();
        } finally {
            logTransitionActive = false;
        }
    });
    logTransitionQueue = running;
    return running;
}

export async function stopRealtime(): Promise<void> {
    clearRetryWakeup();
    await closeRealtime();
}

export async function shutdownSynchronization(): Promise<void> {
    synchronizationSuspended = true;
    syncRequestedWhileRunning = false;
    clearRetryWakeup();
    if (uploadDebounceTimeout) clearTimeout(uploadDebounceTimeout);
    uploadDebounceTimeout = null;
    await closeRealtime();
    if (syncInProgress) {
        await new Promise<void>((resolve) => syncIdleWaiters.push(resolve));
    }
}

export async function handleOnline(): Promise<void> {
    syncStatus.isOnline = true;
    if (suspendedForAccessExpiry && requestAccessReauthentication()) return;
    await runSyncCoordinator('online');
}

export async function handleOffline(): Promise<void> {
    syncStatus.isOnline = false;
    syncStatus.hasCompletedSync = false;
    syncStatus.isLedgerReachable = false;
    clearRetryWakeup();
    await closeRealtime();
}

export async function resetHeadVersion(): Promise<void> {
    const context = await getActiveContext();
    if (context) {
        await db.updateTable('log_sync_state').set({
            downloaded_head_version: 0,
            projected_head_version: 0,
            last_synced_at: null,
        }).where('tenant_id', '=', context.tenantId)
          .where('log_id', '=', context.logId).execute();
    }
    await delKv('log-head-version');
}


/** Await the active cycle as well as a newly requested one. */
export async function syncAndWait(): Promise<void> {
    await sync();
    if (syncInProgress) await new Promise<void>(resolve => syncIdleWaiters.push(resolve));
}
