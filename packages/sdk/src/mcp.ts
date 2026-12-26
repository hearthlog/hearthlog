/**
 * Module API v0, MCP: typed read/write tools that a module exposes to local AI
 * clients through `@hearthlog/mcp`. Code under `src/mcp/` runs in Node against
 * the local SQLite read model (`ReadModelSession`) and must not import Svelte
 * or browser globals.
 */

import type { Static, TObject, TProperties } from '@sinclair/typebox';
import type { ReadModelSession, ReadScope, ReadView } from '@hearthlog/runtime/db/read-session.js';

export { Type } from '@sinclair/typebox';
export type { Static, TObject, TProperties, TSchema } from '@sinclair/typebox';
export type { ReadModelSession, ReadScope, ReadView } from '@hearthlog/runtime/db/read-session.js';

/** Minimal event input accepted by `commitEvents` (compatible with `AppEvent` / `ExtendedAppEvent`). */
export interface McpEventInput {
    readonly id?: string;
    readonly type: string;
    readonly timestamp?: number;
    readonly payload: Record<string, unknown>;
}

export interface CommitEventsOptions {
    /** Optional UUID grouping all events in this commit into one undoable action. */
    readonly actionId?: string;
    /** Optional UUID for Ledger idempotency. */
    readonly submissionId?: string;
    /** Validate and compute the exact preview without appending to Ledger or mutating local SQLite. */
    readonly dryRun?: boolean;
    /** Human-readable label recorded in the local MCP undo log. */
    readonly label?: string;
}

export interface EventPreviewItem {
    readonly id: string;
    readonly type: string;
    readonly entityId: string;
    readonly baseEntityVersion?: number;
    readonly payload: Record<string, unknown>;
}

export interface CommitEventsResult {
    readonly dryRun: boolean;
    readonly committed: boolean;
    readonly logId: string;
    readonly actionId: string;
    readonly eventCount: number;
    readonly eventIds: readonly string[];
    readonly headVersion: number;
    readonly eventsPreview?: readonly EventPreviewItem[];
}

export interface McpToolContext {
    readonly session: ReadModelSession;
    readonly scope: ReadScope;
    readonly view: ReadView;
    readonly now: Date;
    readonly mode: 'read' | 'write';
    /** Authenticated email reported by Cloudflare Access (or local-dev principal), if available. */
    readonly authEmail?: string;
    /**
     * Validate and append events directly to the site's Ledger (online-only), then
     * immediately materialize them into the local SQLite read model. Throws if MCP
     * is running in read-only mode (without `--write`), offline, or auth-expired.
     */
    commitEvents(
        events: readonly McpEventInput[],
        options?: CommitEventsOptions,
    ): Promise<CommitEventsResult>;
    /**
     * Authenticated `fetch` against a `/api/...` route on the site's deployed origin
     * (reusing the active `cloudflared` / `--dev` auth headers and redirect-safe
     * Access expiry detection). Rejects non-`/api/` paths and cross-origin URLs.
     */
    gatewayFetch(path: string, init?: RequestInit): Promise<Response>;
}

export interface McpToolDefinition<TInput extends TObject<TProperties> = TObject<TProperties>> {
    /** Suffix joined with the module's namespace, e.g. `assets` -> `finance_assets`. */
    readonly name: string;
    readonly description: string;
    readonly inputSchema: TInput;
    /** Defaults to true; write tools are only registered when MCP runs with `--write`. */
    readonly readOnly?: boolean;
    /** Marks destructive tools (deletes, merges, physical media deletion) for MCP clients. */
    readonly destructiveHint?: boolean;
    execute(input: Static<TInput>, context: McpToolContext): Promise<unknown>;
}

export interface McpModuleDefinition {
    /** Short tool prefix for this module, e.g. `finance`. */
    readonly namespace: string;
    readonly tools: ReadonlyArray<McpToolDefinition<any>>;
}

export function defineMcpTool<TInput extends TObject<TProperties>>(
    tool: McpToolDefinition<TInput>,
): McpToolDefinition<TInput> {
    return tool;
}

export function defineMcpModule(module: McpModuleDefinition): McpModuleDefinition {
    if (!/^[a-z][a-z0-9_]*$/.test(module.namespace)) {
        throw new Error(`Invalid MCP module namespace "${module.namespace}"`);
    }
    const seen = new Set<string>();
    for (const tool of module.tools) {
        if (!/^[a-z][a-z0-9_]*$/.test(tool.name)) {
            throw new Error(`Invalid MCP tool name "${tool.name}" in namespace "${module.namespace}"`);
        }
        if (seen.has(tool.name)) {
            throw new Error(`Duplicate MCP tool "${tool.name}" in namespace "${module.namespace}"`);
        }
        seen.add(tool.name);
    }
    return module;
}
