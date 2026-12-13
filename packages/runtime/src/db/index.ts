/**
 * Browser Database Configuration (SQLocal OPFS)
 *
 * Core DDL and migrations live in `./schema.ts` and are shared with the Node
 * runtime (`./node-sqlite.ts`). Entity types and tables are auto-generated from
 * entity-definitions.ts.
 */

import { SQLocalKysely } from 'sqlocal/kysely';
import { Kysely } from 'kysely';

import { getEntityDDLForTables } from '#generated/schema';
import {
    getSessionContext,
    setSessionContext,
    type ActiveContext,
} from './session-context.js';
import { tenant } from '@hearthlog/contracts/tenant/config';
import { SCHEMA_LOCK_NAME, withTabLock } from '../store/tab-coordination.js';
import { preferredOpfsVfs } from './opfs-vfs.js';
import { launch } from '../store/launch-history.js';
import {
    CORE_TABLE_DDLS,
    SCHEMA_META_DDL,
    getLocalSchemaVersionFor,
    LOCAL_PAGE_CACHE_KIB,
    migrateCoreSchema,
    recreateModuleProjectionTablesFor,
    refreshQueryStatisticsFor,
} from './schema.js';
import { SCHEMA_VERSION } from './schema-version.js';
import type { Database, SchemaMigrationContext } from './types.js';

export type {
    ActiveContext,
    ActiveContextTable,
    Database,
    EntityTypeDefinitionTable,
    EntityVersionTable,
    KeyValueStore,
    LocalBatchTable,
    LogSyncStateTable,
    ModuleMigrationTable,
    OutboxOperationItemTable,
    OutboxOperationTable,
    RawEventTable,
    ResolutionActionTable,
    SchemaMetaTable,
    SchemaMigrationContext,
    Scope,
    SyncLogTable,
} from './types.js';
export { LOCAL_PAGE_CACHE_KIB } from './schema.js';

// ============================================================================
// Database Initialization (Browser SQLocal Singleton)
// ============================================================================

// SAFETY: `globalThis` is an untyped host object; the only property this
// module reads from it is the SQLocal singleton it wrote itself under HMR.
const globalForDb = globalThis as unknown as {
    sqlocalDb: SQLocalKysely | undefined;
};

/** The OPFS file name of the local database (browser session storage in e2e builds). */
export const DATABASE_PATH = import.meta.env.VITE_E2E === '1' ? 'session' : 'stor';

export const sqlocalDb =
    globalForDb.sqlocalDb ??
    new SQLocalKysely({
        databasePath: DATABASE_PATH,
        vfs: preferredOpfsVfs(),
        // The first connection ends the launch's "Open database" step (page start → SQLite ready).
        onConnect: (reason) => {
            if (reason === 'initial' && typeof performance !== 'undefined') launch.step('Open database', 0);
        },
        onInit: () => {
            // Get entity DDLs from the generated schema, restricted to the
            // entities this tenant is approved for (feature-scoped SQLite):
            // tenants only get projection tables for their enabled features.
            const entityDDLs = getEntityDDLForTables(
                tenant.approvedEntities.tables,
            ).map((ddl) => ({ sql: ddl, params: [] }));

            return [
                // Per connection, so it runs on every (re)initialization.
                { sql: `PRAGMA cache_size = -${LOCAL_PAGE_CACHE_KIB}`, params: [] },
                { sql: SCHEMA_META_DDL, params: [] },
                ...entityDDLs,
                ...CORE_TABLE_DDLS.map((ddl) => ({ sql: ddl, params: [] })),
            ];
        },
    });

if (process.env.NODE_ENV !== 'production') {
    globalForDb.sqlocalDb = sqlocalDb;
}

const { dialect } = sqlocalDb;
export const db = new Kysely<Database>({ dialect });

/**
 * Set once this tab has brought its own database to the current schema for the tenant's approved tables. Nothing
 * drops core tables while a tab runs (resetting local data reloads the page), so later checks in the same tab, such
 * as a log switch or the rebuild check after activation, have nothing left to do.
 */
let currentSchemaVerified = false;

function isTabDatabase(database: Kysely<Database>, approvedTables: ReadonlySet<string>): boolean {
    return database === db && approvedTables === tenant.approvedEntities.tables;
}

export async function ensureCoreSchema(
    context?: SchemaMigrationContext,
    database: Kysely<Database> = db,
    approvedTables: ReadonlySet<string> = tenant.approvedEntities.tables,
): Promise<void> {
    const remembered = isTabDatabase(database, approvedTables);
    if (remembered && currentSchemaVerified) return;
    // Current-version feature reconciliation can change tables too. Inspect
    // and repair inside the same lock used by migrations and read-model rebuilds.
    await withTabLock(SCHEMA_LOCK_NAME, () =>
        migrateCoreSchema(context, database, approvedTables),
    );
    if (remembered) currentSchemaVerified = true;
}

/**
 * Checks this tab's database before the Ledger session is known, so startup does not wait for the network first.
 * Only a database already at the current version is handled: that path needs no tenant or log. An older database
 * returns false untouched and migrates once `setActiveContext` has the verified scope.
 */
export async function prepareCoreSchema(): Promise<boolean> {
    if (currentSchemaVerified) return true;
    return withTabLock(SCHEMA_LOCK_NAME, async () => {
        if (currentSchemaVerified) return true;
        if (await getLocalSchemaVersionFor(db) !== SCHEMA_VERSION) return false;
        await migrateCoreSchema(undefined, db, tenant.approvedEntities.tables);
        currentSchemaVerified = true;
        return true;
    });
}

export async function recreateModuleProjectionTables(
    database: Kysely<Database>,
    tables: readonly string[],
    approvedTables: ReadonlySet<string> = tenant.approvedEntities.tables,
): Promise<void> {
    return recreateModuleProjectionTablesFor(database, tables, approvedTables);
}

export async function refreshQueryStatistics(database: Kysely<Database> = db): Promise<void> {
    return refreshQueryStatisticsFor(database);
}

export async function getLocalSchemaVersion(database: Kysely<Database> = db): Promise<number> {
    return getLocalSchemaVersionFor(database);
}

/**
 * Activates context for this tab and persists last-used defaults for cold start.
 * Concurrent tabs keep their own session context; only the shared last-used row is overwritten.
 */
export async function setActiveContext(context: ActiveContext): Promise<void> {
    setSessionContext(context);
    await ensureCoreSchema({
        tenantId: context.tenantId,
        logId: context.logId,
    });
    const persisted = await db
        .selectFrom('active_context')
        .select(['tenant_id', 'principal_id', 'log_id', 'ledger_origin'])
        .where('id', '=', 1)
        .executeTakeFirst();
    const contextChanged =
        !persisted ||
        persisted.tenant_id !== context.tenantId ||
        persisted.principal_id !== context.principalId ||
        persisted.log_id !== context.logId ||
        persisted.ledger_origin !== context.ledgerOrigin;
    if (contextChanged) {
        await db
            .insertInto('active_context')
            .values({
                id: 1,
                tenant_id: context.tenantId,
                principal_id: context.principalId,
                log_id: context.logId,
                ledger_origin: context.ledgerOrigin,
                updated_at: new Date().toISOString(),
            })
            .onConflict((oc) =>
                oc.column('id').doUpdateSet({
                    tenant_id: context.tenantId,
                    principal_id: context.principalId,
                    log_id: context.logId,
                    ledger_origin: context.ledgerOrigin,
                    updated_at: new Date().toISOString(),
                }),
            )
            .execute();
    }

    const syncState = await db
        .selectFrom('log_sync_state')
        .select('log_id')
        .where('tenant_id', '=', context.tenantId)
        .where('log_id', '=', context.logId)
        .executeTakeFirst();
    if (!syncState) {
        await db
            .insertInto('log_sync_state')
            .values({
                tenant_id: context.tenantId,
                log_id: context.logId,
                downloaded_head_version: 0,
                projected_head_version: 0,
                last_synced_at: null,
            })
            .execute();
    }
}

/** Last-used context persisted in OPFS (shared across tabs). Prefer getActiveContext(). */
export async function getPersistedActiveContext(): Promise<ActiveContext | null> {
    const row = await db
        .selectFrom('active_context')
        .selectAll()
        .where('id', '=', 1)
        .executeTakeFirst();
    return row
        ? {
              tenantId: row.tenant_id,
              principalId: row.principal_id,
              logId: row.log_id,
              ledgerOrigin: row.ledger_origin,
          }
        : null;
}

/**
 * This tab's active context. Session (tab-local) wins; OPFS last-used is cold-start fallback only.
 */
export async function getActiveContext(): Promise<ActiveContext | null> {
    return getSessionContext() ?? (await getPersistedActiveContext());
}

export async function requireActiveContext(): Promise<ActiveContext> {
    const session = getSessionContext();
    if (session) return session;

    const persisted = await getPersistedActiveContext();
    if (!persisted)
        throw new Error('Local Ledger context has not been initialized');

    // Hydrate this tab so subsequent work does not re-read a row another tab may overwrite.
    setSessionContext(persisted);
    return persisted;
}

export async function clearActiveContext(): Promise<void> {
    setSessionContext(null);
    await db.deleteFrom('active_context').where('id', '=', 1).execute();
}
