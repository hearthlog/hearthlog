/**
 * Node 24+ `node:sqlite` Kysely adapter for local/headless Hearthlog runtimes.
 *
 * Uses the exact same core and generated entity DDL as the browser's SQLocal
 * database (`db/schema.ts`) plus a SQLite-backed `schema_meta` KeyValueStore.
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { Kysely, SqliteDialect } from 'kysely';
import { getEntityDDLForTables } from '#generated/schema';
import { CORE_TABLE_DDLS, LOCAL_PAGE_CACHE_KIB, SCHEMA_META_DDL } from './schema.js';
import type { Database, KeyValueStore } from './types.js';

export interface NodeSqliteDatabaseOptions {
    /** File path on disk, or `':memory:'` for in-memory usage. */
    path: string;
    /** Approved entity projection tables for the active tenant. */
    approvedTables: ReadonlySet<string>;
    /** SQLite busy timeout in milliseconds (default 5000). */
    busyTimeoutMs?: number;
}

export interface NodeSqliteDatabase {
    readonly path: string;
    readonly sqlite: DatabaseSync;
    readonly database: Kysely<Database>;
    readonly kv: KeyValueStore;
    close(): Promise<void>;
}

/** Wrap a `node:sqlite` DatabaseSync instance in Kysely's `SqliteDialect`. */
export function createNodeSqliteKysely<T = Database>(sqlite: DatabaseSync): Kysely<T> {
    return new Kysely<T>({
        dialect: new SqliteDialect({
            database: {
                close: () => sqlite.close(),
                prepare(query: string) {
                    const statement = sqlite.prepare(query);
                    return {
                        reader: /^\s*(?:PRAGMA|SELECT|WITH|EXPLAIN)\b/i.test(query),
                        all: (params: readonly unknown[]) => statement.all(...(params as SQLInputValue[])),
                        run: (params: readonly unknown[]) => statement.run(...(params as SQLInputValue[])),
                        iterate: (params: readonly unknown[]) => statement.iterate(...(params as SQLInputValue[])),
                    };
                },
            },
        }),
    });
}

/** SQLite-backed key-value store matching `db/kv.ts` for Node runtimes without IndexedDB. */
export function createSqliteKeyValueStore(database: Kysely<Database>): KeyValueStore {
    return {
        async get<T>(key: string): Promise<T | null> {
            const row = await database
                .selectFrom('schema_meta')
                .select('value')
                .where('key', '=', key)
                .executeTakeFirst();
            if (!row) return null;
            try {
                return JSON.parse(row.value) as T;
            } catch {
                return null;
            }
        },
        async set(key: string, value: unknown): Promise<void> {
            const encoded = JSON.stringify(value);
            const now = new Date().toISOString();
            await database
                .insertInto('schema_meta')
                .values({ key, value: encoded, updated_at: now })
                .onConflict((oc) => oc.column('key').doUpdateSet({ value: encoded, updated_at: now }))
                .execute();
        },
        async del(key: string): Promise<void> {
            await database.deleteFrom('schema_meta').where('key', '=', key).execute();
        },
    };
}

export function openNodeSqliteDatabase(options: NodeSqliteDatabaseOptions): NodeSqliteDatabase {
    if (options.path !== ':memory:') {
        mkdirSync(dirname(options.path), { recursive: true });
    }
    const sqlite = new DatabaseSync(options.path);
    const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
    sqlite.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    if (options.path !== ':memory:') {
        sqlite.exec('PRAGMA journal_mode = WAL');
        sqlite.exec('PRAGMA synchronous = NORMAL');
    }
    sqlite.exec(`PRAGMA cache_size = -${LOCAL_PAGE_CACHE_KIB}`);
    for (const ddl of getEntityDDLForTables(options.approvedTables)) {
        sqlite.exec(ddl);
    }
    for (const ddl of CORE_TABLE_DDLS) {
        sqlite.exec(ddl);
    }
    sqlite.exec(SCHEMA_META_DDL);

    const database = createNodeSqliteKysely<Database>(sqlite);
    const kv = createSqliteKeyValueStore(database);

    return {
        path: options.path,
        sqlite,
        database,
        kv,
        async close() {
            await database.destroy();
        },
    };
}
