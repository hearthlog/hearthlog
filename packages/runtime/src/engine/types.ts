import type { CheckpointChunk } from '@hearthlog/contracts/history/checkpoint';
import type { Kysely, Transaction } from 'kysely';
import type { Database, KeyValueStore, Scope } from '../db/types.js';
import type { EntityProjectionConfig } from '../event/projection-builder.js';
import type { SessionResponse, StoredEvent } from '../ledger/types.js';

export type MaterializerScope = Scope;

export interface EntityRegistryEntryLike {
    readonly projection: EntityProjectionConfig;
    readonly table: string;
    readonly eventPrefix?: string;
    readonly isDynamic?: boolean;
}

export interface EntityRegistryAdapter {
    get(entityName: string): EntityRegistryEntryLike | undefined;
    staticConfigs(): EntityProjectionConfig[];
    allTables(): string[];
    loadDynamic(scope: MaterializerScope): Promise<void>;
    clearDynamic(): void;
}

export interface MaterializerLedgerClient {
    getSession(): Promise<SessionResponse>;
    getCheckpointChunk(logId: string, page: number): Promise<CheckpointChunk>;
    getEventPage(logId: string, afterVersion?: number, limit?: number): Promise<StoredEvent[]>;
}

export interface MaterializerLogger {
    info?(...args: unknown[]): void;
    warn?(...args: unknown[]): void;
    error?(...args: unknown[]): void;
}

export interface MaterializerDeps {
    readonly db: Kysely<Database>;
    readonly kv: KeyValueStore;
    readonly registry: EntityRegistryAdapter;
    readonly approvedTables: ReadonlySet<string>;
    readonly approvedEventPrefixes?: ReadonlySet<string>;
    readonly enabledFeatures: ReadonlySet<string>;
    readonly dynamicEntities: boolean;
    withSchemaLock<T>(fn: () => Promise<T>): Promise<T>;
    ensureSchema?(scope: MaterializerScope): Promise<void>;
    recreateModuleTables?(tables: readonly string[]): Promise<void>;
    getLedgerClient?(): MaterializerLedgerClient;
    rebuildVersionCache?(scope: MaterializerScope): Promise<void>;
    updateVersionsFromEvents?(scope: MaterializerScope, events: readonly StoredEvent[]): Promise<void>;
    rebuildReadModel?(scope: MaterializerScope): Promise<void>;
    loadArchivedHistory?(scope: MaterializerScope): Promise<void>;
    verifyScopeUnchanged?(scope: MaterializerScope): Promise<void>;
    onChange?(event: { kind: 'rebuild' | 'schema'; scope: MaterializerScope }): void;
    onCacheEventId?(eventId: string): void;
    onClearEventCache?(): void;
    log?: MaterializerLogger;
}

export interface IngestOptions {
    /** Runs inside the transaction that stores the events, e.g. marking the upload that produced them as synced. */
    inTransaction?: (tx: Transaction<Database>) => Promise<void>;
}

export interface IngestResult {
    hasNewEvents: boolean;
    newCount: number;
}
