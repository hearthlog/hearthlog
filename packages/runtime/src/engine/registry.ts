/**
 * Scoped, instance-based entity registry for headless/Node runtimes.
 *
 * Avoids mutable module-level globals so multiple engines or logs can coexist cleanly.
 */

import { sql, type Kysely } from 'kysely';
import { ENTITY_DEFINITIONS, getEventPrefix } from '@hearthlog/contracts/event/entity-definitions';
import {
    generateAddColumnDDL,
    generateDynamicTableDDL,
    type EntityTypeRecord,
} from '../db/dynamic-ddl.js';
import type { Database } from '../db/types.js';
import { createProjectionConfigFromDynamic } from '../event/dynamic-materializer.js';
import type { DynamicFieldDefinition } from '../event/meta-entity-types.js';
import { PROJECTION_CONFIGS, type EntityProjectionConfig } from '../event/projection-builder.js';
import type { EntityRegistryAdapter, EntityRegistryEntryLike, MaterializerScope } from './types.js';

export interface HeadlessEntityRegistryOptions {
    db: Kysely<Database>;
    approvedEntityNames: ReadonlySet<string>;
    dynamicEntities: boolean;
}

export interface HeadlessEntityRegistry extends EntityRegistryAdapter {
    listDynamicRecords(scope: MaterializerScope): Promise<EntityTypeRecord[]>;
    extractEntityId(event: { id: string; type: string; payload: unknown }): string;
}

export function createHeadlessEntityRegistry(options: HeadlessEntityRegistryOptions): HeadlessEntityRegistry {
    const staticEntries = new Map<string, EntityRegistryEntryLike>();
    for (const def of ENTITY_DEFINITIONS) {
        if (!options.approvedEntityNames.has(def.name)) continue;
        const projection = PROJECTION_CONFIGS[def.name];
        if (!projection) continue;
        staticEntries.set(def.name, {
            projection,
            table: def.table,
            eventPrefix: getEventPrefix(def),
            isDynamic: false,
        });
    }

    const dynamicEntries = new Map<string, EntityRegistryEntryLike>();

    async function ensureDynamicTable(record: EntityTypeRecord, fields: DynamicFieldDefinition[]): Promise<void> {
        await sql.raw(generateDynamicTableDDL(record)).execute(options.db);
        const tableInfo = await sql<{ name: string }>`
            PRAGMA table_info(${sql.raw(`'${record.table_name.replace(/'/g, "''")}'`)})
        `.execute(options.db);
        const existingColumns = new Set(tableInfo.rows.map((column) => column.name));
        for (const field of fields) {
            if (!existingColumns.has(field.name)) {
                await sql.raw(generateAddColumnDDL(record.table_name, field)).execute(options.db);
            }
        }
    }

    async function listDynamicRecords(scope: MaterializerScope): Promise<EntityTypeRecord[]> {
        if (!options.dynamicEntities) return [];
        const rows = await options.db
            .selectFrom('entity_type_definitions')
            .selectAll()
            .where('tenant_id', '=', scope.tenantId)
            .where('log_id', '=', scope.logId)
            .where('is_archived', '=', 0)
            .execute();
        return rows as EntityTypeRecord[];
    }

    return {
        get(entityName: string): EntityRegistryEntryLike | undefined {
            return staticEntries.get(entityName) ?? dynamicEntries.get(entityName);
        },
        staticConfigs(): EntityProjectionConfig[] {
            return [...staticEntries.values()].map((entry) => entry.projection);
        },
        allTables(): string[] {
            const tables = new Set<string>();
            for (const entry of staticEntries.values()) tables.add(entry.table);
            for (const entry of dynamicEntries.values()) tables.add(entry.table);
            return [...tables];
        },
        async loadDynamic(scope: MaterializerScope): Promise<void> {
            dynamicEntries.clear();
            if (!options.dynamicEntities) return;
            const records = await listDynamicRecords(scope);
            for (const record of records) {
                if (staticEntries.has(record.name)) continue;
                const fields = JSON.parse(record.fields_json) as DynamicFieldDefinition[];
                await ensureDynamicTable(record, fields);
                dynamicEntries.set(record.name, {
                    projection: createProjectionConfigFromDynamic(record.name, record.table_name, fields),
                    table: record.table_name,
                    eventPrefix: `${record.name.toUpperCase()}_`,
                    isDynamic: true,
                });
            }
        },
        clearDynamic(): void {
            dynamicEntries.clear();
        },
        listDynamicRecords,
        extractEntityId(event: { id: string; type: string; payload: unknown }): string {
            const payload = (event.payload && typeof event.payload === 'object' ? event.payload : {}) as Record<string, unknown>;
            if (event.type === 'EVENT_TOMBSTONED') return `tombstone:${String(payload.eventId ?? event.id)}`;
            if (event.type === 'EVENTS_EXCISED') return `excision:${event.id}`;
            if (
                event.type === 'ENTITY_TYPE_DEFINED' ||
                event.type === 'ENTITY_TYPE_UPDATED' ||
                event.type === 'ENTITY_TYPE_ARCHIVED'
            ) {
                return `entity_type:${String(payload.id ?? event.id)}`;
            }
            let match: { name: string; prefix: string } | null = null;
            for (const map of [staticEntries, dynamicEntries]) {
                for (const [name, entry] of map.entries()) {
                    const prefix = entry.eventPrefix;
                    if (prefix && event.type.startsWith(prefix) && (!match || prefix.length > match.prefix.length)) {
                        match = { name, prefix };
                    }
                }
            }
            if (match && typeof payload.id === 'string' && payload.id) {
                return `${match.name}:${payload.id}`;
            }
            const inferred = event.type.match(/^(.*)_(ADDED|UPDATED|REMOVED)$/);
            if (inferred?.[1] && typeof payload.id === 'string' && payload.id) {
                return `${inferred[1].toLowerCase()}:${payload.id}`;
            }
            return `unknown:${event.id}`;
        },
    };
}
