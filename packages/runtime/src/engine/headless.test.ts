import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkpointDigest, type CheckpointChunk, type CheckpointManifest } from '@hearthlog/contracts/history/checkpoint';
import {
    createHeadlessEntityRegistry,
    createReadModelSession,
    ingestStoredEventsWith,
    installBaselineWith,
    openNodeSqliteDatabase,
    rebuildIfSchemaChangedWith,
    type MaterializerDeps,
    type StoredEvent,
} from './index.js';

const tempDirs: string[] = [];

afterEach(() => {
    while (tempDirs.length) {
        const dir = tempDirs.pop()!;
        rmSync(dir, { recursive: true, force: true });
    }
});

function createHarness(options: {
    file?: boolean;
    chunk?: CheckpointChunk;
    dynamicEntities?: boolean;
} = {}) {
    const dir = options.file ? mkdtempSync(join(tmpdir(), 'hearthlog-engine-')) : null;
    if (dir) tempDirs.push(dir);
    const dbPath = dir ? join(dir, 'local.sqlite') : ':memory:';
    const approvedTables = new Set(['calendar_events']);
    const approvedEntityNames = new Set(['calendar_event']);
    const nodeDb = openNodeSqliteDatabase({ path: dbPath, approvedTables });
    const registry = createHeadlessEntityRegistry({
        db: nodeDb.database,
        approvedEntityNames,
        dynamicEntities: options.dynamicEntities ?? true,
    });
    const deps: MaterializerDeps = {
        db: nodeDb.database,
        kv: nodeDb.kv,
        registry,
        approvedTables,
        enabledFeatures: new Set(['calendar']),
        dynamicEntities: options.dynamicEntities ?? true,
        withSchemaLock: (fn) => fn(),
        getLedgerClient: options.chunk
            ? () => ({
                  getSession: async () => ({
                      appId: 'app-1',
                      principalId: 'p-1',
                      capabilities: ['snapshot-baseline-v1'],
                  }),
                  getCheckpointChunk: async () => structuredClone(options.chunk!),
                  getEventPage: async () => [],
              })
            : undefined,
    };
    return { nodeDb, deps, registry, dbPath };
}

describe('headless materialization engine', () => {
    it('materializes static, tombstoned, and dynamic entities on a persistent node:sqlite file with zero browser globals', async () => {
        expect(typeof globalThis.window).toBe('undefined');
        const scope = { tenantId: 't1', logId: 'log-1' };
        const { nodeDb, deps, registry } = createHarness({ file: true });

        try {
            const rebuilt = await rebuildIfSchemaChangedWith(deps, scope);
            expect(rebuilt).toBe(true);
            // Second call with unchanged schema/tables is a no-op.
            expect(await rebuildIfSchemaChangedWith(deps, scope)).toBe(false);

            const events: StoredEvent[] = [
                {
                    id: 'e1',
                    version: 1,
                    entityId: 'calendar_event:cal-1',
                    entityVersion: 1,
                    type: 'CALENDAR_EVENT_ADDED',
                    timestamp: 1_000,
                    payload: { id: 'cal-1', title: 'Dentist', eventDate: '2026-12-05', notes: 'Morning' },
                },
                {
                    id: 'e2',
                    version: 2,
                    entityId: 'calendar_event:cal-1',
                    entityVersion: 2,
                    type: 'CALENDAR_EVENT_UPDATED',
                    timestamp: 2_000,
                    payload: { id: 'cal-1', title: 'Dentist (moved)' },
                },
                {
                    id: 'e3',
                    version: 3,
                    entityId: 'entity_type:note',
                    entityVersion: 1,
                    type: 'ENTITY_TYPE_DEFINED',
                    timestamp: 3_000,
                    payload: {
                        id: 'note',
                        name: 'note',
                        displayName: 'Note',
                        tableName: 'notes',
                        fields: [{ name: 'body', type: 'string', payloadKey: 'body', required: true }],
                    },
                },
                {
                    id: 'e4',
                    version: 4,
                    entityId: 'note:n-1',
                    entityVersion: 1,
                    type: 'NOTE_ADDED',
                    timestamp: 4_000,
                    payload: { id: 'n-1', body: 'Hello from Node SQLite' },
                },
            ];

            const result = await ingestStoredEventsWith(deps, scope, events);
            expect(result.hasNewEvents).toBe(true);
            expect(result.newCount).toBe(4);

            const session = createReadModelSession(nodeDb.database, {
                schema: 'main',
                scope,
                view: { effectiveNow: '2026-12-04T12:00:00.000Z' },
            });
            const calRows = await session.selectFrom('calendar_events').selectAll().execute();
            expect(calRows).toHaveLength(1);
            expect(calRows[0]!.title).toBe('Dentist (moved)');
            expect(calRows[0]!.notes).toBe('Morning');

            const dynamicRecords = await registry.listDynamicRecords(scope);
            expect(dynamicRecords.map((r) => r.table_name)).toEqual(['notes']);
            const noteRows = nodeDb.sqlite.prepare('SELECT id, body FROM notes WHERE tenant_id = ? AND log_id = ?').all('t1', 'log-1');
            expect(noteRows).toEqual([{ id: 'n-1', body: 'Hello from Node SQLite' }]);
        } finally {
            await nodeDb.close();
        }
    });

    it('installs a verified snapshot baseline and ingests subsequent tail events', async () => {
        const scope = { tenantId: 't1', logId: 'log-snap' };
        const chunk: CheckpointChunk = {
            events: [
                {
                    id: 'b1',
                    version: 1,
                    entityId: 'calendar_event:ev-1',
                    entityVersion: 1,
                    type: 'CALENDAR_EVENT_ADDED',
                    timestamp: 1_000,
                    payload: { id: 'ev-1', title: 'From baseline', eventDate: '2026-12-10' },
                },
            ],
            claims: [{ entityId: 'calendar_event:ev-1', currentVersion: 1, logVersion: 1 }],
        };
        const encodedChunk = JSON.stringify(chunk);
        const pageSha = await checkpointDigest(encodedChunk);
        const pages = [{ index: 0, key: 'cp-1/0', count: 1, bytes: encodedChunk.length, sha256: pageSha }];
        const manifest: CheckpointManifest = {
            format: 1,
            id: 'cp-1',
            appId: 'app-1',
            logId: scope.logId,
            throughVersion: 1,
            createdAt: '2026-12-04T00:00:00.000Z',
            pages,
            eventCount: 1,
            sourceEventCount: 1,
            sha256: await checkpointDigest(JSON.stringify(pages)),
        };

        const { nodeDb, deps } = createHarness({ chunk });
        try {
            await rebuildIfSchemaChangedWith(deps, scope);
            await installBaselineWith(deps, manifest, scope);
            await ingestStoredEventsWith(deps, scope, [
                {
                    id: 't2',
                    version: 2,
                    entityId: 'calendar_event:ev-1',
                    entityVersion: 2,
                    type: 'CALENDAR_EVENT_UPDATED',
                    timestamp: 2_000,
                    payload: { id: 'ev-1', title: 'Updated after baseline' },
                },
            ]);

            const session = createReadModelSession(nodeDb.database, {
                schema: 'main',
                scope,
                view: { effectiveNow: '2026-12-04T12:00:00.000Z' },
            });
            const rows = await session.selectFrom('calendar_events').selectAll().execute();
            expect(rows).toHaveLength(1);
            expect(rows[0]!.title).toBe('Updated after baseline');
        } finally {
            await nodeDb.close();
        }
    });
});

it('rebuilds the second log on cold start after a module projection upgrade in the first log', async () => {
    const { vi } = await import('vitest');
    const modules = await import('../db/module-projections.js');
    const { rebuildReadModelWith } = await import('./rebuild.js');
    const { nodeDb, deps } = createHarness({ file: true, dynamicEntities: false });
    const first = { tenantId: 't1', logId: 'first' };
    const second = { tenantId: 't1', logId: 'second' };
    // Use the fixture's calendar table as a stand-in for a versioned module.
    let version = 1;
    const versions = vi.spyOn(modules, 'currentProjections').mockImplementation(() => [{ module: 'test', version }]);
    const tables = vi.spyOn(modules, 'moduleTables').mockReturnValue(['calendar_events']);
    try {
        await rebuildIfSchemaChangedWith(deps, first);
        await rebuildReadModelWith(deps, second);
        await ingestStoredEventsWith(deps, second, [{
            id: 'e1', version: 1, entityId: 'calendar_event:cal-1', entityVersion: 1,
            type: 'CALENDAR_EVENT_ADDED', timestamp: 1000,
            payload: { id: 'cal-1', title: 'Dentist', eventDate: '2026-12-05', notes: 'Morning' },
        }]);
        const read = () => nodeDb.sqlite.prepare("SELECT title FROM calendar_events WHERE log_id = 'second'").all();
        expect(read()).toEqual([{ title: 'Dentist' }]);
        version = 2;
        expect(await rebuildIfSchemaChangedWith(deps, first)).toBe(true);
        // Same entry point as db/bootstrap.ts on a cold launch with the second log selected.
        await rebuildIfSchemaChangedWith(deps, second);
        expect(nodeDb.sqlite.prepare("SELECT id FROM raw_events WHERE log_id = 'second'").all()).toEqual([{ id: 'e1' }]);
        expect(read()).toEqual([{ title: 'Dentist' }]);
    } finally {
        versions.mockRestore();
        tables.mockRestore();
        await nodeDb.close();
    }
});

it('refills only the updated module, and everything when the log was not current', async () => {
    const { vi } = await import('vitest');
    const modules = await import('../db/module-projections.js');
    const { nodeDb, deps } = createHarness({ file: true, dynamicEntities: false });
    const scope = { tenantId: 't1', logId: 'only' };
    let updated = ['calendar_events'];
    let version = 1;
    const versions = vi.spyOn(modules, 'currentProjections').mockImplementation(() => [{ module: 'test', version }]);
    const tables = vi.spyOn(modules, 'moduleTables').mockImplementation((stale) => stale.length ? updated : []);
    const titles = () => nodeDb.sqlite.prepare('SELECT title FROM calendar_events').all();
    const spoil = () => nodeDb.sqlite.exec("UPDATE calendar_events SET title = 'untouched'");
    try {
        await rebuildIfSchemaChangedWith(deps, scope);
        await ingestStoredEventsWith(deps, scope, [{
            id: 'e1', version: 1, entityId: 'calendar_event:cal-1', entityVersion: 1,
            type: 'CALENDAR_EVENT_ADDED', timestamp: 1000,
            payload: { id: 'cal-1', title: 'Dentist', eventDate: '2026-12-05' },
        }]);

        spoil(); version = 2;
        expect(await rebuildIfSchemaChangedWith(deps, scope)).toBe(true);
        expect(titles()).toEqual([{ title: 'Dentist' }]);

        // Another module's update leaves this table, and the recorded versions, as they are.
        spoil(); version = 3; updated = [];
        expect(await rebuildIfSchemaChangedWith(deps, scope)).toBe(true);
        expect(titles()).toEqual([{ title: 'untouched' }]);
        expect(nodeDb.sqlite.prepare('SELECT current_version FROM entity_versions').all()).toEqual([{ current_version: 1 }]);
        expect(await rebuildIfSchemaChangedWith(deps, scope)).toBe(false);

        // A log whose projections were already behind gets the whole rebuild.
        version = 4;
        nodeDb.sqlite.exec('UPDATE log_sync_state SET projected_head_version = 0');
        await rebuildIfSchemaChangedWith(deps, scope);
        expect(titles()).toEqual([{ title: 'Dentist' }]);
    } finally {
        versions.mockRestore();
        tables.mockRestore();
        await nodeDb.close();
    }
});

it('migrates a v43 outbox without changing existing request bodies', async () => {
    const { nodeDb, deps } = createHarness({ file: true });
    const scope = { tenantId: 't1', logId: 'pending' };
    try {
        await rebuildIfSchemaChangedWith(deps, scope);
        const body = '{"requestId":"queued","events":[]}';
        nodeDb.sqlite.exec("ALTER TABLE local_batches DROP COLUMN observed_versions; PRAGMA user_version = 43");
        nodeDb.sqlite.prepare("INSERT INTO local_batches (id, tenant_id, log_id) VALUES ('batch', 't1', 'pending')").run();
        nodeDb.sqlite.prepare(`
            INSERT INTO outbox_operations (id, request_id, tenant_id, log_id, batch_id, request_body, request_hash)
            VALUES ('op', 'queued', 't1', 'pending', 'batch', ?, 'hash')
        `).run(body);
        await rebuildIfSchemaChangedWith(deps, scope);
        expect(nodeDb.sqlite.prepare('SELECT observed_versions FROM local_batches WHERE id = ?').get('batch'))
            .toEqual({ observed_versions: null });
        expect(nodeDb.sqlite.prepare('SELECT request_body FROM outbox_operations WHERE id = ?').get('op'))
            .toEqual({ request_body: body });
    } finally {
        await nodeDb.close();
    }
});
