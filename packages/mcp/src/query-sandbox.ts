/**
 * Read-only, tenant- and log-scoped SQLite query sandbox for `hearthlog_query`.
 *
 * Opens an isolated `:memory:` connection, attaches the synced SQLite file with
 * `?mode=ro`, creates scoped `TEMP VIEW`s for every approved entity table and
 * visible `events`, and installs `DatabaseSync.setAuthorizer` so SQLite itself
 * blocks writes, PRAGMAs, ATTACH/DETACH, and direct unscoped reads on `source`.
 */

import { DatabaseSync, constants, type SQLInputValue } from 'node:sqlite';

export interface ScopedTableSpec {
    readonly table: string;
    readonly columns: readonly string[];
}

export interface SandboxQueryOptions {
    readonly dbPath: string;
    readonly scope: { readonly tenantId: string; readonly logId: string };
    readonly tables: readonly ScopedTableSpec[];
    readonly eventPrefixes: ReadonlySet<string>;
    readonly dynamicEntities: boolean;
    readonly sql: string;
    readonly params?: readonly unknown[];
    readonly limit?: number;
}

export interface SandboxQueryResult {
    readonly columns: string[];
    readonly rows: Record<string, unknown>[];
    readonly rowCount: number;
    readonly truncated: boolean;
}

const DEFAULT_ROW_LIMIT = 200;
const MAX_ROW_LIMIT = 1_000;
const SAFE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BLOCKED_FUNCTIONS = new Set(['load_extension', 'sqlite_compileoption_used', 'sqlite_compileoption_get']);
const ALLOWED_VIRTUAL_TABLES = new Set(['json_each', 'json_tree']);

function quoteIdent(name: string): string {
    if (!SAFE_IDENTIFIER.test(name)) {
        throw new Error(`Unsafe SQL identifier: "${name}"`);
    }
    return `"${name}"`;
}

function quoteLiteral(value: string): string {
    return `'${value.replaceAll("'", "''")}'`;
}

function fileUriReadOnly(filePath: string): string {
    const normalized = filePath.replaceAll('\\', '/');
    const encoded = normalized.split('/').map((segment) => encodeURIComponent(segment)).join('/');
    return `file:${encoded.startsWith('/') ? '' : '/'}${encoded}?mode=ro`;
}

function buildVisibilityPredicate(eventPrefixes: ReadonlySet<string>, dynamicEntities: boolean): string {
    const prefixParts = [...eventPrefixes].map((prefix) => `type LIKE ${quoteLiteral(`${prefix}%`)}`);
    const prefixSql = prefixParts.length > 0 ? prefixParts.join(' OR ') : '0';
    const dynamicSql = dynamicEntities
        ? "(type LIKE '%_ADDED' OR type LIKE '%_UPDATED' OR type LIKE '%_REMOVED')"
        : '0';
    return `(CASE
        WHEN type IN ('EVENT_TOMBSTONED', 'WORKSPACE_RESTORED', 'EVENTS_EXCISED') THEN 1
        WHEN type LIKE 'ENTITY_TYPE_%' THEN ${dynamicEntities ? 1 : 0}
        WHEN ${prefixSql} THEN 1
        WHEN ${dynamicSql} THEN 1
        ELSE 0
    END = 1)`;
}

function assertSingleReadQuery(sqlText: string): string {
    const trimmed = sqlText.trim().replace(/;+\s*$/, '');
    if (!trimmed) throw new Error('SQL query must not be empty.');
    // Disallow multiple statements outside string literals.
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i]!;
        if (ch === "'" && !inDouble) {
            if (inSingle && trimmed[i + 1] === "'") {
                i++;
                continue;
            }
            inSingle = !inSingle;
        } else if (ch === '"' && !inSingle) {
            if (inDouble && trimmed[i + 1] === '"') {
                i++;
                continue;
            }
            inDouble = !inDouble;
        } else if (ch === ';' && !inSingle && !inDouble) {
            throw new Error('Only a single SELECT statement is allowed.');
        }
    }
    if (!/^(?:--[^\n]*\n|\/\*[\s\S]*?\*\/|\s)*(?:SELECT|WITH|VALUES)\b/i.test(trimmed)) {
        throw new Error('Only read-only SELECT/WITH queries are allowed.');
    }
    return trimmed;
}

export function executeSandboxedQuery(options: SandboxQueryOptions): SandboxQueryResult {
    if (options.dbPath === ':memory:') {
        throw new Error('Sandboxed SQL queries require a file-backed SQLite database.');
    }

    const queryText = assertSingleReadQuery(options.sql);
    const limit = Math.max(1, Math.min(MAX_ROW_LIMIT, Math.floor(options.limit ?? DEFAULT_ROW_LIMIT)));

    const mem = new DatabaseSync(':memory:');
    try {
        mem.enableDefensive(true);
        mem.exec(`ATTACH DATABASE ${quoteLiteral(fileUriReadOnly(options.dbPath))} AS source`);

        const tenantLit = quoteLiteral(options.scope.tenantId);
        const logLit = quoteLiteral(options.scope.logId);
        const allowedViews = new Set<string>(['events']);

        for (const spec of options.tables) {
            const viewName = spec.table;
            allowedViews.add(viewName);
            const cols = spec.columns.map(quoteIdent).join(', ');
            mem.exec(
                `CREATE TEMP VIEW ${quoteIdent(viewName)} AS ` +
                `SELECT ${cols} FROM source.${quoteIdent(viewName)} ` +
                `WHERE tenant_id = ${tenantLit} AND log_id = ${logLit}`,
            );
        }

        const visibilitySql = buildVisibilityPredicate(options.eventPrefixes, options.dynamicEntities);
        mem.exec(
            `CREATE TEMP VIEW "events" AS ` +
            `SELECT id, type, timestamp, payload, entity_id, entity_version, log_version, actor, action_id, action_index, action_size, created_at ` +
            `FROM source."projection_events" ` +
            `WHERE tenant_id = ${tenantLit} AND log_id = ${logLit} AND is_tombstoned = 0 AND projection_state = 'effective' AND ${visibilitySql}`,
        );

        mem.setAuthorizer((action, arg1, arg2, dbName, triggerOrView) => {
            if (action === constants.SQLITE_SELECT || action === constants.SQLITE_RECURSIVE) {
                return constants.SQLITE_OK;
            }
            if (action === constants.SQLITE_FUNCTION) {
                const fnName = (arg2 ?? '').toLowerCase();
                return BLOCKED_FUNCTIONS.has(fnName) ? constants.SQLITE_DENY : constants.SQLITE_OK;
            }
            if (action === constants.SQLITE_READ) {
                if (dbName === 'temp' && arg1 && allowedViews.has(arg1)) {
                    return constants.SQLITE_OK;
                }
                // Views defined in `temp` resolve through `source` with `triggerOrView` set.
                if (dbName === 'source' && triggerOrView) {
                    return constants.SQLITE_OK;
                }
                // Allow json_each / json_tree table-valued functions for inspecting JSON payloads.
                if ((dbName === 'main' || !dbName) && arg1 && ALLOWED_VIRTUAL_TABLES.has(arg1.toLowerCase())) {
                    return constants.SQLITE_OK;
                }
                return constants.SQLITE_DENY;
            }
            return constants.SQLITE_DENY;
        });

        const statement = mem.prepare(queryText);
        const boundParams = (options.params ?? []) as SQLInputValue[];
        const rows: Record<string, unknown>[] = [];
        let truncated = false;

        for (const rawRow of statement.iterate(...boundParams)) {
            if (rows.length >= limit) {
                truncated = true;
                break;
            }
            rows.push({ ...(rawRow as Record<string, unknown>) });
        }

        const columns = rows.length > 0
            ? Object.keys(rows[0]!)
            : statement.columns().map((column) => column.name);

        return {
            columns,
            rows,
            rowCount: rows.length,
            truncated,
        };
    } finally {
        mem.close();
    }
}
