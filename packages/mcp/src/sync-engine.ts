/**
 * Local MCP sync and read-model engine.
 *
 * Coordinates WAL SQLite persistence, advisory inter-process sync locking,
 * snapshot baseline bootstrap, incremental Ledger delta sync with TTL caching,
 * graceful stale/expired-auth fallback, read-only SQL sandboxing, and scoped
 * `ReadModelSession` execution for module-contributed MCP tools.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import {
    ENTITY_DEFINITIONS,
    getEventTypes,
    getPayloadKey,
    type EntityDefinition,
} from '@hearthlog/contracts/event/entity-definitions';
import { IMPLICIT_FEATURE_IDS } from '@hearthlog/contracts/features/core';
import { approvedEntitiesForFeatures } from '@hearthlog/contracts/features/registry';
import {
    createHeadlessEntityRegistry,
    createReadModelSession,
    DEFAULT_RETRY_POLICY,
    ingestStoredEventsWith,
    installBaselineWith,
    isAuthenticationError,
    LedgerClient,
    openNodeSqliteDatabase,
    rebuildIfSchemaChangedWith,
    visibleEventConditionFor,
    type HeadlessEntityRegistry,
    type LedgerConfig,
    type LogSummary,
    type MaterializerDeps,
    type NodeSqliteDatabase,
    type ReadModelSession,
    type ReadScope,
} from '@hearthlog/runtime/engine/index.js';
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
        this.registry = createHeadlessEntityRegistry({
            db: this.nodeDb.database,
            approvedEntityNames: this.approvedEntities.entityNames,
            dynamicEntities: options.site.dynamicEntities,
        });

        const safeFetch = createAccessSafeFetch(options.fetcher ?? globalThis.fetch, () => {
            this.auth.invalidate?.();
        });
        const ledgerConfig: LedgerConfig = {
            baseUrl: options.auth.ledgerBaseUrl,
            timeout: 15_000,
            retryPolicy: { ...DEFAULT_RETRY_POLICY, maxRetries: 1, initialDelayMs: 250, maxDelayMs: 1000 },
            enableRealtime: false,
            fetcher: safeFetch,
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
}
