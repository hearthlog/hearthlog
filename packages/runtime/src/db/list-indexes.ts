/**
 * Indexed lists. A field declared `indexedList` holds a JSON list, such as the ids of a scene's performers. SQLite
 * cannot index the entries of such a value, so each one also has a table `<table>__<column>` with one row per distinct
 * entry: `tenant_id`, `log_id`, `value` and the `id` of the record. Triggers keep it in step with every write to the
 * record's table, whoever makes it: a projection, a rebuild or a cleared log. Like any read model it can be dropped and
 * filled again.
 */

import { ENTITY_DEFINITIONS } from '@hearthlog/contracts/event/entity-definitions';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Database } from './types.js';

export interface ListIndex {
    /** The table that holds the entries. */
    name: string;
    /** The record table and the column with the JSON list. */
    table: string;
    column: string;
}

export function listIndexesOf(tables: ReadonlySet<string>): ListIndex[] {
    return ENTITY_DEFINITIONS.filter((definition) => tables.has(definition.table)).flatMap((definition) =>
        definition.fields.filter((field) => field.indexedList)
            .map((field) => ({ name: `${definition.table}__${field.name}`, table: definition.table, column: field.name })));
}

const triggers = ({ name }: ListIndex) => ({ insert: `${name}_insert`, update: `${name}_update`, delete: `${name}_delete` });

/** Everything in `sqlite_master` that the lists of these tables need. */
export function listIndexObjects(tables: ReadonlySet<string>): string[] {
    return listIndexesOf(tables).flatMap((index) => [index.name, ...Object.values(triggers(index))]);
}

/** Creates one list and fills it from the records already there. Each statement stands on its own. */
export function listIndexDDL(index: ListIndex): string[] {
    const { name, table, column } = index;
    // A value that is not JSON has no entries; it must not stop the record from being saved.
    const entries = (row: string) => `json_each(CASE WHEN json_valid(${row}."${column}") THEN ${row}."${column}" ELSE '[]' END)`;
    const add = `INSERT OR IGNORE INTO "${name}" (tenant_id, log_id, value, id)
        SELECT NEW.tenant_id, NEW.log_id, value, NEW.id FROM ${entries('NEW')};`;
    const remove = `DELETE FROM "${name}" WHERE tenant_id = OLD.tenant_id AND log_id = OLD.log_id AND id = OLD.id
        AND value IN (SELECT value FROM ${entries('OLD')});`;
    const { insert, update, delete: removed } = triggers(index);
    return [
        `CREATE TABLE "${name}" (
            tenant_id TEXT NOT NULL, log_id TEXT NOT NULL, value TEXT NOT NULL, id TEXT NOT NULL,
            PRIMARY KEY (tenant_id, log_id, value, id)
        ) WITHOUT ROWID`,
        `CREATE TRIGGER "${insert}" AFTER INSERT ON "${table}" BEGIN ${add} END`,
        `CREATE TRIGGER "${update}" AFTER UPDATE ON "${table}" BEGIN ${remove} ${add} END`,
        `CREATE TRIGGER "${removed}" AFTER DELETE ON "${table}" BEGIN ${remove} END`,
        `INSERT OR IGNORE INTO "${name}" (tenant_id, log_id, value, id)
            SELECT record.tenant_id, record.log_id, entry.value, record.id FROM "${table}" AS record, ${entries('record')} AS entry`,
    ];
}

/** Creates the lists that are missing, or lost a trigger, and fills them. A complete one is left alone. */
export async function ensureListIndexes(database: Kysely<Database> | Transaction<Database>, tables: ReadonlySet<string>): Promise<void> {
    const indexes = listIndexesOf(tables);
    if (indexes.length === 0) return;
    const existing = new Set((await sql<{ name: string }>`SELECT name FROM sqlite_master`.execute(database)).rows.map((row) => row.name));
    for (const index of indexes) {
        const names = Object.values(triggers(index));
        if ([index.name, ...names].every((name) => existing.has(name))) continue;
        for (const name of names) await sql.raw(`DROP TRIGGER IF EXISTS "${name}"`).execute(database);
        await sql.raw(`DROP TABLE IF EXISTS "${index.name}"`).execute(database);
        for (const statement of listIndexDDL(index)) await sql.raw(statement).execute(database);
    }
}

/** Drops a record table with its lists: dropping a table removes its triggers without running them. */
export async function dropEntityTable(database: Kysely<Database> | Transaction<Database>, table: string): Promise<void> {
    await sql.raw(`DROP TABLE IF EXISTS "${table}"`).execute(database);
    for (const { name } of listIndexesOf(new Set([table]))) await sql.raw(`DROP TABLE IF EXISTS "${name}"`).execute(database);
}
