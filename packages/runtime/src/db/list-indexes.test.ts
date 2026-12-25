import { afterEach, expect, it, vi } from 'vitest';
import type { EntityDefinition } from '@hearthlog/contracts/event/entity-definitions';
import { rebuildReadModelWith } from '../engine/rebuild.js';
import { createHeadlessEntityRegistry } from '../engine/registry.js';
import { ingestStoredEventsWith } from '../engine/ingest.js';
import type { MaterializerDeps } from '../engine/types.js';
import type { StoredEvent } from '../ledger/types.js';
import { openNodeSqliteDatabase, type NodeSqliteDatabase } from './node-sqlite.js';
import { migrateCoreSchema, recreateModuleProjectionTablesFor } from './schema.js';

// The calendar's notes stand in for a list field: the core has none of its own.
const list = vi.hoisted(() => ({ on: true }));
vi.mock('@hearthlog/contracts/event/entity-definitions', async (importOriginal) => {
    const original = await importOriginal<{ ENTITY_DEFINITIONS: EntityDefinition[] }>();
    for (const field of original.ENTITY_DEFINITIONS.find(({ name }) => name === 'calendar_event')!.fields) {
        if (field.name === 'notes') Object.defineProperty(field, 'indexedList', { get: () => list.on });
    }
    return original;
});

const approvedTables = new Set(['calendar_events']);
const scope = { tenantId: 't1', logId: 'log-1' };
let node: NodeSqliteDatabase;
afterEach(async () => { list.on = true; await node.close(); });

async function open(): Promise<MaterializerDeps> {
    node = openNodeSqliteDatabase({ path: ':memory:', approvedTables });
    await migrateCoreSchema(scope, node.database, approvedTables);
    return { db: node.database, kv: node.kv, approvedTables, enabledFeatures: new Set(['calendar']), dynamicEntities: false,
        registry: createHeadlessEntityRegistry({ db: node.database, approvedEntityNames: new Set(['calendar_event']), dynamicEntities: false }),
        withSchemaLock: (fn) => fn() };
}
let version = 0;
function edit(id: string, notes: string, type = 'CALENDAR_EVENT_UPDATED'): StoredEvent {
    version += 1;
    return { id: `e${version}`, version, entityVersion: version, entityId: `calendar_event:${id}`, type, timestamp: version,
        payload: type.endsWith('REMOVED') ? { id } : { id, title: id, eventDate: '2026-12-25', notes } };
}
const entries = () => node.sqlite.prepare('SELECT log_id || \' \' || value || \' \' || id AS entry FROM calendar_events__notes ORDER BY entry').all()
    .map((row) => String(row.entry).replace('log-1 ', ''));

it('keeps one row per entry through edits, removals, a rebuild and recreated tables', async () => {
    version = 0;
    const deps = await open();
    await ingestStoredEventsWith(deps, scope, [edit('a', '["x","y","x"]', 'CALENDAR_EVENT_ADDED'), edit('b', '["y"]', 'CALENDAR_EVENT_ADDED'), edit('c', 'not a list', 'CALENDAR_EVENT_ADDED')]);
    expect(entries()).toEqual(['x a', 'y a', 'y b']);

    await ingestStoredEventsWith(deps, scope, [edit('a', '["z"]')]);
    await ingestStoredEventsWith(deps, scope, [edit('b', '', 'CALENDAR_EVENT_REMOVED')]);
    expect(entries()).toEqual(['z a']);
    await ingestStoredEventsWith(deps, { ...scope, logId: 'log-2' }, [{ ...edit('a', '["z"]', 'CALENDAR_EVENT_ADDED'), version: 1, entityVersion: 1 }]);
    await rebuildReadModelWith(deps, scope);
    expect(entries()).toEqual(['z a', 'log-2 z a']);

    await recreateModuleProjectionTablesFor(node.database, ['calendar_events'], approvedTables);
    expect(entries()).toEqual([]);
    await rebuildReadModelWith(deps, scope);
    expect(entries()).toEqual(['z a']);
});

it('is created and filled on the next start when a field becomes a list, and repaired when a trigger is lost', async () => {
    version = 0;
    list.on = false;
    const deps = await open();
    await ingestStoredEventsWith(deps, scope, [edit('a', '["x"]', 'CALENDAR_EVENT_ADDED')]);
    await rebuildReadModelWith(deps, scope);
    const fingerprint = () => node.sqlite.prepare("SELECT value FROM schema_meta WHERE key LIKE 'projection-fingerprint:%'").all().length;
    expect(fingerprint()).toBe(1);

    list.on = true;
    await migrateCoreSchema(scope, node.database, approvedTables);
    expect(entries()).toEqual(['x a']);
    // The records themselves are untouched, so nothing asks for a rebuild.
    expect(fingerprint()).toBe(1);

    node.sqlite.exec('DROP TRIGGER calendar_events__notes_insert');
    await ingestStoredEventsWith(deps, scope, [edit('b', '["x"]', 'CALENDAR_EVENT_ADDED')]);
    expect(entries()).toEqual(['x a']);
    await migrateCoreSchema(scope, node.database, approvedTables);
    expect(entries()).toEqual(['x a', 'x b']);

    const written = () => Number(node.sqlite.prepare('PRAGMA schema_version').get()!.schema_version);
    const before = written();
    await migrateCoreSchema(scope, node.database, approvedTables);
    expect(written()).toBe(before);
});
