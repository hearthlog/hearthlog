/**
 * Browser adapter wiring the shared headless materialization engine (`../engine/`)
 * to the browser SQLocal singleton, IndexedDB KV, Web Locks, and BroadcastChannel.
 */

import { tenant } from '@hearthlog/contracts/tenant/config';
import {
    db as readModelDB,
    ensureCoreSchema,
    recreateModuleProjectionTables,
    requireActiveContext,
} from '../db/index.js';
import { del as delKv, get as getKv, set as setKv } from '../db/kv.js';
import { loadDynamicEntityTypes } from './dynamic-entities.js';
import { clearDynamicRegistry, entityRegistry, getAllEntityTables } from './registry.js';
import { getLedgerClient } from '../ledger/client.js';
import { versionTracker } from '../ledger/version-tracker-singleton.js';
import { postTabChange, SCHEMA_LOCK_NAME, withTabLock } from '../store/tab-coordination.js';
import type { EntityRegistryAdapter, MaterializerDeps, MaterializerScope } from '../engine/types.js';

export interface BrowserDepsHooks {
    onCacheEventId?: (eventId: string) => void;
    onClearEventCache?: () => void;
    rebuildReadModel?: (scope: MaterializerScope) => Promise<void>;
    loadArchivedHistory?: (scope: MaterializerScope) => Promise<void>;
}

const browserRegistry: EntityRegistryAdapter = {
    get(entityName: string) {
        return entityRegistry[entityName];
    },
    staticConfigs() {
        return Object.values(entityRegistry)
            .filter((entry) => !entry.isDynamic)
            .map((entry) => entry.projection);
    },
    allTables() {
        return getAllEntityTables();
    },
    async loadDynamic() {
        await loadDynamicEntityTypes();
    },
    clearDynamic() {
        clearDynamicRegistry();
    },
};

export function createBrowserMaterializerDeps(hooks: BrowserDepsHooks = {}): MaterializerDeps {
    return {
        get db() {
            return readModelDB;
        },
        kv: {
            get: <T>(key: string) => getKv<T>(key),
            set: (key: string, value: unknown) => setKv(key, value),
            del: (key: string) => delKv(key),
        },
        registry: browserRegistry,
        get approvedTables() {
            return tenant.approvedEntities.tables;
        },
        get approvedEventPrefixes() {
            return tenant.approvedEntities.eventPrefixes;
        },
        get enabledFeatures() {
            return tenant.features;
        },
        get dynamicEntities() {
            return Boolean(tenant.dynamicEntities);
        },
        withSchemaLock<T>(fn: () => Promise<T>): Promise<T> {
            return withTabLock(SCHEMA_LOCK_NAME, fn);
        },
        async ensureSchema(scope: MaterializerScope): Promise<void> {
            await ensureCoreSchema({ tenantId: scope.tenantId, logId: scope.logId });
        },
        async recreateModuleTables(tables: readonly string[]): Promise<void> {
            await recreateModuleProjectionTables(readModelDB, tables);
        },
        getLedgerClient() {
            return getLedgerClient();
        },
        async rebuildVersionCache(): Promise<void> {
            await versionTracker.rebuildVersionCache();
        },
        async updateVersionsFromEvents(_scope: MaterializerScope, events): Promise<void> {
            await versionTracker.updateVersionsFromEvents([...events]);
        },
        async verifyScopeUnchanged(scope: MaterializerScope): Promise<void> {
            const active = await requireActiveContext();
            if (active.tenantId !== scope.tenantId || active.logId !== scope.logId) {
                throw new Error('Selected log changed while loading snapshot');
            }
        },
        onChange(event) {
            postTabChange({ kind: event.kind, tenantId: event.scope.tenantId, logId: event.scope.logId });
        },
        onCacheEventId: hooks.onCacheEventId,
        onClearEventCache: hooks.onClearEventCache,
        rebuildReadModel: hooks.rebuildReadModel,
        loadArchivedHistory: hooks.loadArchivedHistory,
        log: {
            info: (...args) => console.log(...args),
            warn: (...args) => console.warn(...args),
            error: (...args) => console.error(...args),
        },
    };
}
