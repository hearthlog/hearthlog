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
        action?: { id: string; index: number; size: number };
    }>>;
    gatewayHandler?: (url: URL, init?: RequestInit) => Response | Promise<Response>;
}): typeof fetch {
    const appendOne = (
        logId: string,
        body: {
            requestId: string;
            actionId?: string;
            events: Array<{
                id?: string;
                type: string;
                entityId: string;
                baseEntityVersion?: number;
                timestamp?: number;
                payload: Record<string, unknown>;
            }>;
        },
    ): { status: number; body: unknown } => {
        const list = (state.eventsByLog[logId] ??= []);
        const currentEntityVersions = new Map<string, number>();
        for (const existing of list) {
            currentEntityVersions.set(existing.entityId, Math.max(currentEntityVersions.get(existing.entityId) ?? 0, existing.entityVersion));
        }
        let head = list.length ? list[list.length - 1]!.version : 0;
        const accepted: typeof list = [];
        const tempVersions = new Map(currentEntityVersions);
        for (let idx = 0; idx < body.events.length; idx++) {
            const incoming = body.events[idx]!;
            const current = tempVersions.get(incoming.entityId) ?? 0;
            const expected = incoming.baseEntityVersion ?? 0;
            if (current !== expected) {
                return {
                    status: 409,
                    body: {
                        code: 'entity_conflict',
                        entityId: incoming.entityId,
                        currentEntityVersion: current,
                        currentLogVersion: head,
                    },
                };
            }
            const nextEntityVersion = current + 1;
            tempVersions.set(incoming.entityId, nextEntityVersion);
            head += 1;
            accepted.push({
                id: incoming.id ?? `srv-${head}`,
                version: head,
                entityId: incoming.entityId,
                entityVersion: nextEntityVersion,
                type: incoming.type,
                timestamp: incoming.timestamp ?? Date.now(),
                payload: incoming.payload,
                actor: 'owner@example.com',
                ...(body.actionId ? { action: { id: body.actionId, index: idx, size: body.events.length } } : {}),
            });
        }
        list.push(...accepted);
        const log = state.logs.find((entry) => entry.id === logId);
        if (log) log.headVersion = head;
        return { status: 200, body: { newVersion: head, events: accepted } };
    };

    return (async (input: string | URL | Request, init?: RequestInit) => {
        if (state.offline) throw new TypeError('network down');
        if (state.authExpired) {
            return new Response('<html>Cloudflare Access Login</html>', {
                status: 401,
                headers: { 'content-type': 'text/html' },
            });
        }
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname.endsWith('/session')) {
            return Response.json({
                appId: 'app-test',
                principalId: 'p-1',
                capabilities: ['action-metadata-v1', 'workspace-restore-v1', 'event-excision-v1', 'append-batch-v1'],
            });
        }
        if (url.pathname.endsWith('/logs')) {
            return Response.json({ logs: state.logs });
        }
        const appendsMatch = /\/logs\/([^/]+)\/appends$/.exec(url.pathname);
        if (appendsMatch && method === 'POST') {
            const logId = decodeURIComponent(appendsMatch[1]!);
            const parsed = JSON.parse(String(init?.body ?? '{}')) as {
                requests: Array<Parameters<typeof appendOne>[1]>;
            };
            const results: Array<{ status: number; body: unknown }> = [];
            for (const req of parsed.requests) {
                const res = appendOne(logId, req);
                results.push(res);
                if (res.status >= 400) break;
            }
            return Response.json({ results });
        }
        const match = /\/logs\/([^/]+)\/events$/.exec(url.pathname);
        if (match) {
            const logId = decodeURIComponent(match[1]!);
            if (method === 'POST') {
                const body = JSON.parse(String(init?.body ?? '{}')) as Parameters<typeof appendOne>[1];
                const res = appendOne(logId, body);
                return Response.json(res.body, { status: res.status });
            }
            const afterVersion = Number(url.searchParams.get('afterVersion') ?? 0);
            const all = state.eventsByLog[logId] ?? [];
            const page = all.filter((event) => event.version > afterVersion);
            return Response.json({ events: page });
        }
        if (state.gatewayHandler) {
            return state.gatewayHandler(url, init);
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

    it('supports --write mode with commitEvents, dryRun, undo (add/update/remove), 409 conflicts, and gatewayFetch', async () => {
        const dir = makeTempDir();
        const dbPath = join(dir, 'write.sqlite');
        const ledgerState = {
            authExpired: false,
            offline: false,
            logs: [
                { id: 'log-main', name: 'Main', createdAt: '2026-01-01T00:00:00Z', headVersion: 0, lastUpdatedAt: null },
            ],
            eventsByLog: {
                'log-main': [] as Array<{
                    id: string;
                    version: number;
                    entityId: string;
                    entityVersion: number;
                    type: string;
                    timestamp: number;
                    payload: Record<string, unknown>;
                    actor?: string;
                    action?: { id: string; index: number; size: number };
                }>,
            },
            gatewayHandler: (url: URL, init?: RequestInit) => {
                const headers = new Headers(init?.headers);
                if (url.pathname === '/api/stash-media/v1/ping') {
                    return Response.json({ ok: true, token: headers.get('cf-access-token') });
                }
                return Response.json({ error: 'not found' }, { status: 404 });
            },
        };

        const auth: AuthProvider = {
            kind: 'cloudflared',
            origin: 'https://jst.example.workers.dev',
            ledgerBaseUrl: 'https://jst.example.workers.dev/api/ledger',
            loginHint: 'Run "hearthlog mcp login --site jst".',
            getHeaders: async () => ({ 'cf-access-token': 'write-token' }),
            status: async () => ({
                kind: 'cloudflared',
                authenticated: !ledgerState.authExpired,
                origin: 'https://jst.example.workers.dev',
                email: 'owner@example.com',
            }),
        };

        const engine = new McpSyncEngine({
            site: {
                siteId: 'jst',
                title: 'jst',
                features: ['calendar'],
                dynamicEntities: false,
            },
            auth,
            dbPath,
            ttlSeconds: 30,
            fetcher: createMockLedgerFetch(ledgerState),
        });

        const writeModule = defineMcpModule({
            namespace: 'cal',
            tools: [
                defineMcpTool({
                    name: 'save',
                    description: 'Create or update a calendar event.',
                    inputSchema: Type.Object({
                        id: Type.String(),
                        title: Type.String(),
                        eventDate: Type.Optional(Type.String()),
                        kind: Type.Union([Type.Literal('add'), Type.Literal('update'), Type.Literal('remove')]),
                        dryRun: Type.Optional(Type.Boolean()),
                    }),
                    readOnly: false,
                    destructiveHint: true,
                    async execute(input, ctx) {
                        if (input.kind === 'add') {
                            return ctx.commitEvents(
                                [
                                    {
                                        type: 'CALENDAR_EVENT_ADDED',
                                        payload: {
                                            id: input.id,
                                            title: input.title,
                                            eventDate: input.eventDate ?? '2026-12-10',
                                            startTime: '',
                                            notes: 'initial',
                                            pinned: false,
                                        },
                                    },
                                ],
                                { dryRun: input.dryRun, label: `Add ${input.title}` },
                            );
                        }
                        if (input.kind === 'update') {
                            return ctx.commitEvents(
                                [
                                    {
                                        type: 'CALENDAR_EVENT_UPDATED',
                                        payload: { id: input.id, title: input.title, notes: 'edited' },
                                    },
                                ],
                                { dryRun: input.dryRun, label: `Update ${input.title}` },
                            );
                        }
                        return ctx.commitEvents(
                            [{ type: 'CALENDAR_EVENT_REMOVED', payload: { id: input.id } }],
                            { dryRun: input.dryRun, label: `Remove ${input.id}` },
                        );
                    },
                }),
                defineMcpTool({
                    name: 'ping_gateway',
                    description: 'Ping site gateway.',
                    inputSchema: Type.Object({ path: Type.String() }),
                    async execute(input, ctx) {
                        const res = await ctx.gatewayFetch(input.path);
                        return res.json();
                    },
                }),
            ],
        });

        try {
            const readTools = buildToolRegistry({ engine, moduleMcpModules: [writeModule], mode: 'read' });
            expect(readTools.has('hearthlog_undo')).toBe(false);
            expect(readTools.has('cal_save')).toBe(false);
            expect(readTools.has('cal_ping_gateway')).toBe(true);

            const writeTools = buildToolRegistry({ engine, moduleMcpModules: [writeModule], mode: 'write' });
            expect(writeTools.has('hearthlog_undo')).toBe(true);
            expect(writeTools.get('hearthlog_undo')!.destructiveHint).toBe(true);
            expect(writeTools.get('cal_save')!.destructiveHint).toBe(true);

            await engine.ensureSynced({ logId: 'log-main', force: true });

            // gatewayFetch works for /api/* and blocks non-/api/* paths.
            const ping = (await writeTools.get('cal_ping_gateway')!.run({ path: '/api/stash-media/v1/ping', logId: 'log-main' })) as {
                data: { ok: boolean; token: string };
            };
            expect(ping.data).toEqual({ ok: true, token: 'write-token' });
            await expect(
                writeTools.get('cal_ping_gateway')!.run({ path: 'https://evil.example/api/x', logId: 'log-main' }),
            ).rejects.toThrow(/site-relative/i);

            // dryRun validates and previews without committing.
            const dryRes = (await writeTools.get('cal_save')!.run({
                id: 'e-1',
                title: 'Dentist',
                kind: 'add',
                dryRun: true,
                logId: 'log-main',
            })) as { data: { dryRun: boolean; committed: boolean; eventCount: number } };
            expect(dryRes.data.dryRun).toBe(true);
            expect(dryRes.data.committed).toBe(false);
            expect(ledgerState.eventsByLog['log-main']!.length).toBe(0);

            // Real add commits, materializes locally, and records undo snapshot.
            const addRes = (await writeTools.get('cal_save')!.run({
                id: 'e-1',
                title: 'Dentist',
                kind: 'add',
                logId: 'log-main',
            })) as { data: { committed: boolean; actionId: string; headVersion: number } };
            expect(addRes.data.committed).toBe(true);
            expect(addRes.data.headVersion).toBe(1);

            const afterAdd = (await writeTools.get('hearthlog_query')!.run({
                sql: 'SELECT id, title, notes FROM calendar_events',
                logId: 'log-main',
            })) as { rows: Array<{ id: string; title: string; notes: string }> };
            expect(afterAdd.rows).toEqual([{ id: 'e-1', title: 'Dentist', notes: 'initial' }]);

            // Update -> undo restores previous title & notes.
            await writeTools.get('cal_save')!.run({
                id: 'e-1',
                title: 'Dentist Moved',
                kind: 'update',
                logId: 'log-main',
            });
            const afterUpdate = (await writeTools.get('hearthlog_query')!.run({
                sql: 'SELECT title, notes FROM calendar_events WHERE id = ?',
                params: ['e-1'],
                logId: 'log-main',
            })) as { rows: Array<{ title: string; notes: string }> };
            expect(afterUpdate.rows).toEqual([{ title: 'Dentist Moved', notes: 'edited' }]);

            const undoUpdate = (await writeTools.get('hearthlog_undo')!.run({ logId: 'log-main' })) as {
                committed: boolean;
                source: string;
            };
            expect(undoUpdate.committed).toBe(true);
            expect(undoUpdate.source).toBe('mcp_undo_log');

            const afterUndoUpdate = (await writeTools.get('hearthlog_query')!.run({
                sql: 'SELECT title, notes FROM calendar_events WHERE id = ?',
                params: ['e-1'],
                logId: 'log-main',
            })) as { rows: Array<{ title: string; notes: string }> };
            expect(afterUndoUpdate.rows).toEqual([{ title: 'Dentist', notes: 'initial' }]);

            // Remove -> undo resurrects the record with prior fields.
            await writeTools.get('cal_save')!.run({
                id: 'e-1',
                title: 'Dentist',
                kind: 'remove',
                logId: 'log-main',
            });
            const afterRemove = (await writeTools.get('hearthlog_query')!.run({
                sql: 'SELECT id FROM calendar_events',
                logId: 'log-main',
            })) as { rows: Array<{ id: string }> };
            expect(afterRemove.rows).toEqual([]);

            await writeTools.get('hearthlog_undo')!.run({ logId: 'log-main' });
            const afterUndoRemove = (await writeTools.get('hearthlog_query')!.run({
                sql: 'SELECT id, title, notes FROM calendar_events',
                logId: 'log-main',
            })) as { rows: Array<{ id: string; title: string; notes: string }> };
            expect(afterUndoRemove.rows).toEqual([{ id: 'e-1', title: 'Dentist', notes: 'initial' }]);

            // Undo the original add -> removes the row cleanly.
            await writeTools.get('hearthlog_undo')!.run({ actionId: addRes.data.actionId, logId: 'log-main' });
            const afterUndoAdd = (await writeTools.get('hearthlog_query')!.run({
                sql: 'SELECT id FROM calendar_events',
                logId: 'log-main',
            })) as { rows: Array<{ id: string }> };
            expect(afterUndoAdd.rows).toEqual([]);

            // Retired EVENT_TOMBSTONED and malformed payloads are rejected before reaching Ledger.
            await expect(
                engine.commitEvents({
                    logId: 'log-main',
                    events: [{ type: 'EVENT_TOMBSTONED', payload: { eventId: 'x' } }],
                }),
            ).rejects.toThrow(/retired/i);
            await expect(
                engine.commitEvents({
                    logId: 'log-main',
                    events: [{ type: 'CALENDAR_EVENT_ADDED', payload: { id: 'bad', title: '', eventDate: '2026-12-10' } }],
                }),
            ).rejects.toThrow(/requires title/i);
        } finally {
            await engine.close();
        }
    });
});
