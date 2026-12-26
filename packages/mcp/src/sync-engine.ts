/**
 * Local MCP sync and read-model engine.
 *
 * Coordinates WAL SQLite persistence, advisory inter-process sync locking,
 * snapshot baseline bootstrap, incremental Ledger delta sync with TTL caching,
 * graceful stale/expired-auth fallback, read-only SQL sandboxing, and scoped
 * `ReadModelSession` execution for module-contributed MCP tools.
 */

import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
    ENTITY_DEFINITIONS,
    getEventPrefix,
    getEventTypes,
    getPayloadKey,
    type EntityDefinition,
} from '@hearthlog/contracts/event/entity-definitions';
import { IMPLICIT_FEATURE_IDS } from '@hearthlog/contracts/features/core';
import { approvedEntitiesForFeatures } from '@hearthlog/contracts/features/registry';
import { EVENT_SCHEMAS } from '#generated/event-schemas';
import {
    CommandValidationError,
    createHeadlessEntityRegistry,
    createReadModelSession,
    DEFAULT_RETRY_POLICY,
    ingestStoredEventsWith,
    installBaselineWith,
    isAuthenticationError,
    isVersionConflictError,
    LedgerClient,
    openNodeSqliteDatabase,
    rebuildIfSchemaChangedWith,
    validateCommandEventsFor,
    visibleEventConditionFor,
    type AppendEventsRequest,
    type HeadlessEntityRegistry,
    type IncomingEvent,
    type LedgerConfig,
    type LogSummary,
    type MaterializerDeps,
    type NodeSqliteDatabase,
    type ReadModelSession,
    type ReadScope,
    type StoredEvent,
} from '@hearthlog/runtime/engine/index.js';
import type {
    CommitEventsOptions,
    CommitEventsResult,
    EventPreviewItem,
    McpEventInput,
} from '@hearthlog/sdk/mcp';
import { createAccessSafeFetch, type AuthProvider, type AuthStatus } from './auth.js';
import { withFileLock } from './lock.js';
import { executeSandboxedQuery, type SandboxQueryResult, type ScopedTableSpec } from './query-sandbox.js';

export interface McpSiteRuntimeConfig {
    readonly siteId: string;
    readonly title: string;
    readonly features: readonly string[];
    readonly dynamicEntities: boolean;
}

export interface McpSyncEngineOptions {
    readonly site: McpSiteRuntimeConfig;
    readonly auth: AuthProvider;
    readonly dbPath?: string;
    readonly defaultLogId?: string;
    readonly ttlSeconds?: number;
    readonly fetcher?: typeof fetch;
    readonly now?: () => number;
}

export interface SyncReport {
    readonly logId: string | null;
    readonly headVersion: number;
    readonly lastSyncedAt: string | null;
    readonly newEvents: number;
    readonly usedBaseline: boolean;
    readonly fromCache: boolean;
    readonly stale: boolean;
    readonly authExpired: boolean;
    readonly warning?: string;
}

export interface EntitySchemaInfo {
    readonly entityName: string;
    readonly displayName: string;
    readonly table: string;
    readonly feature: string;
    readonly isDynamic: boolean;
    readonly eventTypes: readonly string[];
    readonly columns: ReadonlyArray<{
        readonly name: string;
        readonly payloadKey: string;
        readonly type: string;
        readonly required: boolean;
        readonly default?: string | number | null;
    }>;
    readonly indexes: ReadonlyArray<{
        readonly name: string;
        readonly columns: readonly string[];
        readonly unique?: boolean;
    }>;
}

export interface HistoryQueryOptions {
    readonly logId?: string;
    readonly entityId?: string;
    readonly entityType?: string;
    readonly limit?: number;
    readonly beforeVersion?: number;
}

export interface HistoryEntry {
    readonly id: string;
    readonly version: number | null;
    readonly type: string;
    readonly entityId: string | null;
    readonly entityVersion: number | null;
    readonly timestamp: number;
    readonly actor: string | null;
    readonly actionId: string | null;
    readonly payload: unknown;
}

const LOGS_CACHE_KEY = 'mcp:logs';
const DEFAULT_LOG_KEY = 'mcp:default-log';
const DEFAULT_TTL_SECONDS = 30;
const PAGE_LIMIT = 512;
const MAX_EVENTS_PER_APPEND = 500;
const MAX_APPEND_BATCH_CHUNKS = 64;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MCP_UNDO_LOG_DDL = `
CREATE TABLE IF NOT EXISTS "mcp_undo_log" (
    "tenant_id" TEXT NOT NULL,
    "log_id" TEXT NOT NULL,
    "action_id" TEXT NOT NULL,
    "label" TEXT NOT NULL DEFAULT '',
    "created_at" TEXT NOT NULL,
    "undone_at" TEXT,
    "entries_json" TEXT NOT NULL,
    PRIMARY KEY ("tenant_id", "log_id", "action_id")
);
`;

interface UndoSnapshotEntry {
    readonly entityName: string;
    readonly prefix: string;
    readonly table: string;
    readonly id: string;
    readonly entityId: string;
    readonly beforeRow: Record<string, unknown> | null;
    lastKind: 'added' | 'updated' | 'removed';
}

export interface UndoActionResult extends CommitEventsResult {
    readonly undoneActionId: string;
    readonly source: 'mcp_undo_log' | 'history_replay';
    readonly originalLabel?: string;
}

const STATIC_DEF_BY_NAME = new Map<string, EntityDefinition>(
    ENTITY_DEFINITIONS.map((def) => [def.name, def]),
);

function deterministicUuid(seed: string): string {
    const hex = createHash('sha256').update(seed).digest('hex').slice(0, 32).split('');
    hex[12] = '4';
    hex[16] = '8';
    const joined = hex.join('');
    return `${joined.slice(0, 8)}-${joined.slice(8, 12)}-${joined.slice(12, 16)}-${joined.slice(16, 20)}-${joined.slice(20, 32)}`;
}

function toUuid(candidate?: string): string {
    if (!candidate) return randomUUID();
    const trimmed = candidate.trim();
    if (UUID_RE.test(trimmed)) return trimmed;
    return deterministicUuid(trimmed);
}

function eventKindOf(type: string): 'added' | 'updated' | 'removed' | null {
    if (type.endsWith('_ADDED')) return 'added';
    if (type.endsWith('_UPDATED')) return 'updated';
    if (type.endsWith('_REMOVED')) return 'removed';
    return null;
}

function validateAgainstEventSchema(event: { id: string; type: string; payload: Record<string, unknown> }): void {
    const schema = EVENT_SCHEMAS[event.type];
    if (!schema) return;
    if (typeof event.payload.id !== 'string' || !event.payload.id.trim()) {
        throw new CommandValidationError(`Event ${event.id} (${event.type}) requires a non-empty string id`);
    }
    if (schema.kind === 'added') {
        for (const reqKey of schema.required) {
            const val = event.payload[reqKey];
            const kind = schema.fields[reqKey];
            if (val === undefined || val === null || (kind === 'string' && val === '')) {
                throw new CommandValidationError(`Event ${event.id} (${event.type}) requires ${reqKey}`);
            }
        }
    }
    for (const [key, val] of Object.entries(event.payload)) {
        if (key === 'id' || val === undefined || val === null) continue;
        const expected = schema.fields[key];
        if (!expected) continue;
        if (expected === 'number') {
            if (typeof val !== 'number' || !Number.isFinite(val)) {
                throw new CommandValidationError(`Event ${event.id} (${event.type}) field ${key} must be a finite number`);
            }
        } else if (typeof val !== expected) {
            throw new CommandValidationError(`Event ${event.id} (${event.type}) field ${key} must be a ${expected}`);
        }
    }
}

function rowToEventPayload(row: Record<string, unknown>, def: EntityDefinition): Record<string, unknown> {
    const payload: Record<string, unknown> = { id: String(row.id) };
    for (const field of def.fields) {
        const key = getPayloadKey(field);
        const raw = row[field.name];
        if (raw === null || raw === undefined) {
            if (field.required) {
                if (field.type === 'boolean') {
                    payload[key] = Boolean(field.default ?? false);
                } else if (field.type === 'number') {
                    payload[key] = typeof field.default === 'number' ? field.default : 0;
                } else {
                    payload[key] = typeof field.default === 'string' && !field.default.includes('(') ? field.default : '';
                }
            } else {
                payload[key] = null;
            }
            continue;
        }
        if (field.type === 'boolean') {
            payload[key] = Boolean(raw);
        } else if (field.type === 'number') {
            payload[key] = typeof raw === 'number' ? raw : Number(raw);
        } else {
            payload[key] = String(raw);
        }
    }
    return payload;
}

export function defaultMcpDatabasePath(siteId: string): string {
    const xdg = process.env.XDG_DATA_HOME?.trim();
    const base = xdg || join(homedir(), '.local', 'share');
    return join(base, 'hearthlog', 'mcp', `${siteId}.sqlite`);
}

function pickPrimaryLog(logs: readonly LogSummary[]): LogSummary | null {
    const visible = logs.filter((log) => !log.hiddenAt);
    const pool = visible.length > 0 ? visible : logs;
    if (pool.length === 0) return null;
    // Prefer root logs (no source fork) and earliest created, matching the app's primary log.
    const sorted = [...pool].sort((left, right) => {
        const leftRoot = left.sourceLogId ? 1 : 0;
        const rightRoot = right.sourceLogId ? 1 : 0;
        if (leftRoot !== rightRoot) return leftRoot - rightRoot;
        return (left.createdAt ?? '').localeCompare(right.createdAt ?? '');
    });
    return sorted[0] ?? null;
}

function isOfflineOrAuthError(error: unknown): { authExpired: boolean; message: string } {
    if (isAuthenticationError(error)) {
        return { authExpired: true, message: error.message };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { authExpired: false, message };
}

export class McpSyncEngine {
    readonly site: McpSiteRuntimeConfig;
    readonly auth: AuthProvider;
    readonly dbPath: string;
    readonly lockPath: string;
    readonly ttlMs: number;
    readonly enabledFeatures: ReadonlySet<string>;
    readonly approvedEntities: ReturnType<typeof approvedEntitiesForFeatures>;

    private readonly nodeDb: NodeSqliteDatabase;
    private readonly registry: HeadlessEntityRegistry;
    private readonly client: LedgerClient;
    private readonly safeFetch: typeof fetch;
    private readonly now: () => number;
    private pinnedLogId: string | null;

    constructor(options: McpSyncEngineOptions) {
        this.site = options.site;
        this.auth = options.auth;
        this.dbPath = options.dbPath ?? defaultMcpDatabasePath(options.site.siteId);
        this.lockPath = `${this.dbPath}.sync.lock`;
        this.ttlMs = Math.max(0, Math.floor((options.ttlSeconds ?? DEFAULT_TTL_SECONDS) * 1000));
        this.now = options.now ?? Date.now;
        this.pinnedLogId = options.defaultLogId ?? null;

        this.enabledFeatures = new Set<string>([...options.site.features, ...IMPLICIT_FEATURE_IDS]);
        this.approvedEntities = approvedEntitiesForFeatures(this.enabledFeatures);

        this.nodeDb = openNodeSqliteDatabase({
            path: this.dbPath,
            approvedTables: this.approvedEntities.tables,
        });
        this.nodeDb.sqlite.exec(MCP_UNDO_LOG_DDL);
        this.registry = createHeadlessEntityRegistry({
            db: this.nodeDb.database,
            approvedEntityNames: this.approvedEntities.entityNames,
            dynamicEntities: options.site.dynamicEntities,
        });

        this.safeFetch = createAccessSafeFetch(options.fetcher ?? globalThis.fetch, () => {
            this.auth.invalidate?.();
        });
        const ledgerConfig: LedgerConfig = {
            baseUrl: options.auth.ledgerBaseUrl,
            timeout: 15_000,
            retryPolicy: { ...DEFAULT_RETRY_POLICY, maxRetries: 1, initialDelayMs: 250, maxDelayMs: 1000 },
            enableRealtime: false,
            fetcher: this.safeFetch,
            getHeaders: () => options.auth.getHeaders(),
        };
        this.client = new LedgerClient(ledgerConfig);
    }

    private materializerDeps(): MaterializerDeps {
        return {
            db: this.nodeDb.database,
            kv: this.nodeDb.kv,
            registry: this.registry,
            approvedTables: this.approvedEntities.tables,
            approvedEventPrefixes: this.approvedEntities.eventPrefixes,
            enabledFeatures: this.enabledFeatures,
            dynamicEntities: this.site.dynamicEntities,
            // Caller already holds the cross-process lock when mutating schema/baselines.
            withSchemaLock: (fn) => fn(),
            getLedgerClient: () => this.client,
        };
    }

    private async withSyncLock<T>(fn: () => Promise<T>): Promise<T> {
        if (this.dbPath === ':memory:') return fn();
        return withFileLock(this.lockPath, fn);
    }

    async close(): Promise<void> {
        await this.nodeDb.close();
    }

    async getCachedLogs(): Promise<LogSummary[]> {
        return (await this.nodeDb.kv.get<LogSummary[]>(LOGS_CACHE_KEY)) ?? [];
    }

    private async getLocalProgress(logId: string): Promise<{ headVersion: number; lastSyncedAt: string | null }> {
        const row = await this.nodeDb.database
            .selectFrom('log_sync_state')
            .select(['downloaded_head_version', 'last_synced_at'])
            .where('tenant_id', '=', this.site.siteId)
            .where('log_id', '=', logId)
            .executeTakeFirst();
        return {
            headVersion: row?.downloaded_head_version ?? 0,
            lastSyncedAt: row?.last_synced_at ?? null,
        };
    }

    private isFresh(lastSyncedAt: string | null): boolean {
        if (!lastSyncedAt || this.ttlMs === 0) return false;
        const parsed = Date.parse(lastSyncedAt);
        if (!Number.isFinite(parsed)) return false;
        return this.now() - parsed < this.ttlMs;
    }

    async resolveLogId(requestedLogId?: string): Promise<string | null> {
        if (requestedLogId) return requestedLogId;
        if (this.pinnedLogId) return this.pinnedLogId;
        const storedDefault = await this.nodeDb.kv.get<string>(DEFAULT_LOG_KEY);
        if (storedDefault) return storedDefault;
        const cached = await this.getCachedLogs();
        return pickPrimaryLog(cached)?.id ?? null;
    }

    /**
     * Ensures local SQLite is initialized and reasonably fresh for `logId`.
     * On expired OAuth or offline errors, returns `stale: true` with a clear
     * warning so read-only tools can still serve cached local data.
     */
    async ensureSynced(options: { logId?: string; force?: boolean } = {}): Promise<SyncReport> {
        const initialLogId = await this.resolveLogId(options.logId);

        if (!options.force && initialLogId) {
            const progress = await this.getLocalProgress(initialLogId);
            if (this.isFresh(progress.lastSyncedAt)) {
                await this.registry.loadDynamic({ tenantId: this.site.siteId, logId: initialLogId });
                return {
                    logId: initialLogId,
                    headVersion: progress.headVersion,
                    lastSyncedAt: progress.lastSyncedAt,
                    newEvents: 0,
                    usedBaseline: false,
                    fromCache: true,
                    stale: false,
                    authExpired: false,
                };
            }
        }

        return this.withSyncLock(async () => {
            const lockedLogId = await this.resolveLogId(options.logId);
            if (!options.force && lockedLogId) {
                const progress = await this.getLocalProgress(lockedLogId);
                if (this.isFresh(progress.lastSyncedAt)) {
                    await this.registry.loadDynamic({ tenantId: this.site.siteId, logId: lockedLogId });
                    return {
                        logId: lockedLogId,
                        headVersion: progress.headVersion,
                        lastSyncedAt: progress.lastSyncedAt,
                        newEvents: 0,
                        usedBaseline: false,
                        fromCache: true,
                        stale: false,
                        authExpired: false,
                    };
                }
            }

            const deps = this.materializerDeps();

            try {
                const logs = await this.client.listLogs();
                await this.nodeDb.kv.set(LOGS_CACHE_KEY, logs);

                let targetLogId = options.logId ?? this.pinnedLogId;
                if (!targetLogId) {
                    const primary = pickPrimaryLog(logs);
                    targetLogId = primary?.id ?? null;
                    if (targetLogId) {
                        this.pinnedLogId = targetLogId;
                        await this.nodeDb.kv.set(DEFAULT_LOG_KEY, targetLogId);
                    }
                } else if (!logs.some((log) => log.id === targetLogId)) {
                    throw new Error(`Log "${targetLogId}" was not found on Ledger.`);
                }

                if (!targetLogId) {
                    return {
                        logId: null,
                        headVersion: 0,
                        lastSyncedAt: new Date(this.now()).toISOString(),
                        newEvents: 0,
                        usedBaseline: false,
                        fromCache: false,
                        stale: false,
                        authExpired: false,
                        warning: 'No logs exist yet for this site.',
                    };
                }

                const scope = { tenantId: this.site.siteId, logId: targetLogId };
                await rebuildIfSchemaChangedWith(deps, scope);

                let progress = await this.getLocalProgress(targetLogId);
                let usedBaseline = false;
                let totalNew = 0;

                if (progress.headVersion === 0) {
                    try {
                        const maintenance = await this.client.getLogMaintenance(targetLogId);
                        if (maintenance?.checkpoint && maintenance.checkpoint.throughVersion > 0) {
                            await installBaselineWith(deps, maintenance.checkpoint, scope);
                            usedBaseline = true;
                            progress = await this.getLocalProgress(targetLogId);
                        }
                    } catch {
                        // Fall back to ordinary paged event replay if maintenance endpoint is unavailable.
                    }
                }

                let cursor = progress.headVersion;
                while (true) {
                    const page = await this.client.getEventPage(targetLogId, cursor, PAGE_LIMIT);
                    if (page.length === 0) break;
                    const ingested = await ingestStoredEventsWith(deps, scope, page);
                    totalNew += ingested.newCount;
                    cursor = page[page.length - 1]!.version;
                    if (page.length < PAGE_LIMIT) break;
                }

                const syncedAt = new Date(this.now()).toISOString();
                await this.nodeDb.database
                    .insertInto('log_sync_state')
                    .values({
                        tenant_id: scope.tenantId,
                        log_id: scope.logId,
                        downloaded_head_version: cursor,
                        projected_head_version: cursor,
                        last_synced_at: syncedAt,
                    })
                    .onConflict((oc) =>
                        oc.columns(['tenant_id', 'log_id']).doUpdateSet({
                            downloaded_head_version: cursor,
                            projected_head_version: cursor,
                            last_synced_at: syncedAt,
                        }),
                    )
                    .execute();

                await this.registry.loadDynamic(scope);

                return {
                    logId: targetLogId,
                    headVersion: cursor,
                    lastSyncedAt: syncedAt,
                    newEvents: totalNew,
                    usedBaseline,
                    fromCache: false,
                    stale: false,
                    authExpired: false,
                };
            } catch (error: unknown) {
                const { authExpired, message } = isOfflineOrAuthError(error);
                const fallbackLogId = lockedLogId;
                if (fallbackLogId) {
                    const scope = { tenantId: this.site.siteId, logId: fallbackLogId };
                    await rebuildIfSchemaChangedWith(deps, scope);
                    const progress = await this.getLocalProgress(fallbackLogId);
                    return {
                        logId: fallbackLogId,
                        headVersion: progress.headVersion,
                        lastSyncedAt: progress.lastSyncedAt,
                        newEvents: 0,
                        usedBaseline: false,
                        fromCache: true,
                        stale: true,
                        authExpired,
                        warning: authExpired
                            ? `Serving cached local data (Cloudflare Access session expired). ${this.auth.loginHint}`
                            : `Serving cached local data (offline or sync failed: ${message}).`,
                    };
                }
                return {
                    logId: null,
                    headVersion: 0,
                    lastSyncedAt: null,
                    newEvents: 0,
                    usedBaseline: false,
                    fromCache: false,
                    stale: true,
                    authExpired,
                    warning: authExpired
                        ? `Not synced yet and Cloudflare Access session is missing/expired. ${this.auth.loginHint}`
                        : `Not synced yet and could not reach Ledger (${message}).`,
                };
            }
        });
    }

    async status(logId?: string): Promise<{
        siteId: string;
        title: string;
        dbPath: string;
        auth: AuthStatus;
        logId: string | null;
        headVersion: number;
        lastSyncedAt: string | null;
        cachedLogCount: number;
        features: string[];
    }> {
        const authStatus = await this.auth.status();
        const resolvedLogId = await this.resolveLogId(logId);
        const progress = resolvedLogId ? await this.getLocalProgress(resolvedLogId) : { headVersion: 0, lastSyncedAt: null };
        const cachedLogs = await this.getCachedLogs();
        return {
            siteId: this.site.siteId,
            title: this.site.title,
            dbPath: this.dbPath,
            auth: authStatus,
            logId: resolvedLogId,
            headVersion: progress.headVersion,
            lastSyncedAt: progress.lastSyncedAt,
            cachedLogCount: cachedLogs.length,
            features: [...this.enabledFeatures].sort(),
        };
    }

    async listLogs(options: { refresh?: boolean } = {}): Promise<{ logs: LogSummary[]; stale: boolean; authExpired: boolean; warning?: string }> {
        if (options.refresh) {
            try {
                const logs = await this.client.listLogs();
                await this.nodeDb.kv.set(LOGS_CACHE_KEY, logs);
                return { logs, stale: false, authExpired: false };
            } catch (error: unknown) {
                const { authExpired, message } = isOfflineOrAuthError(error);
                const cached = await this.getCachedLogs();
                return {
                    logs: cached,
                    stale: true,
                    authExpired,
                    warning: authExpired ? this.auth.loginHint : `Could not refresh logs: ${message}`,
                };
            }
        }
        return { logs: await this.getCachedLogs(), stale: false, authExpired: false };
    }

    async getSchema(logId: string): Promise<EntitySchemaInfo[]> {
        const scope = { tenantId: this.site.siteId, logId };
        await this.registry.loadDynamic(scope);

        const staticInfo: EntitySchemaInfo[] = ENTITY_DEFINITIONS
            .filter((def: EntityDefinition) => this.approvedEntities.entityNames.has(def.name))
            .map((def: EntityDefinition) => ({
                entityName: def.name,
                displayName: def.displayName ?? def.name,
                table: def.table,
                feature: def.feature,
                isDynamic: false,
                eventTypes: getEventTypes(def),
                columns: [
                    { name: 'id', payloadKey: 'id', type: 'string', required: true },
                    ...def.fields.map((field) => ({
                        name: field.name,
                        payloadKey: getPayloadKey(field),
                        type: field.type,
                        required: Boolean(field.required),
                        ...(field.default !== undefined ? { default: field.default } : {}),
                    })),
                    { name: 'created_at', payloadKey: 'created_at', type: 'datetime', required: true },
                    { name: 'updated_at', payloadKey: 'updated_at', type: 'datetime', required: true },
                ],
                indexes: (def.indexes ?? []).map((index) => ({
                    name: index.name,
                    columns: index.columns,
                    ...(index.unique ? { unique: true } : {}),
                })),
            }));

        const dynamicRecords = await this.registry.listDynamicRecords(scope);
        const dynamicInfo: EntitySchemaInfo[] = dynamicRecords.map((record) => {
            const fields = JSON.parse(record.fields_json) as Array<{
                name: string;
                payloadKey: string;
                type: string;
                required?: boolean;
                default?: string | number | null;
            }>;
            const prefix = `${record.name.toUpperCase()}_`;
            return {
                entityName: record.name,
                displayName: record.display_name,
                table: record.table_name,
                feature: 'entities',
                isDynamic: true,
                eventTypes: [`${prefix}ADDED`, `${prefix}UPDATED`, `${prefix}REMOVED`],
                columns: [
                    { name: 'id', payloadKey: 'id', type: 'string', required: true },
                    ...fields.map((field) => ({
                        name: field.name,
                        payloadKey: field.payloadKey,
                        type: field.type,
                        required: Boolean(field.required),
                        ...(field.default !== undefined ? { default: field.default } : {}),
                    })),
                    { name: 'created_at', payloadKey: 'created_at', type: 'datetime', required: true },
                    { name: 'updated_at', payloadKey: 'updated_at', type: 'datetime', required: true },
                ],
                indexes: [],
            };
        });

        return [...staticInfo, ...dynamicInfo];
    }

    async querySql(options: {
        sql: string;
        params?: readonly unknown[];
        logId: string;
        limit?: number;
    }): Promise<SandboxQueryResult> {
        const schema = await this.getSchema(options.logId);
        const tables: ScopedTableSpec[] = schema.map((entity) => ({
            table: entity.table,
            columns: entity.columns.map((column) => column.name),
        }));

        return executeSandboxedQuery({
            dbPath: this.dbPath,
            scope: { tenantId: this.site.siteId, logId: options.logId },
            tables,
            eventPrefixes: this.approvedEntities.eventPrefixes,
            dynamicEntities: this.site.dynamicEntities,
            sql: options.sql,
            params: options.params,
            limit: options.limit,
        });
    }

    async getHistory(options: HistoryQueryOptions & { logId: string }): Promise<HistoryEntry[]> {
        const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
        let query = this.nodeDb.database
            .selectFrom('projection_events')
            .select([
                'id',
                'log_version',
                'type',
                'entity_id',
                'entity_version',
                'timestamp',
                'actor',
                'action_id',
                'payload',
            ])
            .where('tenant_id', '=', this.site.siteId)
            .where('log_id', '=', options.logId)
            .where('is_tombstoned', '=', 0)
            .where('projection_state', '=', 'effective')
            .where(visibleEventConditionFor(this.approvedEntities.eventPrefixes, this.site.dynamicEntities));

        if (options.entityId) {
            query = query.where('entity_id', '=', options.entityId);
        }
        if (options.entityType) {
            query = query.where('entity_id', 'like', `${options.entityType}:%`);
        }
        if (options.beforeVersion !== undefined) {
            query = query.where('log_version', '<', options.beforeVersion);
        }

        const rows = await query
            .orderBy('log_version', 'desc')
            .orderBy('local_sequence', 'desc')
            .limit(limit)
            .execute();

        return rows.map((row) => {
            let payload: unknown = row.payload;
            try {
                payload = JSON.parse(row.payload);
            } catch {
                // Keep raw text if malformed.
            }
            return {
                id: row.id,
                version: row.log_version,
                type: row.type,
                entityId: row.entity_id,
                entityVersion: row.entity_version,
                timestamp: row.timestamp,
                actor: row.actor,
                actionId: row.action_id,
                payload,
            };
        });
    }

    async withReadSession<T>(
        logId: string,
        fn: (session: ReadModelSession, scope: ReadScope, now: Date) => Promise<T>,
    ): Promise<T> {
        const now = new Date(this.now());
        const scope: ReadScope = { tenantId: this.site.siteId, logId };
        const session = createReadModelSession(
            this.nodeDb.database,
            {
                schema: 'main',
                scope,
                view: { effectiveNow: now.toISOString() },
            },
        );
        return fn(session, scope, now);
    }

    /**
     * Authenticated `fetch` against a `/api/...` route on the site's deployed origin,
     * reusing the active `cloudflared` / local-dev auth headers and Access expiry detection.
     */
    async gatewayFetch(path: string, init?: RequestInit): Promise<Response> {
        if (!path.startsWith('/api/') || path.startsWith('//')) {
            throw new Error(`gatewayFetch only permits site-relative "/api/..." paths (received "${path}")`);
        }
        const originUrl = new URL(this.auth.origin);
        const target = new URL(path, originUrl);
        if (target.origin !== originUrl.origin || !target.pathname.startsWith('/api/')) {
            throw new Error(`gatewayFetch refused out-of-scope URL "${target.toString()}"`);
        }
        const authHeaders = await this.auth.getHeaders();
        const headers = new Headers(init?.headers);
        for (const [key, value] of Object.entries(authHeaders)) {
            headers.set(key, value);
        }
        return this.safeFetch(target.toString(), {
            ...init,
            headers,
        });
    }

    private async pullLatestLocked(logId: string): Promise<number> {
        const deps = this.materializerDeps();
        const scope = { tenantId: this.site.siteId, logId };
        await rebuildIfSchemaChangedWith(deps, scope);
        let progress = await this.getLocalProgress(logId);
        if (progress.headVersion === 0) {
            try {
                const maintenance = await this.client.getLogMaintenance(logId);
                if (maintenance?.checkpoint && maintenance.checkpoint.throughVersion > 0) {
                    await installBaselineWith(deps, maintenance.checkpoint, scope);
                    progress = await this.getLocalProgress(logId);
                }
            } catch {
                // Fall back to paged replay if maintenance endpoint is unavailable.
            }
        }
        let cursor = progress.headVersion;
        while (true) {
            const page = await this.client.getEventPage(logId, cursor, PAGE_LIMIT);
            if (page.length === 0) break;
            await ingestStoredEventsWith(deps, scope, page);
            cursor = page[page.length - 1]!.version;
            if (page.length < PAGE_LIMIT) break;
        }
        const syncedAt = new Date(this.now()).toISOString();
        await this.nodeDb.database
            .insertInto('log_sync_state')
            .values({
                tenant_id: scope.tenantId,
                log_id: scope.logId,
                downloaded_head_version: cursor,
                projected_head_version: cursor,
                last_synced_at: syncedAt,
            })
            .onConflict((oc) =>
                oc.columns(['tenant_id', 'log_id']).doUpdateSet({
                    downloaded_head_version: cursor,
                    projected_head_version: cursor,
                    last_synced_at: syncedAt,
                }),
            )
            .execute();
        await this.registry.loadDynamic(scope);
        return cursor;
    }

    private captureUndoSnapshots(
        scope: { tenantId: string; logId: string },
        events: ReadonlyArray<{ type: string; entityId: string; payload: Record<string, unknown> }>,
    ): UndoSnapshotEntry[] {
        const byEntity = new Map<string, UndoSnapshotEntry>();
        for (const event of events) {
            const kind = eventKindOf(event.type);
            if (!kind) continue;
            const sep = event.entityId.indexOf(':');
            if (sep <= 0) continue;
            const entityName = event.entityId.slice(0, sep);
            const recordId = event.entityId.slice(sep + 1);
            const def = STATIC_DEF_BY_NAME.get(entityName);
            if (!def || !this.approvedEntities.tables.has(def.table)) continue;

            const existing = byEntity.get(event.entityId);
            if (existing) {
                existing.lastKind = kind;
                continue;
            }
            const row = this.nodeDb.sqlite
                .prepare(`SELECT * FROM "${def.table}" WHERE "tenant_id" = ? AND "log_id" = ? AND "id" = ?`)
                .get(scope.tenantId, scope.logId, recordId) as Record<string, unknown> | undefined;
            byEntity.set(event.entityId, {
                entityName,
                prefix: getEventPrefix(def),
                table: def.table,
                id: recordId,
                entityId: event.entityId,
                beforeRow: row ? { ...row } : null,
                lastKind: kind,
            });
        }
        return [...byEntity.values()];
    }

    /**
     * Online-only direct-append commit to Ledger with optimistic entity-version locking,
     * local validation, optional `dryRun` preview, immediate local SQLite materialization,
     * and local before-state capture in `mcp_undo_log`.
     */
    async commitEvents(
        options: {
            readonly logId: string;
            readonly events: readonly McpEventInput[];
            readonly recordUndo?: boolean;
        } & CommitEventsOptions,
    ): Promise<CommitEventsResult> {
        const { logId, dryRun = false } = options;
        if (options.events.length === 0) {
            throw new CommandValidationError('commitEvents requires at least one event');
        }

        return this.withSyncLock(async () => {
            const scope = { tenantId: this.site.siteId, logId };
            let headVersion = (await this.getLocalProgress(logId)).headVersion;

            if (!dryRun) {
                try {
                    headVersion = await this.pullLatestLocked(logId);
                } catch (error: unknown) {
                    const { authExpired, message } = isOfflineOrAuthError(error);
                    throw new Error(
                        authExpired
                            ? `Cannot write: Cloudflare Access session is missing or expired. ${this.auth.loginHint}`
                            : `Cannot write while offline or unable to reach Ledger: ${message}`,
                    );
                }
            } else {
                await this.registry.loadDynamic(scope);
            }

            const baseTimestamp = this.now();
            const normalized = options.events.map((event) => ({
                id: toUuid(event.id),
                type: event.type,
                timestamp: event.timestamp ?? baseTimestamp,
                payload: event.payload,
            }));

            validateCommandEventsFor(normalized, {
                features: this.enabledFeatures,
                dynamicEntities: this.site.dynamicEntities,
            });
            for (const event of normalized) {
                validateAgainstEventSchema(event);
            }

            const withEntity = normalized.map((event) => ({
                ...event,
                entityId: this.registry.extractEntityId(event),
            }));

            const uniqueEntityIds = [...new Set(withEntity.map((event) => event.entityId))];
            const versionMap = new Map<string, number>();
            for (let offset = 0; offset < uniqueEntityIds.length; offset += 400) {
                const slice = uniqueEntityIds.slice(offset, offset + 400);
                const rows = await this.nodeDb.database
                    .selectFrom('entity_versions')
                    .select(['entity_id', 'current_version'])
                    .where('tenant_id', '=', scope.tenantId)
                    .where('log_id', '=', scope.logId)
                    .where('entity_id', 'in', slice)
                    .execute();
                for (const row of rows) {
                    versionMap.set(row.entity_id, Number(row.current_version));
                }
            }

            const incoming: IncomingEvent[] = [];
            const preview: EventPreviewItem[] = [];
            for (const event of withEntity) {
                const currentVersion = versionMap.get(event.entityId) ?? 0;
                const item: IncomingEvent = {
                    id: event.id,
                    type: event.type,
                    entityId: event.entityId,
                    ...(currentVersion > 0 ? { baseEntityVersion: currentVersion } : {}),
                    timestamp: event.timestamp,
                    payload: event.payload,
                };
                incoming.push(item);
                preview.push({
                    id: event.id,
                    type: event.type,
                    entityId: event.entityId,
                    ...(currentVersion > 0 ? { baseEntityVersion: currentVersion } : {}),
                    payload: event.payload,
                });
                versionMap.set(event.entityId, currentVersion + 1);
            }

            const actionId = toUuid(options.actionId);
            const eventIds = normalized.map((event) => event.id);

            if (dryRun) {
                return {
                    dryRun: true,
                    committed: false,
                    logId,
                    actionId,
                    eventCount: normalized.length,
                    eventIds,
                    headVersion,
                    eventsPreview: preview.slice(0, 100),
                };
            }

            const undoSnapshots = options.recordUndo === false
                ? []
                : this.captureUndoSnapshots(scope, withEntity);

            const requests: AppendEventsRequest[] = [];
            for (let offset = 0; offset < incoming.length; offset += MAX_EVENTS_PER_APPEND) {
                const chunk = incoming.slice(offset, offset + MAX_EVENTS_PER_APPEND);
                const chunkIndex = Math.floor(offset / MAX_EVENTS_PER_APPEND);
                const requestId = chunkIndex === 0
                    ? toUuid(options.submissionId ?? actionId)
                    : toUuid(`${options.submissionId ?? actionId}:chunk:${chunkIndex}`);
                requests.push({
                    requestId,
                    actionId,
                    events: chunk,
                });
            }

            const accepted: StoredEvent[] = [];
            let latestVersion = headVersion;

            try {
                if (requests.length === 1) {
                    const response = await this.client.appendEvents(logId, requests[0]!);
                    accepted.push(...response.events);
                    latestVersion = Math.max(latestVersion, response.newVersion);
                } else {
                    for (let offset = 0; offset < requests.length; offset += MAX_APPEND_BATCH_CHUNKS) {
                        const batchSlice = requests.slice(offset, offset + MAX_APPEND_BATCH_CHUNKS);
                        const results = await this.client.appendEventBatches(logId, batchSlice);
                        for (const result of results) {
                            if (result.ok) {
                                accepted.push(...result.response.events);
                                latestVersion = Math.max(latestVersion, result.response.newVersion);
                            } else {
                                if (accepted.length > 0) {
                                    await ingestStoredEventsWith(this.materializerDeps(), scope, accepted);
                                }
                                throw result.error;
                            }
                        }
                    }
                }
            } catch (error: unknown) {
                if (isVersionConflictError(error)) {
                    try {
                        await this.pullLatestLocked(logId);
                    } catch {
                        // Best-effort refresh before surfacing conflict.
                    }
                    throw new Error(
                        `Version conflict while committing to Ledger (${error.message}). Local state has been refreshed; inspect the updated record and retry.`,
                    );
                }
                throw error;
            }

            if (accepted.length > 0) {
                await ingestStoredEventsWith(this.materializerDeps(), scope, accepted);
                const syncedAt = new Date(this.now()).toISOString();
                await this.nodeDb.database
                    .insertInto('log_sync_state')
                    .values({
                        tenant_id: scope.tenantId,
                        log_id: scope.logId,
                        downloaded_head_version: latestVersion,
                        projected_head_version: latestVersion,
                        last_synced_at: syncedAt,
                    })
                    .onConflict((oc) =>
                        oc.columns(['tenant_id', 'log_id']).doUpdateSet({
                            downloaded_head_version: latestVersion,
                            projected_head_version: latestVersion,
                            last_synced_at: syncedAt,
                        }),
                    )
                    .execute();
            }

            if (options.recordUndo !== false && undoSnapshots.length > 0) {
                this.nodeDb.sqlite
                    .prepare(
                        `INSERT OR REPLACE INTO "mcp_undo_log" ("tenant_id", "log_id", "action_id", "label", "created_at", "undone_at", "entries_json")
                         VALUES (?, ?, ?, ?, ?, NULL, ?)`,
                    )
                    .run(
                        scope.tenantId,
                        scope.logId,
                        actionId,
                        options.label ?? '',
                        new Date(this.now()).toISOString(),
                        JSON.stringify(undoSnapshots),
                    );
            }

            return {
                dryRun: false,
                committed: true,
                logId,
                actionId,
                eventCount: accepted.length,
                eventIds: accepted.map((event) => event.id),
                headVersion: latestVersion,
            };
        });
    }

    /**
     * Undo a prior action via append-only forward compensating events (`*_ADDED`, `*_UPDATED`,
     * `*_REMOVED`). Uses `mcp_undo_log` before-state snapshots for MCP actions and falls back
     * to reconstructing prior entity states from `projection_events` for non-MCP actions.
     */
    async undoAction(options: {
        readonly logId: string;
        readonly actionId?: string;
        readonly dryRun?: boolean;
    }): Promise<UndoActionResult> {
        const scope = { tenantId: this.site.siteId, logId: options.logId };
        const lookupRow = options.actionId
            ? (this.nodeDb.sqlite
                .prepare(
                    `SELECT action_id, label, undone_at, entries_json FROM "mcp_undo_log"
                     WHERE tenant_id = ? AND log_id = ? AND action_id = ?`,
                )
                .get(scope.tenantId, scope.logId, options.actionId) as
                | { action_id: string; label: string; undone_at: string | null; entries_json: string }
                | undefined)
            : (this.nodeDb.sqlite
                .prepare(
                    `SELECT action_id, label, undone_at, entries_json FROM "mcp_undo_log"
                     WHERE tenant_id = ? AND log_id = ? AND undone_at IS NULL
                     ORDER BY rowid DESC LIMIT 1`,
                )
                .get(scope.tenantId, scope.logId) as
                | { action_id: string; label: string; undone_at: string | null; entries_json: string }
                | undefined);

        const compensating: McpEventInput[] = [];
        let targetActionId = options.actionId ?? '';
        let source: 'mcp_undo_log' | 'history_replay' = 'mcp_undo_log';
        let originalLabel: string | undefined;

        if (lookupRow) {
            if (lookupRow.undone_at) {
                throw new Error(`Action "${lookupRow.action_id}" was already undone at ${lookupRow.undone_at}.`);
            }
            targetActionId = lookupRow.action_id;
            originalLabel = lookupRow.label || undefined;
            const entries = JSON.parse(lookupRow.entries_json) as UndoSnapshotEntry[];
            for (const entry of [...entries].reverse()) {
                const def = STATIC_DEF_BY_NAME.get(entry.entityName);
                if (!def) continue;
                if (entry.beforeRow === null && entry.lastKind !== 'removed') {
                    compensating.push({ type: `${entry.prefix}REMOVED`, payload: { id: entry.id } });
                } else if (entry.beforeRow !== null && entry.lastKind === 'removed') {
                    compensating.push({ type: `${entry.prefix}ADDED`, payload: rowToEventPayload(entry.beforeRow, def) });
                } else if (entry.beforeRow !== null && entry.lastKind !== 'removed') {
                    compensating.push({ type: `${entry.prefix}UPDATED`, payload: rowToEventPayload(entry.beforeRow, def) });
                }
            }
        } else {
            if (!options.actionId) {
                throw new Error('No recent MCP action is available to undo. Pass an explicit actionId from hearthlog_history.');
            }
            source = 'history_replay';
            targetActionId = options.actionId;
            const actionRows = await this.nodeDb.database
                .selectFrom('projection_events')
                .select(['id', 'type', 'entity_id', 'log_version', 'payload'])
                .where('tenant_id', '=', scope.tenantId)
                .where('log_id', '=', scope.logId)
                .where('action_id', '=', options.actionId)
                .where('is_tombstoned', '=', 0)
                .where('projection_state', '=', 'effective')
                .orderBy('log_version', 'asc')
                .orderBy('local_sequence', 'asc')
                .execute();
            if (actionRows.length === 0) {
                throw new Error(`No effective events found for actionId "${options.actionId}".`);
            }
            const minVersion = Math.min(...actionRows.map((row) => row.log_version ?? Number.MAX_SAFE_INTEGER));
            const entityOrder = new Map<string, { entityName: string; recordId: string; lastKind: 'added' | 'updated' | 'removed' }>();
            for (const row of actionRows) {
                const kind = eventKindOf(row.type);
                if (!kind || !row.entity_id) continue;
                const sep = row.entity_id.indexOf(':');
                if (sep <= 0) continue;
                entityOrder.set(row.entity_id, {
                    entityName: row.entity_id.slice(0, sep),
                    recordId: row.entity_id.slice(sep + 1),
                    lastKind: kind,
                });
            }
            for (const [entityId, info] of [...entityOrder.entries()].reverse()) {
                const def = STATIC_DEF_BY_NAME.get(info.entityName);
                if (!def) continue;
                const prefix = getEventPrefix(def);
                const priorEvents = await this.nodeDb.database
                    .selectFrom('projection_events')
                    .select(['type', 'payload'])
                    .where('tenant_id', '=', scope.tenantId)
                    .where('log_id', '=', scope.logId)
                    .where('entity_id', '=', entityId)
                    .where('log_version', '<', minVersion)
                    .where('is_tombstoned', '=', 0)
                    .where('projection_state', '=', 'effective')
                    .orderBy('log_version', 'asc')
                    .orderBy('local_sequence', 'asc')
                    .execute();
                const priorPayload = priorEvents.reduce<Record<string, unknown> | null>((acc, prev) => {
                    const prevKind = eventKindOf(prev.type);
                    if (prevKind === 'removed') {
                        return null;
                    }
                    if (prevKind === 'added' || prevKind === 'updated') {
                        const parsed = JSON.parse(prev.payload) as Record<string, unknown>;
                        return acc ? { ...acc, ...parsed } : { ...parsed };
                    }
                    return acc;
                }, null);
                if (priorPayload === null && info.lastKind !== 'removed') {
                    compensating.push({ type: `${prefix}REMOVED`, payload: { id: info.recordId } });
                } else if (priorPayload !== null && info.lastKind === 'removed') {
                    compensating.push({ type: `${prefix}ADDED`, payload: { ...priorPayload, id: info.recordId } });
                } else if (priorPayload !== null && info.lastKind !== 'removed') {
                    const restorePayload: Record<string, unknown> = { ...priorPayload, id: info.recordId };
                    for (const row of actionRows) {
                        if (row.entity_id !== entityId) continue;
                        const parsed = JSON.parse(row.payload) as Record<string, unknown>;
                        for (const key of Object.keys(parsed)) {
                            if (key !== 'id' && !(key in restorePayload)) {
                                restorePayload[key] = null;
                            }
                        }
                    }
                    compensating.push({ type: `${prefix}UPDATED`, payload: restorePayload });
                }
            }
        }

        if (compensating.length === 0) {
            throw new Error(`Action "${targetActionId}" produced no reversible standard entity changes.`);
        }

        const commitResult = await this.commitEvents({
            logId: options.logId,
            events: compensating,
            dryRun: options.dryRun,
            submissionId: `undo:${targetActionId}`,
            label: `Undo ${targetActionId}`,
            recordUndo: false,
        });

        if (!options.dryRun && lookupRow) {
            this.nodeDb.sqlite
                .prepare(`UPDATE "mcp_undo_log" SET "undone_at" = ? WHERE tenant_id = ? AND log_id = ? AND action_id = ?`)
                .run(new Date(this.now()).toISOString(), scope.tenantId, scope.logId, lookupRow.action_id);
        }

        return {
            ...commitResult,
            undoneActionId: targetActionId,
            source,
            ...(originalLabel ? { originalLabel } : {}),
        };
    }
}
