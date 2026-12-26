#!/usr/bin/env npx tsx
/**
 * `hearthlog mcp` CLI entrypoint (dispatched by `@hearthlog/tooling`'s bin).
 *
 * Subcommands:
 *   hearthlog mcp [serve] [--site <id>] [--log <id>] [--db <path>] [--ttl <sec>] [--origin <url>] [--dev] [--write]
 *   hearthlog mcp login   [--site <id>] [--origin <url>]
 *   hearthlog mcp sync    [--site <id>] [--log <id>] [--db <path>] [--origin <url>] [--dev]
 *   hearthlog mcp status  [--site <id>] [--log <id>] [--db <path>] [--origin <url>] [--dev]
 */

import { activeSiteId, hostRoot } from '@hearthlog/tooling/root.js';
import { loadTenantConfig, siteById } from '@hearthlog/tooling/tenants/tenant-config.js';
import { loadModuleMcpModules } from '#generated/module-mcp';
import {
    createCloudflaredAuthProvider,
    createLocalDevAuthProvider,
    type AuthProvider,
} from './auth.js';
import { createHearthlogMcpServer } from './server.js';
import { McpSyncEngine } from './sync-engine.js';

interface ParsedCliArgs {
    command: 'serve' | 'login' | 'sync' | 'status' | 'help';
    siteId?: string;
    logId?: string;
    dbPath?: string;
    origin?: string;
    ttlSeconds?: number;
    dev: boolean;
    write: boolean;
}

function parseArgs(argv: readonly string[]): ParsedCliArgs {
    const positionals: string[] = [];
    let siteId: string | undefined;
    let logId: string | undefined;
    let dbPath: string | undefined;
    let origin: string | undefined;
    let ttlSeconds: number | undefined;
    let dev = false;
    let write = false;

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]!;
        if (arg === '--help' || arg === '-h') return { command: 'help', dev: false, write: false };
        if (arg === '--dev') {
            dev = true;
            continue;
        }
        if (arg === '--write') {
            write = true;
            continue;
        }
        if (arg === '--site' && argv[i + 1]) {
            siteId = argv[++i];
            continue;
        }
        if (arg === '--log' && argv[i + 1]) {
            logId = argv[++i];
            continue;
        }
        if (arg === '--db' && argv[i + 1]) {
            dbPath = argv[++i];
            continue;
        }
        if (arg === '--origin' && argv[i + 1]) {
            origin = argv[++i];
            continue;
        }
        if (arg === '--ttl' && argv[i + 1]) {
            const parsed = Number(argv[++i]);
            if (!Number.isFinite(parsed) || parsed < 0) {
                throw new Error('--ttl must be a nonnegative number of seconds');
            }
            ttlSeconds = parsed;
            continue;
        }
        if (arg.startsWith('-')) {
            throw new Error(`Unknown option: ${arg}`);
        }
        positionals.push(arg);
    }

    const sub = positionals[0] ?? 'serve';
    if (sub !== 'serve' && sub !== 'login' && sub !== 'sync' && sub !== 'status') {
        throw new Error(`Unknown mcp subcommand "${sub}". Expected serve, login, sync, or status.`);
    }

    return { command: sub, siteId, logId, dbPath, origin, ttlSeconds, dev, write };
}

function redirectConsoleToStderr(): void {
    const toStderr = (...args: unknown[]) => console.error(...args);
    console.log = toStderr;
    console.info = toStderr;
    console.debug = toStderr;
}

function printUsage(): void {
    console.error(`Usage:
  hearthlog mcp [serve] [--site <id>] [--log <id>] [--db <path>] [--ttl <sec>] [--origin <url>] [--dev] [--write]
  hearthlog mcp login   [--site <id>] [--origin <url>]
  hearthlog mcp sync    [--site <id>] [--log <id>] [--db <path>] [--origin <url>] [--dev]
  hearthlog mcp status  [--site <id>] [--log <id>] [--db <path>] [--origin <url>] [--dev]`);
}

function resolveOrigin(site: ReturnType<typeof siteById>, explicitOrigin?: string): string {
    if (explicitOrigin) return new URL(explicitOrigin).origin;
    const hostname = site.hostname?.trim();
    if (hostname) {
        return hostname.startsWith('http://') || hostname.startsWith('https://')
            ? new URL(hostname).origin
            : `https://${hostname}`;
    }
    throw new Error(
        `Could not determine deployed origin for site "${site.id}". Pass --origin https://... or --dev for local Ledger.`,
    );
}

async function main(): Promise<void> {
    const parsed = parseArgs(process.argv.slice(2));
    if (parsed.command === 'help') {
        printUsage();
        return;
    }

    // Reserve stdout exclusively for MCP JSON-RPC frames in serve mode before loading modules.
    if (parsed.command === 'serve') {
        redirectConsoleToStderr();
    }

    const root = hostRoot();
    const siteId = parsed.siteId ?? activeSiteId();
    const { sites } = await loadTenantConfig(undefined, { only: siteId });
    const site = siteById(sites, siteId);

    const auth: AuthProvider = parsed.dev
        ? createLocalDevAuthProvider({ hostRoot: root })
        : createCloudflaredAuthProvider({
              origin: resolveOrigin(site, parsed.origin),
              siteId: site.id,
          });

    if (parsed.command === 'login') {
        if (!auth.login) {
            console.log('Local dev mode does not require interactive login.');
            return;
        }
        console.log(`Opening Cloudflare Access login for ${auth.origin}...`);
        await auth.login();
        const status = await auth.status();
        console.log(
            `Authenticated${status.email ? ` as ${status.email}` : ''}` +
                `${status.expiresAt ? ` (expires ${status.expiresAt})` : ''}.`,
        );
        return;
    }

    const engine = new McpSyncEngine({
        site: {
            siteId: site.id,
            title: site.title,
            features: site.features,
            dynamicEntities: Boolean(site.dynamicEntities),
        },
        auth,
        dbPath: parsed.dbPath ?? process.env.HEARTHLOG_MCP_DB,
        defaultLogId: parsed.logId ?? process.env.HEARTHLOG_MCP_LOG_ID,
        ttlSeconds: parsed.ttlSeconds,
    });

    if (parsed.command === 'sync') {
        try {
            const report = await engine.ensureSynced({ logId: parsed.logId, force: true });
            console.log(JSON.stringify(report, null, 2));
            if (report.stale) process.exitCode = 1;
        } finally {
            await engine.close();
        }
        return;
    }

    if (parsed.command === 'status') {
        try {
            const status = await engine.status(parsed.logId);
            console.log(JSON.stringify(status, null, 2));
        } finally {
            await engine.close();
        }
        return;
    }

    const moduleMcpModules = await loadModuleMcpModules();
    const mcp = createHearthlogMcpServer({
        engine,
        moduleMcpModules,
        mode: parsed.write ? 'write' : 'read',
    });

    const shutdown = async () => {
        await engine.close();
        process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());

    await mcp.connectStdio();
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
