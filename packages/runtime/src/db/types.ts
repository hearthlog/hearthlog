import type { ColumnType } from 'kysely';
import type { EntityDatabaseTables } from '#generated/schema';

export type { ActiveContext } from './session-context.js';

export interface Scope {
    tenantId: string;
    logId: string;
}

export interface SchemaMigrationContext {
    tenantId: string;
    logId: string;
}

export interface KeyValueStore {
    get<T>(key: string): Promise<T | null>;
    set(key: string, value: unknown): Promise<void>;
    del(key: string): Promise<void>;
}

export type RawEventTable = {
    id: string;
    tenant_id: string;
    log_id: string;
    local_batch_id: string;
    local_sequence: number;
    action_id: ColumnType<string | null, string | null | undefined, string | null>;
    action_index: ColumnType<number | null, number | null | undefined, number | null>;
    action_size: ColumnType<number | null, number | null | undefined, number | null>;
    /** Identity Ledger recorded for the request that wrote the event. */
    actor: ColumnType<string | null, string | null | undefined, string | null>;
    type: string;
    timestamp: number;
    payload: string;
    entity_id: string | null;
    entity_version: number | null;
    log_version: number | null;
    sync_state: string;
    projection_state: string;
    rejection_code: string | null;
    rejection_detail: string | null;
    is_tombstoned: ColumnType<number, number | undefined, number>;
    created_at: ColumnType<string, string | undefined, never>;
};

export type EntityVersionTable = {
    tenant_id: string;
    log_id: string;
    entity_id: string;
    current_version: number;
    log_version: number;
    updated_at: number;
};

export type ActiveContextTable = {
    id: number;
    tenant_id: string;
    principal_id: string;
    log_id: string;
    ledger_origin: string;
    updated_at: string;
};

export type LocalBatchTable = {
    id: string;
    tenant_id: string;
    log_id: string;
    status: string;
    replacement_for: string | null;
    observed_versions: ColumnType<string | null, string | null | undefined, string | null>;
    created_at: ColumnType<string, string | undefined, never>;
    updated_at: ColumnType<string, string | undefined, string>;
};

export type OutboxOperationTable = {
    id: string;
    request_id: string;
    tenant_id: string;
    log_id: string;
    batch_id: string;
    request_body: string;
    request_hash: string;
    status: string;
    retry_count: number;
    rebase_count: number;
    last_error_code: string | null;
    last_error_message: string | null;
    superseded_by: string | null;
    next_retry_at: string | null;
    created_at: ColumnType<string, string | undefined, never>;
    updated_at: ColumnType<string, string | undefined, string>;
};

export type OutboxOperationItemTable = {
    operation_id: string;
    event_id: string;
    ordinal: number;
};

export type LogSyncStateTable = {
    tenant_id: string;
    log_id: string;
    downloaded_head_version: number;
    projected_head_version: number;
    last_synced_at: string | null;
};

export type ResolutionActionTable = {
    id: string;
    tenant_id: string;
    log_id: string;
    batch_id: string;
    action: string;
    details: string | null;
    created_at: ColumnType<string, string | undefined, never>;
};

export type SyncLogTable = {
    id: string;
    timestamp: number;
    type: string;
    message: string;
    details: string | null;
    created_at: ColumnType<string, string | undefined, never>;
};

export type EntityTypeDefinitionTable = {
    tenant_id: string;
    log_id: string;
    id: string;
    name: string;
    display_name: string;
    table_name: string;
    fields_json: string;
    /** JSON array of EntityCalendarSource; null when not on the calendar. */
    calendar_json: ColumnType<string | null, string | null | undefined, string | null>;
    is_archived: ColumnType<number, number | undefined, number>;
    created_at: ColumnType<string, string | undefined, never>;
    updated_at: ColumnType<string, string | undefined, string>;
};

/** One row per module: the projection version of its read-model tables. */
export type ModuleMigrationTable = {
    module_id: string;
    projection_version: number;
    applied_at: string;
};

/** Key-value metadata persisted inside SQLite for headless/Node hosts without IndexedDB. */
export type SchemaMetaTable = {
    key: string;
    value: string;
    updated_at: ColumnType<string, string | undefined, string>;
};

export interface Database extends EntityDatabaseTables {
    module_migrations: ModuleMigrationTable;
    schema_meta: SchemaMetaTable;
    raw_events: RawEventTable;
    checkpoint_events: RawEventTable;
    projection_events: RawEventTable;
    log_baselines: { tenant_id: string; log_id: string; through_version: number; manifest: string };
    checkpoint_claims: EntityVersionTable;
    entity_versions: EntityVersionTable;
    active_context: ActiveContextTable;
    local_batches: LocalBatchTable;
    outbox_operations: OutboxOperationTable;
    outbox_operation_items: OutboxOperationItemTable;
    log_sync_state: LogSyncStateTable;
    resolution_actions: ResolutionActionTable;
    sync_logs: SyncLogTable;
    entity_type_definitions: EntityTypeDefinitionTable;
}
