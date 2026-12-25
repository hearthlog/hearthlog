import { afterEach, describe, expect, it } from 'vitest';
import { createProjectionTestDatabase, type ProjectionTestDatabase } from '../testing/projection-database.js';
import { buildCheckpointEvents, type CheckpointEvent } from '@hearthlog/contracts/history/checkpoint';

const open: ProjectionTestDatabase[] = [];
afterEach(async () => {
    await Promise.all(open.splice(0).map((fixture) => fixture.destroy()));
});

function fixture(history = false): ProjectionTestDatabase {
    const created = createProjectionTestDatabase({ tables: ['calendar_events'], history });
    open.push(created);
    return created;
}

describe('canonical projection boundaries', () => {
    it('replays 10,000 edits from the same compact witnesses with identical SQLite field and timestamp semantics', async () => {
        const source: CheckpointEvent[] = Array.from({ length: 10_000 }, (_, index) => {
            const version = index + 1;
            return { id: `edit-${version}`, entityId: 'calendar_event:one', entityVersion: version, version, timestamp: version * 1000,
                type: version === 1 ? 'CALENDAR_EVENT_ADDED' : 'CALENDAR_EVENT_UPDATED',
                payload: { id: 'one', title: `Title ${version}`,
                    ...(version === 1 ? { eventDate: '2026-10-22', notes: 'Initial' } : {}),
                    ...(version === 2000 ? { futureField: ['preserved'] } : {}),
                    ...(version === 5000 ? { notes: 'Middle' } : {}), ...(version === 9999 ? { notes: null } : {}) } };
        });
        const witnesses = buildCheckpointEvents(source, 10_000);
        const replay = async (events: CheckpointEvent[]) => {
            const database = fixture();
            for (const event of events) database.addEvent({ ...event, logVersion: event.version });
            const started = performance.now();
            await database.rebuild('calendar_event');
            return { records: database.sqlite.prepare('SELECT * FROM calendar_events').all(), milliseconds: performance.now() - started };
        };
        const full = await replay(source), baseline = await replay(witnesses);
        expect(baseline.records).toEqual(full.records);
        expect(witnesses).toHaveLength(4);
        process.stdout.write(`${JSON.stringify({ sourceEvents: source.length, baselineEvents: witnesses.length,
            fullReplayMs: full.milliseconds, baselineReplayMs: baseline.milliseconds })}\n`);
    });
    it('uses temporal tombstones in history and includes pending local events only in Now', async () => {
        const db = fixture(true);
        const entityId = 'calendar_event:event-1';
        db.addEvent({ id: 'add', type: 'CALENDAR_EVENT_ADDED', timestamp: 1_000, entityId, entityVersion: 1, logVersion: 1,
            payload: { id: 'event-1', title: 'Dentist', eventDate: '2026-10-12' } });
        db.addEvent({ id: 'update', type: 'CALENDAR_EVENT_UPDATED', timestamp: 2_000, entityId, entityVersion: 2, logVersion: 3, tombstoned: true,
            payload: { id: 'event-1', title: 'Dentist, moved' } });
        db.addEvent({ id: 'tombstone', type: 'EVENT_TOMBSTONED', timestamp: 3_000, entityId: null, entityVersion: null, logVersion: 4,
            payload: { eventId: 'update' } });
        db.addEvent({ id: 'local', type: 'CALENDAR_EVENT_UPDATED', timestamp: 4_000, entityId, entityVersion: 3, logVersion: null, syncState: 'pending',
            payload: { id: 'event-1', title: 'Dentist, pending' } });
        db.addEvent({ id: 'rejected', type: 'CALENDAR_EVENT_UPDATED', timestamp: 5_000, entityId, entityVersion: 4, logVersion: 5, projectionState: 'rejected',
            payload: { id: 'event-1', title: 'Dentist, rejected' } });

        const projectHistory = async (version: number) => {
            db.sqlite.exec('DELETE FROM history.calendar_events');
            await db.rebuild('calendar_event', { version, schema: 'history' });
            return db.sqlite.prepare('SELECT * FROM history.calendar_events').get() as Record<string, unknown>;
        };

        expect((await projectHistory(1)).title).toBe('Dentist');
        expect((await projectHistory(3)).title).toBe('Dentist, moved');
        const afterTombstone = await projectHistory(4);
        expect(afterTombstone.title).toBe('Dentist');
        expect(afterTombstone.created_at).toBe('1970-01-01 00:00:01');
        expect(afterTombstone.updated_at).toBe('1970-01-01 00:00:01');

        await db.rebuild('calendar_event');
        const current = db.sqlite.prepare('SELECT * FROM main.calendar_events').get() as Record<string, unknown>;
        expect(current.title).toBe('Dentist, pending');
    });
});

describe('field presence', () => {
    it('resets a field to its default on an explicit null and keeps it when the key is omitted', async () => {
        const db = fixture();
        const entityId = 'calendar_event:event-1';
        const row = () => db.sqlite.prepare('SELECT title, notes, start_time FROM calendar_events').get();
        db.addEvent({ id: 'add', type: 'CALENDAR_EVENT_ADDED', timestamp: 1_000, entityId, entityVersion: 1, logVersion: 1,
            payload: { id: 'event-1', title: 'Dentist', eventDate: '2026-10-12', startTime: '09:00', notes: 'Bring the card' } });
        db.addEvent({ id: 'rename', type: 'CALENDAR_EVENT_UPDATED', timestamp: 2_000, entityId, entityVersion: 2, logVersion: 2,
            payload: { id: 'event-1', title: 'Dentist, Brno' } });
        await db.project('calendar_event', [entityId]);
        expect(row()).toEqual({ title: 'Dentist, Brno', notes: 'Bring the card', start_time: '09:00' });

        db.addEvent({ id: 'clear', type: 'CALENDAR_EVENT_UPDATED', timestamp: 3_000, entityId, entityVersion: 3, logVersion: 3,
            payload: { id: 'event-1', notes: null } });
        await db.project('calendar_event', [entityId]);
        expect(row()).toEqual({ title: 'Dentist, Brno', notes: '', start_time: '09:00' });
    });

    it('takes each field from the newest event that names it: waiting edits first, then by record version, not by time', async () => {
        const db = fixture();
        const entityId = 'calendar_event:event-1';
        const edit = (id: string, entityVersion: number | null, timestamp: number, payload: Record<string, unknown>) =>
            db.addEvent({ id, type: entityVersion === 1 ? 'CALENDAR_EVENT_ADDED' : 'CALENDAR_EVENT_UPDATED', timestamp, entityId,
                entityVersion, logVersion: entityVersion, ...(entityVersion === null ? { syncState: 'pending' } : {}),
                payload: { id: 'event-1', ...payload } });
        edit('add', 1, 5_000, { title: 'First', eventDate: '2026-10-12', notes: 'one', startTime: '08:00' });
        edit('third', 3, 2_000, { title: 'Third', startTime: '10:00' });
        edit('second', 2, 9_000, { title: 'Second', notes: 'two' });
        edit('waiting', null, 1_000, { startTime: '11:00' });
        await db.rebuild('calendar_event');
        const read = () => db.sqlite.prepare('SELECT title, notes, start_time, created_at, updated_at FROM calendar_events').get();
        const expected = { title: 'Third', notes: 'two', start_time: '11:00', created_at: '1970-01-01 00:00:01', updated_at: '1970-01-01 00:00:01' };
        expect(read()).toEqual(expected);
        await db.project('calendar_event', [entityId]);
        expect(read()).toEqual(expected);
    });

    it('skips a record whose updates arrive without the creation that carries its required fields', async () => {
        const db = fixture();
        const orphan = 'calendar_event:orphan';
        const kept = 'calendar_event:kept';
        db.addEvent({ id: 'orphan-update', type: 'CALENDAR_EVENT_UPDATED', timestamp: 1_000, entityId: orphan, entityVersion: 1, logVersion: 1,
            payload: { id: 'orphan', notes: 'Cancelled' } });
        db.addEvent({ id: 'kept-add', type: 'CALENDAR_EVENT_ADDED', timestamp: 1_000, entityId: kept, entityVersion: 1, logVersion: 2,
            payload: { id: 'kept', title: 'Dentist', eventDate: '2026-10-12' } });
        await db.project('calendar_event', [orphan, kept]);
        expect(db.sqlite.prepare('SELECT id FROM calendar_events').all()).toEqual([{ id: 'kept' }]);
    });
});
