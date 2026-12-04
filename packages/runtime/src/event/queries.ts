/**
 * Event Queries
 * 
 * Functions for reading events from the local database.
 */

import { db as readModelDB, requireActiveContext } from '../db/index.js';
import type { AppEvent } from './types.js';
import { withTimeout } from '../utils/async.js';
import { tenant } from '@hearthlog/contracts/tenant/config';
import type { RawBuilder } from 'kysely';
import { isVisibleEventTypeFor, visibleEventConditionFor } from './visibility.js';

export function visibleEventCondition(): RawBuilder<boolean> {
    return visibleEventConditionFor(tenant.approvedEntities.eventPrefixes, Boolean(tenant.dynamicEntities));
}

export function isVisibleEventType(type: string): boolean {
    return isVisibleEventTypeFor(type, tenant.approvedEntities.eventPrefixes, Boolean(tenant.dynamicEntities));
}

function parseEventPayload(payload: string): AppEvent['payload'] {
    try {
        return JSON.parse(payload) as AppEvent['payload'];
    } catch (error) {
        throw new Error(
            `Stored event payload is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

/**
 * Gets all events from the local database (for display purposes)
 */
export async function getAllEvents(order: 'asc' | 'desc' = 'desc'): Promise<AppEvent[]> {
    const context = await requireActiveContext();
    const rows = await readModelDB
        .selectFrom('raw_events')
        .select(['id', 'type', 'timestamp', 'payload'])
        .where('tenant_id', '=', context.tenantId)
        .where('log_id', '=', context.logId)
        .where(visibleEventCondition())
        .orderBy('timestamp', order)
        .execute();

    return rows.map((r) => ({
        id: r.id,
        type: r.type as AppEvent['type'],
        timestamp: r.timestamp,
        payload: parseEventPayload(r.payload),
    }) as AppEvent);
}

/**
 * Gets only local events that haven't been uploaded to the server yet
 */
export async function getEvents(): Promise<AppEvent[]> {
    const context = await requireActiveContext();
    const rows = await withTimeout(
        readModelDB
            .selectFrom('raw_events')
            .select(['id', 'type', 'timestamp', 'payload'])
            .where('tenant_id', '=', context.tenantId)
            .where('log_id', '=', context.logId)
            .where('sync_state', '=', 'pending')
            .where('projection_state', '=', 'effective')
            .where(visibleEventCondition())
            .orderBy('local_sequence', 'asc')
            .execute(),
        5000,
        'getEvents query timed out'
    );

    const localEvents: AppEvent[] = rows.map((r) => ({
        id: r.id,
        type: r.type as AppEvent['type'],
        timestamp: r.timestamp,
        payload: parseEventPayload(r.payload),
    }) as AppEvent);

    console.log(
        `[Event] getEvents returning ${localEvents.length} local-only events`
    );
    return localEvents;
}

/**
 * Exports all events as JSON string
 */
export async function exportEventsAsJson(): Promise<string> {
    const allEvents = await getAllEvents('asc');
    return JSON.stringify(allEvents, null, 2);
}
