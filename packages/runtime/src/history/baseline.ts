/**
 * Snapshot baseline installation and archived history fallback (browser wrapper
 * over the shared headless `engine/baseline.ts`).
 */

import type { CheckpointManifest } from '@hearthlog/contracts/history/checkpoint';
import { db, requireActiveContext, type ActiveContext } from '../db/index.js';
import {
    baselineVersionWith,
    directivesReachBehindWith,
    installBaselineWith,
    loadArchivedHistoryWith,
    REPLAY_DIRECTIVES,
} from '../engine/baseline.js';
import { rebuildCheckpointVersions } from '../engine/versions.js';
import { createBrowserMaterializerDeps } from '../event/browser-engine.js';

export { REPLAY_DIRECTIVES, rebuildCheckpointVersions };

export async function baselineVersion(context: Pick<ActiveContext, 'tenantId' | 'logId'>): Promise<number> {
    return baselineVersionWith(db, context);
}

export async function directivesReachBehind(
    context: Pick<ActiveContext, 'tenantId' | 'logId'>,
    through: number,
    directives: ReadonlyArray<{ type: string; payload: unknown }>,
    laterIds: ReadonlySet<string> = new Set(),
): Promise<boolean> {
    return directivesReachBehindWith(db, context, through, directives, laterIds);
}

/** Install only verified chunks; publish base, projections, claims and coverage together. */
export async function installBaseline(manifest: CheckpointManifest, context: ActiveContext): Promise<void> {
    await installBaselineWith(createBrowserMaterializerDeps(), manifest, context, { finishedRecords: true });
}

/** Explicit historical inspection/directive fallback, never the ordinary sync path. */
export async function loadArchivedHistory(scope?: Pick<ActiveContext, 'tenantId' | 'logId'>): Promise<void> {
    const context = scope ?? await requireActiveContext();
    await loadArchivedHistoryWith(createBrowserMaterializerDeps(), context);
}
