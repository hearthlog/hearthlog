/**
 * Projection Builder - SQL factory utilities for event sourcing projections
 *
 * Generates consistent CTE-based SQL for materializing entity state from raw_events.
 * Eliminates duplication across entity projectors and rebuild functions.
 *
 * Projection is always scoped by explicit tenant/log — never via ambient active_context.
 */

import { sql, type RawBuilder, type Transaction } from 'kysely';
import type { ActiveContext, Database } from '../db/types.js';

/**
 * Configuration for an entity field projection
 */
export interface FieldConfig {
    /** Column name in the target table */
    name: string;
    /** Key in the event payload JSON */
    payloadKey: string;
    /** SQL type cast (e.g., 'REAL', 'INTEGER') */
    cast?: string;
    /** Default value if null */
    default?: string | number | null;
    /** The column is NOT NULL; a record that never received a value is not materialized. */
    required?: boolean;
}

/**
 * Configuration for projecting an entity type from events
 */
export interface EntityProjectionConfig {
    /** Entity name (e.g., 'calendar_event') */
    entityName: string;
    /** Target table name (e.g., 'calendar_events') */
    tableName: string;
    /** Event types to include in projection */
    eventTypes: string[];
    /** The 'removed' event type that marks entity deletion */
    removedEventType: string;
    /** Fields to project from event payload */
    fields: FieldConfig[];
}

export type ProjectionBoundary =
    | { kind: 'current' }
    | { kind: 'log-version'; version: number };

export interface ProjectionTarget {
    schema?: string;
}

export interface ProjectionSource {
    schema?: string;
    table: string;
    /** A staged snapshot source has already applied scope, boundary, and tombstones. */
    staged?: boolean;
}

export interface ProjectionBuildOptions {
    boundary?: ProjectionBoundary;
    target?: ProjectionTarget;
    source?: ProjectionSource;
    /** Leave out the records `buildRecordProjectionSQL` fills. */
    exceptFinishedRecords?: boolean;
}

/**
 * How a device keeps a snapshot's finished records in `checkpoint_events`: one row with the record's last type, versions
 * and update time and its newest value of every payload key, and one with only its creation time when that is earlier.
 * Any projection of the record's events reads them correctly; a bulk one can also read them directly.
 */
export const RECORD_ROW_PREFIX = 'record:';
export const CREATED_ROW_PREFIX = 'created:';

/** Quote a SQLite identifier. Values are never accepted as identifiers. */
export function quoteIdentifier(identifier: string): string {
    return `"${identifier.replace(/"/g, '""')}"`;
}

export function qualifiedIdentifier(schema: string | undefined, name: string): string {
    return schema
        ? `${quoteIdentifier(schema)}.${quoteIdentifier(name)}`
        : quoteIdentifier(name);
}

/** A payload key as a SQL string. */
function keyLiteral(field: FieldConfig): string {
    return `'${field.payloadKey.replace(/'/g, "''")}'`;
}

/** Builds the final SELECT field expressions with type casting and defaults, from a field's value and the creation time. */
function buildFinalFields(fields: FieldConfig[], valueOf: (field: FieldConfig) => string, createdTs: string): string {
    return fields
        .map(f => {
            let expr = valueOf(f);
            if (f.cast) {
                expr = `CAST(${expr} AS ${f.cast})`;
            }
            if (f.default !== undefined && f.default !== null) {
                // SQL expressions (containing parentheses) should not be quoted
                // Plain string literals should be quoted
                const isSqlExpression = typeof f.default === 'string' && f.default.includes('(');
                const deterministicTimeDefault = f.default === "date('now')"
                    ? `date(${createdTs}/1000, 'unixepoch')`
                    : f.default === "datetime('now')"
                        ? `datetime(${createdTs}/1000, 'unixepoch')`
                        : null;
                const defaultVal = deterministicTimeDefault ?? (
                    typeof f.default === 'string' && !isSqlExpression
                        ? `'${f.default.replace(/'/g, "''")}'`
                        : f.default
                );
                expr = `COALESCE(${expr}, ${defaultVal})`;
            }
            return `${expr} AS ${f.name}`;
        })
        .join(',\n                    ');
}

/**
 * Required fields without a default that the record's events never set. Such a
 * record has updates but no accepted creation (e.g. a cancel for an add that was
 * never accepted, or an undone add), so it does not exist yet.
 */
function buildRequiredFilter(fields: FieldConfig[]): string {
    return fields
        .filter(f => f.required && (f.default === undefined || f.default === null))
        .map(f => `\n          AND ${f.name} IS NOT NULL`)
        .join('');
}

/**
 * Builds the INSERT column list and final SELECT column list (scoped projection rows)
 */
function buildColumnLists(fields: FieldConfig[]): { insertCols: string; selectCols: string } {
    const fieldNames = fields.map(f => f.name);
    return {
        insertCols: ['tenant_id', 'log_id', 'id', ...fieldNames, 'created_at', 'updated_at'].join(', '),
        selectCols: [
            'tenant_id',
            'log_id',
            'id',
            ...fieldNames,
            "datetime(__created_ts/1000, 'unixepoch') AS created_at",
            "datetime(__updated_ts/1000, 'unixepoch') AS updated_at",
        ].join(', '),
    };
}

const finishedRow = (row: string) => `${row}.id IN ('${RECORD_ROW_PREFIX}' || ${row}.entity_id, '${CREATED_ROW_PREFIX}' || ${row}.entity_id)`;

/**
 * Whether a finished record is all there is of it: no event names the same record, neither one stored since the snapshot
 * (accepted or not) nor one the snapshot kept. Any other record is projected from its events and its finished row.
 */
function onlyFinished(row: string, config: EntityProjectionConfig, context: Pick<ActiveContext, 'tenantId' | 'logId'>): RawBuilder<unknown> {
    const named = (table: string) => sql`SELECT json_extract(events.payload, '$.id') FROM ${sql.raw(table)} events
        WHERE events.tenant_id = ${context.tenantId} AND events.log_id = ${context.logId}
          AND events.type IN (${sql.join(config.eventTypes.map(type => sql`${type}`), sql`, `)})
          AND json_extract(events.payload, '$.id') IS NOT NULL`;
    // A finished record's id is the rest of its entity id, which is cheaper to read than its payload.
    return sql`substr(${sql.raw(row)}.entity_id, instr(${sql.raw(row)}.entity_id, ':') + 1) NOT IN (
        ${named('main.raw_events')} UNION ${named('main.checkpoint_events')} AND NOT (${sql.raw(finishedRow('events'))}))`;
}

/**
 * Generates the common CTE prefix filtered by explicit tenant/log.
 */
function buildCommonCTEs(
    tenantId: string,
    logId: string,
    options: ProjectionBuildOptions,
): RawBuilder<unknown> {
    const source = options.source ?? { schema: 'main', table: 'projection_events' };
    const sourceTable = sql.raw(qualifiedIdentifier(source.schema, source.table));

    if (source.staged) {
        return sql`WITH effective AS (SELECT events.* FROM ${sourceTable} events)`;
    }

    const boundary = options.boundary ?? { kind: 'current' as const };
    if (boundary.kind === 'current') {
        return sql`
            WITH effective AS (
                SELECT events.*
                FROM ${sourceTable} events
                WHERE events.is_tombstoned = 0
                  AND events.projection_state = 'effective'
                  AND events.tenant_id = ${tenantId}
                  AND events.log_id = ${logId}
            )`;
    }

    return sql`
        WITH bounded AS (
            SELECT events.*
            FROM ${sourceTable} events
            WHERE events.projection_state = 'effective'
              AND events.tenant_id = ${tenantId}
              AND events.log_id = ${logId}
              AND events.log_version IS NOT NULL
              AND events.log_version <= ${boundary.version}
        ),
        temporal_tombstones AS (
            SELECT json_extract(payload, '$.eventId') AS target_event_id
            FROM bounded
            WHERE type = 'EVENT_TOMBSTONED'
        ),
        effective AS (
            SELECT events.*
            FROM bounded events
            WHERE NOT EXISTS (
                SELECT 1
                FROM temporal_tombstones tombstones
                WHERE tombstones.target_event_id = events.id
            )
        )`;
}

function buildProjectionSQL(
    config: EntityProjectionConfig,
    context: Pick<ActiveContext, 'tenantId' | 'logId'>,
    options: ProjectionBuildOptions,
    entityId?: string | readonly string[],
): RawBuilder<unknown> {
    const { tableName, eventTypes, removedEventType, fields } = config;
    const { insertCols, selectCols } = buildColumnLists(fields);
    // `latest` holds one row per record and payload key: the value of the newest event that names the key. An explicit null
    // there clears a field, while a key no event names has no row; both read as null.
    const finalFields = buildFinalFields(fields, f => `MAX(CASE WHEN latest.__key = ${keyLiteral(f)} THEN latest.__value END)`, 'heads.__created_ts');
    const payloadKeys = [...new Set(fields.map(keyLiteral))].join(', ');
    const eventTypeValues = eventTypes.map((eventType) => sql`${eventType}`);
    const entityFilter = entityId === undefined
        ? sql``
        : typeof entityId === 'string'
            ? sql`AND entity_id = ${entityId}`
            : sql`AND entity_id IN (${sql.join(entityId)})`;
    const targetTable = sql.raw(qualifiedIdentifier(options.target?.schema, tableName));

    // One sort ranks each record's events, one grouping keeps the newest value of every payload key. In `latest`, MIN()
    // is the only aggregate, so SQLite reads `__value` from the row that has the minimum: the newest naming the key.
    return sql`
        INSERT INTO ${targetTable} (${sql.raw(insertCols)})
        ${buildCommonCTEs(context.tenantId, context.logId, options)},
        ranked AS MATERIALIZED (
            SELECT
                json_extract(payload, '$.id') AS __record,
                type,
                timestamp,
                payload,
                ROW_NUMBER() OVER (
                    PARTITION BY json_extract(payload, '$.id')
                    ORDER BY (entity_version IS NULL) DESC, entity_version DESC, local_sequence DESC, timestamp DESC, id DESC
                ) AS __rank
            FROM effective
            WHERE type IN (${sql.join(eventTypeValues, sql`, `)})
              ${entityFilter}
              ${options.exceptFinishedRecords ? sql`AND NOT (${sql.raw(finishedRow('effective'))} AND ${onlyFinished('effective', config, context)})` : sql``}
        ),
        heads AS (
            SELECT
                __record,
                MIN(timestamp) AS __created_ts,
                MAX(CASE WHEN __rank = 1 THEN timestamp END) AS __updated_ts
            FROM ranked
            GROUP BY __record
            HAVING MAX(CASE WHEN __rank = 1 THEN type END) <> ${removedEventType}
        ),
        latest AS (
            SELECT ranked.__record, field.key AS __key, field.value AS __value, MIN(ranked.__rank)
            FROM ranked, json_each(ranked.payload) AS field
            WHERE field.key IN (${sql.raw(payloadKeys)})
            GROUP BY ranked.__record, field.key
        ),
        final AS (
            SELECT
                ${context.tenantId} AS tenant_id,
                ${context.logId} AS log_id,
                heads.__record AS id,
                ${sql.raw(finalFields)},
                heads.__created_ts,
                heads.__updated_ts
            FROM heads LEFT JOIN latest ON latest.__record = heads.__record
            GROUP BY heads.__record
        )
        SELECT ${sql.raw(selectCols)}
        FROM final
        WHERE TRUE${sql.raw(buildRequiredFilter(fields))}
    `;
}

/**
 * Generates a projection SQL query for a single entity
 * Used when projecting after a single event
 */
export function buildSingleEntityProjectionSQL(
    config: EntityProjectionConfig,
    entityId: string,
    context: Pick<ActiveContext, 'tenantId' | 'logId'>,
    options: ProjectionBuildOptions = {},
): RawBuilder<unknown> {
    return buildProjectionSQL(config, context, options, entityId);
}

/** Projection SQL for a set of records of one type, e.g. the records one history action touched. */
export function buildEntitySetProjectionSQL(
    config: EntityProjectionConfig,
    entityIds: readonly string[],
    context: Pick<ActiveContext, 'tenantId' | 'logId'>,
    options: ProjectionBuildOptions = {},
): RawBuilder<unknown> {
    return buildProjectionSQL(config, context, options, entityIds);
}

/**
 * Generates a projection SQL query for all entities of a type
 * Used during full rebuild
 */
export function buildBulkProjectionSQL(
    config: EntityProjectionConfig,
    context: Pick<ActiveContext, 'tenantId' | 'logId'>,
    options: ProjectionBuildOptions = {},
): RawBuilder<unknown> {
    return buildProjectionSQL(config, context, options);
}

/**
 * Fills a table from a snapshot's finished records in one read, without ranking events. Covers the records nothing else
 * names (`onlyFinished`); `buildBulkProjectionSQL` with `exceptFinishedRecords` adds the others.
 */
export function buildRecordProjectionSQL(
    config: EntityProjectionConfig,
    context: Pick<ActiveContext, 'tenantId' | 'logId'>,
): RawBuilder<unknown> {
    const { insertCols, selectCols } = buildColumnLists(config.fields);
    const fields = buildFinalFields(config.fields, f => `json_extract(finished.payload, '$."${f.payloadKey.replace(/'/g, "''")}"')`, 'finished.__created_ts');
    const live = config.eventTypes.filter(type => type !== config.removedEventType).map(type => sql`${type}`);
    return sql`
        INSERT INTO ${sql.raw(quoteIdentifier(config.tableName))} (${sql.raw(insertCols)})
        WITH finished AS (
            SELECT record.payload, record.timestamp AS __updated_ts, COALESCE(created.timestamp, record.timestamp) AS __created_ts
            FROM main.checkpoint_events record
            LEFT JOIN main.checkpoint_events created ON created.tenant_id = record.tenant_id AND created.log_id = record.log_id
                AND created.id = ${CREATED_ROW_PREFIX} || record.entity_id
            WHERE record.tenant_id = ${context.tenantId} AND record.log_id = ${context.logId}
              AND record.type IN (${sql.join(live, sql`, `)})
              AND record.id = ${RECORD_ROW_PREFIX} || record.entity_id
              AND ${onlyFinished('record', config, context)}
        ),
        final AS (
            SELECT ${context.tenantId} AS tenant_id, ${context.logId} AS log_id, json_extract(finished.payload, '$.id') AS id,
                ${sql.raw(fields)},
                finished.__created_ts, finished.__updated_ts
            FROM finished
        )
        SELECT ${sql.raw(selectCols)}
        FROM final
        WHERE TRUE${sql.raw(buildRequiredFilter(config.fields))}
    `;
}

/** Reproject a bounded affected set without touching other records of the type. */
export async function projectEntitySet(
    config: EntityProjectionConfig,
    entityIds: readonly string[],
    tx: Transaction<Database>,
    context: Pick<ActiveContext, 'tenantId' | 'logId'>,
): Promise<void> {
    if (entityIds.length === 0) return;
    await tx.deleteFrom(config.tableName as keyof Database)
        .where('tenant_id', '=', context.tenantId)
        .where('log_id', '=', context.logId)
        .where('id', 'in', entityIds.map(entityId => entityId.split(':')[1]))
        .execute();
    await buildProjectionSQL(config, context, {}, entityIds).execute(tx);
}

/**
 * Creates an entity projector function from configuration
 * Returns a function that can be used to project a single event to the read model
 */
export function createEntityProjector(config: EntityProjectionConfig) {
    return async function projectEvent(
        event: { payload: { id: string } },
        tx: Transaction<Database>,
        entityIdOverride?: string,
        context?: Pick<ActiveContext, 'tenantId' | 'logId'>,
    ): Promise<void> {
        const id = event.payload.id;
        // If an explicit entity ID is provided (e.g. from the event envelope), use it.
        // Otherwise, construct it from the config and payload ID.
        // This ensures consistency between what's in raw_events and what we query for.
        const fullEntityId = entityIdOverride || `${config.entityName}:${id}`;
        const scope = context ?? await (await import('../db/index.js')).requireActiveContext();

        // Delete existing entry for this scope + entity id
        await tx.deleteFrom(config.tableName as keyof Database)
            .where('tenant_id', '=', scope.tenantId)
            .where('log_id', '=', scope.logId)
            .where('id', '=', id)
            .execute();

        // Rebuild from events using the full entity ID to find matching events
        const query = buildSingleEntityProjectionSQL(config, fullEntityId, scope);
        await query.execute(tx);
    };
}

// ============================================================================
// Entity Definition to Projection Config Conversion
// ============================================================================

import {
    ENTITY_DEFINITIONS,
    getEventTypes,
    getPayloadKey,
    type EntityDefinition,
    type EntityFieldDefinition,
} from '@hearthlog/contracts/event/entity-definitions';

/**
 * Converts an EntityDefinition to an EntityProjectionConfig
 */
export function createProjectionConfigFromDefinition(def: EntityDefinition): EntityProjectionConfig {
    const eventTypes = getEventTypes(def);

    return {
        entityName: def.name,
        tableName: def.table,
        eventTypes: eventTypes,
        removedEventType: eventTypes[2], // REMOVED event
        fields: def.fields.map((field: EntityFieldDefinition) => ({
            name: field.name,
            payloadKey: getPayloadKey(field),
            cast: field.type === 'number' ? 'REAL' : undefined,
            default: field.default,
            required: field.required,
        })),
    };
}

/**
 * Auto-generated projection configs from ENTITY_DEFINITIONS
 */
export const PROJECTION_CONFIGS: Record<string, EntityProjectionConfig> = Object.fromEntries(
    ENTITY_DEFINITIONS.map(def => [def.name, createProjectionConfigFromDefinition(def)])
);
