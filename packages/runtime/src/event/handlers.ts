/**
 * Event Handlers (browser wrapper over the shared headless `engine/ingest.ts`).
 */

import type { Transaction } from 'kysely';
import { requireActiveContext } from '../db/index.js';
import type { ActiveContext, Database } from '../db/types.js';
import {
    clearProjectionsWith,
    ingestStoredEventsWith,
    replaceAllStoredEventsWith,
    reprojectLocalBatchWith,
    SERVER_BATCH_ID,
} from '../engine/ingest.js';
import type { IngestOptions } from '../engine/types.js';
import type { StoredEvent } from '../ledger/types.js';
import { postTabChange } from '../store/tab-coordination.js';
import { createTimer, withTiming } from '../utils/perf.js';
import { createBrowserMaterializerDeps } from './browser-engine.js';
import { loadArchivedHistory } from '../history/baseline.js';
import { rebuildReadModel } from './rebuild.js';
import {
    handleEntityTypeArchived,
    handleEntityTypeDefined,
    handleEntityTypeUpdated,
} from './dynamic-entities.js';
import {
    isEntityTypeArchivedEvent,
    isEntityTypeDefinedEvent,
    isEntityTypeUpdatedEvent,
} from './meta-entity-types.js';
import { createEntityProjector } from './projection-builder.js';
import { entityRegistry } from './registry.js';
import type { AppEvent, TombstoneEvent } from './types.js';

export { SERVER_BATCH_ID };
export type { IngestOptions };

// ============================================================================
// In-memory event cache for realtime duplicate suppression
// ============================================================================

const RECENT_EVENT_CACHE_SIZE = 500;
const recentEventIds = new Set<string>();
const recentEventQueue: string[] = [];

export function cacheEventId(eventId: string): void {
    if (recentEventIds.has(eventId)) return;
    recentEventIds.add(eventId);
    recentEventQueue.push(eventId);
    while (recentEventQueue.length > RECENT_EVENT_CACHE_SIZE) {
        const oldest = recentEventQueue.shift();
        if (oldest) recentEventIds.delete(oldest);
    }
}

export function isEventCached(eventId: string): boolean {
    return recentEventIds.has(eventId);
}

export function clearEventCache(): void {
    recentEventIds.clear();
    recentEventQueue.length = 0;
}

export function isTombstoneEvent(event: AppEvent): event is TombstoneEvent {
    return event.type === 'EVENT_TOMBSTONED';
}

export async function projectEntityById(
    entityId: string,
    tx: Transaction<Database>,
    context: ActiveContext,
): Promise<void> {
    const timer = createTimer('projection', `projectEntity:${entityId.split(':')[0]}`);
    const [entityType, uuid] = entityId.split(':');
    if (!uuid || !entityType) {
        console.warn('[Event] Invalid entity ID format for projection:', entityId);
        return;
    }

    const entry = entityRegistry[entityType];
    if (!entry) return;

    const projector = createEntityProjector(entry.projection);
    await projector({ payload: { id: uuid } }, tx, entityId, context);

    timer.stop({ entityId });
}

/** Recompute the records of one local batch; null when only a rebuild can settle it. */
export async function reprojectLocalBatch(
    batchId: string,
    tx: Transaction<Database>,
    context: Pick<ActiveContext, 'tenantId' | 'logId'>,
): Promise<string[] | null> {
    const deps = browserDeps();
    return reprojectLocalBatchWith(deps.registry, batchId, tx, context, deps.log);
}

export async function applyMetaEvents(events: Array<{ type: string; payload: unknown }>): Promise<void> {
    let changedSchema = false;
    for (const event of events) {
        if (isEntityTypeDefinedEvent(event)) {
            await handleEntityTypeDefined(event.payload as Parameters<typeof handleEntityTypeDefined>[0]);
            changedSchema = true;
        } else if (isEntityTypeUpdatedEvent(event)) {
            await handleEntityTypeUpdated(event.payload as Parameters<typeof handleEntityTypeUpdated>[0]);
            changedSchema = true;
        } else if (isEntityTypeArchivedEvent(event)) {
            await handleEntityTypeArchived(event.payload as Parameters<typeof handleEntityTypeArchived>[0]);
            changedSchema = true;
        }
    }
    if (changedSchema) {
        const context = await requireActiveContext();
        postTabChange({ kind: 'schema', tenantId: context.tenantId, logId: context.logId });
    }
}

function browserDeps() {
    return createBrowserMaterializerDeps({
        onCacheEventId: cacheEventId,
        onClearEventCache: clearEventCache,
        rebuildReadModel: (scope) => rebuildReadModel({}, scope),
        loadArchivedHistory: (scope) => loadArchivedHistory(scope),
    });
}

export async function clearActiveProjections(): Promise<void> {
    const context = await requireActiveContext();
    await clearProjectionsWith(browserDeps(), context);
}

export async function replaceAllStoredEvents(storedEvents: StoredEvent[]): Promise<void> {
    const context = await requireActiveContext();
    await replaceAllStoredEventsWith(browserDeps(), context, storedEvents);
}

export async function handleIncomingStoredEvents(
    storedEvents: StoredEvent[],
    options: IngestOptions = {},
    scope?: ActiveContext,
): Promise<{ hasNewEvents: boolean; newCount: number }> {
    if (storedEvents.length === 0) {
        const deps = browserDeps();
        if (options.inTransaction) await deps.db.transaction().execute(options.inTransaction);
        return { hasNewEvents: false, newCount: 0 };
    }

    return withTiming('projection', 'handleIncomingStoredEvents', async () => {
        const context = scope ?? await requireActiveContext();
        return ingestStoredEventsWith(browserDeps(), context, storedEvents, options);
    });
}
