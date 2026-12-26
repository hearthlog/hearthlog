import type { LogMaintenance } from '@hearthlog/contracts/history/checkpoint';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalDatabase } from '../testing/local-database.js';
import type { StoredEvent, AppendEventsRequest } from '../ledger/types.js';
import type { Database } from '../db/index.js';
import type { Kysely } from 'kysely';

const state = vi.hoisted(() => ({
    database: null as unknown as Kysely<Database>,
    events: [] as StoredEvent[],
    interleave: null as null | (() => Promise<void>),
    appendError: null as null | Error,
    /** Runs as a conflict is raised: the other device's edit lands first. */
    onConflict: null as null | (() => void),
    rebuilds: 0,
    /** Whether the fake Ledger accepts batched appends, and how many it received. */
    appendBatches: false,
    batchRequests: 0,
    maintenance: null as LogMaintenance | null,
    notifications: 0,
    realtimeEnabled: false,
    readCursors: [] as number[],
    sockets: [] as Array<{ logId: string; cursor: number; opens: number; handlers: Map<string, (...args: unknown[]) => void> }>,
    context: { tenantId: 'person', logId: 'personal', principalId: 'owner', ledgerOrigin: 'test' },
}));
vi.mock('../db/index.js', () => ({
    get db() { return state.database; },
    requireActiveContext: async () => state.context,
    refreshQueryStatistics: async () => {},
}));
vi.mock('$app/navigation', () => ({ invalidate: async () => {} }));
vi.mock('../runtime/page-data.svelte.js', () => ({ waitForPageUpdates: async () => {} }));
vi.mock('../runtime/read-coordinator.js', () => ({ activateCurrentReadTarget: async () => {} }));
vi.mock('./events.svelte.js', () => ({ notifyEventsChanged() { state.notifications++; } }));
vi.mock('../commands/index.js', () => ({ onLocalCommandCommitted() {} }));
vi.mock('../db/kv.js', () => ({ get: async () => null, del: async () => {} }));
vi.mock('./local-context.js', () => ({
    getActiveContext: async () => state.context,
    getLedgerCacheKey: async (key: string) => key,
}));
vi.mock('../event/dynamic-entities.js', () => ({}));
vi.mock('../event/rebuild.js', async () => ({
    // Membership reconciliation is the part of a rebuild these tests observe.
    async rebuildReadModel() {
        state.rebuilds += 1;
        const { reconcileRestoredEvents } = await import('../history/legacy-replay.js');
        await reconcileRestoredEvents(state.database, state.context);
    },
    versionTracker: {
        async updateVersionsFromEvents(events: StoredEvent[]) {
            const { EntityVersionTracker } = await import('../ledger/version-tracker.js');
            await new EntityVersionTracker(state.database).updateVersionsFromEvents(events);
        },
    },
    // Opening a log always rebuilds here, as before projections were tracked per log.
    async projectionsCurrent() { return false; },
    async markProjectionsCurrent() {},
    async forgetProjections() {},
}));
vi.mock('../ledger/version-tracker-singleton.js', () => ({
    versionTracker: {
        async getCurrentVersion(entityId: string) {
            const { EntityVersionTracker } = await import('../ledger/version-tracker.js');
            return new EntityVersionTracker(state.database).getCurrentVersion(entityId);
        },
        async updateVersionsFromEvents(events: StoredEvent[]) {
            const { EntityVersionTracker } = await import('../ledger/version-tracker.js');
            return new EntityVersionTracker(state.database).updateVersionsFromEvents(events);
        },
    },
}));
vi.mock('../event/index.js', async () => ({
    ...await import('../event/handlers.js'),
    rebuildReadModel: async () => (await import('../event/rebuild.js')).rebuildReadModel(),
}));
vi.mock('../ledger/index.js', async () => {
    const errors = await import('../ledger/errors.js');
    class TestLedgerClient {
        async getLog() { return { headVersion: state.events.length }; }
        async getLogMaintenance() { return state.maintenance; }
        async getActionMetadataSupport() { return false; }
        async getWorkspaceRestoreSupport() { return false; }
        async getSession() { return {}; }
        async getEventPage(_log: string, after: number) {
            state.readCursors.push(after);
            return state.events.filter(e => e.version > after).slice(0, 512);
        }
        createEventSocket(logId: string, cursor: number) {
            const recorded = { logId, cursor, opens: 0, handlers: new Map<string, (...args: unknown[]) => void>() };
            state.sockets.push(recorded);
            return {
                on(name: string, handler: (...args: unknown[]) => void) { recorded.handlers.set(name, handler); return this; },
                async open() { recorded.opens += 1; },
                isReady() { return true; },
                acknowledge() {},
                pause() {},
                close() {},
                resetAfterVersion(version: number) { recorded.cursor = version; },
            };
        }
        async getAppendBatchSupport() { return state.appendBatches; }
        async appendEventBatches(log: string, requests: AppendEventsRequest[]) {
            state.batchRequests += 1;
            const results: Array<{ ok: true; response: { newVersion: number; events: StoredEvent[] } } | { ok: false; error: Error }> = [];
            for (const request of requests) {
                try {
                    results.push({ ok: true, response: await this.appendEvents(log, request) });
                } catch (error) {
                    results.push({ ok: false, error: error as Error });
                    break;
                }
            }
            return results;
        }
        async appendEvents(_log: string, request: AppendEventsRequest) {
            const appendError = state.appendError;
            state.appendError = null;
            if (appendError) {
                state.onConflict?.();
                state.onConflict = null;
                throw appendError;
            }
            await state.interleave?.();
            state.interleave = null;
            const events: StoredEvent[] = [];
            for (const event of request.events) {
                const known = [...state.events, ...events].filter(stored => stored.entityId === event.entityId);
                events.push({ ...event, version: state.events.length + events.length + 1,
                    entityVersion: known.length === 0 ? 1 : Math.max(...known.map(stored => stored.entityVersion)) + 1,
                    timestamp: event.timestamp ?? 1,
                } as StoredEvent);
            }
            state.events.push(...events);
            return { newVersion: state.events.length, events };
        }
    }
    const transport = new TestLedgerClient();
    return { ...errors, loadLedgerConfig: () => ({ enableRealtime: state.realtimeEnabled }), getLedgerClient: () => transport };
});

const clients: ReturnType<typeof createLocalDatabase>[] = [];
afterEach(async () => { vi.clearAllTimers(); for (const client of clients.splice(0)) await client.database.destroy(); });
function client() { const c = createLocalDatabase(); clients.push(c); return c; }
function event(version: number): StoredEvent {
    return { id: `event-${version}`, type: 'CALENDAR_EVENT_ADDED', timestamp: version,
        entityId: `calendar_event:ce-${version}`, entityVersion: 1, version,
        payload: { id: `ce-${version}`, title: `Event ${version}`, eventDate: '2026-10-12', notes: String(version) } };
}

describe('real local persistence and sync convergence', () => {
    it('refreshes the current page when catch-up installs only a baseline with no suffix events', async () => {
        const c = client(); state.database = c.database; state.events = []; state.notifications = 0; state.readCursors = [];
        const baseline = await import('../history/baseline.js');
        const install = vi.spyOn(baseline, 'installBaseline').mockImplementation(async () => {
            await c.database.insertInto('log_sync_state').values({ tenant_id: 'person', log_id: 'personal',
                downloaded_head_version: 100, projected_head_version: 100, last_synced_at: null }).execute();
        });
        state.maintenance = { compactedThroughVersion: 100, storageGeneration: 1, job: null, available: true,
            checkpoint: { format: 1, id: 'checkpoint', appId: 'app', logId: 'personal', throughVersion: 100,
                createdAt: '2026-10-22T00:00:00Z', pages: [], eventCount: 0, sourceEventCount: 100, sha256: '' } };
        try {
            const { sync, syncStatus } = await import('./sync.svelte.js');
            syncStatus.isOnline = true;
            await sync();
            expect(install).toHaveBeenCalledOnce();
            expect(state.readCursors).toEqual([100]);
            expect(state.notifications).toBeGreaterThan(0);
            expect(syncStatus.hasError).toBe(false);
        } finally { state.maintenance = null; install.mockRestore(); }
    });

    describe('adopting a snapshot on a device that is already caught up', () => {
        const checkpoint = (throughVersion: number): LogMaintenance => ({ compactedThroughVersion: throughVersion, storageGeneration: 1, job: null, available: true,
            checkpoint: { format: 1, id: 'checkpoint', appId: 'app', logId: 'personal', throughVersion,
                createdAt: '2026-10-22T00:00:00Z', pages: [], eventCount: 4, sourceEventCount: throughVersion, sha256: '' } });
        async function caughtUp(count: number) {
            const { handleIncomingStoredEvents } = await import('../event/handlers.js');
            const c = client(); state.database = c.database; state.readCursors = [];
            state.events = Array.from({ length: count }, (_, index) => event(index + 1));
            await handleIncomingStoredEvents([...state.events]);
            state.maintenance = checkpoint(count);
            return c;
        }
        let clock = Date.now();
        async function syncOnce() {
            const baseline = await import('../history/baseline.js');
            const install = vi.spyOn(baseline, 'installBaseline').mockImplementation(async () => {});
            // A caught-up device asks about maintenance at most hourly; each case stands for the next hourly check.
            clock += 2 * 60 * 60 * 1000;
            const now = vi.spyOn(Date, 'now').mockReturnValue(clock);
            try {
                const { sync, syncStatus } = await import('./sync.svelte.js');
                syncStatus.isOnline = true;
                await sync();
                return install.mock.calls.length;
            } finally { install.mockRestore(); now.mockRestore(); }
        }
        afterEach(() => { state.maintenance = null; });

        it('installs the snapshot when it removes enough local history', async () => {
            await caughtUp(400);
            expect(await syncOnce()).toBe(1);
        });
        it('leaves a small log alone', async () => {
            await caughtUp(100);
            expect(await syncOnce()).toBe(0);
        });
        it('downloads a short gap instead of a large snapshot, and installs the snapshot for a long one', async () => {
            const behind = async (at: number) => {
                await caughtUp(at);
                state.events = Array.from({ length: 400 }, (_, i) => event(i + 1));
                state.maintenance = checkpoint(390);
                state.maintenance.checkpoint!.eventCount = 380;
                state.readCursors = [];
                return syncOnce();
            };
            expect(await behind(300)).toBe(0);
            expect(state.readCursors).toEqual([300]);
            expect(await behind(200)).toBe(1);
            expect(await behind(0)).toBe(1);
        });
        it('waits while a restore or removal is still pending upload', async () => {
            const c = await caughtUp(400);
            c.sqlite.prepare("UPDATE raw_events SET type='WORKSPACE_RESTORED', payload='{\"targetVersion\":2}', log_version=NULL, sync_state='pending' WHERE id='event-400'").run();
            expect(await syncOnce()).toBe(0);
        });
        it('waits when an accepted restore after the snapshot reaches back behind it', async () => {
            const c = await caughtUp(400);
            state.maintenance = checkpoint(300);
            c.sqlite.prepare("UPDATE raw_events SET type='WORKSPACE_RESTORED', payload='{\"targetVersion\":10}' WHERE id='event-350'").run();
            expect(await syncOnce()).toBe(0);
        });
        it('installs when the only restore is already part of the snapshot or stays within the suffix', async () => {
            const c = await caughtUp(400);
            state.maintenance = checkpoint(300);
            c.sqlite.prepare("UPDATE raw_events SET type='WORKSPACE_RESTORED', payload='{\"targetVersion\":10}' WHERE id='event-100'").run();
            c.sqlite.prepare("UPDATE raw_events SET type='WORKSPACE_RESTORED', payload='{\"targetVersion\":320}' WHERE id='event-350'").run();
            expect(await syncOnce()).toBe(1);
        });
    });

    describe('directives after an installed baseline', () => {
        async function withBaseline(through: number) {
            const c = client(); state.database = c.database; state.rebuilds = 0;
            c.sqlite.prepare("INSERT INTO log_baselines (tenant_id, log_id, through_version, manifest) VALUES ('person', 'personal', ?, '{}')").run(through);
            const baseline = await import('../history/baseline.js');
            return { c, load: vi.spyOn(baseline, 'loadArchivedHistory').mockResolvedValue() };
        }
        it('replays a restore to a version inside the suffix on top of the baseline', async () => {
            const { handleIncomingStoredEvents } = await import('../event/handlers.js');
            const { c, load } = await withBaseline(10);
            try {
                const updated = { ...event(12), id: 'updated', type: 'CALENDAR_EVENT_UPDATED', entityId: 'calendar_event:ce-11', entityVersion: 2, payload: { id: 'ce-11', notes: 'later' } };
                const restore = { ...event(13), id: 'restore', type: 'WORKSPACE_RESTORED', entityId: 'workspace:restore', payload: { targetVersion: 11 } };
                await handleIncomingStoredEvents([event(11), updated, restore]);
                expect(load).not.toHaveBeenCalled();
                expect(c.sqlite.prepare("SELECT id, projection_state FROM raw_events WHERE id IN ('event-11','updated') ORDER BY log_version").all())
                    .toEqual([{ id: 'event-11', projection_state: 'effective' }, { id: 'updated', projection_state: 'restored_out' }]);
            } finally { load.mockRestore(); }
        });
        it('needs the original history only when a directive reaches behind the baseline', async () => {
            const { handleIncomingStoredEvents } = await import('../event/handlers.js');
            const { directivesReachBehind } = await import('../history/baseline.js');
            const { load } = await withBaseline(10);
            try {
                await handleIncomingStoredEvents([event(11)]);
                const scope = { tenantId: 'person', logId: 'personal' };
                const restore = (targetVersion: unknown) => [{ type: 'WORKSPACE_RESTORED', payload: { targetVersion } }];
                expect(await directivesReachBehind(scope, 10, restore(5))).toBe(true);
                expect(await directivesReachBehind(scope, 10, restore(10))).toBe(true);
                expect(await directivesReachBehind(scope, 10, restore(11))).toBe(false);
                expect(await directivesReachBehind(scope, 10, restore('11'))).toBe(true);
                const excise = (...eventIds: string[]) => [{ type: 'EVENTS_EXCISED', payload: JSON.stringify({ eventIds }) }];
                expect(await directivesReachBehind(scope, 10, excise('event-3'))).toBe(true);
                expect(await directivesReachBehind(scope, 10, excise('event-11'))).toBe(false);
                expect(await directivesReachBehind(scope, 10, excise('event-11', 'event-3'))).toBe(true);
                expect(await directivesReachBehind(scope, 10, excise('event-12'), new Set(['event-12']))).toBe(false);
                expect(await directivesReachBehind(scope, 10, [{ type: 'EVENT_TOMBSTONED', payload: { eventId: 'event-3' } }])).toBe(true);
                expect(await directivesReachBehind(scope, 10, [{ type: 'EVENT_TOMBSTONED', payload: '{' }])).toBe(true);
            } finally { load.mockRestore(); }
        });
    });

    it('retains complete action metadata across split pages and duplicate ingestion', async () => {
        const { handleIncomingStoredEvents } = await import('../event/handlers.js');
        const c = client(); state.database = c.database;
        const first = { ...event(1), action: { id: 'action', index: 0, size: 2 } };
        const last = { ...event(2), action: { id: 'action', index: 1, size: 2 } };
        await handleIncomingStoredEvents([first]);
        await handleIncomingStoredEvents([last]);
        await handleIncomingStoredEvents([event(1), event(2)]);
        expect(c.sqlite.prepare('SELECT action_id,action_index,action_size FROM raw_events ORDER BY log_version').all())
            .toEqual([{ action_id: 'action', action_index: 0, action_size: 2 },
                { action_id: 'action', action_index: 1, action_size: 2 }]);
    });
    it('does not skip B at 11 when A uploads 12 after downloading through 10', async () => {
        const { handleIncomingStoredEvents, projectEntityById } = await import('../event/handlers.js');
        const { commitLocalEventBatch } = await import('../commands/local-commit.js');
        const { sync, syncStatus } = await import('./sync.svelte.js');
        const a = client(), b = client();
        state.events = Array.from({ length: 10 }, (_, i) => event(i + 1));
        for (const c of [a, b]) { state.database = c.database; await handleIncomingStoredEvents([...state.events]); }
        state.database = a.database;
        await commitLocalEventBatch({ database: a.database, context: state.context,
            events: [event(12) as never], submissionId: 'a-upload', projectEntity: projectEntityById });
        state.interleave = async () => {
            state.events.push(event(11));
            state.database = b.database;
            await handleIncomingStoredEvents([event(11)]);
            state.database = a.database;
        };
        syncStatus.isOnline = true;
        await sync();
        await sync();
        expect(syncStatus.hasError).toBe(false);
        expect(a.sqlite.prepare('SELECT COUNT(*) AS n FROM raw_events').get()).toEqual({ n: 12 });
        expect(a.sqlite.prepare("SELECT notes FROM calendar_events WHERE id='ce-11'").get()).toEqual({ notes: '11' });
        expect(a.sqlite.prepare('SELECT downloaded_head_version FROM log_sync_state').get()).toEqual({ downloaded_head_version: 12 });
        state.database = b.database;
        await sync();
        expect(b.sqlite.prepare('SELECT id,notes FROM calendar_events ORDER BY id').all())
            .toEqual(a.sqlite.prepare('SELECT id,notes FROM calendar_events ORDER BY id').all());
    });
    it('needs no reprojection to acknowledge its own edit, and reprojects when another edit came first', async () => {
        const { handleIncomingStoredEvents, projectEntityById } = await import('../event/handlers.js');
        const { commitLocalEventBatch } = await import('../commands/local-commit.js');
        const { sync, syncStatus } = await import('./sync.svelte.js');
        const update = (id: string, notes: string) => ({ id, type: 'CALENDAR_EVENT_UPDATED', timestamp: 5,
            entityId: 'calendar_event:ce-1', payload: { id: 'ce-1', notes } });
        const a = client();
        state.events = [event(1)];
        state.database = a.database;
        await handleIncomingStoredEvents([...state.events]);
        syncStatus.isOnline = true;

        // Nothing came in between: the waiting edit is already what the record shows.
        await commitLocalEventBatch({ database: a.database, context: state.context,
            events: [update('mine-1', 'clean') as never], submissionId: 'clean', projectEntity: projectEntityById });
        await sync();
        expect(a.sqlite.prepare("SELECT notes FROM calendar_events WHERE id='ce-1'").get()).toEqual({ notes: 'clean' });

        // Another device's edit of the same record is accepted first; this device's later one still wins.
        await commitLocalEventBatch({ database: a.database, context: state.context,
            events: [update('mine-2', 'mine') as never], submissionId: 'second', projectEntity: projectEntityById });
        state.interleave = async () => {
            const known = state.events.filter(stored => stored.entityId === 'calendar_event:ce-1');
            state.events.push({ ...update('theirs', 'theirs'), version: state.events.length + 1,
                entityVersion: Math.max(...known.map(stored => stored.entityVersion)) + 1 } as StoredEvent);
        };
        await sync();
        await sync();
        expect(syncStatus.hasError).toBe(false);
        expect(a.sqlite.prepare("SELECT notes FROM calendar_events WHERE id='ce-1'").get()).toEqual({ notes: 'mine' });

        // A device that downloads everything reads the same.
        const fresh = client();
        state.database = fresh.database;
        await handleIncomingStoredEvents([...state.events]);
        const read = (c: ReturnType<typeof client>) => c.sqlite.prepare('SELECT id, title, notes, updated_at FROM calendar_events ORDER BY id').all();
        expect(read(a)).toEqual(read(fresh));
    });
    it('drains several queued saves in one batched append and converges', async () => {
        const { handleIncomingStoredEvents, projectEntityById } = await import('../event/handlers.js');
        const { commitLocalEventBatch } = await import('../commands/local-commit.js');
        const { sync, syncStatus } = await import('./sync.svelte.js');
        const a = client();
        state.events = [event(1)];
        state.database = a.database;
        await handleIncomingStoredEvents([...state.events]);
        // Two saves of the same record and one new record, queued while offline.
        const saves = [
            { id: 'q1', type: 'CALENDAR_EVENT_UPDATED', timestamp: 2, entityId: 'calendar_event:ce-1', payload: { id: 'ce-1', notes: 'first' } },
            { id: 'q2', type: 'CALENDAR_EVENT_UPDATED', timestamp: 3, entityId: 'calendar_event:ce-1', payload: { id: 'ce-1', notes: 'second' } },
            { ...event(3), id: 'q3', timestamp: 4 },
        ];
        for (const [index, save] of saves.entries()) {
            await commitLocalEventBatch({ database: a.database, context: state.context,
                events: [save as never], submissionId: `queued-${index}`, projectEntity: projectEntityById });
        }
        state.appendBatches = true;
        state.batchRequests = 0;
        syncStatus.isOnline = true;
        try {
            await sync();
        } finally {
            state.appendBatches = false;
        }
        expect(syncStatus.hasError).toBe(false);
        expect(state.batchRequests).toBe(1);
        // The second save of ce-1 was prepared on the version the first one left.
        expect(state.events.map(stored => [stored.id, stored.version, stored.entityVersion])).toEqual([
            ['event-1', 1, 1], ['q1', 2, 2], ['q2', 3, 3], ['q3', 4, 1]]);
        expect(a.sqlite.prepare("SELECT status FROM outbox_operations ORDER BY created_at").all().map(row => row.status))
            .toEqual(['synced', 'synced', 'synced']);
        const fresh = client();
        state.database = fresh.database;
        await handleIncomingStoredEvents([...state.events]);
        const read = (c: ReturnType<typeof client>) => c.sqlite.prepare('SELECT id, title, notes FROM calendar_events ORDER BY id').all();
        expect(read(a)).toEqual(read(fresh));
    });
    it('parks an already-accepted upload without blocking later batches', async () => {
        const { projectEntityById } = await import('../event/handlers.js');
        const { commitLocalEventBatch } = await import('../commands/local-commit.js');
        const { LedgerServiceError } = await import('../ledger/errors.js');
        const { sync, syncStatus } = await import('./sync.svelte.js');
        const a = client(); state.database = a.database; state.events = [];
        await commitLocalEventBatch({ database: a.database, context: state.context,
            events: [event(1) as never], submissionId: 'already-accepted', projectEntity: projectEntityById });
        state.appendError = new LedgerServiceError('Conflict', 409, { code: 'event_already_accepted' },
            'event_already_accepted');
        syncStatus.isOnline = true;
        await sync();
        expect(a.sqlite.prepare('SELECT status, retry_count, last_error_code FROM outbox_operations').all())
            .toEqual([{ status: 'needs_attention', retry_count: 1, last_error_code: 'event_already_accepted' }]);
        await commitLocalEventBatch({ database: a.database, context: state.context,
            events: [event(2) as never], submissionId: 'later', projectEntity: projectEntityById });
        await sync();
        expect(state.events.map(stored => stored.id)).toEqual(['event-2']);
    });
    it('keeps the recorded author of an accepted event, including after a repeated delivery', async () => {
        const { handleIncomingStoredEvents } = await import('../event/handlers.js');
        const a = client(); state.database = a.database;
        await handleIncomingStoredEvents([{ ...event(1), actor: 'jan@example.com' }, event(2)]);
        await handleIncomingStoredEvents([{ ...event(1), timestamp: 999, payload: { id: 'ce-1', title: 'Changed delivery', notes: '999' } }]);
        expect(a.sqlite.prepare('SELECT actor FROM raw_events ORDER BY log_version').all())
            .toEqual([{ actor: 'jan@example.com' }, { actor: null }]);
        expect(a.sqlite.prepare("SELECT timestamp,payload FROM raw_events WHERE id='event-1'").get())
            .toEqual({ timestamp: 1, payload: JSON.stringify(event(1).payload) });
    });

    describe('when another device edited the same record', () => {
        /** This device has ce-1 at version 1 and a pending edit; the other device's edit lands as the append is rejected. */
        async function conflictWith(localPayload: Record<string, unknown>, remote: Partial<StoredEvent> & { payload?: Record<string, unknown> }) {
            const { handleIncomingStoredEvents, projectEntityById } = await import('../event/handlers.js');
            const { commitLocalEventBatch } = await import('../commands/local-commit.js');
            const { VersionConflictError } = await import('../ledger/errors.js');
            const { sync, syncStatus } = await import('./sync.svelte.js');
            const a = client(); state.database = a.database; state.events = [event(1)];
            await handleIncomingStoredEvents([event(1)]);
            await commitLocalEventBatch({ database: a.database, context: state.context,
                events: [{ id: 'local-edit', type: 'CALENDAR_EVENT_UPDATED', timestamp: 10, payload: { id: 'ce-1', ...localPayload } } as never],
                submissionId: 'local-edit', projectEntity: projectEntityById });
            const remoteEvent = { id: 'remote-edit', type: 'CALENDAR_EVENT_UPDATED', timestamp: 5, entityId: 'calendar_event:ce-1',
                entityVersion: 2, version: 2, payload: { id: 'ce-1' }, ...remote } as StoredEvent;
            state.onConflict = () => { state.events.push(remoteEvent); };
            state.appendError = new VersionConflictError('Version conflict', { code: 'entity_conflict', entityId: 'calendar_event:ce-1',
                currentEntityVersion: 2, currentLogVersion: 2 });
            syncStatus.isOnline = true;
            await sync();
            return { a, sync };
        }
        const row = (a: ReturnType<typeof client>) =>
            a.sqlite.prepare("SELECT title, notes FROM calendar_events WHERE id='ce-1'").get();
        const operations = (a: ReturnType<typeof client>) =>
            a.sqlite.prepare('SELECT status, last_error_code FROM outbox_operations ORDER BY created_at, rowid').all();

        it('merges edits to different fields and sends the batch again without asking', async () => {
            const { a } = await conflictWith({ title: 'Mine' }, { payload: { id: 'ce-1', notes: '20' } });
            expect(operations(a)).toEqual([
                { status: 'superseded', last_error_code: null },
                { status: 'synced', last_error_code: null },
            ]);
            expect(state.events.map(stored => stored.id)).toContain('local-edit');
            expect(row(a)).toEqual({ title: 'Mine', notes: '20' });
        });

        it('recomputes only the rejected or merged records, leaving the rest of the read model alone', async () => {
            const { LedgerServiceError } = await import('../ledger/errors.js');
            const { commitLocalEventBatch } = await import('../commands/local-commit.js');
            const { projectEntityById } = await import('../event/handlers.js');
            const { a, sync } = await conflictWith({ title: 'Mine' }, { payload: { id: 'ce-1', notes: '20' } });
            state.rebuilds = 0;
            state.events.push({ ...event(1), id: 'other', entityId: 'calendar_event:ce-9', version: state.events.length + 1,
                payload: { id: 'ce-9', title: 'Other', eventDate: '2026-10-12' } });
            await sync();
            a.sqlite.exec("UPDATE calendar_events SET title = 'untouched' WHERE id = 'ce-9'");

            await commitLocalEventBatch({ database: a.database, context: state.context,
                events: [{ id: 'bad-edit', type: 'CALENDAR_EVENT_UPDATED', timestamp: 20, payload: { id: 'ce-1', title: 'Bad' } } as never],
                submissionId: 'bad-edit', projectEntity: projectEntityById });
            expect(row(a)).toEqual({ title: 'Bad', notes: '20' });
            state.appendError = new LedgerServiceError('Invalid', 422, undefined, 'invalid_event_envelope');
            await sync();
            expect(row(a)).toEqual({ title: 'Mine', notes: '20' });
            expect(a.sqlite.prepare("SELECT title FROM calendar_events WHERE id = 'ce-9'").get()).toEqual({ title: 'untouched' });
            expect(state.rebuilds).toBe(0);
        });

        it('parks a clash on one field with both values and sends nothing', async () => {
            const { a } = await conflictWith({ notes: '50', title: 'Mine' }, { payload: { id: 'ce-1', notes: '20' } });
            const { getSyncIssues } = await import('./sync-issues.js');
            expect(operations(a)).toEqual([{ status: 'needs_attention', last_error_code: 'edit_conflict' }]);
            expect(state.events.map(stored => stored.id)).not.toContain('local-edit');
            const [issue] = await getSyncIssues({ database: a.database, context: state.context });
            expect(issue!.conflicts).toEqual([{ kind: 'field', entityId: 'calendar_event:ce-1', field: 'notes', mine: '50', theirs: '20' }]);
            expect(issue!.errorMessage).toBe('Notes: yours 50, theirs 20');
        });

        it('keeps my values when asked: the same event is sent again on top', async () => {
            const { a, sync } = await conflictWith({ notes: '50' }, { payload: { id: 'ce-1', notes: '20' } });
            const { getSyncIssues, rebaseSyncIssue } = await import('./sync-issues.js');
            const [issue] = await getSyncIssues({ database: a.database, context: state.context });
            await rebaseSyncIssue(issue!.operationId, { database: a.database, context: state.context });
            await sync();
            expect(state.events.filter(stored => stored.id === 'local-edit')).toHaveLength(1);
            expect(row(a)).toEqual({ title: 'Event 1', notes: '50' });
        });

        it('takes their values when asked, and still saves what did not clash as new events', async () => {
            const { a, sync } = await conflictWith({ notes: '50', title: 'Mine' }, { payload: { id: 'ce-1', notes: '20' } });
            const { getSyncIssues, useTheirsSyncIssue } = await import('./sync-issues.js');
            const [issue] = await getSyncIssues({ database: a.database, context: state.context });
            const resolved = await useTheirsSyncIssue(issue!.operationId, { database: a.database, context: state.context });
            expect(resolved.batchId).not.toBeNull();
            await sync();
            const sent = state.events.filter(stored => stored.type === 'CALENDAR_EVENT_UPDATED' && stored.id !== 'remote-edit');
            expect(sent).toHaveLength(1);
            expect(sent[0]!.id).not.toBe('local-edit');
            expect(sent[0]!.payload).toEqual({ id: 'ce-1', title: 'Mine' });
            expect(row(a)).toEqual({ title: 'Mine', notes: '20' });
            expect(a.sqlite.prepare("SELECT sync_state, projection_state FROM raw_events WHERE id='local-edit'").get())
                .toEqual({ sync_state: 'discarded', projection_state: 'excluded' });
        });

        it('leaves a record deleted when the other device deleted it and I choose theirs', async () => {
            const { a } = await conflictWith({ notes: '50' }, { type: 'CALENDAR_EVENT_REMOVED', payload: { id: 'ce-1' } });
            const { getSyncIssues, useTheirsSyncIssue } = await import('./sync-issues.js');
            const [issue] = await getSyncIssues({ database: a.database, context: state.context });
            expect(issue!.conflicts).toEqual([{ kind: 'edited_after_removed', entityId: 'calendar_event:ce-1' }]);
            expect(state.events.map(stored => stored.id)).not.toContain('local-edit');
            const resolved = await useTheirsSyncIssue(issue!.operationId, { database: a.database, context: state.context });
            expect(resolved.batchId).toBeNull();
            expect(row(a)).toBeUndefined();
        });
    });
    it.each([17, 214, 8191])('converges after concurrent offline edits and duplicate delivery (seed %i)', async seed => {
        const { handleIncomingStoredEvents, projectEntityById } = await import('../event/handlers.js');
        const { commitLocalEventBatch } = await import('../commands/local-commit.js');
        const { sync, syncStatus } = await import('./sync.svelte.js');
        const devices = [client(), client()];
        let value = seed;
        function pick(limit: number) {
            value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
            return Math.floor(value / 2 ** 32 * limit);
        }
        state.events = Array.from({ length: 5 }, (_, i) => event(i + 1));
        syncStatus.isOnline = true;
        for (const device of devices) {
            state.database = device.database;
            await handleIncomingStoredEvents([...state.events]);
        }
        // Both editors start each round at the same cursor. Give each a distinct
        // field so every edit has an unambiguous resolution in either upload order.
        for (let round = 0; round < 6; round++) {
            const shared = pick(5) + 1;
            for (const [index, device] of devices.entries()) {
                state.database = device.database;
                const count = 1 + pick(4);
                for (let i = 0; i < count; i++) {
                    const id = `edit-${round}-${index}-${i}`;
                    const target = i ? pick(5) + 1 : shared;
                    const change = {
                        id, type: 'CALENDAR_EVENT_UPDATED', timestamp: 100 + round * 10 + i,
                        entityId: event(target).entityId,
                        payload: { id: `ce-${target}`, [index ? 'title' : 'notes']: id },
                    };
                    await commitLocalEventBatch({ database: device.database, context: state.context,
                        events: [change as never], submissionId: id, projectEntity: projectEntityById });
                }
            }
            const first = pick(2);
            for (const index of [first, 1 - first, first]) {
                state.database = devices[index]!.database;
                await sync();
                expect(syncStatus).toMatchObject({ hasError: false, needsAttention: 0, pendingUploads: 0 });
                const at = pick(state.events.length);
                await handleIncomingStoredEvents(state.events.slice(at, at + 1 + pick(5)));
            }
        }
        const fresh = client();
        state.database = fresh.database;
        await handleIncomingStoredEvents([...state.events]);
        const read = (device: ReturnType<typeof client>) => ({
            rows: device.sqlite.prepare('SELECT id, title, notes, updated_at FROM calendar_events ORDER BY id').all(),
            versions: device.sqlite.prepare('SELECT entity_id, current_version, log_version FROM entity_versions ORDER BY entity_id').all(),
            cursor: device.sqlite.prepare('SELECT downloaded_head_version, projected_head_version FROM log_sync_state').get(),
            events: device.sqlite.prepare('SELECT id, log_version, sync_state FROM raw_events ORDER BY log_version').all(),
        });
        expect(new Set(state.events.map(entry => entry.id)).size).toBe(state.events.length);
        for (const device of devices) expect(read(device)).toEqual(read(fresh));
    });

    it('keeps a safe prefix through delayed and duplicate notifications', async () => {
        const { handleIncomingStoredEvents } = await import('../event/handlers.js');
        const a = client(); state.database = a.database;
        await handleIncomingStoredEvents([event(2)]);
        expect(a.sqlite.prepare('SELECT downloaded_head_version FROM log_sync_state').get())
            .toEqual({ downloaded_head_version: 0 });
        await handleIncomingStoredEvents([event(1), event(2)]);
        await handleIncomingStoredEvents([event(1), event(2)]);
        expect(a.sqlite.prepare('SELECT COUNT(*) AS n FROM raw_events').get()).toEqual({ n: 2 });
        expect(a.sqlite.prepare('SELECT downloaded_head_version,projected_head_version FROM log_sync_state').get())
            .toEqual({ downloaded_head_version: 2, projected_head_version: 2 });
    });

    it('does not accept an entire local batch when a download page includes only its first event', async () => {
        const { handleIncomingStoredEvents, projectEntityById } = await import('../event/handlers.js');
        const { commitLocalEventBatch } = await import('../commands/local-commit.js');
        const a = client(); state.database = a.database;
        const batch = await commitLocalEventBatch({ database: a.database, context: state.context,
            events: [event(1), event(2)] as never[], submissionId: 'two-events', projectEntity: projectEntityById });
        await handleIncomingStoredEvents([event(1)]);
        expect(a.sqlite.prepare('SELECT status FROM local_batches WHERE id=?').get(batch.batchId)).toEqual({ status: 'pending' });
        await handleIncomingStoredEvents([event(2)]);
        expect(a.sqlite.prepare('SELECT status FROM local_batches WHERE id=?').get(batch.batchId)).toEqual({ status: 'synced' });
    });
    it('preserves pending overlays, batch metadata, retry bodies, and other scopes across a large page', async () => {
        const { handleIncomingStoredEvents, projectEntityById } = await import('../event/handlers.js');
        const { commitLocalEventBatch } = await import('../commands/local-commit.js');
        const { getNextPendingBatch, persistOperation, prepareAppendRequest } = await import('./outbox.js');
        const a = client(); state.database = a.database;
        await handleIncomingStoredEvents([event(600)]);
        const pending = { ...event(601), id: 'pending-edit', type: 'CALENDAR_EVENT_UPDATED',
            payload: { id: 'ce-501', notes: '999' } };
        const local = await commitLocalEventBatch({ database: a.database, context: state.context,
            events: [event(501), pending] as never[], submissionId: 'large-page', projectEntity: projectEntityById });
        const pendingBatch = (await getNextPendingBatch())!;
        const operation = await persistOperation(pendingBatch.id,
            prepareAppendRequest(pendingBatch.events, new Map(), 'large-page-request'));
        const retryBody = a.sqlite.prepare('SELECT request_body FROM outbox_operations WHERE id=?').get(operation.id);
        a.sqlite.prepare("UPDATE local_batches SET created_at='original-date',replacement_for='original-batch' WHERE id=?").run(local.batchId);
        a.sqlite.exec(`
            INSERT INTO calendar_events VALUES ('other','personal','ce-501','Other','2026-10-12','','77',0,'original','original');
            INSERT INTO entity_versions VALUES ('other','personal','calendar_event:ce-501',9,99,1);
            INSERT INTO local_batches (id,tenant_id,log_id) VALUES ('other-batch','other','personal');
            INSERT INTO raw_events
                (id,tenant_id,log_id,local_batch_id,local_sequence,type,timestamp,payload,entity_id,sync_state,projection_state)
            VALUES ('event-501','other','personal','other-batch',1,'CALENDAR_EVENT_ADDED',1,
                '{"id":"ce-501","title":"Other","eventDate":"2026-10-12","notes":"77"}','calendar_event:ce-501','pending','effective');
        `);
        const page = Array.from({ length: 512 }, (_, i) => event(i + 1));
        await handleIncomingStoredEvents(page);
        await handleIncomingStoredEvents([...page]);

        expect(a.sqlite.prepare("SELECT COUNT(*) AS n FROM raw_events WHERE tenant_id='person'").get()).toEqual({ n: 514 });
        expect(a.sqlite.prepare('SELECT status,created_at,replacement_for FROM local_batches WHERE id=?').get(local.batchId))
            .toEqual({ status: 'pending', created_at: 'original-date', replacement_for: 'original-batch' });
        expect(a.sqlite.prepare("SELECT notes FROM calendar_events WHERE tenant_id='person' AND id='ce-501'").get()).toEqual({ notes: '999' });
        expect(a.sqlite.prepare("SELECT notes FROM calendar_events WHERE tenant_id='person' AND id='ce-600'").get()).toEqual({ notes: '600' });
        expect(a.sqlite.prepare('SELECT request_body FROM outbox_operations WHERE id=?').get(operation.id)).toEqual(retryBody);
        expect(a.sqlite.prepare("SELECT notes FROM calendar_events WHERE tenant_id='other'").get()).toEqual({ notes: '77' });
        expect(a.sqlite.prepare("SELECT current_version,log_version FROM entity_versions WHERE tenant_id='other'").get())
            .toEqual({ current_version: 9, log_version: 99 });
        expect(a.sqlite.prepare("SELECT log_version,sync_state FROM raw_events WHERE tenant_id='other'").get())
            .toEqual({ log_version: null, sync_state: 'pending' });
        expect(a.sqlite.prepare("SELECT status FROM local_batches WHERE id='other-batch'").get()).toEqual({ status: 'pending' });
        expect(a.sqlite.prepare('SELECT downloaded_head_version FROM log_sync_state').get()).toEqual({ downloaded_head_version: 512 });
    });
    it('keeps the highest entity version after a delayed older notification', async () => {
        const { handleIncomingStoredEvents } = await import('../event/handlers.js');
        const a = client(); state.database = a.database;
        const first = event(1);
        const second = { ...first, id: 'updated', type: 'CALENDAR_EVENT_UPDATED', version: 2, entityVersion: 2,
            payload: { id: 'ce-1', notes: '20' } };
        await handleIncomingStoredEvents([first, second]);
        await handleIncomingStoredEvents([first]);
        expect(a.sqlite.prepare('SELECT current_version FROM entity_versions').get()).toEqual({ current_version: 2 });
        expect(a.sqlite.prepare('SELECT notes FROM calendar_events').get()).toEqual({ notes: '20' });
    });
    it('rolls back ordinary ingestion when projection fails, then retries safely', async () => {
        const { handleIncomingStoredEvents } = await import('../event/handlers.js');
        const a = client(); state.database = a.database;
        const page = Array.from({ length: 201 }, (_, i) => event(i + 1));
        a.sqlite.exec("CREATE TRIGGER fail_projection BEFORE INSERT ON calendar_events WHEN NEW.id='ce-101' BEGIN SELECT RAISE(ABORT, 'interrupted'); END;");
        await expect(handleIncomingStoredEvents([...page])).rejects.toThrow('interrupted');
        expect(a.sqlite.prepare('SELECT COUNT(*) AS n FROM raw_events').get()).toEqual({ n: 0 });
        expect(a.sqlite.prepare('SELECT COUNT(*) AS n FROM calendar_events').get()).toEqual({ n: 0 });
        expect(a.sqlite.prepare('SELECT COUNT(*) AS n FROM local_batches').get()).toEqual({ n: 0 });
        expect(a.sqlite.prepare('SELECT COUNT(*) AS n FROM entity_versions').get()).toEqual({ n: 0 });
        expect(a.sqlite.prepare('SELECT COUNT(*) AS n FROM log_sync_state').get()).toEqual({ n: 0 });
        a.sqlite.exec('DROP TRIGGER fail_projection');
        await handleIncomingStoredEvents([...page]);
        expect(a.sqlite.prepare('SELECT downloaded_head_version FROM log_sync_state').get()).toEqual({ downloaded_head_version: 201 });
    });

    it('projects ordinary tombstones in order across ingestion chunks', async () => {
        const { handleIncomingStoredEvents } = await import('../event/handlers.js');
        const a = client(); state.database = a.database;
        const updates = Array.from({ length: 45 }, (_, i) => ({ ...event(i + 2), type: 'CALENDAR_EVENT_UPDATED',
            entityId: 'calendar_event:ce-1', entityVersion: i + 2, payload: { id: 'ce-1', notes: String(i + 2) } }));
        const tombstone = { ...event(47), id: 'tombstone', type: 'EVENT_TOMBSTONED',
            entityId: 'tombstone:last-update', payload: { eventId: 'event-46' } };
        await handleIncomingStoredEvents([event(1), ...updates, tombstone, event(48)]);
        expect(a.sqlite.prepare("SELECT notes FROM calendar_events WHERE id='ce-1'").get()).toEqual({ notes: '45' });
        expect(a.sqlite.prepare("SELECT is_tombstoned FROM raw_events WHERE id='event-46'").get()).toEqual({ is_tombstoned: 1 });
        expect(a.sqlite.prepare("SELECT notes FROM calendar_events WHERE id='ce-48'").get()).toEqual({ notes: '48' });
        expect(a.sqlite.prepare("SELECT current_version FROM entity_versions WHERE entity_id='calendar_event:ce-1'").get())
            .toEqual({ current_version: 46 });
        await handleIncomingStoredEvents([updates[0]!]);
        expect(a.sqlite.prepare("SELECT current_version FROM entity_versions WHERE entity_id='calendar_event:ce-1'").get())
            .toEqual({ current_version: 46 });
    });


    it('keeps retrying while Ledger is unreachable and parks only a permanent answer', async () => {
        const { projectEntityById } = await import('../event/handlers.js');
        const { commitLocalEventBatch } = await import('../commands/local-commit.js');
        const { LedgerServiceError } = await import('../ledger/errors.js');
        const { getReadyOperation, markOperationFailed } = await import('./outbox.js');
        const { sync, syncStatus, getSyncPhase } = await import('./sync.svelte.js');
        const a = client(); state.database = a.database; state.events = [];
        await commitLocalEventBatch({ database: a.database, context: state.context,
            events: [event(1) as never], submissionId: 'unreachable', projectEntity: projectEntityById });
        state.appendError = new LedgerServiceError('Unavailable', 503, undefined, 'ledger_unavailable');
        syncStatus.isOnline = true;
        await sync();
        expect(getSyncPhase()).toBe('waiting');
        const pending = a.sqlite.prepare("SELECT id FROM outbox_operations WHERE status='failed'").get() as { id: string };
        a.sqlite.prepare('UPDATE outbox_operations SET retry_count = 40, next_retry_at = NULL WHERE id = ?').run(pending.id);
        const operation = (await getReadyOperation())!;
        await markOperationFailed(operation, 'ledger_unavailable', 'Unavailable', false, 0, () => 1);
        expect(a.sqlite.prepare('SELECT status, retry_count, next_retry_at FROM outbox_operations').get())
            .toEqual({ status: 'failed', retry_count: 41, next_retry_at: new Date(60_000).toISOString() });

        a.sqlite.prepare('UPDATE outbox_operations SET next_retry_at = NULL').run();
        state.appendError = new LedgerServiceError('Too large', 413, undefined, 'request_too_large');
        await sync();
        expect(a.sqlite.prepare('SELECT status, last_error_code FROM outbox_operations').get())
            .toEqual({ status: 'needs_attention', last_error_code: 'request_too_large' });
        expect(getSyncPhase()).toBe('blocked');
    });

    it('projects ordinary events after a restore without a full rebuild', async () => {
        const { handleIncomingStoredEvents } = await import('../event/handlers.js');
        const a = client(); state.database = a.database; state.rebuilds = 0;
        const updated = { ...event(1), id: 'updated', type: 'CALENDAR_EVENT_UPDATED', version: 2, entityVersion: 2,
            payload: { id: 'ce-1', notes: '20' } };
        const restore = { ...event(3), id: 'restore', type: 'WORKSPACE_RESTORED', entityId: 'workspace:restore',
            payload: { targetVersion: 1 } };
        await handleIncomingStoredEvents([event(1), updated, restore]);
        expect(state.rebuilds).toBe(1);
        expect(a.sqlite.prepare("SELECT projection_state FROM raw_events WHERE id='updated'").get())
            .toEqual({ projection_state: 'restored_out' });

        await handleIncomingStoredEvents([event(4)]);
        await handleIncomingStoredEvents([updated]);
        expect(state.rebuilds).toBe(1);
        expect(a.sqlite.prepare("SELECT id FROM calendar_events WHERE id='ce-4'").get()).toEqual({ id: 'ce-4' });
        expect(a.sqlite.prepare("SELECT projection_state FROM raw_events WHERE id='updated'").get())
            .toEqual({ projection_state: 'restored_out' });
    });
    it('rebuilds when a removal is undone or a download gap holds a restore back', async () => {
        const { handleIncomingStoredEvents } = await import('../event/handlers.js');
        const a = client(); state.database = a.database; state.rebuilds = 0;
        const excision = { ...event(2), id: 'excise', type: 'EVENTS_EXCISED', entityId: 'workspace:excise',
            payload: { eventIds: ['event-1'] } };
        await handleIncomingStoredEvents([event(1), excision]);
        expect(a.sqlite.prepare("SELECT projection_state FROM raw_events WHERE id='event-1'").get())
            .toEqual({ projection_state: 'restored_out' });
        const undo = { ...event(3), id: 'undo', type: 'EVENT_TOMBSTONED', entityId: 'workspace:undo',
            payload: { eventId: 'excise' } };
        await handleIncomingStoredEvents([undo]);
        expect(state.rebuilds).toBe(2);
        expect(a.sqlite.prepare("SELECT projection_state FROM raw_events WHERE id='event-1'").get())
            .toEqual({ projection_state: 'effective' });

        const restore = { ...event(5), id: 'restore', type: 'WORKSPACE_RESTORED', entityId: 'workspace:restore',
            payload: { targetVersion: 3 } };
        await handleIncomingStoredEvents([restore]);
        expect(a.sqlite.prepare("SELECT projection_state FROM raw_events WHERE id='restore'").get())
            .toEqual({ projection_state: 'restored_out' });
        await handleIncomingStoredEvents([event(4)]);
        expect(state.rebuilds).toBe(4);
        expect(a.sqlite.prepare("SELECT projection_state FROM raw_events WHERE id='restore'").get())
            .toEqual({ projection_state: 'effective' });
    });

    describe('reusing a completed HTTP catch-up for realtime', () => {
        afterEach(async () => {
            const { stopRealtime } = await import('./sync.svelte.js');
            await stopRealtime();
            state.realtimeEnabled = false;
        });

        it('opens from the applied cursor without another download and retains connection-gap events', async () => {
            const { runSyncCoordinator, syncStatus } = await import('./sync.svelte.js');
            const a = client(); state.database = a.database;
            state.events = [event(1)]; state.readCursors = []; state.sockets = []; state.realtimeEnabled = true;
            syncStatus.isOnline = true;
            await runSyncCoordinator('startup');
            await expect.poll(() => state.sockets.length).toBe(1);
            const socket = state.sockets[0];
            expect(socket.cursor).toBe(1);
            expect(state.readCursors).toEqual([0]);
            state.events.push(event(2));
            socket.handlers.get('event')!(event(2));
            socket.handlers.get('ready')!(2);
            await expect.poll(() => a.sqlite.prepare('SELECT COUNT(*) AS n FROM raw_events').get()).toEqual({ n: 2 });
            expect(a.sqlite.prepare("SELECT notes FROM calendar_events WHERE id='ce-2'").get()).toEqual({ notes: '2' });
            expect(state.readCursors).toEqual([0]);
            await new Promise((resolve) => setTimeout(resolve, 200));
        });

        it('catches up a warm device over the socket alone, without an event-page request', async () => {
            const { runSyncCoordinator, stopRealtime, syncStatus } = await import('./sync.svelte.js');
            const a = client(); state.database = a.database;
            state.events = [event(1)]; state.readCursors = []; state.sockets = [];
            syncStatus.isOnline = true;
            await runSyncCoordinator('startup');
            await stopRealtime();
            expect(state.readCursors).toEqual([0]);
            state.realtimeEnabled = true;
            state.events.push(event(2));
            syncStatus.lastSyncedAt = null;
            syncStatus.isLedgerReachable = null;
            const startup = runSyncCoordinator('startup');
            await expect.poll(() => state.sockets.length).toBe(1);
            const socket = state.sockets[0];
            expect(socket.cursor).toBe(1);
            expect(syncStatus).toMatchObject({ hasCompletedSync: false, lastSyncedAt: null, isLedgerReachable: null });
            socket.handlers.get('open')!();
            socket.handlers.get('event')!(event(2));
            await expect.poll(() => a.sqlite.prepare('SELECT COUNT(*) AS n FROM raw_events').get()).toEqual({ n: 2 });
            expect(syncStatus).toMatchObject({ hasCompletedSync: false, lastSyncedAt: null, isLedgerReachable: true });
            expect((await import('./sync.svelte.js')).getSyncPhase()).toBe('syncing');
            const { launch } = await import('./launch-history.js');
            vi.spyOn(launch, 'claimFirstDownload').mockReturnValueOnce(true);
            const note = vi.spyOn(launch, 'note');
            socket.handlers.get('ready')!(2);
            await startup;
            expect(note).toHaveBeenCalledWith({ logVersionAtStart: 1, downloaded: 1 });
            vi.restoreAllMocks();
            expect(syncStatus.hasCompletedSync).toBe(true);
            expect(syncStatus.lastSyncedAt).toBeInstanceOf(Date);
            const confirmed = syncStatus.lastSyncedAt;
            await runSyncCoordinator('visible');
            expect(syncStatus.lastSyncedAt).toBe(confirmed);
            expect(state.readCursors).toEqual([0]);
        });

        it.each(['visible', 'online'] as const)('shares a warm replay on %s and ignores a retired socket', async trigger => {
            const { runSyncCoordinator, stopRealtime, syncStatus } = await import('./sync.svelte.js');
            const a = client(); state.database = a.database;
            state.events = [event(1)]; state.readCursors = []; state.sockets = []; state.realtimeEnabled = true;
            syncStatus.isOnline = true;
            await runSyncCoordinator('startup');
            await expect.poll(() => state.sockets.length).toBe(1);
            const retired = state.sockets[0];
            await stopRealtime();
            const resume = runSyncCoordinator(trigger);
            const duplicate = runSyncCoordinator(trigger === 'visible' ? 'online' : 'visible');
            await expect.poll(() => state.sockets.length).toBe(2);
            const socket = state.sockets[1];
            expect(socket.cursor).toBe(1);
            expect(syncStatus.hasCompletedSync).toBe(false);
            retired.handlers.get('event')!(event(2));
            retired.handlers.get('resync_required')!(3, 'gap_too_large');
            socket.handlers.get('ready')!(1);
            await Promise.all([resume, duplicate]);
            expect(syncStatus.hasCompletedSync).toBe(true);
            expect(state.readCursors).toEqual([0]);
            expect(a.sqlite.prepare('SELECT COUNT(*) AS n FROM raw_events').get()).toEqual({ n: 1 });
        });

        it('checks maintenance independently for tenants with the same log ID', async () => {
            const { runSyncCoordinator, syncStatus } = await import('./sync.svelte.js');
            const a = client(); state.database = a.database;
            state.events = [event(1)]; state.readCursors = []; state.sockets = [];
            syncStatus.isOnline = true;
            await runSyncCoordinator('startup');
            const original = state.context;
            try {
                state.context = { ...original, tenantId: 'other' };
                await a.database.insertInto('log_sync_state').values({ tenant_id: 'other', log_id: original.logId,
                    downloaded_head_version: 1, projected_head_version: 1, last_synced_at: null }).execute();
                state.realtimeEnabled = true;
                await runSyncCoordinator('visible');
                expect(state.readCursors).toEqual([0, 1]);
                expect(a.sqlite.prepare('SELECT value FROM schema_meta WHERE key = ?')
                    .get('maintenance-checked:other:' + original.logId)).toBeDefined();
            } finally {
                state.context = original;
            }
        });

        it('downloads before uploading offline edits on reconnect', async () => {
            const { runSyncCoordinator, handleOffline, handleOnline, syncStatus } = await import('./sync.svelte.js');
            const { projectEntityById } = await import('../event/handlers.js');
            const { commitLocalEventBatch } = await import('../commands/local-commit.js');
            const a = client(); state.database = a.database;
            state.events = [event(1)]; state.readCursors = []; state.sockets = [];
            syncStatus.isOnline = true;
            await runSyncCoordinator('startup');
            await handleOffline();
            await commitLocalEventBatch({ database: a.database, context: state.context,
                events: [event(3) as never], submissionId: 'offline-save', projectEntity: projectEntityById });
            state.events.push(event(2));
            state.realtimeEnabled = true;
            await handleOnline();
            await expect.poll(() => state.sockets.length).toBe(1);
            expect(state.readCursors).toEqual([0, 1]);
            expect(state.sockets[0].cursor).toBe(3);
            expect(state.events.map(row => row.id)).toEqual(['event-1', 'event-2', 'event-3']);
            expect(syncStatus.hasCompletedSync).toBe(true);
        });

        it('falls back to HTTP at once when a warm socket closes before it is ready', async () => {
            const { runSyncCoordinator, stopRealtime, syncStatus } = await import('./sync.svelte.js');
            const a = client(); state.database = a.database;
            state.events = [event(1)]; state.readCursors = []; state.sockets = [];
            syncStatus.isOnline = true;
            await runSyncCoordinator('startup');
            await stopRealtime();
            state.realtimeEnabled = true;
            state.events.push(event(2));
            syncStatus.lastSyncedAt = null;
            syncStatus.isLedgerReachable = null;
            const startup = runSyncCoordinator('startup');
            await expect.poll(() => state.sockets.length).toBe(1);
            state.sockets[0].handlers.get('close')!();
            await startup;
            expect(syncStatus.hasCompletedSync).toBe(true);
            await expect.poll(() => a.sqlite.prepare('SELECT COUNT(*) AS n FROM raw_events').get()).toEqual({ n: 2 });
            expect(state.readCursors).toEqual([0, 1]);
        });

        it('returns to paginated HTTP recovery when the socket gap is too large', async () => {
            const { runSyncCoordinator, syncStatus } = await import('./sync.svelte.js');
            const a = client(); state.database = a.database;
            state.events = []; state.readCursors = []; state.sockets = []; state.realtimeEnabled = true;
            syncStatus.isOnline = true;
            await runSyncCoordinator('startup');
            await expect.poll(() => state.sockets.length).toBe(1);
            const socket = state.sockets[0];
            state.events = Array.from({ length: 513 }, (_, i) => event(i + 1));
            socket.handlers.get('resync_required')!(513, 'gap_too_large');
            await expect.poll(() => socket.cursor).toBe(513);
            expect(socket.opens).toBe(2);
            expect(state.readCursors).toEqual([0, 0, 512]);
            expect(a.sqlite.prepare('SELECT COUNT(*) AS n FROM raw_events').get()).toEqual({ n: 513 });
            expect(a.sqlite.prepare("SELECT notes FROM calendar_events WHERE id='ce-513'").get()).toEqual({ notes: '513' });
        });
    });

});

describe('sync architecture regression cases', () => {
    const originalScope = state.context;

    afterEach(async () => {
        vi.restoreAllMocks();
        const { stopRealtime } = await import('./sync.svelte.js');
        await stopRealtime();
        state.context = originalScope;
        state.realtimeEnabled = false;
        state.appendError = null;
    });

    async function setup() {
        const a = client();
        state.database = a.database;
        state.context = { ...originalScope, logId: 'A' };
        state.events = [event(1)];
        state.maintenance = null;
        state.sockets = [];
        state.realtimeEnabled = false;
        state.appendBatches = false;
        const { handleIncomingStoredEvents, projectEntityById } = await import('../event/handlers.js');
        const { commitLocalEventBatch } = await import('../commands/local-commit.js');
        const { validateCommandEvents } = await import('../commands/validation.js');
        const { getLedgerClient } = await import('../ledger/index.js');
        const api = await import('./sync.svelte.js');
        api.syncStatus.isOnline = true;
        await handleIncomingStoredEvents([event(1)]);
        const edit = (id: string) => ({
            id, type: 'CALENDAR_EVENT_UPDATED', timestamp: 11,
            entityId: event(1).entityId, payload: { id: 'ce-1', notes: id },
        });
        async function save(inputs: Array<StoredEvent | ReturnType<typeof edit>>, submissionId: string) {
            const events = inputs as unknown as import('../event/types.js').ExtendedAppEvent[];
            validateCommandEvents(events);
            await commitLocalEventBatch({
                database: a.database, context: state.context, events, submissionId, projectEntity: projectEntityById,
            });
        }
        return { a, save, edit, api, ledger: getLedgerClient(), handleIncomingStoredEvents, projectEntityById };
    }

    it('never applies an HTTP page for A to B after a log switch', async () => {
        const { a, api, ledger, handleIncomingStoredEvents } = await setup();
        const scopeA = state.context;
        const scopeB = { ...scopeA, logId: 'B' };
        state.context = scopeB;
        await handleIncomingStoredEvents([{ ...event(1), id: 'b-1' }]);
        state.context = scopeA;
        const started = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const page = vi.spyOn(ledger, 'getEventPage').mockImplementationOnce(async () => {
            started.resolve();
            await resume.promise;
            return [event(2)];
        });
        const running = api.sync();
        await started.promise;
        await api.stopRealtime();
        state.context = scopeB;
        resume.resolve();
        await running;
        expect(page.mock.calls[0]?.slice(0, 2)).toEqual(['A', 1]);
        expect.soft(a.sqlite.prepare("SELECT id FROM raw_events WHERE log_id='B' ORDER BY id").all()).toEqual([{ id: 'b-1' }]);
        expect(a.sqlite.prepare("SELECT downloaded_head_version FROM log_sync_state WHERE log_id='B'").get())
            .toEqual({ downloaded_head_version: 1 });
    });

    it('keeps a delayed append acknowledgement out of the newly selected log', async () => {
        const { a, api, ledger, save, edit } = await setup();
        await save([edit('a-save')], 'a-save');
        const started = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const append = ledger.appendEvents.bind(ledger);
        vi.spyOn(ledger, 'appendEvents').mockImplementationOnce(async (log, request) => {
            const response = await append(log, request);
            started.resolve();
            await resume.promise;
            return response;
        });
        const running = api.sync();
        await started.promise;
        state.context = { ...state.context, logId: 'B' };
        resume.resolve();
        await running;
        expect(a.sqlite.prepare("SELECT id FROM raw_events WHERE log_id = 'B'").all()).toEqual([]);
        expect(a.sqlite.prepare("SELECT log_version FROM raw_events WHERE id = 'a-save'").get()).toEqual({ log_version: null });
    });

    it('detects an offline edit to the same field even when catch-up learns of it before append', async () => {
        const { api, save, edit, ledger } = await setup();
        await save([edit('offline')], 'save');
        state.events.push({ ...edit('other'), version: 2, entityVersion: 2 });
        const append = vi.spyOn(ledger, 'appendEvents');
        await api.sync();
        expect.soft(append.mock.calls[0]?.[1].events[0]?.baseEntityVersion).not.toBe(2);
        expect(api.syncStatus.needsAttention).toBe(1);
    });

    it('merges disjoint edits already downloaded during reconnect', async () => {
        const { a, api, save, edit } = await setup();
        await save([edit('offline')], 'offline');
        const other = { ...edit('other'), payload: { id: 'ce-1', title: 'Remote title' } };
        state.events.push({ ...other, version: 2, entityVersion: 2 });
        await api.sync();
        expect(api.syncStatus.needsAttention).toBe(0);
        expect(a.sqlite.prepare("SELECT title, notes FROM calendar_events WHERE id = 'ce-1'").get())
            .toEqual({ title: 'Remote title', notes: 'offline' });
    });

    it('keeps an oversized action from blocking later valid saves', async () => {
        const { api, save, edit } = await setup();
        const { CommandValidationError } = await import('../commands/validation.js');
        try {
            await save(Array.from({ length: 513 }, (_, i) => edit('n' + i)), 'large');
        } catch (error) {
            if (!(error instanceof CommandValidationError)) throw error;
        }
        await save([event(2)], 'small');
        await api.sync();
        await api.sync();
        expect(state.events.map(row => row.id)).toContain('event-2');
    });

    it('parks oversized batches saved by earlier builds and drains independent changes', async () => {
        const { a, api, save, edit, projectEntityById } = await setup();
        const { commitLocalEventBatch } = await import('../commands/local-commit.js');
        await commitLocalEventBatch({
            database: a.database, context: state.context, projectEntity: projectEntityById, submissionId: 'legacy',
            events: Array.from({ length: 513 }, (_, i) => edit(`legacy-${i}`)) as unknown as import('../event/types.js').ExtendedAppEvent[],
        });
        await save([event(2)], 'valid');
        await api.sync();
        expect(state.events.map(row => row.id)).toEqual(['event-1', 'event-2']);
        expect(a.sqlite.prepare("SELECT last_error_code FROM outbox_operations WHERE status = 'needs_attention'").get())
            .toEqual({ last_error_code: 'batch_too_large' });
    });

    it('exports queued work from an inactive log even before its first upload attempt', async () => {
        const { save, a } = await setup();
        const { exportPendingWork } = await import('./pending-work-transfer.js');
        const logId = crypto.randomUUID();
        const id = crypto.randomUUID();
        const active = state.context;
        state.context = { ...active, logId };
        await save([{ ...event(2), id }], 'pending-elsewhere');
        state.context = active;
        const { file } = await exportPendingWork('https://old.example');
        expect(a.sqlite.prepare("SELECT id FROM raw_events WHERE sync_state='pending'").all()).toEqual([{ id }]);
        expect(file.operations.flatMap(op => op.request.events.map(e => e.id))).toContain(id);
    });

    it('replays dependent unprepared exports in order and reuses their request bodies', async () => {
        const { a, save } = await setup();
        const { exportPendingWork, importPendingWork } = await import('./pending-work-transfer.js');
        const { VersionConflictError } = await import('../ledger/errors.js');
        const logId = crypto.randomUUID();
        const active = state.context;
        state.context = { ...active, logId };
        const firstId = crypto.randomUUID();
        const secondId = crypto.randomUUID();
        const create = { ...event(2), id: firstId };
        await save([create], 'first');
        await save([{
            id: secondId, type: 'CALENDAR_EVENT_UPDATED', timestamp: 12, entityId: create.entityId,
            payload: { id: 'ce-2', notes: 'second' },
        }], 'second');
        state.context = active;
        const { file } = await exportPendingWork('https://old.example');
        const ledger = (await import('../ledger/index.js')).getLedgerClient();
        const calls: AppendEventsRequest[] = [];
        const receipts = new Map<string, { newVersion: number; events: StoredEvent[] }>();
        vi.spyOn(ledger, 'appendEvents').mockImplementation(async (_log, request) => {
            calls.push(structuredClone(request));
            const receipt = receipts.get(request.requestId);
            if (receipt) return receipt;
            const input = request.events[0]!;
            const version = receipts.size;
            if ((input.baseEntityVersion ?? 0) !== version) {
                throw new VersionConflictError('Wrong base', { code: 'entity_conflict', entityId: input.entityId,
                    currentEntityVersion: version, currentLogVersion: version });
            }
            const result = { newVersion: version + 1,
                events: [{ ...input, timestamp: input.timestamp!, version: version + 1, entityVersion: version + 1 } as StoredEvent] };
            receipts.set(request.requestId, result);
            return result;
        });
        expect((await importPendingWork(file)).applied).toBe(2);
        expect((await importPendingWork(file)).applied).toBe(2);
        expect(calls.slice(2)).toEqual(calls.slice(0, 2));
        expect(a.sqlite.prepare("SELECT count(*) AS count FROM raw_events WHERE log_id = ? AND sync_state = 'pending'").get(logId))
            .toEqual({ count: 2 });
    });

    it.each(['gap_too_large', 'cursor_ahead'])('does not confirm incomplete HTTP recovery after %s', async reason => {
        const { api, a } = await setup();
        state.realtimeEnabled = true;
        await api.runSyncCoordinator('manual');
        await expect.poll(() => state.sockets.length).toBe(1);
        const ahead = reason === 'cursor_ahead';
        if (ahead) state.events = [];
        state.sockets[0]!.handlers.get('resync_required')!(ahead ? 0 : 2, reason);
        await expect.poll(() => api.syncStatus.hasError).toBe(true);
        await api.sync();
        expect(api.syncStatus.hasCompletedSync).toBe(false);
        expect(api.getSyncPhase()).toBe('error');
        expect(a.sqlite.prepare('SELECT id FROM raw_events').all()).toEqual([{ id: 'event-1' }]);
        state.events = [event(1), event(2)];
        await api.sync();
        expect(api.getSyncPhase()).toBe('synced');
        expect(a.sqlite.prepare('SELECT downloaded_head_version FROM log_sync_state').get())
            .toEqual({ downloaded_head_version: 2 });
    });

    it('reopens live delivery after failed gap recovery followed by successful manual sync', async () => {
        const { api, ledger } = await setup();
        state.realtimeEnabled = true;
        const startup = api.runSyncCoordinator('startup');
        await expect.poll(() => state.sockets.length).toBe(1);
        const socket = state.sockets[0]!;
        state.events.push(event(2));
        vi.spyOn(ledger, 'getEventPage').mockRejectedValueOnce(new TypeError('network'));
        socket.handlers.get('resync_required')!(2, 'gap_too_large');
        await startup;
        await expect.poll(() => api.syncStatus.hasError).toBe(true);
        await api.runSyncCoordinator('manual');
        expect(api.syncStatus.hasError).toBe(false);
        await expect.poll(() => state.sockets.some(s => s.cursor === 2 && s.opens > (s === socket ? 1 : 0))).toBe(true);
    });

    it('matches replay when an earlier edit is in backoff and the same field is saved again', async () => {
        const { a, api, save, edit, projectEntityById } = await setup();
        await save([edit('first')], 'first');
        state.appendError = new TypeError('network');
        await api.sync();
        await save([edit('second')], 'second');
        await api.sync();
        const read = () => a.sqlite.prepare("SELECT notes FROM calendar_events WHERE id='ce-1'").get();
        const before = read();
        await a.database.transaction().execute(tx => projectEntityById(event(1).entityId, tx, state.context));
        expect(before).toEqual(read());
        expect(state.events.map(row => row.id)).toEqual(['event-1']);
        a.sqlite.prepare("UPDATE outbox_operations SET next_retry_at = NULL WHERE status = 'failed'").run();
        await api.sync();
        expect(state.events.map(row => row.id)).toEqual(['event-1', 'first', 'second']);
        expect(read()).toEqual({ notes: 'second' });
    });
});
