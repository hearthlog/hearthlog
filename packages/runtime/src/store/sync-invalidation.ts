import { CORE_REFRESH_KEYS } from '@hearthlog/contracts/features/core';
import { ENTITY_DEFINITIONS, getEventPrefix } from '@hearthlog/contracts/event/entity-definitions';
import { MODULE_FEATURES, MODULE_REFRESH_KEYS, MODULE_REFRESH_SCOPES } from '#generated/modules';

/**
 * Route data dependencies that must be refreshed after local or remote event
 * application: the core's own keys (`src/lib/features/core.ts`) and the keys
 * modules declare in `hearthlog.module.json`. Keep both in sync with every
 * `depends('app:…')` declaration in route and module loaders.
 */
export const SYNC_INVALIDATION_TARGETS: readonly string[] = [...CORE_REFRESH_KEYS, ...MODULE_REFRESH_KEYS];

/** Core pages that show events or records of any kind; any change refreshes them. */
const ANY_CHANGE_KEYS: readonly string[] = ['app:history', 'app:developer', 'app:entities', 'app:entity-types'];

/** Core features whose pages have their own key. */
const CORE_FEATURE_KEYS: Readonly<Record<string, readonly string[]>> = { calendar: ['app:calendar'] };

interface PrefixTarget {
    prefix: string;
    keys: readonly string[];
}

let prefixTargets: PrefixTarget[] | undefined;

/**
 * Every entity's event prefix with the keys of the pages that read it, longest prefix first. A module's pages only
 * read the module's own tables, so a module entity maps to that module's keys. An entity of a feature this tenant
 * does not run has no reader here and maps to no keys.
 */
function targets(): PrefixTarget[] {
    if (prefixTargets) return prefixTargets;
    const moduleOfFeature = new Map(MODULE_FEATURES.map((feature) => [feature.id as string, feature.module]));
    const keysOfModule = new Map(MODULE_REFRESH_SCOPES.map((scope) => [scope.module, scope.keys]));
    prefixTargets = ENTITY_DEFINITIONS.map((definition) => {
        const prefix = getEventPrefix(definition);
        const core = CORE_FEATURE_KEYS[definition.feature];
        if (core) return { prefix, keys: core };
        const module = moduleOfFeature.get(definition.feature);
        if (module) return { prefix, keys: keysOfModule.get(module) ?? [] };
        // A module that is not installed: nothing on this device reads it.
        return { prefix, keys: [] };
    }).sort((left, right) => right.prefix.length - left.prefix.length);
    return prefixTargets;
}

/**
 * The refresh keys whose pages can show the effect of events of these types. Anything not tied to a known entity
 * (runtime-defined entities, entity type definitions, log-level events) refreshes everything, as does `'all'`
 * (rebuilds, restores, log switches, baseline installs).
 */
export function refreshTargetsFor(eventTypes: Iterable<string> | 'all'): readonly string[] {
    if (eventTypes === 'all') return SYNC_INVALIDATION_TARGETS;
    const keys = new Set<string>(ANY_CHANGE_KEYS);
    for (const type of eventTypes) {
        const target = targets().find((candidate) => type.startsWith(candidate.prefix));
        if (!target) return SYNC_INVALIDATION_TARGETS;
        for (const key of target.keys) keys.add(key);
    }
    return [...keys];
}
