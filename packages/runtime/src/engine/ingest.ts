/**
 * Shared headless event ingestion and incremental projection engine.
 *
 * Used identically by the browser (`event/handlers.ts`) and local Node runtimes
 * (`@hearthlog/mcp`). Zero browser globals.
 */

import { EVENTS_EXCISED, WORKSPACE_RESTORED } from '@hearthlog/contracts/history/replay-selection';
import { sql, type Transaction } from 'kysely';
import type { Database } from '../db/types.js';
import { projectEntitySet } from '../event/projection-builder.js';
import { schemaTombstoneIds } from '../event/schema-effects.js';
import type { TombstoneEvent } from '../event/types.js';
import { indexIngestedActions, markHistoryIndexStale } from '../history/action-index.js';
import { hasReplayDirectives } from '../history/legacy-replay.js';
import type { StoredEvent } from '../ledger/types.js';
import { recordIngestedProgress } from '../store/sync-progress.js';
import {
    baselineVersionWith,
    directivesReachBehindWith,
    loadArchivedHistoryWith,
    REPLAY_DIRECTIVES,
} from './baseline.js';
import { forgetProjectionsWith, rebuildReadModelWith } from './rebuild.js';
import type {
    EntityRegistryAdapter,
    IngestOptions,
    IngestResult,
    MaterializerDeps,
    MaterializerLogger,
    MaterializerScope,
} from './types.js';
import { writeEntityVersions } from './versions.js';

export const SERVER_BATCH_ID = 'server';
const EVENT_WRITE_BATCH_SIZE = 512;
const PROJECTION_BATCH_SIZE = 100;

function compareStoredEvents(a: StoredEvent, b: StoredEvent): number {
    return a.version - b.version || a.timestamp - b.timestamp || a.id.localeCompare(b.id);
}

export async function storeIncomingBatch(
    events: readonly StoredEvent[],
    tx: Transaction<Database>,
    scope: MaterializerScope,
): Promise<void> {
    const rows = JSON.stringify(events.map((event) => ({
        id: event.id,
        version: event.version,
        actionId: event.action?.id ?? null,
        actionIndex: event.action?.index ?? null,
        actionSize: event.action?.size ?? null,
        actor: event.actor ?? null,
        type: event.type,
        timestamp: event.timestamp,
        payload: JSON.stringify(event.payload),
        entityId: event.entityId,
        entityVersion: event.entityVersion,
    })));
    await sql`
        INSERT INTO raw_events (id, tenant_id, log_id, local_batch_id, local_sequence, action_id, action_index,
            action_size, actor, type, timestamp, payload, entity_id, entity_version, log_version, sync_state,
            projection_state, rejection_code, rejection_detail, is_tombstoned)
        SELECT json_extract(value, '$.id'), ${scope.tenantId}, ${scope.logId}, ${SERVER_BATCH_ID},
            json_extract(value, '$.version'), json_extract(value, '$.actionId'), json_extract(value, '$.actionIndex'),
            json_extract(value, '$.actionSize'), json_extract(value, '$.actor'), json_extract(value, '$.type'),
            json_extract(value, '$.timestamp'), json_extract(value, '$.payload'), json_extract(value, '$.entityId'),
            json_extract(value, '$.entityVersion'), json_extract(value, '$.version'), 'synced', 'effective', NULL, NULL, 0
        FROM json_each(${rows}) WHERE true
        ON CONFLICT (tenant_id, log_id, id) DO UPDATE SET
            log_version = excluded.log_version,
            action_id = COALESCE(excluded.action_id, raw_events.action_id),
            action_index = CASE WHEN excluded.action_id IS NOT NULL THEN excluded.action_index ELSE raw_events.action_index END,
            action_size = CASE WHEN excluded.action_id IS NOT NULL THEN excluded.action_size ELSE raw_events.action_size END,
            actor = CASE WHEN excluded.actor IS NOT NULL AND excluded.actor <> '' THEN excluded.actor ELSE raw_events.actor END,
            entity_version = excluded.entity_version,
            entity_id = excluded.entity_id,
            sync_state = 'synced',
            projection_state = CASE WHEN raw_events.projection_state = 'restored_out' THEN 'restored_out' ELSE 'effective' END,
            rejection_code = NULL,
            rejection_detail = NULL
    `.execute(tx);

    await sql`
        UPDATE local_batches SET
            status = CASE WHEN EXISTS (
                SELECT 1 FROM raw_events pending
                WHERE pending.tenant_id = local_batches.tenant_id
                  AND pending.log_id = local_batches.log_id
                  AND pending.local_batch_id = local_batches.id
                  AND pending.log_version IS NULL
            ) THEN 'pending' ELSE 'synced' END,
            updated_at = ${new Date().toISOString()}
        WHERE tenant_id = ${scope.tenantId} AND log_id = ${scope.logId}
          AND id IN (
            SELECT DISTINCT accepted.local_batch_id
            FROM json_each(${JSON.stringify(events.map((event) => event.id))}) AS wanted
            CROSS JOIN raw_events accepted
            WHERE accepted.tenant_id = ${scope.tenantId}
              AND accepted.log_id = ${scope.logId}
              AND accepted.id = wanted.value
              AND accepted.local_batch_id <> ${SERVER_BATCH_ID}
          )
    `.execute(tx);
}

export async function projectAffectedEntitiesWith(
    registry: EntityRegistryAdapter,
    entityIds: ReadonlySet<string>,
    tx: Transaction<Database>,
    scope: MaterializerScope,
    log?: MaterializerLogger,
): Promise<void> {
    const byType = new Map<string, string[]>();
    for (const entityId of entityIds) {
        const [entityType, uuid] = entityId.split(':');
        if (!entityType || !uuid) {
            log?.warn?.('[Event] Invalid entity ID format for projection:', entityId);
            continue;
        }
        if (!registry.get(entityType)) continue;
        const ids = byType.get(entityType) ?? [];
        ids.push(entityId);
        byType.set(entityType, ids);
    }
    for (const [type, ids] of byType) {
        const entry = registry.get(type);
        if (!entry) continue;
        for (let offset = 0; offset < ids.length; offset += PROJECTION_BATCH_SIZE) {
            const batch = ids.slice(offset, offset + PROJECTION_BATCH_SIZE);
            await projectEntitySet(entry.projection, batch, tx, scope);
        }
    }
}

/**
 * Recompute the records one local batch touched, after its standing changed. Returns the batch's event types, or null
 * when it holds an event that changes how other events read (an undo, a restore, a removal from history, a record
 * type): only a rebuild settles those.
 */
export async function reprojectLocalBatchWith(
    registry: EntityRegistryAdapter,
    batchId: string,
    tx: Transaction<Database>,
    scope: MaterializerScope,
    log?: MaterializerLogger,
): Promise<string[] | null> {
    const events = await tx.selectFrom('raw_events').select(['type', 'entity_id'])
        .where('tenant_id', '=', scope.tenantId)
        .where('log_id', '=', scope.logId)
        .where('local_batch_id', '=', batchId)
        .execute();
    if (events.some(({ type }) => type.startsWith('ENTITY_TYPE_') || type === 'EVENT_TOMBSTONED'
        || type === WORKSPACE_RESTORED || type === EVENTS_EXCISED)) return null;
    const entityIds = new Set(events.flatMap((event) => event.entity_id ? [event.entity_id] : []));
    await projectAffectedEntitiesWith(registry, entityIds, tx, scope, log);
    return [...new Set(events.map((event) => event.type))];
}

async function applyTombstoneAndGetEntityId(
    event: TombstoneEvent,
    tx: Transaction<Database>,
    scope: MaterializerScope,
    log?: MaterializerLogger,
): Promise<string | null> {
    const targetEventId = event.payload.eventId;
    log?.info?.('[Event] Applying tombstone for target event:', targetEventId);

    const targetEvent = await tx
        .selectFrom('raw_events')
        .select(['entity_id', 'type'])
        .where('id', '=', targetEventId)
        .where('tenant_id', '=', scope.tenantId)
        .where('log_id', '=', scope.logId)
        .executeTakeFirst();

    if (!targetEvent) {
        log?.warn?.('[Event] Tombstone target event not found:', targetEventId);
        return null;
    }

    await tx
        .updateTable('raw_events')
        .set({ is_tombstoned: 1 })
        .where('id', '=', targetEventId)
        .where('tenant_id', '=', scope.tenantId)
        .where('log_id', '=', scope.logId)
        .execute();

    return targetEvent.entity_id || null;
}

export async function clearProjectionsWith(
    deps: MaterializerDeps,
    scope: MaterializerScope,
): Promise<void> {
    deps.log?.info?.('[Event] Clearing active projections');
    const tablesToClear = [...new Set(deps.registry.allTables())];
    await deps.db.transaction().execute(async (tx) => {
        for (const table of tablesToClear) {
            await tx.deleteFrom(table as keyof Database)
                .where('tenant_id', '=', scope.tenantId)
                .where('log_id', '=', scope.logId)
                .execute();
        }
        await tx.deleteFrom('entity_versions')
            .where('tenant_id', '=', scope.tenantId)
            .where('log_id', '=', scope.logId)
            .execute();
        await tx.deleteFrom('entity_type_definitions')
            .where('tenant_id', '=', scope.tenantId)
            .where('log_id', '=', scope.logId)
            .execute();
        await forgetProjectionsWith({ db: tx }, scope);
    });
    deps.registry.clearDynamic();
    deps.onClearEventCache?.();
}

export async function deleteLogDataWith(
    deps: MaterializerDeps,
    scope: MaterializerScope,
): Promise<void> {
    await deps.db.transaction().execute(async (tx) => {
        const operations = await tx.selectFrom('outbox_operations')
            .select('id')
            .where('tenant_id', '=', scope.tenantId)
            .where('log_id', '=', scope.logId)
            .execute();
        if (operations.length > 0) {
            await tx.deleteFrom('outbox_operation_items')
                .where('operation_id', 'in', operations.map((operation) => operation.id))
                .execute();
        }
        await tx.deleteFrom('outbox_operations').where('tenant_id', '=', scope.tenantId).where('log_id', '=', scope.logId).execute();
        await tx.deleteFrom('local_batches').where('tenant_id', '=', scope.tenantId).where('log_id', '=', scope.logId).execute();
        await tx.deleteFrom('raw_events').where('tenant_id', '=', scope.tenantId).where('log_id', '=', scope.logId).execute();
        for (const table of ['checkpoint_events', 'checkpoint_claims', 'log_baselines'] as const) {
            await tx.deleteFrom(table).where('tenant_id', '=', scope.tenantId).where('log_id', '=', scope.logId).execute();
        }
        await tx.deleteFrom('log_sync_state').where('tenant_id', '=', scope.tenantId).where('log_id', '=', scope.logId).execute();
        await markHistoryIndexStale((query) => query.execute(tx), scope);
    });
    await clearProjectionsWith(deps, scope);
}

async function undoesReplayDirective(
    deps: Pick<MaterializerDeps, 'db'>,
    scope: MaterializerScope,
    storedEvents: readonly StoredEvent[],
): Promise<boolean> {
    const targetIds = storedEvents
        .filter((event) => event.type === 'EVENT_TOMBSTONED')
        .map((event) => (event.payload as { eventId?: unknown }).eventId)
        .filter((eventId): eventId is string => typeof eventId === 'string' && eventId.length > 0);
    if (targetIds.length === 0) return false;
    const directive = await deps.db.selectFrom('raw_events').select('id')
        .where('tenant_id', '=', scope.tenantId)
        .where('log_id', '=', scope.logId)
        .where('id', 'in', targetIds)
        .where('type', 'in', [WORKSPACE_RESTORED, EVENTS_EXCISED])
        .executeTakeFirst();
    return Boolean(directive);
}

async function fillsDeferredReplay(
    deps: Pick<MaterializerDeps, 'db'>,
    scope: MaterializerScope,
): Promise<boolean> {
    if (!await hasReplayDirectives(deps.db, scope)) return false;
    const progress = await deps.db.selectFrom('log_sync_state')
        .select('downloaded_head_version')
        .where('tenant_id', '=', scope.tenantId)
        .where('log_id', '=', scope.logId)
        .executeTakeFirst();
    const beyondHead = await deps.db.selectFrom('raw_events').select('id')
        .where('tenant_id', '=', scope.tenantId)
        .where('log_id', '=', scope.logId)
        .where('log_version', '>', progress?.downloaded_head_version ?? 0)
        .executeTakeFirst();
    return Boolean(beyondHead);
}

async function acknowledgesProjectedEvents(
    db: Transaction<Database>,
    scope: MaterializerScope,
    events: readonly StoredEvent[],
    existing: ReadonlyArray<{ id: string; log_version: number | null }>,
): Promise<boolean> {
    if (events.length === 0 || existing.length !== events.length) return false;
    if (existing.some((row) => row.log_version !== null)) return false;
    // Once acknowledged, these events move behind all pending edits. Only skip
    // projection when the acknowledgement is a prefix of each entity's edits.
    const reordersPending = await sql`
        SELECT 1 FROM raw_events AS acknowledged
        JOIN raw_events AS earlier ON earlier.tenant_id = acknowledged.tenant_id
            AND earlier.log_id = acknowledged.log_id AND earlier.entity_id = acknowledged.entity_id
            AND earlier.local_sequence < acknowledged.local_sequence
        WHERE acknowledged.tenant_id = ${scope.tenantId} AND acknowledged.log_id = ${scope.logId}
            AND acknowledged.id IN (SELECT value FROM json_each(${JSON.stringify(events.map(event => event.id))}))
            AND earlier.log_version IS NULL AND earlier.projection_state = 'effective'
            AND earlier.id NOT IN (SELECT value FROM json_each(${JSON.stringify(events.map(event => event.id))}))
        LIMIT 1
    `.execute(db);
    if (reordersPending.rows.length > 0) return false;
    if (events.some((event, index) => event.type === 'EVENT_TOMBSTONED' || event.version !== events[0]!.version + index)) return false;
    const progress = await db.selectFrom('log_sync_state').select('projected_head_version')
        .where('tenant_id', '=', scope.tenantId).where('log_id', '=', scope.logId).executeTakeFirst();
    return (progress?.projected_head_version ?? 0) === events[0]!.version - 1;
}

export async function ingestStoredEventsWith(
    deps: MaterializerDeps,
    scope: MaterializerScope,
    storedEvents: StoredEvent[],
    options: IngestOptions = {},
): Promise<IngestResult> {
    if (storedEvents.length === 0) {
        if (options.inTransaction) await deps.db.transaction().execute(options.inTransaction);
        return { hasNewEvents: false, newCount: 0 };
    }

    const events = [...storedEvents].sort(compareStoredEvents);
    const installed = await baselineVersionWith(deps.db, scope);
    const directives = installed ? events.filter((event) => (REPLAY_DIRECTIVES as readonly string[]).includes(event.type)) : [];
    if (directives.length) {
        const later = directives.filter((event) => event.version > installed);
        if (
            later.length < directives.length ||
            await directivesReachBehindWith(
                deps.db,
                scope,
                installed,
                later,
                new Set(events.filter((event) => event.version > installed).map((event) => event.id)),
            )
        ) {
            await (deps.loadArchivedHistory ? deps.loadArchivedHistory(scope) : loadArchivedHistoryWith(deps, scope));
        }
    }

    const coveredThrough = await baselineVersionWith(deps.db, scope);
    const covered = coveredThrough ? events.filter((event) => event.version <= coveredThrough) : [];
    let pending = events;
    if (covered.length) {
        await deps.db.transaction().execute(async (tx) => {
            for (let offset = 0; offset < covered.length; offset += EVENT_WRITE_BATCH_SIZE) {
                const batch = covered.slice(offset, offset + EVENT_WRITE_BATCH_SIZE);
                await storeIncomingBatch(batch, tx, scope);
                await tx.updateTable('raw_events').set({ projection_state: 'baseline_covered' })
                    .where('tenant_id', '=', scope.tenantId)
                    .where('log_id', '=', scope.logId)
                    .where('id', 'in', batch.map((event) => event.id))
                    .execute();
            }
            await projectAffectedEntitiesWith(deps.registry, new Set(covered.map((event) => event.entityId)), tx, scope, deps.log);
            await indexIngestedActions(
                (query) => query.execute(tx),
                scope,
                covered,
                deps.approvedEventPrefixes ? { eventPrefixes: deps.approvedEventPrefixes, dynamicEntities: deps.dynamicEntities } : undefined,
            );
            if (covered.length === pending.length) await options.inTransaction?.(tx);
        });
        if (covered.length === pending.length) return { hasNewEvents: true, newCount: 0 };
        pending = pending.filter((event) => event.version > coveredThrough);
    }

    let newCount = 0;

    const affectedEntityIds = new Set<string>();
    const hasDdl = pending.some(
        (event) => event.type.startsWith('ENTITY_TYPE_') || event.type === WORKSPACE_RESTORED || event.type === EVENTS_EXCISED,
    )
        || (await schemaTombstoneIds(deps.db, scope, pending)).size > 0
        || await undoesReplayDirective(deps, scope, pending)
        || await fillsDeferredReplay(deps, scope);
    if (pending.length > 0) {
        await deps.db.transaction().execute(async (tx) => {
            const existing = await tx.selectFrom('raw_events').select(['id', 'log_version'])
                .where('tenant_id', '=', scope.tenantId).where('log_id', '=', scope.logId)
                .where('id', 'in', pending.map(event => event.id)).execute();
            newCount = pending.length - existing.length;
            const projectionCurrent = !hasDdl && await acknowledgesProjectedEvents(tx, scope, pending, existing);
            for (let offset = 0; offset < pending.length;) {
                const candidate = pending.slice(offset, offset + EVENT_WRITE_BATCH_SIZE);
                const tombstoneIndex = candidate.findIndex((event) => event.type === 'EVENT_TOMBSTONED');
                const batch = tombstoneIndex < 0 ? candidate : candidate.slice(0, tombstoneIndex + 1);
                await storeIncomingBatch(batch, tx, scope);
                offset += batch.length;
                for (const event of batch) {
                    deps.onCacheEventId?.(event.id);
                    if (event.entityId) affectedEntityIds.add(event.entityId);
                    if (event.type === 'EVENT_TOMBSTONED') {
                        const tombstoneEvent = {
                            ...event,
                            payload: event.payload as { eventId: string },
                        } as unknown as TombstoneEvent;
                        const targetEntityId = await applyTombstoneAndGetEntityId(tombstoneEvent, tx, scope, deps.log);
                        if (targetEntityId) affectedEntityIds.add(targetEntityId);
                    }
                }
            }
            if (!hasDdl && !projectionCurrent) {
                await projectAffectedEntitiesWith(deps.registry, affectedEntityIds, tx, scope, deps.log);
            }
            await indexIngestedActions(
                (query) => query.execute(tx),
                scope,
                pending,
                deps.approvedEventPrefixes ? { eventPrefixes: deps.approvedEventPrefixes, dynamicEntities: deps.dynamicEntities } : undefined,
            );
            if (hasDdl) await forgetProjectionsWith({ db: tx }, scope);
            if (!hasDdl) {
                await writeEntityVersions(tx, scope, pending);
                await recordIngestedProgress(tx, scope, pending.map((event) => event.version));
            }
            await options.inTransaction?.(tx);
        });
    }

    if (hasDdl) {
        await (deps.rebuildReadModel ? deps.rebuildReadModel(scope) : rebuildReadModelWith(deps, scope));
        await deps.db.transaction().execute(async tx => {
            await writeEntityVersions(tx, scope, pending);
            await recordIngestedProgress(tx, scope, pending.map(event => event.version));
        });
    }

    return { hasNewEvents: newCount > 0, newCount };
}

export async function replaceAllStoredEventsWith(
    deps: MaterializerDeps,
    scope: MaterializerScope,
    storedEvents: StoredEvent[],
): Promise<IngestResult> {
    await deleteLogDataWith(deps, scope);
    return ingestStoredEventsWith(deps, scope, storedEvents);
}
