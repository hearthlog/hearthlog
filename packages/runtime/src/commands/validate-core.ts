/**
 * Browser-free command event validation shared by the browser command layer and
 * headless Node runtimes (`@hearthlog/mcp`). Zero `$tenant/generated` imports.
 */

import {
    ENTITY_DEFINITIONS,
    getEventTypes,
    getPayloadKey,
    type EntityDefinition,
} from '@hearthlog/contracts/event/entity-definitions';
import {
    sanitizeCalendarSource,
    validateCalendarConfig,
    type CalendarFieldLike,
    type EntityCalendarSource,
} from '@hearthlog/contracts/calendar/config';

import { MAX_BATCH_SIZE } from '../store/outbox-request.js';

export interface CommandEventLike {
    readonly id: string;
    readonly type: string;
    readonly timestamp: number;
    readonly payload: unknown;
}

export interface CommandValidationContext {
    readonly features: ReadonlySet<string>;
    readonly dynamicEntities: boolean;
}

export class CommandValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'CommandValidationError';
    }
}

type KnownEvent = {
    definition: EntityDefinition;
    kind: 'added' | 'updated' | 'removed';
};

const eventDefinitions = new Map<string, KnownEvent>(
    ENTITY_DEFINITIONS.flatMap((definition) => {
        const [added, updated, removed] = getEventTypes(definition);
        return [
            [added, { definition, kind: 'added' as const }],
            [updated, { definition, kind: 'updated' as const }],
            [removed, { definition, kind: 'removed' as const }],
        ];
    }),
);

export function validateCommandEventsFor(
    events: readonly CommandEventLike[],
    context: CommandValidationContext,
): void {
    if (events.length === 0) {
        throw new CommandValidationError('A command must contain at least one event');
    }

    if (events.length > MAX_BATCH_SIZE) {
        throw new CommandValidationError(`Ledger batches are limited to ${MAX_BATCH_SIZE} events`);
    }

    const ids = new Set<string>();
    for (const event of events) {
        if (!event.id?.trim()) throw new CommandValidationError('Event ID is required');
        if (ids.has(event.id)) {
            throw new CommandValidationError(`Duplicate event ID in command: ${event.id}`);
        }
        ids.add(event.id);

        if (!event.type?.trim()) throw new CommandValidationError('Event type is required');
        if (!Number.isFinite(event.timestamp)) {
            throw new CommandValidationError(`Event ${event.id} has an invalid timestamp`);
        }
        if (!event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) {
            throw new CommandValidationError(`Event ${event.id} must have an object payload`);
        }

        validateKnownEvent(event, context);
    }
}

function validateKnownEvent(
    event: CommandEventLike,
    context: CommandValidationContext,
): void {
    if (['EVENT_TOMBSTONED', 'EVENTS_EXCISED', 'WORKSPACE_RESTORED'].includes(event.type)) {
        throw new CommandValidationError(`Event ${event.id}: history removal and restore commands are retired`);
    }

    if (
        event.type === 'ENTITY_TYPE_DEFINED' ||
        event.type === 'ENTITY_TYPE_UPDATED' ||
        event.type === 'ENTITY_TYPE_ARCHIVED'
    ) {
        if (!context.dynamicEntities) {
            throw new CommandValidationError(
                `Event ${event.id}: this site is not allowed to manage dynamic entity types`,
            );
        }
        if (event.type !== 'ENTITY_TYPE_DEFINED') {
            requireString(event, 'id');
            sanitizeCalendarPayload(event);
            return;
        }
        requireString(event, 'id');
        requireString(event, 'name');
        requireString(event, 'displayName');
        requireString(event, 'tableName');
        const payload = event.payload as Record<string, unknown>;
        if (!Array.isArray(payload.fields)) {
            throw new CommandValidationError(`Event ${event.id} requires fields`);
        }
        const sources = sanitizeCalendarPayload(event);
        if (sources.length > 0) {
            const fields: CalendarFieldLike[] = (payload.fields as unknown[])
                .filter(
                    (field): field is { name: string; type: string } =>
                        typeof field === 'object' &&
                        field !== null &&
                        typeof (field as { name?: unknown }).name === 'string' &&
                        typeof (field as { type?: unknown }).type === 'string',
                )
                .map((field) => ({ name: field.name, type: field.type }));
            const errors = validateCalendarConfig(
                payload.name as string,
                sources,
                fields,
                { parentTables: new Set<string>() },
            );
            if (errors.length > 0) {
                throw new CommandValidationError(`Event ${event.id}: ${errors[0]}`);
            }
        }
        return;
    }

    const known = eventDefinitions.get(event.type);
    if (!known) {
        if (/_(ADDED|UPDATED|REMOVED)$/.test(event.type)) requireString(event, 'id');
        return;
    }

    const approvalError = eventApprovalError(event.type, context.features);
    if (approvalError) {
        throw new CommandValidationError(`Event ${event.id}: ${approvalError}`);
    }

    requireString(event, 'id');
    if (known.kind !== 'added') return;

    for (const field of known.definition.fields.filter((item) => item.required)) {
        const key = getPayloadKey(field);
        const value = (event.payload as Record<string, unknown>)[key];
        if (value === undefined || value === null || value === '') {
            throw new CommandValidationError(`Event ${event.id} requires ${key}`);
        }
        if (field.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
            throw new CommandValidationError(`Event ${event.id} requires a finite ${key}`);
        }
    }
}

/**
 * Returns an error message when the event type belongs to an entity the
 * given feature set does not approve; null when allowed (meta events and
 * dynamic entity events are not feature-scoped here).
 */
export function eventApprovalError(
    eventType: string,
    features: ReadonlySet<string>,
): string | null {
    const known = eventDefinitions.get(eventType);
    if (!known) return null;
    if (!features.has(known.definition.feature)) {
        return (
            `the entity "${known.definition.table}" belongs to the ` +
            `"${known.definition.feature}" feature, which is not enabled for this site`
        );
    }
    return null;
}

function sanitizeCalendarPayload(event: CommandEventLike): EntityCalendarSource[] {
    const payload = event.payload as Record<string, unknown>;
    if (payload.calendar === undefined || payload.calendar === null) return [];
    if (!Array.isArray(payload.calendar)) {
        throw new CommandValidationError(`Event ${event.id} requires calendar to be a list`);
    }
    const sources: EntityCalendarSource[] = [];
    for (const entry of payload.calendar) {
        const source = sanitizeCalendarSource(entry);
        if (!source) {
            throw new CommandValidationError(`Event ${event.id} has an invalid calendar source`);
        }
        sources.push(source);
    }
    return sources;
}

function requireString(event: CommandEventLike, key: string): void {
    const value = (event.payload as Record<string, unknown>)[key];
    if (typeof value !== 'string' || !value.trim()) {
        throw new CommandValidationError(`Event ${event.id} requires ${key}`);
    }
}
