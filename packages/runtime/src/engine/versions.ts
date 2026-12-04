/**
 * Headless entity version cache helpers shared by browser and Node runtimes.
 */

import { sql, type Kysely, type Transaction } from 'kysely';
import type { Database } from '../db/types.js';
import type { StoredEvent } from '../ledger/types.js';
import type { MaterializerScope } from './types.js';

/**
 * Record accepted entity versions in one statement, in the caller's transaction. SQLite resolves repeated entities
 * and older notifications monotonically.
 */
export async function writeEntityVersions(
    executor: Kysely<Database> | Transaction<Database>,
    scope: MaterializerScope,
    events: readonly StoredEvent[],
    now = Date.now(),
): Promise<void> {
    if (events.length === 0) return;
    const rows = JSON.stringify(events.map((event) => [event.entityId, event.entityVersion, event.version]));
    await sql`
        INSERT INTO entity_versions (tenant_id, log_id, entity_id, current_version, log_version, updated_at)
        SELECT ${scope.tenantId}, ${scope.logId}, value ->> 0, value ->> 1, value ->> 2, ${now} FROM json_each(${rows}) WHERE true
        ON CONFLICT (tenant_id, log_id, entity_id) DO UPDATE SET
          current_version = max(current_version, excluded.current_version),
          log_version = max(log_version, excluded.log_version),
          updated_at = excluded.updated_at
    `.execute(executor);
}

/**
 * Populate `entity_versions` for a scope from both `checkpoint_claims` and accepted `raw_events`.
 */
export async function rebuildCheckpointVersions(
    database: Kysely<Database> | Transaction<Database>,
    scope: MaterializerScope,
): Promise<void> {
    await sql`INSERT INTO entity_versions (tenant_id, log_id, entity_id, current_version, log_version, updated_at)
        SELECT tenant_id, log_id, entity_id, MAX(current_version), MAX(log_version), MAX(updated_at) FROM (
            SELECT tenant_id, log_id, entity_id, current_version, log_version, updated_at FROM checkpoint_claims
            UNION ALL SELECT tenant_id, log_id, entity_id, entity_version, log_version, timestamp FROM raw_events
                WHERE sync_state = 'synced' AND entity_id IS NOT NULL AND entity_version IS NOT NULL AND log_version IS NOT NULL
        ) WHERE tenant_id = ${scope.tenantId} AND log_id = ${scope.logId} GROUP BY tenant_id, log_id, entity_id
        ON CONFLICT(tenant_id, log_id, entity_id) DO UPDATE SET current_version = excluded.current_version,
            log_version = excluded.log_version, updated_at = excluded.updated_at`.execute(database);
}

/** Clear and rebuild `entity_versions` for a scope. */
export async function rebuildVersionCacheWith(
    database: Kysely<Database>,
    scope: MaterializerScope,
): Promise<void> {
    await database
        .deleteFrom('entity_versions')
        .where('tenant_id', '=', scope.tenantId)
        .where('log_id', '=', scope.logId)
        .execute();
    await rebuildCheckpointVersions(database, scope);
}

export async function getEntityCurrentVersion(
    database: Kysely<Database>,
    scope: MaterializerScope,
    entityId: string,
): Promise<number | null> {
    const result = await database
        .selectFrom('entity_versions')
        .select('current_version')
        .where('tenant_id', '=', scope.tenantId)
        .where('log_id', '=', scope.logId)
        .where('entity_id', '=', entityId)
        .executeTakeFirst();
    return result?.current_version ?? null;
}
