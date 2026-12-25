import { selectReplayEvents } from './replay-selection.js';

/** Checkpoints are replay inputs, never new user events. */
export const CHECKPOINT_FORMAT = 1;
export interface CheckpointEvent {
    id: string;
    type: string;
    entityId: string;
    entityVersion: number;
    version: number;
    timestamp: number;
    payload: Record<string, unknown>;
    action?: { id: string; index: number; size: number };
    actor?: string;
}
export interface CheckpointPage {
    key: string;
    sha256: string;
    count: number;
    bytes: number;
}
export interface CheckpointChunk {
    events: CheckpointEvent[];
    claims: Array<{ entityId: string; currentVersion: number; logVersion: number }>;
}
/**
 * A record as it stands at the snapshot: its last accepted type and versions, when it was created and last updated, and
 * the newest value of every payload key, whichever app version wrote it. It stands in for the record's events when a
 * device fills its tables; it is not an accepted fact and is never shown as history.
 */
export type CheckpointRecord = [entityId: string, type: string, entityVersion: number, version: number, created: number, updated: number,
    payload: Record<string, unknown>];
/**
 * Finished records, and the events of entities that cannot be folded. An entity's claim is its last version here;
 * `claims` lists only the ones that differ, such as an entity whose last change was undone.
 */
export interface CheckpointRecordChunk extends CheckpointChunk {
    records: CheckpointRecord[];
}
export interface CheckpointManifest {
    format: 1;
    appId: string;
    logId: string;
    id: string;
    throughVersion: number;
    createdAt: string;
    pages: CheckpointPage[];
    eventCount: number;
    sourceEventCount: number;
    sha256: string;
    /** The same state as finished records: one row per record instead of the events behind it. Absent on older snapshots. */
    records?: { pages: CheckpointPage[]; count: number; sha256: string };
}
export interface LogMaintenance {
    compactedThroughVersion: number;
    storageGeneration: number;
    checkpoint: CheckpointManifest | null;
    job: MaintenanceJob | null;
    available: boolean;
}
export interface CompactionPreview {
    checkpointId: string | null;
    storageGeneration: number;
    throughVersion: number;
    activePayloadEvents: number;
    activePayloadBytes: number;
    snapshotBytes: number;
}
export interface MaintenanceJob {
    id: string;
    kind: 'snapshot' | 'compact';
    logId: string;
    throughVersion: number;
    status: 'building' | 'cleaning' | 'archiving' | 'reclaiming' | 'complete' | 'failed' | 'paused';
    cursor: number;
    error: string | null;
    updatedAt: string;
    /** Consecutive failed attempts of the current step; the server retries automatically until it gives up. */
    attempts?: number;
    retryAt?: string | null;
    /** Why the job is paused and when the server resumes it. */
    pauseReason?: 'writes' | 'reads' | null;
    resumeAt?: string | null;
}

export async function checkpointDigest(value: string): Promise<string> {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Resolve a prefix using only its replay markers; payload rows can remain archived. */
export function checkpointSelection(markers: ReadonlyArray<Pick<CheckpointEvent, 'id' | 'type' | 'version' | 'payload'>>, through: number): (event: Pick<CheckpointEvent, 'id' | 'version'>) => boolean {
    const excluded = new Set<string>();
    const ranges: Array<[number, number]> = [];
    let ceiling = through;
    for (const event of [...markers].sort((a, b) => b.version - a.version)) {
        if (event.version > ceiling) continue;
        if (event.type === 'EVENT_TOMBSTONED') {
            if (typeof event.payload.eventId !== 'string' || !event.payload.eventId) throw new Error('Invalid tombstone target');
            excluded.add(event.payload.eventId);
        }
        if (excluded.has(event.id)) continue;
        if (event.type === 'EVENTS_EXCISED') {
            const targets = event.payload.eventIds;
            if (!Array.isArray(targets) || targets.some(id => typeof id !== 'string' || !id)) throw new Error('Invalid excision target');
            for (const id of targets) excluded.add(id);
        }
        if (event.type === 'WORKSPACE_RESTORED') {
            const target = event.payload.targetVersion;
            if (typeof target !== 'number' || !Number.isSafeInteger(target) || target < 0 || target >= event.version) throw new Error('Invalid restore target');
            ranges.push([event.version, ceiling]);
            ceiling = target;
        }
    }
    ranges.push([1, ceiling]);
    return event => !excluded.has(event.id) && ranges.some(([from, to]) => event.version >= from && event.version <= to);
}

export type CheckpointSelector = (event: CheckpointEvent) => string | null;

/**
 * Replay slots for one entity, stored as source log versions only. Folding
 * events in version order keeps the state bounded (distinct payload keys plus
 * lossless nonstandard facts) so a snapshot can be built incrementally without
 * copying payloads.
 */
export interface CheckpointEntityState {
    earliest?: { v: number; t: number };
    latest?: { v: number; ev: number };
    keep: number[];
    slots: Record<string, { v: number; ev: number }>;
}

export function newCheckpointEntityState(): CheckpointEntityState {
    return { keep: [], slots: {} };
}

/** Fold one selected source event (in ascending log-version order) into an entity's slots. */
export function foldCheckpointEvent(
    state: CheckpointEntityState,
    event: CheckpointEvent,
    selectors: readonly CheckpointSelector[] = [],
    standardTypes?: ReadonlySet<string>,
): void {
    if (!state.earliest || event.timestamp < state.earliest.t) state.earliest = { v: event.version, t: event.timestamp };
    if (!state.latest || event.entityVersion > state.latest.ev) state.latest = { v: event.version, ev: event.entityVersion };
    if ((standardTypes && !standardTypes.has(event.type)) || event.type.startsWith('ENTITY_TYPE_') || !/_(ADDED|UPDATED|REMOVED)$/.test(event.type)) {
        // Dynamic definitions and nonstandard codecs retain their source
        // facts. This is a lossless fallback, never silently dropped data.
        state.keep.push(event.version);
        return;
    }
    if (!event.type.endsWith('_UPDATED')) state.keep.push(event.version);
    const claim = (key: string): void => {
        const previous = state.slots[key];
        if (!previous || event.entityVersion > previous.ev) state.slots[key] = { v: event.version, ev: event.entityVersion };
    };
    for (const key of Object.keys(event.payload)) claim(`field:${key}`);
    for (const selector of selectors) {
        const key = selector(event);
        if (key !== null) claim(`selector:${key}`);
    }
}

/** Add the slots of a later stretch of the same log, folded on its own; equal to folding both stretches in one go. */
export function mergeCheckpointEntityState(state: CheckpointEntityState, later: CheckpointEntityState): void {
    if (later.earliest && (!state.earliest || later.earliest.t < state.earliest.t)) state.earliest = later.earliest;
    if (later.latest && (!state.latest || later.latest.ev > state.latest.ev)) state.latest = later.latest;
    for (const version of later.keep) state.keep.push(version);
    for (const [key, slot] of Object.entries(later.slots)) {
        const previous = state.slots[key];
        if (!previous || slot.ev > previous.ev) state.slots[key] = slot;
    }
}

/** The distinct source versions an entity's snapshot must retain, ascending. */
export function checkpointStateVersions(state: CheckpointEntityState): number[] {
    const versions = new Set<number>(state.keep);
    for (const slot of Object.values(state.slots)) versions.add(slot.v);
    if (state.earliest) versions.add(state.earliest.v);
    if (state.latest) versions.add(state.latest.v);
    return [...versions].sort((a, b) => a - b);
}

/**
 * Retain original witnesses for every raw payload key, creation timestamp,
 * lifecycle transition, and last accepted version. SQL can therefore replay
 * them with its existing missing-key/null/cast/default semantics. These are
 * original accepted facts, not fabricated ADDED events with invented authors.
 * Stateful consumers may request additional witnesses with selectors.
 */
export function checkpointEntityEvents(
    events: readonly CheckpointEvent[],
    selectors: readonly CheckpointSelector[] = [],
    standardTypes?: ReadonlySet<string>,
): CheckpointEvent[] {
    const state = newCheckpointEntityState();
    const byVersion = new Map<number, CheckpointEvent>();
    for (const event of events) {
        foldCheckpointEvent(state, event, selectors, standardTypes);
        byVersion.set(event.version, event);
    }
    return checkpointStateVersions(state).map(version => byVersion.get(version)!);
}

const RECORD_EVENT = /^(?!ENTITY_TYPE_)(.+)_(?:ADDED|UPDATED|REMOVED)$/;

/**
 * One entity's effective events folded into the values they project to. Null for an entity a projection could read
 * differently; its events have to be replayed. Projections group events by type and payload id, so all of an entity's
 * events must name one record, under the entity id that follows from them: no other entity can then be the same record.
 */
export function checkpointRecord(events: readonly CheckpointEvent[], standardTypes?: ReadonlySet<string>): CheckpointRecord | null {
    const [first] = events;
    const kind = first && RECORD_EVENT.exec(first.type)?.[1];
    if (!first || !kind) return null;
    const record = first.payload.id, entityId = `${kind.toLowerCase()}:${String(record)}`;
    if (typeof record !== 'string' || !record || events.some(event => event.entityId !== entityId || event.payload.id !== record
        || RECORD_EVENT.exec(event.type)?.[1] !== kind || (standardTypes && !standardTypes.has(event.type)))) return null;
    const ordered = [...events].sort((a, b) => a.entityVersion - b.entityVersion || a.version - b.version);
    const latest = ordered[ordered.length - 1]!, values: Record<string, unknown> = {};
    let created = first.timestamp;
    for (const event of ordered) { Object.assign(values, event.payload); created = Math.min(created, event.timestamp); }
    return [entityId, latest.type, latest.entityVersion, latest.version, created, latest.timestamp, values];
}

/** Resolve directives before reducing the selected source facts. */
export function buildCheckpointEvents(events: readonly CheckpointEvent[], through: number): CheckpointEvent[] {
    const effective = new Set(selectReplayEvents(events.map(event => ({ ...event, logVersion: event.version })), through).map(event => event.id));
    const entities = new Map<string, CheckpointEvent[]>();
    for (const event of events) {
        if (!effective.has(event.id) || ['EVENT_TOMBSTONED', 'WORKSPACE_RESTORED', 'EVENTS_EXCISED'].includes(event.type)) continue;
        const values = entities.get(event.entityId) ?? [];
        values.push(event);
        entities.set(event.entityId, values);
    }
    return [...entities.values()].flatMap(values => checkpointEntityEvents(values)).sort((a, b) => a.version - b.version);
}

function validPage(page: CheckpointPage): boolean {
    return /^[a-f0-9]{64}$/.test(page.sha256) && Number.isSafeInteger(page.count) && page.count >= 0 && Number.isSafeInteger(page.bytes) && page.bytes >= 0;
}

export function verifyCheckpointManifest(manifest: CheckpointManifest, appId: string, logId: string): void {
    if (manifest.format !== CHECKPOINT_FORMAT || manifest.appId !== appId || manifest.logId !== logId
        || !Number.isSafeInteger(manifest.throughVersion) || manifest.throughVersion < 0
        || !Array.isArray(manifest.pages) || !manifest.pages.every(validPage)
        || manifest.pages.reduce((count, page) => count + page.count, 0) !== manifest.eventCount
        || (manifest.records && !(Array.isArray(manifest.records.pages) && manifest.records.pages.every(validPage)
            && manifest.records.pages.reduce((count, page) => count + page.count, 0) === manifest.records.count))) {
        throw new Error('Invalid checkpoint manifest');
    }
}
