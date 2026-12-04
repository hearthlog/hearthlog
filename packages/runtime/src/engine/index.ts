/**
 * Headless Hearthlog materialization engine (zero browser globals).
 *
 * Shared by the browser OPFS runtime and Node local runtimes (`@hearthlog/mcp`).
 */

export * from './types.js';
export * from './versions.js';
export * from './registry.js';
export * from './rebuild.js';
export * from './baseline.js';
export * from './ingest.js';
export {
    CORE_TABLE_DDLS,
    SCHEMA_META_DDL,
    migrateCoreSchema,
    recreateModuleProjectionTablesFor,
    refreshQueryStatisticsFor,
    getLocalSchemaVersionFor,
    createCheckpointTables,
    createQueryIndexes,
} from '../db/schema.js';
export {
    openNodeSqliteDatabase,
    createNodeSqliteKysely,
    createSqliteKeyValueStore,
    type NodeSqliteDatabase,
    type NodeSqliteDatabaseOptions,
} from '../db/node-sqlite.js';
export {
    createReadModelSession,
    type ReadModelDatabase,
    type ReadModelSession,
    type ReadScope,
    type ReadView,
} from '../db/read-session.js';
export { LedgerClient } from '../ledger/http-client.js';
export {
    DEFAULT_RETRY_POLICY,
    type LedgerConfig,
    type RetryPolicy,
} from '../ledger/config.js';
export {
    AuthenticationError,
    LedgerServiceError,
    NotFoundError,
    VersionConflictError,
    isAuthenticationError,
    isLedgerServiceError,
    isNotFoundError,
    isVersionConflictError,
} from '../ledger/errors.js';
export type {
    LogMetadata,
    LogSummary,
    SessionResponse,
    StoredEvent,
} from '../ledger/types.js';
export {
    visibleEventConditionFor,
    isVisibleEventTypeFor,
    type EventVisibility,
} from '../event/visibility.js';
