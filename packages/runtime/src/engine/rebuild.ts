/**
 * Shared headless read-model rebuild and schema reconciliation engine.
 *
 * Used identically by the browser OPFS runtime (`event/rebuild.ts`) and local
 * Node runtimes (`@hearthlog/mcp`). Zero browser globals.
 */

import { sql, type Transaction } from 'kysely';
import { currentProjections, moduleTables, recordedProjections, staleModules } from '../db/module-projections.js';
import { migrateCoreSchema, recreateModuleProjectionTablesFor } from '../db/schema.js';
import { SCHEMA_VERSION } from '../db/schema-version.js';
import type { Database } from '../db/types.js';
import { materializeDynamicEntities } from '../event/dynamic-materializer.js';
import { buildBulkProjectionSQL, buildRecordProjectionSQL, RECORD_ROW_PREFIX, type EntityProjectionConfig } from '../event/projection-builder.js';
import { reconcileRestoredEvents } from '../history/legacy-replay.js';
import type { MaterializerDeps, MaterializerScope } from './types.js';
import { rebuildVersionCacheWith } from './versions.js';

const SCHEMA_VERSION_KEY = 'schema-version';
const PROJECTED_TABLES_KEY = 'projected-tables';

export function projectionFingerprintFor(
    approvedTables: ReadonlySet<string>,
    enabledFeatures: ReadonlySet<string>,
    dynamicEntities: boolean,
    projections: ReadonlyArray<{ module: string; version: number }> = currentProjections(enabledFeatures),
): string {
    return JSON.stringify({
        schema: SCHEMA_VERSION,
        tables: [...approvedTables].sort(),
        projections,
        dynamicEntities,
    });
}

function fingerprintKey(scope: MaterializerScope): string {
    return `projection-fingerprint:${scope.tenantId}:${scope.logId}`;
}

export async function markProjectionsCurrentWith(
    deps: Pick<MaterializerDeps, 'db' | 'approvedTables' | 'enabledFeatures' | 'dynamicEntities'>,
    scope: MaterializerScope,
): Promise<void> {
    const key = fingerprintKey(scope);
    const value = projectionFingerprintFor(deps.approvedTables, deps.enabledFeatures, deps.dynamicEntities);
    await deps.db.insertInto('schema_meta').values({ key, value })
        .onConflict(oc => oc.column('key').doUpdateSet({ value })).execute();
}

export async function forgetProjectionsWith(
    deps: Pick<MaterializerDeps, 'db'>,
    scope: MaterializerScope,
): Promise<void> {
    await deps.db.deleteFrom('schema_meta').where('key', '=', fingerprintKey(scope)).execute();
}

export async function projectionsCurrentWith(
    deps: Pick<MaterializerDeps, 'db' | 'approvedTables' | 'enabledFeatures' | 'dynamicEntities'>,
    scope: MaterializerScope,
    expected = projectionFingerprintFor(deps.approvedTables, deps.enabledFeatures, deps.dynamicEntities),
): Promise<boolean> {
    const fingerprint = await deps.db.selectFrom('schema_meta').select('value')
        .where('key', '=', fingerprintKey(scope)).executeTakeFirst();
    if (fingerprint?.value !== expected) return false;
    const progress = await deps.db
        .selectFrom('log_sync_state')
        .select(['downloaded_head_version', 'projected_head_version'])
        .where('tenant_id', '=', scope.tenantId)
        .where('log_id', '=', scope.logId)
        .executeTakeFirst();
    return (progress?.projected_head_version ?? 0) === (progress?.downloaded_head_version ?? 0);
}

async function rebuildDynamicDefinitionsInTx(
    tx: Transaction<Database>,
    scope: MaterializerScope,
    dynamicEntities: boolean,
    includePendingDdl = false,
): Promise<EntityProjectionConfig[]> {
    if (!dynamicEntities) {
        await tx
            .deleteFrom('entity_type_definitions')
            .where('tenant_id', '=', scope.tenantId)
            .where('log_id', '=', scope.logId)
            .execute();
        return [];
    }

    const stagedTable = '__stor_live_effective_events';
    try {
        await tx
            .deleteFrom('entity_type_definitions')
            .where('tenant_id', '=', scope.tenantId)
            .where('log_id', '=', scope.logId)
            .execute();
        await sql.raw(`DROP TABLE IF EXISTS temp."${stagedTable}"`).execute(tx);
        await sql`
            CREATE TEMP TABLE ${sql.raw(`"${stagedTable}"`)} AS
            SELECT * FROM main.projection_events
            WHERE tenant_id = ${scope.tenantId}
              AND log_id = ${scope.logId}
              AND (projection_state = 'effective' OR (${includePendingDdl ? 1 : 0} = 1 AND projection_state = 'pending_ddl'))
              AND is_tombstoned = 0
        `.execute(tx);
        const result = await materializeDynamicEntities({
            database: tx,
            schema: 'main',
            sourceSchema: 'temp',
            sourceTable: stagedTable,
            scope,
            registerLive: false,
        });
        return result.activeProjectionConfigs;
    } finally {
        await sql.raw(`DROP TABLE IF EXISTS temp."${stagedTable}"`).execute(tx);
    }
}

/** Fill emptied tables: straight from the snapshot's finished records where there are any, the rest from events. */
async function fillTables(tx: Transaction<Database>, scope: MaterializerScope, configs: readonly EntityProjectionConfig[]): Promise<void> {
    const finished = await tx.selectFrom('checkpoint_events').select('id')
        .where('tenant_id', '=', scope.tenantId).where('log_id', '=', scope.logId)
        .where('id', '>=', RECORD_ROW_PREFIX).where('id', '<', `${RECORD_ROW_PREFIX}\uffff`)
        .limit(1).executeTakeFirst();
    for (const config of configs) {
        if (finished) await buildRecordProjectionSQL(config, scope).execute(tx);
        await buildBulkProjectionSQL(config, scope, { exceptFinishedRecords: Boolean(finished) }).execute(tx);
    }
}

/** Rebuild all static and dynamic projections inside the caller's transaction. */
export async function rebuildProjectionStateInTx(
    tx: Transaction<Database>,
    scope: MaterializerScope,
    deps: Pick<MaterializerDeps, 'registry' | 'dynamicEntities' | 'log'>,
    includePendingDdl = false,
): Promise<void> {
    const staticConfigs = deps.registry.staticConfigs();
    const previousTables = deps.registry.allTables();
    await reconcileRestoredEvents(tx, scope, includePendingDdl);
    const dynamicConfigs = await rebuildDynamicDefinitionsInTx(tx, scope, deps.dynamicEntities, includePendingDdl);
    const configs = [...staticConfigs, ...dynamicConfigs];
    deps.log?.info?.('[Event] Clearing existing read model tables for active log');

    for (const table of new Set([...previousTables, ...configs.map((config) => config.tableName)])) {
        await tx
            .deleteFrom(table as keyof Database)
            .where('tenant_id', '=', scope.tenantId)
            .where('log_id', '=', scope.logId)
            .execute();
    }
    await tx
        .deleteFrom('entity_versions')
        .where('tenant_id', '=', scope.tenantId)
        .where('log_id', '=', scope.logId)
        .execute();
    deps.log?.info?.('[Event] Read model tables cleared for scope');

    await fillTables(tx, scope, configs);
}

export async function rebuildReadModelWith(
    deps: MaterializerDeps,
    scope: MaterializerScope,
    options: { includePendingDdl?: boolean } = {},
): Promise<void> {
    deps.log?.info?.('[Event] Starting read model rebuild');
    await deps.db.transaction().execute(async (tx) => {
        await rebuildProjectionStateInTx(tx, scope, deps, options.includePendingDdl);
        await rebuildVersionCacheWith(tx, scope);
        await markProjectionsCurrentWith({ ...deps, db: tx }, scope);
    });
    await deps.registry.loadDynamic(scope);
    deps.onChange?.({ kind: 'rebuild', scope });
    deps.log?.info?.('[Event] Read model rebuild completed successfully');
}

/** Refill only these tables from the events, when everything else in the log's read model is known to be current. */
async function refillTablesWith(deps: MaterializerDeps, scope: MaterializerScope, tables: ReadonlySet<string>): Promise<void> {
    deps.log?.info?.(`[Event] Refilling ${tables.size} read model tables`);
    await deps.db.transaction().execute(async (tx) => {
        const configs = deps.registry.staticConfigs().filter(({ tableName }) => tables.has(tableName));
        for (const { tableName } of configs) {
            await tx.deleteFrom(tableName as keyof Database)
                .where('tenant_id', '=', scope.tenantId)
                .where('log_id', '=', scope.logId)
                .execute();
        }
        await fillTables(tx, scope, configs);
        await markProjectionsCurrentWith({ ...deps, db: tx }, scope);
    });
    deps.onChange?.({ kind: 'rebuild', scope });
}

export async function rebuildIfSchemaChangedWith(
    deps: MaterializerDeps,
    scope: MaterializerScope,
    options: { registryLoaded?: boolean } = {},
): Promise<boolean> {
    if (deps.ensureSchema) {
        await deps.ensureSchema(scope);
    } else {
        await deps.withSchemaLock(() => migrateCoreSchema(scope, deps.db, deps.approvedTables));
    }

    // A caller that just activated this scope has loaded its runtime-defined entities already; a rebuild below
    // loads them again afterwards.
    if (!options.registryLoaded) await deps.registry.loadDynamic(scope);

    return deps.withSchemaLock(async () => {
        const storedVersion = await deps.kv.get<number>(SCHEMA_VERSION_KEY);
        const projectedTables = [...deps.approvedTables].sort();
        const storedTables = await deps.kv.get<string[]>(PROJECTED_TABLES_KEY);
        const tablesUnchanged = JSON.stringify(storedTables) === JSON.stringify(projectedTables);

        const projections = currentProjections(deps.enabledFeatures);
        const storedProjections = await deps.db
            .selectFrom('module_migrations')
            .select(['module_id', 'projection_version'])
            .execute();
        const stale = staleModules(storedProjections, projections);

        if (storedVersion === SCHEMA_VERSION && tablesUnchanged && stale.length === 0) {
            deps.log?.info?.('[Event] Schema version unchanged, skipping rebuild');
            if (await projectionsCurrentWith(deps, scope)) return false;
            await rebuildReadModelWith(deps, scope);
            return true;
        }

        deps.log?.info?.(
            `[Event] Schema version (${storedVersion} → ${SCHEMA_VERSION}), projected tables, or module projections (${stale.join(', ') || 'none'}) changed, rebuilding...`,
        );
        const tables = moduleTables(stale);
        // Read before the tables go: recreating them forgets which logs were current.
        const onlyModulesChanged = storedVersion === SCHEMA_VERSION && tablesUnchanged
            && await projectionsCurrentWith(deps, scope, projectionFingerprintFor(deps.approvedTables, deps.enabledFeatures,
                deps.dynamicEntities, recordedProjections(storedProjections, projections)));
        if (stale.length > 0) {
            if (deps.recreateModuleTables) {
                await deps.recreateModuleTables(tables);
            } else {
                await recreateModuleProjectionTablesFor(deps.db, tables, deps.approvedTables);
            }
        }
        if (onlyModulesChanged) await refillTablesWith(deps, scope, new Set(tables));
        else await rebuildReadModelWith(deps, scope);
        await deps.kv.set(SCHEMA_VERSION_KEY, SCHEMA_VERSION);
        await deps.kv.set(PROJECTED_TABLES_KEY, projectedTables);
        for (const { module, version } of projections) {
            await deps.db
                .insertInto('module_migrations')
                .values({ module_id: module, projection_version: version, applied_at: new Date().toISOString() })
                .onConflict((conflict) =>
                    conflict.column('module_id').doUpdateSet({
                        projection_version: version,
                        applied_at: new Date().toISOString(),
                    }),
                )
                .execute();
        }
        return true;
    });
}
