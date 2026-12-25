/**
 * Headless SQLite schema DDL, inspection, and migrations.
 *
 * Shared by the browser OPFS runtime (`db/index.ts`) and Node runtimes
 * (`db/node-sqlite.ts`, `@hearthlog/mcp`). Zero browser globals.
 */

import { type Kysely, sql } from 'kysely';
import {
    ENTITY_TABLE_NAMES,
    getEntityDDLForTables,
    getEntityIndexDDLForTables,
} from '#generated/schema';
import { MODULE_PROJECTIONS } from '#generated/modules';
import { repairStoredProgress } from '../store/sync-progress.js';
import { HISTORY_INDEX_ADDED_COLUMNS, HISTORY_INDEX_DDL } from './history-index-schema.js';
import { dropEntityTable, ensureListIndexes, listIndexObjects } from './list-indexes.js';
import { allModuleTables, BASELINE_PROJECTION_VERSION } from './module-projections.js';
import { MIN_IN_PLACE_SCHEMA_VERSION, SCHEMA_VERSION } from './schema-version.js';
import type { Database, SchemaMigrationContext } from './types.js';

export const LOCAL_PAGE_CACHE_KIB = 65_536;

export const SCHEMA_META_DDL = `
    CREATE TABLE IF NOT EXISTS "schema_meta" (
        "key" TEXT PRIMARY KEY,
        "value" TEXT NOT NULL,
        "updated_at" TEXT NOT NULL DEFAULT (datetime('now'))
    );
`;

export const CORE_TABLE_DDLS: readonly string[] = [
    `CREATE TABLE IF NOT EXISTS "raw_events" (
        "id" TEXT NOT NULL,
        "tenant_id" TEXT NOT NULL DEFAULT 'legacy-unassigned',
        "log_id" TEXT NOT NULL DEFAULT 'legacy-unassigned',
        "local_batch_id" TEXT NOT NULL,
        "local_sequence" INTEGER NOT NULL DEFAULT 0,
        action_id TEXT, action_index INTEGER, action_size INTEGER,
        actor TEXT,
        "type" TEXT NOT NULL,
        "timestamp" INTEGER NOT NULL,
        "payload" TEXT NOT NULL,
        "entity_id" TEXT,
        "entity_version" INTEGER,
        "log_version" INTEGER,
        "sync_state" TEXT NOT NULL DEFAULT 'pending',
        "projection_state" TEXT NOT NULL DEFAULT 'effective',
        "rejection_code" TEXT,
        "rejection_detail" TEXT,
        "is_tombstoned" INTEGER DEFAULT 0,
        "created_at" TEXT DEFAULT (datetime('now')),
        PRIMARY KEY ("tenant_id", "log_id", "id")
    );`,
    // One record's events within a log. Projections, history labels and undo all start from an entity id;
    // without the scope in front SQLite reads the whole log to find them.
    `CREATE INDEX IF NOT EXISTS "idx_raw_events_scope_entity"
    ON "raw_events" ("tenant_id", "log_id", "entity_id", "log_version");`,
    `CREATE TABLE IF NOT EXISTS "entity_versions" (
        "tenant_id" TEXT NOT NULL,
        "log_id" TEXT NOT NULL,
        "entity_id" TEXT NOT NULL,
        "current_version" INTEGER NOT NULL,
        "log_version" INTEGER NOT NULL,
        "updated_at" INTEGER NOT NULL,
        PRIMARY KEY ("tenant_id", "log_id", "entity_id")
    );`,
    `CREATE TABLE IF NOT EXISTS "active_context" (
        "id" INTEGER PRIMARY KEY CHECK ("id" = 1),
        "tenant_id" TEXT NOT NULL,
        "principal_id" TEXT NOT NULL,
        "log_id" TEXT NOT NULL,
        "ledger_origin" TEXT NOT NULL,
        "updated_at" TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    `CREATE TABLE IF NOT EXISTS "local_batches" (
        "id" TEXT PRIMARY KEY,
        "tenant_id" TEXT NOT NULL,
        "log_id" TEXT NOT NULL,
        "status" TEXT NOT NULL DEFAULT 'pending',
        "replacement_for" TEXT,
        "observed_versions" TEXT,
        "created_at" TEXT DEFAULT (datetime('now')),
        "updated_at" TEXT DEFAULT (datetime('now'))
    );`,
    `CREATE INDEX IF NOT EXISTS "idx_local_batches_scope_status"
    ON "local_batches" ("tenant_id", "log_id", "status", "created_at");`,
    `CREATE TABLE IF NOT EXISTS "outbox_operations" (
        "id" TEXT PRIMARY KEY,
        "request_id" TEXT NOT NULL,
        "tenant_id" TEXT NOT NULL,
        "log_id" TEXT NOT NULL,
        "batch_id" TEXT NOT NULL,
        "request_body" TEXT NOT NULL,
        "request_hash" TEXT NOT NULL,
        "status" TEXT NOT NULL DEFAULT 'pending',
        "retry_count" INTEGER NOT NULL DEFAULT 0,
        "rebase_count" INTEGER NOT NULL DEFAULT 0,
        "last_error_code" TEXT,
        "last_error_message" TEXT,
        "superseded_by" TEXT,
        "next_retry_at" TEXT,
        "created_at" TEXT DEFAULT (datetime('now')),
        "updated_at" TEXT DEFAULT (datetime('now')),
        UNIQUE ("tenant_id", "log_id", "request_id")
    );`,
    `CREATE INDEX IF NOT EXISTS "idx_outbox_operations_scope_status"
    ON "outbox_operations" ("tenant_id", "log_id", "status", "created_at");`,
    `CREATE TABLE IF NOT EXISTS "outbox_operation_items" (
        "operation_id" TEXT NOT NULL,
        "event_id" TEXT NOT NULL,
        "ordinal" INTEGER NOT NULL,
        PRIMARY KEY ("operation_id", "ordinal")
    );`,
    `CREATE TABLE IF NOT EXISTS "log_sync_state" (
        "tenant_id" TEXT NOT NULL,
        "log_id" TEXT NOT NULL,
        "downloaded_head_version" INTEGER NOT NULL DEFAULT 0,
        "projected_head_version" INTEGER NOT NULL DEFAULT 0,
        "last_synced_at" TEXT,
        PRIMARY KEY ("tenant_id", "log_id")
    );`,
    `CREATE TABLE IF NOT EXISTS "resolution_actions" (
        "id" TEXT PRIMARY KEY,
        "tenant_id" TEXT NOT NULL,
        "log_id" TEXT NOT NULL,
        "batch_id" TEXT NOT NULL,
        "action" TEXT NOT NULL,
        "details" TEXT,
        "created_at" TEXT DEFAULT (datetime('now'))
    );`,
    `CREATE TABLE IF NOT EXISTS "sync_logs" (
        "id" TEXT PRIMARY KEY,
        "timestamp" INTEGER NOT NULL,
        "type" TEXT NOT NULL,
        "message" TEXT NOT NULL,
        "details" TEXT,
        "created_at" TEXT DEFAULT (datetime('now'))
    );`,
    `CREATE INDEX IF NOT EXISTS "idx_sync_logs_timestamp"
    ON "sync_logs" ("timestamp" DESC);`,
    `CREATE TABLE IF NOT EXISTS "entity_type_definitions" (
        "tenant_id" TEXT NOT NULL,
        "log_id" TEXT NOT NULL,
        "id" TEXT NOT NULL,
        "name" TEXT NOT NULL,
        "display_name" TEXT NOT NULL,
        "table_name" TEXT NOT NULL,
        "fields_json" TEXT NOT NULL,
        "calendar_json" TEXT,
        "is_archived" INTEGER DEFAULT 0,
        "created_at" TEXT DEFAULT (datetime('now')),
        "updated_at" TEXT DEFAULT (datetime('now')),
        PRIMARY KEY ("tenant_id", "log_id", "id"),
        UNIQUE ("tenant_id", "log_id", "name"),
        UNIQUE ("tenant_id", "log_id", "table_name")
    );`,
];

/** Check the actual schema in one worker exchange, without a persisted cache. */
export async function inspectCoreSchema(
    database: Kysely<Database>,
    approvedTables: ReadonlySet<string>,
): Promise<{ user_version: number; healthy: number }> {
    const projectionTables = ENTITY_TABLE_NAMES.filter((name) => approvedTables.has(name));
    const expectedTables = [
        { name: 'raw_events', pk: ['tenant_id', 'log_id', 'id'] },
        { name: 'entity_versions', pk: ['tenant_id', 'log_id', 'entity_id'] },
        { name: 'entity_type_definitions', pk: ['tenant_id', 'log_id', 'id'] },
        { name: 'module_migrations', pk: ['module_id'] },
        ...projectionTables.map((name) => ({ name, pk: ['tenant_id', 'log_id', 'id'] })),
    ];
    // Names come from generated DDL, so the check follows entity definitions
    // without maintaining another index registry.
    const expectedIndexes = getEntityIndexDDLForTables(approvedTables).map((ddl) => {
        const match = ddl.match(/^\s*CREATE INDEX IF NOT EXISTS "([^"]+)"\s+ON "([^"]+)"/i);
        if (!match) throw new Error('Unrecognized generated entity index DDL');
        return { name: match[1], table: match[2] };
    });
    const result = await sql<{ user_version: number; healthy: number }>`
        WITH expected_tables AS (
            SELECT json_extract(value, '$.name') AS name,
                json_extract(value, '$.pk') AS primary_key
            FROM json_each(${JSON.stringify(expectedTables)})
        ), expected_indexes AS (
            SELECT json_extract(value, '$.name') AS name,
                json_extract(value, '$.table') AS table_name
            FROM json_each(${JSON.stringify(expectedIndexes)})
        )
        SELECT (SELECT user_version FROM pragma_user_version) AS user_version,
            NOT EXISTS (
                SELECT 1 FROM expected_tables AS expected
                WHERE (
                    SELECT json_group_array(name) FROM (
                        SELECT name FROM pragma_table_info(expected.name, 'main')
                        WHERE pk > 0 ORDER BY pk
                    )
                ) != expected.primary_key
            ) AND NOT EXISTS (
                SELECT 1 FROM sqlite_master
                WHERE type = 'table'
                    AND name IN (SELECT value FROM json_each(${JSON.stringify(ENTITY_TABLE_NAMES)}))
                    AND name NOT IN (SELECT value FROM json_each(${JSON.stringify(projectionTables)}))
            ) AND NOT EXISTS (
                SELECT 1 FROM expected_indexes AS expected
                WHERE NOT EXISTS (
                    SELECT 1 FROM sqlite_master
                    WHERE type = 'index' AND name = expected.name AND tbl_name = expected.table_name
                )
            ) AND NOT EXISTS (
                SELECT 1 FROM json_each(${JSON.stringify(listIndexObjects(approvedTables))})
                WHERE value NOT IN (SELECT name FROM sqlite_master)
            ) AS healthy
    `.execute(database);
    return result.rows[0];
}

/**
 * Drops the given module projection tables and recreates the approved ones empty, with their
 * indexes. Read models are derived from `raw_events`, so the next rebuild refills them; events,
 * the outbox, and the core's own tables are never touched. The caller holds the schema lock.
 */
export async function recreateModuleProjectionTablesFor(
    database: Kysely<Database>,
    tables: readonly string[],
    approvedTables: ReadonlySet<string>,
): Promise<void> {
    if (tables.length === 0) return;
    await database.transaction().execute(async (tx) => {
        await tx.deleteFrom('schema_meta').where('key', 'like', 'projection-fingerprint:%').execute();
        for (const table of tables) {
            await dropEntityTable(tx, table);
        }
        const recreated = new Set(tables.filter((table) => approvedTables.has(table)));
        for (const ddl of getEntityDDLForTables(recreated)) await sql.raw(ddl).execute(tx);
        for (const ddl of getEntityIndexDDLForTables(recreated)) await sql.raw(ddl).execute(tx);
        await ensureListIndexes(tx, recreated);
    });
}

export async function migrateCoreSchema(
    context: SchemaMigrationContext | undefined,
    database: Kysely<Database>,
    approvedTables: ReadonlySet<string>,
): Promise<void> {
    await sql.raw(SCHEMA_META_DDL).execute(database);
    const schema = await inspectCoreSchema(database, approvedTables);
    if (schema.user_version === SCHEMA_VERSION) {
        // A current version alone does not prove snapshot support was initialized. Its DDL only runs when this
        // build's support objects differ from the ones recorded, or one of them is missing: a warm start writes
        // nothing to sqlite_master. Planner statistics are refreshed off the startup path (`db/bootstrap.ts`).
        if (!await supportSchemaCurrent(database)) {
            await createCheckpointTables(database);
            await createQueryIndexes(database);
            await markSupportSchemaCurrent(database);
        }
        if (schema.healthy) return;
        // Feature sets can change between builds without a schema version
        // bump: reconcile when the actual schema differs. Dropping is safe —
        // the ledger remains authoritative and raw_events keeps the history.
        await reconcileEntityScope(database, approvedTables);
        await validateCoreSchema(database, approvedTables);
        return;
    }

    // A database older than the floor is not repaired column by column: its module read models
    // are recreated empty and the rebuild that follows a version change refills them.
    if (schema.user_version < MIN_IN_PLACE_SCHEMA_VERSION) {
        await recreateModuleProjectionTablesFor(database, allModuleTables(), approvedTables);
    }

    async function addColumn(statement: ReturnType<typeof sql>): Promise<void> {
        try {
            await statement.execute(database);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            if (message.includes('duplicate column name') || message.includes('no such table')) {
                return;
            }
            throw error;
        }
    }

    // SQLite doesn't have ADD COLUMN IF NOT EXISTS, so duplicate-column errors are ignored.
    await addColumn(sql`ALTER TABLE "raw_events" ADD COLUMN "is_tombstoned" INTEGER DEFAULT 0`);
    await addColumn(sql`ALTER TABLE "raw_events" ADD COLUMN "log_version" INTEGER`);
    await addColumn(sql`ALTER TABLE "raw_events" ADD COLUMN "tenant_id" TEXT`);
    await addColumn(sql`ALTER TABLE "raw_events" ADD COLUMN "log_id" TEXT`);
    await addColumn(sql`ALTER TABLE "raw_events" ADD COLUMN "local_batch_id" TEXT`);
    await addColumn(sql`ALTER TABLE "raw_events" ADD COLUMN "local_sequence" INTEGER DEFAULT 0`);
    await addColumn(sql`ALTER TABLE "raw_events" ADD COLUMN "sync_state" TEXT DEFAULT 'pending'`);
    await addColumn(sql`ALTER TABLE "raw_events" ADD COLUMN "projection_state" TEXT DEFAULT 'effective'`);
    await addColumn(sql`ALTER TABLE "raw_events" ADD COLUMN "rejection_code" TEXT`);
    await addColumn(sql`ALTER TABLE "raw_events" ADD COLUMN "rejection_detail" TEXT`);

    await addColumn(sql`ALTER TABLE raw_events ADD COLUMN action_id TEXT`);
    await addColumn(sql`ALTER TABLE raw_events ADD COLUMN action_index INTEGER`);
    await addColumn(sql`ALTER TABLE raw_events ADD COLUMN action_size INTEGER`);
    await addColumn(sql`ALTER TABLE raw_events ADD COLUMN actor TEXT`);
    await addColumn(sql`ALTER TABLE local_batches ADD COLUMN observed_versions TEXT`);

    // Generated CREATE TABLE statements are idempotent and ensure newly added
    // approved entities exist even when Vite HMR keeps the SQLite worker
    // alive across code updates. Non-approved entities are never created.
    for (const ddl of getEntityDDLForTables(approvedTables)) {
        await sql.raw(ddl).execute(database);
    }

    await createScopedSupportTables(database);
    // The pre-Ledger outbox was replaced by outbox_operations; nothing reads it.
    await sql`DROP TABLE IF EXISTS outbox_events`.execute(database);
    await addColumn(sql`ALTER TABLE "outbox_operations" ADD COLUMN "next_retry_at" TEXT`);
    await sql`CREATE INDEX IF NOT EXISTS idx_outbox_operations_retry ON outbox_operations (tenant_id, log_id, status, next_retry_at)`.execute(
        database,
    );

    const tenantId = context?.tenantId ?? 'legacy-unassigned';
    const logId = context?.logId ?? 'legacy-unassigned';
    await sql`
        UPDATE raw_events
        SET tenant_id = COALESCE(tenant_id, ${tenantId}),
            log_id = COALESCE(log_id, ${logId}),
            local_batch_id = COALESCE(local_batch_id, id),
            local_sequence = CASE WHEN local_sequence = 0 THEN rowid ELSE local_sequence END,
            sync_state = CASE
                WHEN sync_state IS NULL THEN CASE WHEN log_version IS NULL THEN 'pending' ELSE 'synced' END
                WHEN sync_state = 'pending' AND log_version IS NOT NULL THEN 'synced'
                ELSE sync_state
            END,
            projection_state = COALESCE(projection_state, 'effective')
    `.execute(database);

    await migrateRawEventsTable(database);
    await migrateEntityVersionsTable(context, database);
    await migrateEntityProjectionTables(context, database, approvedTables);
    await migrateEntityTypeDefinitionsTable(context, database);
    await addColumn(sql`ALTER TABLE entity_type_definitions ADD COLUMN calendar_json TEXT`);
    await createScopedSupportTables(database);
    // v42: tables that predate the projection ledger are at the baseline version.
    for (const { module } of MODULE_PROJECTIONS) {
        await sql`INSERT OR IGNORE INTO module_migrations (module_id, projection_version)
            VALUES (${module}, ${BASELINE_PROJECTION_VERSION})`.execute(database);
    }
    await reconcileEntityScope(database, approvedTables);
    await createEntityIndexes(database, approvedTables);

    await sql`
        INSERT OR IGNORE INTO local_batches (id, tenant_id, log_id, status, created_at, updated_at)
        SELECT local_batch_id, tenant_id, log_id,
               CASE WHEN MAX(log_version) IS NULL THEN 'pending' ELSE 'synced' END,
               MIN(created_at), datetime('now')
        FROM raw_events
        GROUP BY tenant_id, log_id, local_batch_id
    `.execute(database);

    await createCheckpointTables(database);
    await createQueryIndexes(database);
    await markSupportSchemaCurrent(database);
    await validateCoreSchema(database, approvedTables);
    await repairStoredProgress(database);
    await sql.raw(`PRAGMA user_version = ${SCHEMA_VERSION}`).execute(database);
    await refreshQueryStatisticsFor(database);
}

/** Indexes from earlier builds that later ones replaced. */
const RETIRED_QUERY_INDEXES = ['idx_raw_events_type', 'idx_raw_events_entity_id', 'idx_raw_events_timestamp',
    'idx_raw_events_type_ts', 'idx_raw_events_entity_version', 'idx_raw_events_log_version'] as const;

const QUERY_INDEX_DDL = [
    'CREATE INDEX IF NOT EXISTS idx_raw_events_scope_type ON raw_events (tenant_id, log_id, type)',
    'CREATE INDEX IF NOT EXISTS idx_outbox_operations_batch ON outbox_operations (batch_id, status)',
    // The last local sequence, read by every save.
    'CREATE INDEX IF NOT EXISTS idx_raw_events_scope_sequence ON raw_events (tenant_id, log_id, local_sequence)',
    // Events waiting for their table, read at every start: almost always none.
    "CREATE INDEX IF NOT EXISTS idx_raw_events_pending_ddl ON raw_events (tenant_id, log_id, local_sequence) WHERE projection_state = 'pending_ddl'",
] as const;

/**
 * Indexes for queries that run on every save or sync cycle. Created whenever the support fingerprint changes (each
 * is a no-op once present), so existing databases get them without a schema version change or a rebuild.
 */
export async function createQueryIndexes(database: Kysely<Database>): Promise<void> {
    await sql.raw(QUERY_INDEX_DDL[0]).execute(database);
    for (const index of RETIRED_QUERY_INDEXES) {
        await sql.raw(`DROP INDEX IF EXISTS "${index}"`).execute(database);
    }
    for (const ddl of QUERY_INDEX_DDL.slice(1)) await sql.raw(ddl).execute(database);
    const [table, ...rest] = HISTORY_INDEX_DDL;
    await sql.raw(table!).execute(database);
    const { rows: columns } = await sql<{ name: string }>`SELECT name FROM pragma_table_info('history_actions')`.execute(database);
    for (const [name, type] of HISTORY_INDEX_ADDED_COLUMNS) {
        if (!columns.some((column) => column.name === name)) {
            await sql.raw(`ALTER TABLE history_actions ADD COLUMN ${name} ${type}`).execute(database);
        }
    }
    for (const ddl of rest) await sql.raw(ddl).execute(database);
}

/**
 * Refresh the query planner's statistics. `analysis_limit` keeps it to a sample per index.
 */
export async function refreshQueryStatisticsFor(database: Kysely<Database>): Promise<void> {
    try {
        await sql`PRAGMA analysis_limit = 1000`.execute(database);
        await sql`PRAGMA optimize = 0x10002`.execute(database);
    } catch (error) {
        console.warn('[DB] Could not refresh query statistics', error);
    }
}

const CHECKPOINT_DDL = [
    `CREATE TABLE IF NOT EXISTS log_baselines (
        tenant_id TEXT NOT NULL, log_id TEXT NOT NULL, through_version INTEGER NOT NULL,
        manifest TEXT NOT NULL, PRIMARY KEY(tenant_id, log_id)
    )`,
    'CREATE TABLE IF NOT EXISTS checkpoint_events AS SELECT * FROM raw_events WHERE 0',
    'CREATE UNIQUE INDEX IF NOT EXISTS checkpoint_event_identity ON checkpoint_events(tenant_id, log_id, id)',
    'CREATE INDEX IF NOT EXISTS checkpoint_event_entity ON checkpoint_events(tenant_id, log_id, entity_id, entity_version)',
    'CREATE INDEX IF NOT EXISTS checkpoint_event_type ON checkpoint_events(tenant_id, log_id, type)',
    `CREATE TABLE IF NOT EXISTS checkpoint_claims (
        tenant_id TEXT NOT NULL, log_id TEXT NOT NULL, entity_id TEXT NOT NULL, current_version INTEGER NOT NULL,
        log_version INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(tenant_id, log_id, entity_id)
    )`,
] as const;

const PROJECTION_EVENTS_VIEW_DDL = `CREATE VIEW projection_events AS
        SELECT * FROM raw_events UNION ALL SELECT seed.* FROM checkpoint_events seed
        WHERE NOT EXISTS (SELECT 1 FROM raw_events raw WHERE raw.tenant_id = seed.tenant_id AND raw.log_id = seed.log_id AND raw.id = seed.id AND raw.projection_state = 'effective')
    `;

export async function createCheckpointTables(database: Kysely<Database>): Promise<void> {
    for (const ddl of CHECKPOINT_DDL) await sql.raw(ddl).execute(database);
    await sql`DROP VIEW IF EXISTS projection_events`.execute(database);
    await sql.raw(PROJECTION_EVENTS_VIEW_DDL).execute(database);
}

const SUPPORT_SCHEMA_KEY = 'support-schema';

/** Objects `createCheckpointTables` and `createQueryIndexes` leave behind; all must exist for the fast path. */
const SUPPORT_SCHEMA_OBJECTS = [
    'log_baselines', 'checkpoint_events', 'checkpoint_event_identity', 'checkpoint_event_entity',
    'checkpoint_event_type', 'checkpoint_claims', 'projection_events', 'idx_raw_events_scope_type',
    'idx_outbox_operations_batch', 'idx_raw_events_scope_sequence', 'idx_raw_events_pending_ddl',
    'history_actions', 'history_index_state',
] as const;

/** FNV-1a over the support DDL: any edit to it, in this file or the history index, runs it again once. */
export const SUPPORT_SCHEMA_FINGERPRINT = (() => {
    const text = JSON.stringify([
        CHECKPOINT_DDL, PROJECTION_EVENTS_VIEW_DDL, RETIRED_QUERY_INDEXES, QUERY_INDEX_DDL,
        HISTORY_INDEX_DDL, HISTORY_INDEX_ADDED_COLUMNS, SUPPORT_SCHEMA_OBJECTS,
    ]);
    let hash = 0x811c9dc5;
    for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return `${hash.toString(16)}:${text.length}`;
})();

/** One read: the recorded fingerprint matches this build and every support object exists. */
export async function supportSchemaCurrent(database: Kysely<Database>): Promise<boolean> {
    const result = await sql<{ current: number }>`
        SELECT (SELECT value FROM schema_meta WHERE key = ${SUPPORT_SCHEMA_KEY}) = ${SUPPORT_SCHEMA_FINGERPRINT}
            AND (SELECT COUNT(*) FROM sqlite_master
                WHERE name IN (SELECT value FROM json_each(${JSON.stringify(SUPPORT_SCHEMA_OBJECTS)})))
                = ${SUPPORT_SCHEMA_OBJECTS.length} AS current
    `.execute(database);
    return Boolean(result.rows[0]?.current);
}

async function markSupportSchemaCurrent(database: Kysely<Database>): Promise<void> {
    await database.insertInto('schema_meta').values({ key: SUPPORT_SCHEMA_KEY, value: SUPPORT_SCHEMA_FINGERPRINT })
        .onConflict((conflict) => conflict.column('key').doUpdateSet({ value: SUPPORT_SCHEMA_FINGERPRINT }))
        .execute();
}

async function createScopedSupportTables(database: Kysely<Database>): Promise<void> {
    await sql`CREATE TABLE IF NOT EXISTS active_context (
        id INTEGER PRIMARY KEY CHECK (id = 1), tenant_id TEXT NOT NULL,
        principal_id TEXT NOT NULL, log_id TEXT NOT NULL, ledger_origin TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`.execute(database);
    await sql`CREATE TABLE IF NOT EXISTS local_batches (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, log_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', replacement_for TEXT, observed_versions TEXT,
        created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
    )`.execute(database);
    await sql`CREATE TABLE IF NOT EXISTS outbox_operations (
        id TEXT PRIMARY KEY, request_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
        log_id TEXT NOT NULL, batch_id TEXT NOT NULL, request_body TEXT NOT NULL,
        request_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        retry_count INTEGER NOT NULL DEFAULT 0, rebase_count INTEGER NOT NULL DEFAULT 0,
        last_error_code TEXT, last_error_message TEXT, superseded_by TEXT,
        next_retry_at TEXT,
        created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')),
        UNIQUE (tenant_id, log_id, request_id)
    )`.execute(database);
    await sql`CREATE TABLE IF NOT EXISTS outbox_operation_items (
        operation_id TEXT NOT NULL, event_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        PRIMARY KEY (operation_id, ordinal)
    )`.execute(database);
    await sql`CREATE TABLE IF NOT EXISTS log_sync_state (
        tenant_id TEXT NOT NULL, log_id TEXT NOT NULL,
        downloaded_head_version INTEGER NOT NULL DEFAULT 0,
        projected_head_version INTEGER NOT NULL DEFAULT 0, last_synced_at TEXT,
        PRIMARY KEY (tenant_id, log_id)
    )`.execute(database);
    await sql`CREATE TABLE IF NOT EXISTS module_migrations (
        module_id TEXT PRIMARY KEY, projection_version INTEGER NOT NULL,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`.execute(database);
    await sql`CREATE TABLE IF NOT EXISTS resolution_actions (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, log_id TEXT NOT NULL,
        batch_id TEXT NOT NULL, action TEXT NOT NULL, details TEXT,
        created_at TEXT DEFAULT (datetime('now'))
    )`.execute(database);
    await sql`CREATE INDEX IF NOT EXISTS idx_raw_events_scope_order ON raw_events (tenant_id, log_id, log_version, local_sequence)`.execute(database);
    await sql`CREATE INDEX IF NOT EXISTS idx_raw_events_batch ON raw_events (tenant_id, log_id, local_batch_id, local_sequence)`.execute(database);
    await sql`CREATE INDEX IF NOT EXISTS idx_local_batches_scope_status ON local_batches (tenant_id, log_id, status, created_at)`.execute(database);
    await sql`CREATE INDEX IF NOT EXISTS idx_outbox_operations_scope_status ON outbox_operations (tenant_id, log_id, status, created_at)`.execute(database);
}

async function createEntityIndexes(
    database: Kysely<Database>,
    approvedTables: ReadonlySet<string>,
): Promise<void> {
    for (const ddl of getEntityIndexDDLForTables(approvedTables)) {
        await sql.raw(ddl).execute(database);
    }
    await sql`CREATE INDEX IF NOT EXISTS idx_entity_type_definitions_scope_name ON entity_type_definitions (tenant_id, log_id, name)`.execute(database);
}

async function reconcileEntityScope(
    database: Kysely<Database>,
    approvedTables: ReadonlySet<string>,
): Promise<void> {
    await database.transaction().execute(async tx => {
        const existing = await sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table'`.execute(tx);
        const names = new Set(existing.rows.map((row) => row.name));
        // A table created here starts empty and has to be filled; one that only lacked an index keeps its rows.
        if ([...approvedTables].some((table) => !names.has(table))) {
            await tx.deleteFrom('schema_meta').where('key', 'like', 'projection-fingerprint:%').execute();
        }
        for (const tableName of ENTITY_TABLE_NAMES) {
            if (!approvedTables.has(tableName)) await dropEntityTable(tx, tableName);
        }
        for (const ddl of getEntityDDLForTables(approvedTables)) await sql.raw(ddl).execute(tx);
        for (const ddl of getEntityIndexDDLForTables(approvedTables)) await sql.raw(ddl).execute(tx);
        await ensureListIndexes(tx, approvedTables);
    });
}

interface SchemaColumnInfo {
    name: string;
    pk: number;
}

async function validateScopedPrimaryKey(
    database: Kysely<Database>,
    tableName: string,
    expectedPrimaryKey: string[],
): Promise<void> {
    const columns = await sql<SchemaColumnInfo>`
        PRAGMA table_info(${sql.raw(`"${tableName.replace(/"/g, '""')}"`)})
    `.execute(database);
    if (columns.rows.length === 0) {
        throw new Error(`Schema migration did not create required table "${tableName}"`);
    }

    const columnNames = new Set(columns.rows.map((column) => column.name));
    for (const requiredColumn of expectedPrimaryKey) {
        if (!columnNames.has(requiredColumn)) {
            throw new Error(`Schema migration left table "${tableName}" without required column "${requiredColumn}"`);
        }
    }

    const actualPrimaryKey = columns.rows
        .filter((column) => column.pk > 0)
        .sort((left, right) => left.pk - right.pk)
        .map((column) => column.name);
    if (actualPrimaryKey.join(',') !== expectedPrimaryKey.join(',')) {
        throw new Error(
            `Schema migration left table "${tableName}" with primary key (${actualPrimaryKey.join(', ')}) instead of (${expectedPrimaryKey.join(', ')})`,
        );
    }
}

async function validateCoreSchema(
    database: Kysely<Database>,
    approvedTables: ReadonlySet<string>,
): Promise<void> {
    await validateScopedPrimaryKey(database, 'raw_events', ['tenant_id', 'log_id', 'id']);
    await validateScopedPrimaryKey(database, 'entity_versions', ['tenant_id', 'log_id', 'entity_id']);
    await validateScopedPrimaryKey(database, 'entity_type_definitions', ['tenant_id', 'log_id', 'id']);
    for (const tableName of ENTITY_TABLE_NAMES) {
        if (!approvedTables.has(tableName)) continue;
        await validateScopedPrimaryKey(database, tableName, ['tenant_id', 'log_id', 'id']);
    }
}

export async function getLocalSchemaVersionFor(database: Kysely<Database>): Promise<number> {
    const result = await sql<{ user_version: number }>`PRAGMA user_version`.execute(database);
    return Number(result.rows[0]?.user_version ?? 0);
}

async function migrateRawEventsTable(database: Kysely<Database>): Promise<void> {
    const columns = await sql<{ name: string; pk: number }>`PRAGMA table_info(raw_events)`.execute(database);
    const primaryKey = columns.rows
        .filter((column) => column.pk > 0)
        .sort((left, right) => left.pk - right.pk)
        .map((column) => column.name);
    if (primaryKey.join(',') === 'tenant_id,log_id,id') return;

    await database.transaction().execute(async (tx) => {
        await sql`DROP TABLE IF EXISTS raw_events_scoped`.execute(tx);
        await sql`CREATE TABLE raw_events_scoped (
            id TEXT NOT NULL, tenant_id TEXT NOT NULL, log_id TEXT NOT NULL,
            local_batch_id TEXT NOT NULL, local_sequence INTEGER NOT NULL DEFAULT 0,
            action_id TEXT, action_index INTEGER, action_size INTEGER,
            actor TEXT,
            type TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL,
            entity_id TEXT, entity_version INTEGER, log_version INTEGER,
            sync_state TEXT NOT NULL DEFAULT 'pending',
            projection_state TEXT NOT NULL DEFAULT 'effective',
            rejection_code TEXT, rejection_detail TEXT,
            is_tombstoned INTEGER DEFAULT 0,
            created_at TEXT DEFAULT (datetime('now')),
            PRIMARY KEY (tenant_id, log_id, id)
        )`.execute(tx);
        await sql`
            INSERT INTO raw_events_scoped (
                id, tenant_id, log_id, local_batch_id, local_sequence, type,
                timestamp, payload, entity_id, entity_version, log_version,
                sync_state, projection_state, rejection_code, rejection_detail,
                action_id, action_index, action_size, actor,
                is_tombstoned, created_at
            )
            SELECT id, tenant_id, log_id, local_batch_id, local_sequence, type,
                   timestamp, payload, entity_id, entity_version, log_version,
                   sync_state, projection_state, rejection_code, rejection_detail,
                   action_id, action_index, action_size, actor,
                   is_tombstoned, created_at
            FROM raw_events
        `.execute(tx);
        await sql`DROP VIEW IF EXISTS projection_events`.execute(tx);
        await sql`DROP TABLE raw_events`.execute(tx);
        await sql`ALTER TABLE raw_events_scoped RENAME TO raw_events`.execute(tx);
    });
}

async function migrateEntityVersionsTable(
    context: SchemaMigrationContext | undefined,
    database: Kysely<Database>,
): Promise<void> {
    const columns = await sql<{ name: string }>`PRAGMA table_info(entity_versions)`.execute(database);
    if (columns.rows.some((column) => column.name === 'tenant_id')) return;

    const tenantId = context?.tenantId ?? 'legacy-unassigned';
    const logId = context?.logId ?? 'legacy-unassigned';
    await database.transaction().execute(async (tx) => {
        await sql`DROP TABLE IF EXISTS entity_versions_scoped`.execute(tx);
        await sql`CREATE TABLE entity_versions_scoped (
            tenant_id TEXT NOT NULL, log_id TEXT NOT NULL, entity_id TEXT NOT NULL,
            current_version INTEGER NOT NULL, log_version INTEGER NOT NULL, updated_at INTEGER NOT NULL,
            PRIMARY KEY (tenant_id, log_id, entity_id)
        )`.execute(tx);
        await sql`
            INSERT INTO entity_versions_scoped
                (tenant_id, log_id, entity_id, current_version, log_version, updated_at)
            SELECT ${tenantId}, ${logId}, entity_id, current_version, log_version, updated_at
            FROM entity_versions
        `.execute(tx);
        await sql`DROP TABLE entity_versions`.execute(tx);
        await sql`ALTER TABLE entity_versions_scoped RENAME TO entity_versions`.execute(tx);
    });
}

async function migrateEntityProjectionTables(
    context: SchemaMigrationContext | undefined,
    database: Kysely<Database>,
    approvedTables: ReadonlySet<string>,
): Promise<void> {
    const tenantId = context?.tenantId ?? 'legacy-unassigned';
    const logId = context?.logId ?? 'legacy-unassigned';

    for (const tableName of ENTITY_TABLE_NAMES) {
        if (!approvedTables.has(tableName)) continue;
        const exists = await sql<{ name: string }>`
            SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${tableName}
        `.execute(database);
        if (exists.rows.length === 0) continue;

        const typedCols = await sql<{
            name: string;
            type: string;
            notnull: number;
            dflt_value: string | null;
            pk: number;
        }>`
            PRAGMA table_info(${sql.raw(`"${tableName}"`)})
        `.execute(database);

        const hasTenant = typedCols.rows.some((column) => column.name === 'tenant_id');
        const primaryKey = typedCols.rows
            .filter((column) => column.pk > 0)
            .sort((left, right) => left.pk - right.pk)
            .map((column) => column.name);
        if (hasTenant && primaryKey.join(',') === 'tenant_id,log_id,id') continue;

        const dataColumns = typedCols.rows
            .map((column) => column.name)
            .filter((name) => name !== 'tenant_id' && name !== 'log_id');
        const scopedName = `${tableName}__scoped`;

        const bodyCols = typedCols.rows
            .filter((c) => c.name !== 'tenant_id' && c.name !== 'log_id')
            .map((c) => {
                if (c.name === 'id') return '"id" TEXT NOT NULL';
                const notNull = c.notnull ? ' NOT NULL' : '';
                const defaultValue = c.dflt_value?.trim();
                const normalizedDefault =
                    defaultValue && /^[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(defaultValue)
                        ? `(${defaultValue})`
                        : defaultValue;
                const dflt = normalizedDefault != null ? ` DEFAULT ${normalizedDefault}` : '';
                return `"${c.name}" ${c.type || 'TEXT'}${notNull}${dflt}`;
            });

        await database.transaction().execute(async (tx) => {
            await sql`DROP TABLE IF EXISTS ${sql.raw(`"${scopedName}"`)}`.execute(tx);
            await sql`
                CREATE TABLE ${sql.raw(`"${scopedName}"`)} (
                    "tenant_id" TEXT NOT NULL,
                    "log_id" TEXT NOT NULL,
                    ${sql.raw(bodyCols.join(', '))},
                    PRIMARY KEY ("tenant_id", "log_id", "id")
                )
            `.execute(tx);

            const insertList = ['tenant_id', 'log_id', ...dataColumns]
                .map((name) => `"${name}"`)
                .join(', ');
            const selectList = [
                sql`${tenantId}`,
                sql`${logId}`,
                ...dataColumns.map((name) => sql.raw(`"${name}"`)),
            ];

            await sql`
                INSERT INTO ${sql.raw(`"${scopedName}"`)} (${sql.raw(insertList)})
                SELECT ${sql.join(selectList, sql`, `)}
                FROM ${sql.raw(`"${tableName}"`)}
            `.execute(tx);

            await sql`DROP TABLE ${sql.raw(`"${tableName}"`)}`.execute(tx);
            await sql`ALTER TABLE ${sql.raw(`"${scopedName}"`)} RENAME TO ${sql.raw(`"${tableName}"`)}`.execute(tx);
        });
    }
}

async function migrateEntityTypeDefinitionsTable(
    context: SchemaMigrationContext | undefined,
    database: Kysely<Database>,
): Promise<void> {
    const exists = await sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'entity_type_definitions'
    `.execute(database);
    if (exists.rows.length === 0) return;

    const typedCols = await sql<{ name: string; pk: number }>`
        PRAGMA table_info(entity_type_definitions)
    `.execute(database);
    const hasTenant = typedCols.rows.some((column) => column.name === 'tenant_id');
    const primaryKey = typedCols.rows
        .filter((column) => column.pk > 0)
        .sort((left, right) => left.pk - right.pk)
        .map((column) => column.name);
    if (hasTenant && primaryKey.join(',') === 'tenant_id,log_id,id') return;

    const tenantId = context?.tenantId ?? 'legacy-unassigned';
    const logId = context?.logId ?? 'legacy-unassigned';

    await database.transaction().execute(async (tx) => {
        await sql`DROP TABLE IF EXISTS entity_type_definitions_scoped`.execute(tx);
        await sql`
            CREATE TABLE entity_type_definitions_scoped (
                tenant_id TEXT NOT NULL,
                log_id TEXT NOT NULL,
                id TEXT NOT NULL,
                name TEXT NOT NULL,
                display_name TEXT NOT NULL,
                table_name TEXT NOT NULL,
                fields_json TEXT NOT NULL,
                is_archived INTEGER DEFAULT 0,
                created_at TEXT DEFAULT (datetime('now')),
                updated_at TEXT DEFAULT (datetime('now')),
                PRIMARY KEY (tenant_id, log_id, id),
                UNIQUE (tenant_id, log_id, name),
                UNIQUE (tenant_id, log_id, table_name)
            )
        `.execute(tx);

        if (hasTenant) {
            await sql`
                INSERT INTO entity_type_definitions_scoped (
                    tenant_id, log_id, id, name, display_name, table_name,
                    fields_json, is_archived, created_at, updated_at
                )
                SELECT tenant_id, log_id, id, name, display_name, table_name,
                       fields_json, is_archived, created_at, updated_at
                FROM entity_type_definitions
            `.execute(tx);
        } else {
            await sql`
                INSERT INTO entity_type_definitions_scoped (
                    tenant_id, log_id, id, name, display_name, table_name,
                    fields_json, is_archived, created_at, updated_at
                )
                SELECT ${tenantId}, ${logId}, id, name, display_name, table_name,
                       fields_json, is_archived, created_at, updated_at
                FROM entity_type_definitions
            `.execute(tx);
        }

        await sql`DROP TABLE entity_type_definitions`.execute(tx);
        await sql`ALTER TABLE entity_type_definitions_scoped RENAME TO entity_type_definitions`.execute(tx);
        await sql`
            CREATE INDEX IF NOT EXISTS idx_entity_type_definitions_scope_name
            ON entity_type_definitions (tenant_id, log_id, name)
        `.execute(tx);
    });
}
