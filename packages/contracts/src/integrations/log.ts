/** What an integration may do with its log, when its module's manifest gives its kind `log: true`. */

import { MODULE_FEATURES, MODULE_INTEGRATION_KINDS } from '#generated/modules';
import { ENTITY_DEFINITIONS, getEventTypes } from '../event/entity-definitions.js';

/**
 * The event types a kind may add to its log, with the record each belongs to: those of its own module and no others.
 * Null for a kind that has no access to its log.
 */
export function integrationLogEvents(kind: string): ReadonlyMap<string, string> | null {
    const declared = MODULE_INTEGRATION_KINDS.find((entry) => entry.kind === kind);
    if (!declared?.log) return null;
    const module = MODULE_FEATURES.find((feature) => feature.id === declared.feature)?.module;
    const features = new Set<string>(MODULE_FEATURES.filter((feature) => module !== undefined && feature.module === module).map((feature) => feature.id));
    return new Map(
        ENTITY_DEFINITIONS.filter((definition) => features.has(definition.feature))
            .flatMap((definition) => getEventTypes(definition).map((type) => [type, definition.name] as const)),
    );
}
