/**
 * Shared headless snapshot baseline installation and archived history fallback.
 */

import { sql, type Insertable, type Kysely } from 'kysely';
import {
    checkpointDigest,
    verifyCheckpointManifest,
    type CheckpointEvent,
    type CheckpointManifest,
} from '@hearthlog/contracts/history/checkpoint';
import type { Database, RawEventTable } from '../db/types.js';
import { markHistoryIndexStale } from '../history/action-index.js';
import { markProjectionsCurrentWith, rebuildProjectionStateInTx } from './rebuild.js';
import type { MaterializerDeps, MaterializerScope } from './types.js';
import { rebuildCheckpointVersions } from './versions.js';

export const REPLAY_DIRECTIVES = ['WORKSPACE_RESTORED', 'EVENTS_EXCISED', 'EVENT_TOMBSTONED'] as const;

function row(event: CheckpointEvent, scope: MaterializerScope): Insertable<RawEventTable> {
    return {
        id: event.id,
        tenant_id: scope.tenantId,
        log_id: scope.logId,
        local_batch_id: `checkpoint:${event.id}`,
        local_sequence: event.version,
        action_id: event.action?.id ?? null,
        action_index: event.action?.index ?? null,
        action_size: event.action?.size ?? null,
        actor: event.actor ?? null,
        type: event.type,
        timestamp: event.timestamp,
        payload: JSON.stringify(event.payload),
        entity_id: event.entityId,
        entity_version: event.entityVersion,
        log_version: event.version,
        sync_state: 'synced',
        projection_state: 'effective',
        is_tombstoned: 0,
        rejection_code: null,
        rejection_detail: null,
    };
}

const STAGED_COLUMNS = [
    'id', 'tenant_id', 'log_id', 'local_batch_id', 'local_sequence', 'action_id', 'action_index',
    'action_size', 'actor', 'type', 'timestamp', 'payload', 'entity_id', 'entity_version', 'log_version', 'sync_state',
    'projection_state', 'is_tombstoned', 'rejection_code', 'rejection_detail',
] as const;

async function stageRows(
    db: Kysely<Database>,
    table: 'checkpoint_stage' | 'archived_history_stage',
    rows: ReadonlyArray<Insertable<RawEventTable>>,
): Promise<void> {
    if (rows.length === 0) return;
    const json = JSON.stringify(rows.map((values) => STAGED_COLUMNS.map((column) => values[column] ?? null)));
    await sql`INSERT INTO ${sql.raw(`temp.${table}`)} (${sql.join(STAGED_COLUMNS.map((column) => sql.ref(column)))})
        SELECT ${sql.raw(STAGED_COLUMNS.map((_, index) => `value ->> ${index}`).join(', '))} FROM json_each(${json})`.execute(db);
}

export async function baselineVersionWith(db: Kysely<Database>, scope: MaterializerScope): Promise<number> {
    const result = await db
        .selectFrom('log_baselines')
        .select('through_version')
        .where('tenant_id', '=', scope.tenantId)
        .where('log_id', '=', scope.logId)
        .executeTakeFirst();
    return result?.through_version ?? 0;
}

export async function directivesReachBehindWith(
    db: Kysely<Database>,
    scope: MaterializerScope,
    through: number,
    directives: ReadonlyArray<{ type: string; payload: unknown }>,
    laterIds: ReadonlySet<string> = new Set(),
): Promise<boolean> {
    const targets = new Set<string>();
    for (const directive of directives) {
        let payload: unknown = directive.payload;
        if (typeof payload === 'string') {
            try { payload = JSON.parse(payload); } catch { return true; }
        }
        if (typeof payload !== 'object' || payload === null) return true;
        const body = payload as Record<string, unknown>;
        if (directive.type === 'WORKSPACE_RESTORED') {
            if (typeof body.targetVersion !== 'number' || body.targetVersion <= through) return true;
        } else if (directive.type === 'EVENT_TOMBSTONED') {
            if (typeof body.eventId !== 'string' || !body.eventId) return true;
            targets.add(body.eventId);
        } else if (directive.type === 'EVENTS_EXCISED') {
            if (!Array.isArray(body.eventIds) || body.eventIds.some((id) => typeof id !== 'string' || !id)) return true;
            for (const id of body.eventIds as string[]) targets.add(id);
        } else {
            return true;
        }
    }
    const missing = [...targets].filter((id) => !laterIds.has(id));
    for (let offset = 0; offset < missing.length; offset += 400) {
        const chunk = missing.slice(offset, offset + 400);
        const present = await db
            .selectFrom('raw_events')
            .select('id')
            .where('tenant_id', '=', scope.tenantId)
            .where('log_id', '=', scope.logId)
            .where('id', 'in', chunk)
            .where((eb) => eb.or([eb('log_version', 'is', null), eb('log_version', '>', through)]))
            .execute();
        if (present.length < chunk.length) return true;
    }
    return false;
}

/** Install only verified chunks; publish base, projections, claims and coverage together. */
export async function installBaselineWith(
    deps: MaterializerDeps,
    manifest: CheckpointManifest,
    scope: MaterializerScope,
): Promise<void> {
    const client = deps.getLedgerClient?.();
    if (!client) throw new Error('Ledger client is required to install a snapshot baseline');
    const session = await client.getSession();
    verifyCheckpointManifest(manifest, session.appId, scope.logId);
    if (await checkpointDigest(JSON.stringify(manifest.pages)) !== manifest.sha256) {
        throw new Error('Invalid snapshot manifest digest');
    }
    await deps.withSchemaLock(async () => {
        if (await baselineVersionWith(deps.db, scope) >= manifest.throughVersion) return;
        await sql`DROP TABLE IF EXISTS temp.checkpoint_stage`.execute(deps.db);
        await sql`DROP TABLE IF EXISTS temp.checkpoint_claim_stage`.execute(deps.db);
        await sql`CREATE TEMP TABLE checkpoint_stage AS SELECT * FROM raw_events WHERE 0`.execute(deps.db);
        await sql`CREATE TEMP TABLE checkpoint_claim_stage AS SELECT * FROM entity_versions WHERE 0`.execute(deps.db);
        try {
            for (const [index, page] of manifest.pages.entries()) {
                const chunk = await client.getCheckpointChunk(scope.logId, index);
                const encoded = JSON.stringify(chunk);
                if (
                    await checkpointDigest(encoded) !== page.sha256 ||
                    chunk.events.length !== page.count ||
                    chunk.events.some((event) => !Number.isSafeInteger(event.version) || event.version < 1 || event.version > manifest.throughVersion) ||
                    chunk.claims.some(
                        (claim) =>
                            !claim.entityId ||
                            !Number.isSafeInteger(claim.currentVersion) ||
                            claim.currentVersion < 1 ||
                            !Number.isSafeInteger(claim.logVersion) ||
                            claim.logVersion < 1 ||
                            claim.logVersion > manifest.throughVersion,
                    )
                ) {
                    throw new Error('Snapshot page verification failed');
                }
                await stageRows(deps.db, 'checkpoint_stage', chunk.events.map((event) => row(event, scope)));
                const now = Date.now();
                await sql`INSERT INTO temp.checkpoint_claim_stage
                    SELECT ${scope.tenantId}, ${scope.logId}, value ->> 0, value ->> 1, value ->> 2, ${now}
                    FROM json_each(${JSON.stringify(chunk.claims.map((claim) => [claim.entityId, claim.currentVersion, claim.logVersion]))})`.execute(deps.db);
            }
            await deps.verifyScopeUnchanged?.(scope);
            await deps.db.transaction().execute(async (tx) => {
                await tx.deleteFrom('checkpoint_events').where('tenant_id', '=', scope.tenantId).where('log_id', '=', scope.logId).execute();
                await tx.deleteFrom('checkpoint_claims').where('tenant_id', '=', scope.tenantId).where('log_id', '=', scope.logId).execute();
                await tx.deleteFrom('raw_events').where('tenant_id', '=', scope.tenantId).where('log_id', '=', scope.logId)
                    .where('sync_state', '=', 'synced').where('log_version', '<=', manifest.throughVersion).execute();
                await sql`INSERT INTO checkpoint_events SELECT * FROM temp.checkpoint_stage`.execute(tx);
                await sql`INSERT INTO checkpoint_claims SELECT * FROM temp.checkpoint_claim_stage`.execute(tx);
                await tx.insertInto('log_baselines').values({
                    tenant_id: scope.tenantId,
                    log_id: scope.logId,
                    through_version: manifest.throughVersion,
                    manifest: JSON.stringify(manifest),
                }).onConflict((oc) => oc.columns(['tenant_id', 'log_id']).doUpdateSet({
                    through_version: manifest.throughVersion,
                    manifest: JSON.stringify(manifest),
                })).execute();
                await rebuildProjectionStateInTx(tx, scope, deps);
                await rebuildCheckpointVersions(tx, scope);
                await markHistoryIndexStale((query) => query.execute(tx), scope);
                await tx.insertInto('log_sync_state').values({
                    tenant_id: scope.tenantId,
                    log_id: scope.logId,
                    downloaded_head_version: manifest.throughVersion,
                    projected_head_version: manifest.throughVersion,
                    last_synced_at: new Date().toISOString(),
                }).onConflict((oc) => oc.columns(['tenant_id', 'log_id']).doUpdateSet((eb) => ({
                    downloaded_head_version: eb.fn('max', ['downloaded_head_version', eb.val(manifest.throughVersion)]),
                    projected_head_version: eb.fn('max', ['projected_head_version', eb.val(manifest.throughVersion)]),
                }))).execute();
                await markProjectionsCurrentWith({ ...deps, db: tx }, scope);
            });
            await deps.registry.loadDynamic(scope);
            deps.onChange?.({ kind: 'rebuild', scope });
        } finally {
            await sql`DROP TABLE IF EXISTS temp.checkpoint_stage`.execute(deps.db);
            await sql`DROP TABLE IF EXISTS temp.checkpoint_claim_stage`.execute(deps.db);
        }
    });
}

/** Explicit historical inspection/directive fallback, never the ordinary sync path. */
export async function loadArchivedHistoryWith(
    deps: MaterializerDeps,
    scope: MaterializerScope,
): Promise<void> {
    const through = await baselineVersionWith(deps.db, scope);
    if (!through) return;
    await deps.withSchemaLock(async () => {
        const client = deps.getLedgerClient?.();
        if (!client) throw new Error('Ledger client is required to load archived history');
        await sql`DROP TABLE IF EXISTS temp.archived_history_stage`.execute(deps.db);
        await sql`CREATE TEMP TABLE archived_history_stage AS SELECT * FROM raw_events WHERE 0`.execute(deps.db);
        let cursor = 0;
        try {
            while (cursor < through) {
                const events = await client.getEventPage(scope.logId, cursor, 512);
                if (!events.length) throw new Error('Archived history is incomplete');
                const page = [];
                for (const event of events) {
                    if (event.version > through) break;
                    if (event.version !== cursor + 1) throw new Error('Archived history contains a gap');
                    page.push(row(event, scope));
                    cursor = event.version;
                }
                await stageRows(deps.db, 'archived_history_stage', page);
            }
            await deps.verifyScopeUnchanged?.(scope);
            await deps.db.transaction().execute(async (tx) => {
                await sql`INSERT INTO raw_events SELECT * FROM temp.archived_history_stage WHERE 1
                    ON CONFLICT(tenant_id, log_id, id) DO UPDATE SET
                        log_version = excluded.log_version, entity_version = excluded.entity_version,
                        action_id = COALESCE(excluded.action_id, raw_events.action_id),
                        action_index = COALESCE(excluded.action_index, raw_events.action_index),
                        action_size = COALESCE(excluded.action_size, raw_events.action_size),
                        actor = COALESCE(excluded.actor, raw_events.actor), sync_state = 'synced',
                        projection_state = 'effective', rejection_code = NULL, rejection_detail = NULL`.execute(tx);
                await sql`UPDATE local_batches SET status = CASE WHEN EXISTS (
                    SELECT 1 FROM raw_events pending WHERE pending.tenant_id = local_batches.tenant_id
                        AND pending.log_id = local_batches.log_id AND pending.local_batch_id = local_batches.id
                        AND pending.log_version IS NULL
                    ) THEN 'pending' ELSE 'synced' END
                    WHERE tenant_id = ${scope.tenantId} AND log_id = ${scope.logId}
                        AND id IN (SELECT raw.local_batch_id FROM raw_events raw
                            JOIN temp.archived_history_stage staged USING(tenant_id, log_id, id))`.execute(tx);
                await sql`UPDATE raw_events SET projection_state = 'effective'
                    WHERE tenant_id = ${scope.tenantId} AND log_id = ${scope.logId}
                      AND projection_state = 'baseline_covered' AND log_version <= ${through}`.execute(tx);
                for (const table of ['checkpoint_events', 'checkpoint_claims', 'log_baselines'] as const) {
                    await tx.deleteFrom(table).where('tenant_id', '=', scope.tenantId).where('log_id', '=', scope.logId).execute();
                }
                await rebuildProjectionStateInTx(tx, scope, deps);
                await rebuildCheckpointVersions(tx, scope);
                await markHistoryIndexStale((query) => query.execute(tx), scope);
                await markProjectionsCurrentWith({ ...deps, db: tx }, scope);
            });
            await deps.registry.loadDynamic(scope);
            deps.onChange?.({ kind: 'rebuild', scope });
        } finally {
            await sql`DROP TABLE IF EXISTS temp.archived_history_stage`.execute(deps.db);
        }
    });
}
