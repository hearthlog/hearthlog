/**
 * Hearthlog MCP server wiring built-in core tools and composed module MCP tools
 * over `@modelcontextprotocol/sdk` (`stdio` transport).
 */

import { readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CommitEventsOptions, McpEventInput, McpModuleDefinition, McpToolDefinition } from '@hearthlog/sdk/mcp';
import { Type, type Static, type TObject, type TProperties } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { McpSyncEngine, SyncReport } from './sync-engine.js';

const PACKAGE_VERSION = (() => {
    try {
        const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
        return manifest.version ?? '0.0.0';
    } catch {
        return '0.0.0';
    }
})();

export interface HearthlogMcpServerOptions {
    readonly engine: McpSyncEngine;
    readonly moduleMcpModules?: readonly McpModuleDefinition[];
    readonly mode?: 'read' | 'write';
    readonly version?: string;
}

interface RegisteredTool {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: TObject<TProperties>;
    readonly readOnly: boolean;
    readonly destructiveHint: boolean;
    readonly run: (args: Record<string, unknown>) => Promise<unknown>;
}

const StatusInput = Type.Object({
    logId: Type.Optional(Type.String({ description: 'Optional log ID to inspect instead of the active default log.' })),
});

const LogsInput = Type.Object({
    refresh: Type.Optional(Type.Boolean({ description: 'Refresh the log list from Ledger (default true).' })),
});

const SyncInput = Type.Object({
    logId: Type.Optional(Type.String({ description: 'Optional log ID to sync instead of the active default log.' })),
});

const SchemaInput = Type.Object({
    logId: Type.Optional(Type.String({ description: 'Optional log ID (relevant for dynamic entity definitions).' })),
});

const QueryInput = Type.Object({
    sql: Type.String({ description: 'Read-only SQLite SELECT/WITH query over the log-scoped entity views (use hearthlog_schema first to inspect available tables and columns, plus the `events` view).' }),
    params: Type.Optional(Type.Array(Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Null()]), {
        description: 'Optional positional `?` bind parameters.',
    })),
    logId: Type.Optional(Type.String({ description: 'Optional log ID to query instead of the default log.' })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, description: 'Maximum rows to return (default 200, max 1000).' })),
});

const HistoryInput = Type.Object({
    entityId: Type.Optional(Type.String({ description: 'Filter to a single entity ID (e.g. `transaction:<uuid>`).' })),
    entityType: Type.Optional(Type.String({ description: 'Filter to an entity type prefix (e.g. `transaction`, `calendar_event`).' })),
    beforeVersion: Type.Optional(Type.Integer({ minimum: 1, description: 'Return events strictly before this log version (for pagination).' })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: 'Maximum events to return (default 50, max 200).' })),
    logId: Type.Optional(Type.String({ description: 'Optional log ID to inspect instead of the default log.' })),
});

const UndoInput = Type.Object({
    actionId: Type.Optional(Type.String({ description: 'Action ID to undo (omit to undo the most recent MCP write action on this log).' })),
    dryRun: Type.Optional(Type.Boolean({ description: 'Preview compensating events without committing (default false).' })),
    logId: Type.Optional(Type.String({ description: 'Optional log ID instead of the active default log.' })),
});

function formatValidationErrors(schema: TObject<TProperties>, value: unknown): string {
    const errors = [...Value.Errors(schema, value)].slice(0, 5);
    if (errors.length === 0) return 'Invalid tool arguments.';
    return errors.map((err) => `${err.path || '/'}: ${err.message}`).join('; ');
}

function attachSyncMeta(sync: SyncReport) {
    return {
        logId: sync.logId,
        headVersion: sync.headVersion,
        lastSyncedAt: sync.lastSyncedAt,
        fromCache: sync.fromCache,
        ...(sync.stale ? { stale: true } : {}),
        ...(sync.authExpired ? { authExpired: true } : {}),
        ...(sync.warning ? { warning: sync.warning } : {}),
    };
}

function jsonToolResponse(payload: unknown, isError = false) {
    return {
        content: [
            {
                type: 'text' as const,
                text: JSON.stringify(payload, null, 2),
            },
        ],
        ...(isError ? { isError: true } : {}),
    };
}

function withOptionalLogId(schema: TObject<TProperties>): TObject<TProperties> {
    if ('logId' in schema.properties) return schema;
    return Type.Object(
        {
            ...schema.properties,
            logId: Type.Optional(Type.String({ description: 'Optional log ID to query instead of the default log.' })),
        },
        { additionalProperties: schema.additionalProperties },
    );
}

export function buildToolRegistry(options: HearthlogMcpServerOptions): Map<string, RegisteredTool> {
    const { engine } = options;
    const mode = options.mode ?? 'read';
    const tools = new Map<string, RegisteredTool>();

    const register = (tool: RegisteredTool) => {
        if (tools.has(tool.name)) {
            throw new Error(`Duplicate MCP tool name "${tool.name}"`);
        }
        tools.set(tool.name, tool);
    };

    register({
        name: 'hearthlog_status',
        description: 'Return Hearthlog MCP status: active site, Cloudflare Access auth state & expiry, default log, local synced head version, and available tools.',
        inputSchema: StatusInput,
        readOnly: true,
        destructiveHint: false,
        async run(raw) {
            const args = raw as Static<typeof StatusInput>;
            const status = await engine.status(args.logId);
            return {
                ...status,
                mode,
                registeredTools: [...tools.keys()],
            };
        },
    });

    register({
        name: 'hearthlog_logs',
        description: 'List available Hearthlog logs for this site (with fork lineage and active default log).',
        inputSchema: LogsInput,
        readOnly: true,
        destructiveHint: false,
        async run(raw) {
            const args = raw as Static<typeof LogsInput>;
            const listed = await engine.listLogs({ refresh: args.refresh ?? true });
            const defaultLogId = await engine.resolveLogId();
            return {
                defaultLogId,
                logs: listed.logs,
                ...(listed.stale ? { stale: true } : {}),
                ...(listed.authExpired ? { authExpired: true } : {}),
                ...(listed.warning ? { warning: listed.warning } : {}),
            };
        },
    });

    register({
        name: 'hearthlog_sync',
        description: 'Force an immediate incremental sync from Hearthlog Ledger into the local SQLite read model.',
        inputSchema: SyncInput,
        readOnly: true,
        destructiveHint: false,
        async run(raw) {
            const args = raw as Static<typeof SyncInput>;
            return engine.ensureSynced({ logId: args.logId, force: true });
        },
    });

    register({
        name: 'hearthlog_schema',
        description: 'Inspect all materialized Hearthlog entity tables (static module entities and dynamic user-defined entities), columns, types, indexes, and event types.',
        inputSchema: SchemaInput,
        readOnly: true,
        destructiveHint: false,
        async run(raw) {
            const args = raw as Static<typeof SchemaInput>;
            const sync = await engine.ensureSynced({ logId: args.logId });
            if (!sync.logId) {
                return { entities: [], _sync: attachSyncMeta(sync) };
            }
            const entities = await engine.getSchema(sync.logId);
            return {
                entities,
                builtinViews: [
                    {
                        table: 'events',
                        description: 'Effective accepted events for the active log (columns: id, type, timestamp, payload, entity_id, entity_version, log_version, actor, action_id, action_index, action_size, created_at).',
                    },
                ],
                _sync: attachSyncMeta(sync),
            };
        },
    });

    register({
        name: 'hearthlog_query',
        description: 'Run a strictly read-only SQLite SELECT/WITH query against the active log\'s scoped entity views (no tenant_id/log_id filters required). Call hearthlog_schema first to see available tables and columns.',
        inputSchema: QueryInput,
        readOnly: true,
        destructiveHint: false,
        async run(raw) {
            const args = raw as Static<typeof QueryInput>;
            const sync = await engine.ensureSynced({ logId: args.logId });
            if (!sync.logId) {
                throw new Error(sync.warning ?? 'No active log is available to query.');
            }
            const result = await engine.querySql({
                sql: args.sql,
                params: args.params,
                logId: sync.logId,
                limit: args.limit,
            });
            return {
                ...result,
                _sync: attachSyncMeta(sync),
            };
        },
    });

    register({
        name: 'hearthlog_history',
        description: 'Inspect effective event history for the active log, optionally filtered by entityId or entityType.',
        inputSchema: HistoryInput,
        readOnly: true,
        destructiveHint: false,
        async run(raw) {
            const args = raw as Static<typeof HistoryInput>;
            const sync = await engine.ensureSynced({ logId: args.logId });
            if (!sync.logId) {
                return { events: [], _sync: attachSyncMeta(sync) };
            }
            const events = await engine.getHistory({
                logId: sync.logId,
                entityId: args.entityId,
                entityType: args.entityType,
                beforeVersion: args.beforeVersion,
                limit: args.limit,
            });
            return {
                events,
                count: events.length,
                _sync: attachSyncMeta(sync),
            };
        },
    });

    if (mode === 'write') {
        register({
            name: 'hearthlog_undo',
            description: 'Undo a prior MCP or History action by appending forward compensating events (`*_ADDED`, `*_UPDATED`, `*_REMOVED`) to restore previous record states.',
            inputSchema: UndoInput,
            readOnly: false,
            destructiveHint: true,
            async run(raw) {
                const args = raw as Static<typeof UndoInput>;
                const sync = await engine.ensureSynced({ logId: args.logId, force: true });
                if (!sync.logId) {
                    throw new Error(sync.warning ?? 'No active log is available.');
                }
                if (sync.stale) {
                    throw new Error(sync.warning ?? 'Cannot undo while offline or unauthenticated.');
                }
                const result = await engine.undoAction({
                    logId: sync.logId,
                    actionId: args.actionId,
                    dryRun: args.dryRun,
                });
                return {
                    ...result,
                    _sync: attachSyncMeta({ ...sync, headVersion: result.headVersion }),
                };
            },
        });
    }

    for (const moduleDef of options.moduleMcpModules ?? []) {
        if (moduleDef.namespace === 'hearthlog') {
            throw new Error('Modules may not use the reserved "hearthlog" MCP namespace.');
        }
        for (const toolDef of moduleDef.tools as readonly McpToolDefinition[]) {
            const isReadOnly = toolDef.readOnly !== false;
            if (!isReadOnly && mode !== 'write') continue;
            const fullName = `${moduleDef.namespace}_${toolDef.name}`;
            const schema = withOptionalLogId(toolDef.inputSchema);
            register({
                name: fullName,
                description: toolDef.description,
                inputSchema: schema,
                readOnly: isReadOnly,
                destructiveHint: Boolean(toolDef.destructiveHint),
                async run(raw) {
                    const logId = typeof raw.logId === 'string' && raw.logId ? raw.logId : undefined;
                    const sync = await engine.ensureSynced({ logId, force: !isReadOnly });
                    if (!sync.logId) {
                        throw new Error(sync.warning ?? 'No active log is available.');
                    }
                    const authStatus = await engine.auth.status();
                    const activeLogId = sync.logId;
                    let latestHeadVersion = sync.headVersion;
                    const data = await engine.withReadSession(activeLogId, (session, scope, now) =>
                        toolDef.execute(raw, {
                            session,
                            scope,
                            view: session.view,
                            now,
                            mode,
                            authEmail: authStatus.email,
                            async commitEvents(events: readonly McpEventInput[], commitOptions?: CommitEventsOptions) {
                                if (mode !== 'write') {
                                    throw new Error('Write tools require running hearthlog mcp serve with --write.');
                                }
                                const committed = await engine.commitEvents({
                                    logId: activeLogId,
                                    events,
                                    ...commitOptions,
                                });
                                latestHeadVersion = committed.headVersion;
                                return committed;
                            },
                            gatewayFetch(path: string, init?: RequestInit) {
                                return engine.gatewayFetch(path, init);
                            },
                        }),
                    );
                    return {
                        data,
                        _sync: attachSyncMeta({ ...sync, headVersion: latestHeadVersion }),
                    };
                },
            });
        }
    }

    return tools;
}

export function createHearthlogMcpServer(options: HearthlogMcpServerOptions) {
    const registry = buildToolRegistry(options);
    const server = new Server(
        {
            name: `hearthlog-${options.engine.site.siteId}`,
            version: options.version ?? PACKAGE_VERSION,
        },
        {
            capabilities: {
                tools: {},
            },
        },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [...registry.values()].map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema as unknown as Record<string, unknown>,
            annotations: {
                readOnlyHint: tool.readOnly,
                destructiveHint: tool.destructiveHint,
                openWorldHint: false,
            },
        })),
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const tool = registry.get(request.params.name);
        if (!tool) {
            return jsonToolResponse({ error: `Unknown tool: ${request.params.name}` }, true);
        }
        const args = (request.params.arguments ?? {}) as Record<string, unknown>;
        if (!Value.Check(tool.inputSchema, args)) {
            return jsonToolResponse({ error: formatValidationErrors(tool.inputSchema, args) }, true);
        }
        try {
            const result = await tool.run(args);
            return jsonToolResponse(result);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            return jsonToolResponse({ error: message }, true);
        }
    });

    return {
        server,
        tools: registry,
        async connectStdio() {
            const transport = new StdioServerTransport();
            await server.connect(transport);
        },
    };
}
