/**
 * Read Model Rebuild (browser wrapper over the shared headless `engine/rebuild.ts`).
 */

import type { Transaction } from 'kysely';
import { requireActiveContext } from '../db/index.js';
import type { ActiveContext, Database } from '../db/types.js';
import {
    forgetProjectionsWith,
    markProjectionsCurrentWith,
    projectionsCurrentWith,
    rebuildIfSchemaChangedWith,
    rebuildProjectionStateInTx,
    rebuildReadModelWith,
} from '../engine/rebuild.js';
import { SCHEMA_VERSION } from '../db/schema-version.js';
import { versionTracker } from '../ledger/version-tracker-singleton.js';
import { withTiming } from '../utils/perf.js';
import { createBrowserMaterializerDeps } from './browser-engine.js';
import { entityRegistry } from './registry.js';

/** `registryLoaded`: the caller activated the scope (`activateLogContext`), which loaded its dynamic entities. */
export async function rebuildIfSchemaChanged(options: { registryLoaded?: boolean } = {}): Promise<boolean> {
    return withTiming('rebuild', 'rebuildIfSchemaChanged', async () => {
        const context = await requireActiveContext();
        return rebuildIfSchemaChangedWith(createBrowserMaterializerDeps(), context, options);
    }, { currentVersion: SCHEMA_VERSION });
}

export async function rebuildReadModel(options: { includePendingDdl?: boolean } = {}, scope?: Pick<ActiveContext, 'tenantId' | 'logId'>): Promise<void> {
    return withTiming('rebuild', 'rebuildReadModel', async () => {
        const context = scope ?? await requireActiveContext();
        await rebuildReadModelWith(createBrowserMaterializerDeps(), context, options);
    }, { entityCount: Object.keys(entityRegistry).length });
}

/** Rebuild within the caller's publication transaction (checkpoint installation). */
export async function rebuildProjectionState(
    tx: Transaction<Database>,
    context: ActiveContext,
    includePendingDdl = false,
): Promise<void> {
    await rebuildProjectionStateInTx(tx, context, createBrowserMaterializerDeps(), includePendingDdl);
}

/** Record that this log's projections were just rebuilt from all its events under the current build. */
export async function markProjectionsCurrent(scope: Pick<ActiveContext, 'tenantId' | 'logId'>): Promise<void> {
    await markProjectionsCurrentWith(createBrowserMaterializerDeps(), scope);
}

/** This log's projections were cleared or replaced outside a rebuild. */
export async function forgetProjections(scope: Pick<ActiveContext, 'tenantId' | 'logId'>): Promise<void> {
    await forgetProjectionsWith(createBrowserMaterializerDeps(), scope);
}

/**
 * Whether this log's projections can be used as they are: rebuilt under the same schema, tables, module projection
 * versions and dynamic entity setting, and covering every downloaded event.
 */
export async function projectionsCurrent(scope: Pick<ActiveContext, 'tenantId' | 'logId'>): Promise<boolean> {
    return projectionsCurrentWith(createBrowserMaterializerDeps(), scope);
}

export { versionTracker };
