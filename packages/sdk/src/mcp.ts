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

export interface McpToolContext {
    readonly session: ReadModelSession;
    readonly scope: ReadScope;
    readonly view: ReadView;
    readonly now: Date;
    readonly mode: 'read' | 'write';
}

export interface McpToolDefinition<TInput extends TObject<TProperties> = TObject<TProperties>> {
    /** Suffix joined with the module's namespace, e.g. `assets` -> `finance_assets`. */
    readonly name: string;
    readonly description: string;
    readonly inputSchema: TInput;
    /** Defaults to true; write tools are only registered when MCP runs with `--write`. */
    readonly readOnly?: boolean;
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
