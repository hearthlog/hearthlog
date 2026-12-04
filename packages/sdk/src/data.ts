/**
 * Module API v0: reads through scoped repositories, commands, and the
 * generated entity and event types. Filtering and aggregation stay in SQL.
 *
 * Browser-only entrypoints (`queryDatabase`, `executeLocalCommand`) load lazily on call so
 * module repositories that import `withTimeout` or generated schema exports from `@hearthlog/sdk/data`
 * can also run in Node (e.g., `@hearthlog/mcp` tools) without evaluating `sqlocal` or `$tenant/generated`.
 */
import type { ReadRepositories } from '@hearthlog/runtime/db/read-repositories.js';
import type { LocalCommandOptions, LocalCommandResult } from '@hearthlog/runtime/commands/index.js';
import type { ExtendedAppEvent } from '@hearthlog/runtime/event/types.js';

export type { ReadRepositories };
export type { ReadModelSession } from '@hearthlog/runtime/db/read-session.js';
export { withTimeout } from '@hearthlog/runtime/utils/async.js';
export * from '@hearthlog/generated/schema';
export type * from '@hearthlog/runtime/event/index.js';
export * from '@hearthlog/generated/standard-commands';

export async function queryDatabase<T>(
    callback: (repositories: ReadRepositories) => Promise<T>,
): Promise<T> {
    const { queryDatabase: run } = await import('@hearthlog/runtime/db/read-repositories.js');
    return run(callback);
}

export async function executeLocalCommand(
    eventOrEvents: ExtendedAppEvent | ExtendedAppEvent[],
    options?: LocalCommandOptions,
): Promise<LocalCommandResult> {
    const { executeLocalCommand: run } = await import('@hearthlog/runtime/commands/index.js');
    return run(eventOrEvents, options);
}
