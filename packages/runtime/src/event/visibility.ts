/**
 * Pure tenant event visibility predicates (zero browser globals, zero `$tenant/generated` import).
 */

import { sql, type RawBuilder } from 'kysely';

export interface EventVisibility {
    readonly eventPrefixes: ReadonlySet<string>;
    readonly dynamicEntities: boolean;
}

/**
 * Tenant feature visibility as a SQL predicate, so raw event reads never
 * fetch rows they must discard. Mirrors `isVisibleEventTypeFor` exactly.
 */
export function visibleEventConditionFor(
    eventPrefixes: ReadonlySet<string>,
    dynamicEntities: boolean,
): RawBuilder<boolean> {
    const prefixes = [...eventPrefixes];
    const prefixCondition = prefixes.length
        ? sql.join(
            prefixes.map((prefix) => sql`type LIKE ${`${prefix}%`}`),
            sql` OR `,
        )
        : sql`0`;
    const dynamicSuffix = dynamicEntities
        ? sql`(type LIKE '%_ADDED' OR type LIKE '%_UPDATED' OR type LIKE '%_REMOVED')`
        : sql`0`;
    return sql<boolean>`(
        CASE
            WHEN type IN ('EVENT_TOMBSTONED', 'WORKSPACE_RESTORED', 'EVENTS_EXCISED') THEN 1
            WHEN type LIKE 'ENTITY_TYPE_%' THEN ${dynamicEntities ? 1 : 0}
            WHEN ${prefixCondition} THEN 1
            WHEN ${dynamicSuffix} THEN 1
            ELSE 0
        END = 1
    )`;
}

/**
 * Keep operational event views within the tenant's feature contract.
 */
export function isVisibleEventTypeFor(
    type: string,
    eventPrefixes: ReadonlySet<string>,
    dynamicEntities: boolean,
): boolean {
    if (type === 'EVENT_TOMBSTONED' || type === 'WORKSPACE_RESTORED' || type === 'EVENTS_EXCISED') return true;
    if (type.startsWith('ENTITY_TYPE_')) return dynamicEntities;
    if ([...eventPrefixes].some((prefix) => type.startsWith(prefix))) {
        return true;
    }
    return dynamicEntities && /_(ADDED|UPDATED|REMOVED)$/.test(type);
}
