import { sql, type Kysely, type Transaction } from 'kysely';
import type { Database } from './types.js';

interface Scope { tenantId: string; logId: string }

/** The highest local sequence of a log, which the next saved event continues. Read by every save. */
export function lastLocalSequence(database: Kysely<Database> | Transaction<Database>, scope: Scope) {
    return database.selectFrom('raw_events')
        .select((eb) => eb.fn.max('local_sequence').as('last'))
        .where('tenant_id', '=', scope.tenantId)
        .where('log_id', '=', scope.logId);
}

/** Events saved before the table they need existed, in order. Read by every start; almost always none. */
export function pendingDdlEvents(database: Kysely<Database>, scope: Scope) {
    return database.selectFrom('raw_events')
        .select(['id', 'type', 'timestamp', 'payload'])
        .where('tenant_id', '=', scope.tenantId)
        .where('log_id', '=', scope.logId)
        // Written out, not bound: SQLite uses the partial index only when the statement itself states its condition.
        .where('projection_state', '=', sql.lit('pending_ddl'))
        .orderBy('local_sequence', 'asc');
}
