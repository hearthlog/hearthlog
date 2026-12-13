import { listUnsyncedOperations } from './outbox.js';
import { isLedgerServiceError } from '../ledger/errors.js';
import { movedWorkspace } from './moved.svelte.js';
import type { AppendEventsRequest } from '../ledger/types.js';
import { getLedgerClient, sync } from './sync.svelte.js';
import {
    buildPendingWorkFile,
    classifyImportFailure,
    summarizeImport,
    type ImportReport,
    type ImportResult,
    type PendingWorkFile,
} from './pending-work.js';

/** This device's unsynced requests as a file, to import at the workspace's new home. */
export async function exportPendingWork(origin = location.origin): Promise<{ file: PendingWorkFile; name: string }> {
    const operations = await listUnsyncedOperations();
    const file = buildPendingWorkFile({ origin, destination: movedWorkspace.value?.destination ?? null, operations });
    return { file, name: `pending-work-${new URL(origin).hostname}-${file.exportedAt.slice(0, 10)}.json` };
}

/**
 * Sends the requests of an exported file to this origin's Ledger, in order, as
 * they were queued. A request the Ledger already accepted is recognized by its
 * ID and counts as applied; one that clashes with newer work is reported, not
 * forced. An answer that means "not now" stops the run so it can be repeated.
 */
export async function importPendingWork(file: PendingWorkFile): Promise<ImportReport> {
    const client = getLedgerClient();
    const results: ImportResult[] = [];
    // Only advance a transported, unprepared edit over predecessors this
    // import actually applied from the file and that started at its saved base.
    const accepted = new Map<string, { firstBase: number; version: number }>();
    const refusedEntities = new Set<string>();
    for (const operation of file.operations) {
        const requestId = operation.request.requestId;
        const unavailable = results.some((result) => result.outcome === 'unavailable');
        if (unavailable) {
            results.push({ requestId, outcome: 'unavailable', message: 'Not tried: an earlier request could not be sent. Import the file again later.' });
            continue;
        }
        const keyFor = (entityId: string) => JSON.stringify([operation.logId, entityId]);
        const keys = new Set(operation.request.events.map(event => keyFor(event.entityId)));
        if (operation.status === 'unprepared' && [...keys].some(key => refusedEntities.has(key))) {
            for (const key of keys) refusedEntities.add(key);
            results.push({ requestId, outcome: 'conflict', message: 'An earlier change for this record could not be applied.' });
            continue;
        }
        const firstBases = new Map<string, number>();
        for (const event of operation.request.events) {
            const key = keyFor(event.entityId);
            if (!firstBases.has(key)) firstBases.set(key, event.baseEntityVersion ?? 0);
        }
        let request: AppendEventsRequest = operation.request;
        if (operation.status === 'unprepared') {
            request = { ...request, events: request.events.map(event => {
                const key = keyFor(event.entityId);
                const prior = accepted.get(key);
                if (!prior || prior.firstBase !== firstBases.get(key)) return event;
                return { ...event, baseEntityVersion: (event.baseEntityVersion ?? 0) + prior.version - prior.firstBase };
            }) };
        }
        try {
            const response = await client.appendEvents(operation.logId, request);
            const visited = new Set<string>();
            for (const event of response.events) {
                const key = keyFor(event.entityId);
                const base = firstBases.get(key);
                if (base === undefined) continue;
                const prior = accepted.get(key);
                const extendsChain = visited.has(key) || (prior && (prior.version === base || prior.firstBase === base));
                accepted.set(key, { firstBase: extendsChain && prior ? prior.firstBase : base, version: event.entityVersion });
                visited.add(key);
            }
            results.push({ requestId, outcome: 'applied', message: 'Applied' });
        } catch (error) {
            for (const key of keys) refusedEntities.add(key);
            const status = isLedgerServiceError(error) ? error.statusCode : undefined;
            const code = isLedgerServiceError(error) ? error.code : undefined;
            results.push({ requestId, outcome: classifyImportFailure(status, code), message: error instanceof Error ? error.message : String(error) });
        }
    }
    await sync('manual').catch(() => undefined);
    return summarizeImport(results);
}
