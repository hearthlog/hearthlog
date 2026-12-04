import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defineMcpModule, defineMcpTool, Type } from '@hearthlog/sdk/mcp';
import { createCloudflaredAuthProvider, decodeJwtPayload, type AuthProvider } from './auth.js';
import { withFileLock } from './lock.js';
import { buildToolRegistry } from './server.js';
import { McpSyncEngine } from './sync-engine.js';

const tempDirs: string[] = [];

afterEach(() => {
    while (tempDirs.length) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'hearthlog-mcp-test-'));
    tempDirs.push(dir);
    return dir;
}

function makeFakeJwt(payload: Record<string, unknown>): string {
    const encode = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(payload)}.sig`;
}

function createMockLedgerFetch(state: {
    authExpired?: boolean;
    offline?: boolean;
    logs: Array<{ id: string; name: string; createdAt: string; headVersion: number; lastUpdatedAt: string | null; hiddenAt?: string | null; sourceLogId?: string | null }>;
    eventsByLog: Record<string, Array<{
        id: string;
        version: number;
        entityId: string;
        entityVersion: number;
        type: string;
        timestamp: number;
        payload: Record<string, unknown>;
        actor?: string;
    }>>;
}): typeof fetch {
    return (async (input: string | URL | Request) => {
        if (state.offline) throw new TypeError('network down');
        if (state.authExpired) {
            return new Response('<html>Cloudflare Access Login</html>', {
                status: 401,
                headers: { 'content-type': 'text/html' },
            });
        }
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname.endsWith('/session')) {
            return Response.json({
                appId: 'app-test',
                principalId: 'p-1',
                capabilities: ['action-metadata-v1', 'workspace-restore-v1', 'event-excision-v1'],
            });
        }
        if (url.pathname.endsWith('/logs')) {
            return Response.json({ logs: state.logs });
        }
        const match = /\/logs\/([^/]+)\/events$/.exec(url.pathname);
        if (match) {
            const logId = decodeURIComponent(match[1]!);
            const afterVersion = Number(url.searchParams.get('afterVersion') ?? 0);
            const all = state.eventsByLog[logId] ?? [];
            const page = all.filter((event) => event.version > afterVersion);
            return Response.json({ events: page });
        }
        return Response.json({ code: 'not_found', message: 'not found' }, { status: 404 });
    }) as typeof fetch;
}

describe('@hearthlog/mcp', () => {
    it('decodes Cloudflare Access JWT hints and handles expiry cleanly', async () => {
        const nowMs = Date.UTC(2026, 11, 4, 10, 0, 0);
        const validJwt = makeFakeJwt({ email: 'owner@example.com', exp: Math.floor(nowMs / 1000) + 3600 });
        const expiredJwt = makeFakeJwt({ email: 'owner@example.com', exp: Math.floor(nowMs / 1000) - 60 });

        let token = validJwt;
        const auth = createCloudflaredAuthProvider({
            origin: 'https://site.example.workers.dev',
            siteId: 'site',
            readToken: async () => token,
            now: () => nowMs,
        });

        expect(decodeJwtPayload(validJwt)?.email).toBe('owner@example.com');
        const headers = await auth.getHeaders();
        expect(headers['cf-access-token']).toBe(validJwt);
        expect((await auth.status()).authenticated).toBe(true);

        auth.invalidate?.();
        token = expiredJwt;
        await expect(auth.getHeaders()).rejects.toThrow(/expired/i);
        const expiredStatus = await auth.status();
        expect(expiredStatus.authenticated).toBe(false);
        expect(expiredStatus.loginHint).toContain('hearthlog mcp login');
    });

    it('serializes concurrent access with advisory file lock', async () => {
        const dir = makeTempDir();
        const lockPath = join(dir, 'sync.lock');
        const order: string[] = [];

        await Promise.all([
            withFileLock(lockPath, async () => {
                order.push('a:start');
                await new Promise((resolve) => setTimeout(resolve, 60));
                order.push('a:end');
            }),
            withFileLock(lockPath, async () => {
                order.push('b:start');
                await new Promise((resolve) => setTimeout(resolve, 10));
                order.push('b:end');
            }),
        ]);

        // Either a ran completely before b, or b ran completely before a — never interleaved.
        expect(
            (order[0] === 'a:start' && order[1] === 'a:end' && order[2] === 'b:start' && order[3] === 'b:end') ||
            (order[0] === 'b:start' && order[1] === 'b:end' && order[2] === 'a:start' && order[3] === 'a:end'),
        ).toBe(true);
    });

    it('syncs events, enforces SQLite read-only/scoped sandbox, runs module MCP tools, and falls back to stale cache on expired auth', async () => {
        const dir = makeTempDir();
        const dbPath = join(dir, 'jst.sqlite');
        const ledgerState = {
            authExpired: false,
            offline: false,
            logs: [
                { id: 'log-main', name: 'Main', createdAt: '2026-01-01T00:00:00.000Z', headVersion: 1, lastUpdatedAt: null, hiddenAt: null, sourceLogId: null },
                { id: 'log-fork', name: 'Fork', createdAt: '2026-02-01T00:00:00.000Z', headVersion: 1, lastUpdatedAt: null, hiddenAt: null, sourceLogId: 'log-main' },
            ],
            eventsByLog: {
                'log-main': [
                    {
                        id: 'ev-1',
                        version: 1,
                        entityId: 'calendar_event:c1',
                        entityVersion: 1,
                        type: 'CALENDAR_EVENT_ADDED',
                        timestamp: 1_000,
                        actor: 'owner@example.com',
                        payload: { id: 'c1', title: 'Main Log Event', eventDate: '2026-12-05', notes: 'Secret note' },
                    },
                ],
                'log-fork': [
                    {
                        id: 'ev-f1',
                        version: 1,
                        entityId: 'calendar_event:c2',
                        entityVersion: 1,
                        type: 'CALENDAR_EVENT_ADDED',
                        timestamp: 2_000,
                        actor: 'owner@example.com',
                        payload: { id: 'c2', title: 'Fork Only Event', eventDate: '2026-12-06' },
                    },
                ],
            },
        };

        const auth: AuthProvider = {
            kind: 'cloudflared',
            origin: 'https://jst.example.workers.dev',
            ledgerBaseUrl: 'https://jst.example.workers.dev/api/ledger',
            loginHint: 'Run "hearthlog mcp login --site jst".',
            getHeaders: async () => ({ 'cf-access-token': 'fake-token' }),
            status: async () => ({
                kind: 'cloudflared',
                authenticated: !ledgerState.authExpired,
                origin: 'https://jst.example.workers.dev',
            }),
        };

        let clock = Date.UTC(2026, 11, 4, 12, 0, 0);
        const engine = new McpSyncEngine({
            site: {
                siteId: 'jst',
                title: 'jst',
                features: ['calendar'],
                dynamicEntities: true,
            },
            auth,
            dbPath,
            ttlSeconds: 30,
            fetcher: createMockLedgerFetch(ledgerState),
            now: () => clock,
        });

        const demoModule = defineMcpModule({
            namespace: 'demo',
            tools: [
                defineMcpTool({
                    name: 'count_events',
                    description: 'Counts calendar events via ReadModelSession.',
                    inputSchema: Type.Object({}),
                    async execute(_input, ctx) {
                        const rows = await ctx.session.selectFrom('calendar_events').selectAll().execute();
                        return { count: rows.length, titles: rows.map((row) => row.title) };
                    },
                }),
                defineMcpTool({
                    name: 'hidden_write_tool',
                    description: 'Write tool omitted in read-only mode.',
                    inputSchema: Type.Object({}),
                    readOnly: false,
                    async execute() {
                        return { ok: true };
                    },
                }),
            ],
        });

        try {
            const tools = buildToolRegistry({ engine, moduleMcpModules: [demoModule], mode: 'read' });
            expect(tools.has('demo_count_events')).toBe(true);
            expect(tools.has('demo_hidden_write_tool')).toBe(false);

            // Sync both logs so SQLite contains rows from both logs.
            const mainSync = await engine.ensureSynced({ logId: 'log-main', force: true });
            expect(mainSync.headVersion).toBe(1);
            expect(mainSync.stale).toBe(false);

            const forkSync = await engine.ensureSynced({ logId: 'log-fork', force: true });
            expect(forkSync.headVersion).toBe(1);

            // Scoped query on main log must see ONLY main log's row.
            const queryResult = (await tools.get('hearthlog_query')!.run({
                sql: 'SELECT id, title FROM calendar_events',
                logId: 'log-main',
            })) as { rows: Array<{ id: string; title: string }> };
            expect(queryResult.rows).toEqual([{ id: 'c1', title: 'Main Log Event' }]);

            // Scoped query on fork log sees ONLY fork log's row.
            const forkResult = (await tools.get('hearthlog_query')!.run({
                sql: 'SELECT id, title FROM calendar_events',
                logId: 'log-fork',
            })) as { rows: Array<{ id: string; title: string }> };
            expect(forkResult.rows).toEqual([{ id: 'c2', title: 'Fork Only Event' }]);

            // Sandbox MUST block unscoped reads on `source`, PRAGMAs, writes, and multi-statement SQL.
            await expect(
                tools.get('hearthlog_query')!.run({ sql: 'SELECT * FROM source.calendar_events', logId: 'log-main' }),
            ).rejects.toThrow(/prohibited|not authorized/i);
            await expect(
                tools.get('hearthlog_query')!.run({ sql: 'SELECT * FROM source.raw_events', logId: 'log-main' }),
            ).rejects.toThrow(/prohibited|not authorized/i);
            await expect(
                tools.get('hearthlog_query')!.run({ sql: 'DELETE FROM calendar_events', logId: 'log-main' }),
            ).rejects.toThrow(/read-only/i);
            await expect(
                tools.get('hearthlog_query')!.run({ sql: 'PRAGMA user_version', logId: 'log-main' }),
            ).rejects.toThrow(/read-only/i);
            await expect(
                tools.get('hearthlog_query')!.run({ sql: 'SELECT 1; SELECT 2', logId: 'log-main' }),
            ).rejects.toThrow(/single SELECT/i);

            // Module MCP tool executes via ReadModelSession.
            const moduleResult = (await tools.get('demo_count_events')!.run({ logId: 'log-main' })) as {
                data: { count: number; titles: string[] };
            };
            expect(moduleResult.data).toEqual({ count: 1, titles: ['Main Log Event'] });

            // Advance clock past TTL and expire Cloudflare Access auth -> cached read succeeds with explicit warning.
            clock += 60_000;
            ledgerState.authExpired = true;

            const staleResult = (await tools.get('hearthlog_query')!.run({
                sql: 'SELECT title FROM calendar_events',
                logId: 'log-main',
            })) as {
                rows: Array<{ title: string }>;
                _sync: { stale?: boolean; authExpired?: boolean; warning?: string };
            };
            expect(staleResult.rows).toEqual([{ title: 'Main Log Event' }]);
            expect(staleResult._sync.stale).toBe(true);
            expect(staleResult._sync.authExpired).toBe(true);
            expect(staleResult._sync.warning).toContain('hearthlog mcp login');
        } finally {
            await engine.close();
        }
    });
});
