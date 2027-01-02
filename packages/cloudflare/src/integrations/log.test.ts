import { describe, expect, it, vi } from 'vitest';
import { handleIntegrationRequest, type IntegrationsEnv } from './index';

// The development site installs no module, so two modules with a record each are added to the generated catalog here.
vi.mock('../../../../dev/.generated/src/modules.generated.ts', async (original) => ({
    ...(await original<Record<string, unknown>>()),
    MODULE_FEATURES: [
        { id: 'library', module: 'test.library' },
        { id: 'shelves', module: 'test.library' },
        { id: 'money', module: 'test.money' },
    ],
    MODULE_INTEGRATION_KINDS: [{ kind: 'runner', feature: 'library', log: true }, { kind: 'bank', feature: 'money' }],
    MODULE_ENTITY_DEFINITIONS: [
        { name: 'library_book', feature: 'library', table: 'library_books', fields: [{ name: 'title', type: 'string' }] },
        { name: 'library_shelf', feature: 'shelves', table: 'library_shelves', eventPrefix: 'SHELF_', fields: [] },
        { name: 'payment', feature: 'money', table: 'payments', fields: [] },
    ],
}));

const LOG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', OTHER_LOG = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const APP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', BOOK = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const RUNNER = 'runner-client.access', BANK = 'bank-client.access';

function site(answer: (request: Request) => Response = () => Response.json({ ok: true })) {
    const asked: Array<{ method: string; url: string; actor: string | null; token: string | null; body: unknown }> = [];
    const env = {
        LEDGER_AUTH_TOKEN: 'app-token',
        INTEGRATIONS: JSON.stringify([
            { id: 'mac', kind: 'runner', logId: LOG, clientId: RUNNER },
            { id: 'bank-mail', kind: 'bank', logId: OTHER_LOG, clientId: BANK },
        ]),
        LEDGER: {
            fetch: async (request: Request) => {
                const body = request.method === 'GET' ? null : await request.json();
                asked.push({ method: request.method, url: request.url, actor: request.headers.get('X-Ledger-Actor'), token: request.headers.get('Authorization'), body });
                return answer(request);
            },
        },
    } as unknown as IntegrationsEnv;
    const call = (path: string, init: RequestInit = {}, clientId = RUNNER) =>
        handleIntegrationRequest(new Request(`https://site.example/api/integrations/v1/${path}`, init), env, [], async () => ({ clientId }));
    const add = (events: unknown, clientId = RUNNER, path = 'mac/runner/log/events') =>
        call(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: BOOK, events }) }, clientId);
    return { asked, call, add, env };
}
const event = (type = 'LIBRARY_BOOK_ADDED', entityId = `library_book:${BOOK}`, payload: unknown = { id: BOOK, title: 'One' }) =>
    ({ id: APP, type, entityId, timestamp: 1, payload });
const code = async (response: Response) => [response.status, (await response.json() as { code: string }).code];

describe('an integration that reads its log', () => {
    it('reads only the log the site names, with the parameters it knows', async () => {
        const f = site();
        for (const path of ['log', 'log/events?afterVersion=5&limit=512&logId=other', 'log/maintenance', 'log/checkpoint?page=2&form=x']) {
            const response = await f.call(`mac/runner/${path}`);
            expect(response.status).toBe(200);
            expect(response.headers.get('Cache-Control')).toBe('no-store');
        }
        expect(f.asked.map((request) => request.url)).toEqual([
            `https://ledger.internal/logs/${LOG}`,
            `https://ledger.internal/logs/${LOG}/events?afterVersion=5&limit=512`,
            `https://ledger.internal/logs/${LOG}/maintenance`,
            `https://ledger.internal/logs/${LOG}/checkpoint?page=2`,
        ]);
        expect(f.asked.every((request) => request.method === 'GET' && request.token === 'Bearer app-token')).toBe(true);
    });

    it('learns the application and what its Ledger can do, not who the site is to Ledger', async () => {
        const f = site(() => Response.json({ appId: APP, principalId: OTHER_LOG, capabilities: ['snapshot-baseline-v1'] }));
        expect(await (await f.call('mac/runner/log/session')).json()).toEqual({ appId: APP, capabilities: ['snapshot-baseline-v1'] });
    });

    it('hands on an answer of Ledger as it is, failures too', async () => {
        const f = site(() => Response.json({ code: 'log_not_found' }, { status: 404 }));
        expect(await code(await f.call('mac/runner/log'))).toEqual([404, 'log_not_found']);
    });

    it('refuses every other part, method and integration', async () => {
        const f = site();
        for (const path of ['log/forks', 'log/visibility', 'log/events/socket', 'log/constructor', `log/${LOG}`, 'log/']) {
            expect((await f.call(`mac/runner/${path}`)).status, path).toBe(404);
        }
        for (const [path, method] of [['log', 'DELETE'], ['log', 'PUT'], ['log/maintenance', 'POST'], ['log/events', 'POST'], ['log/events', 'DELETE']]) {
            expect((await f.call(`mac/runner/${path}`, { method })).status, `${method} ${path}`).toBe(405);
        }
        expect((await f.call('bank-mail/bank/log')).status).toBe(404);
        expect((await f.call('mac/runner/log', {}, BANK)).status).toBe(404);
        expect((await f.call('mac/runner/log', { headers: { Origin: 'https://site.example' } })).status).toBe(403);
        expect(f.asked).toEqual([]);
    });

    it('is off for a kind that does not ask for it', async () => {
        const f = site();
        // `log` is an ordinary segment there: only PUT, and only for the kind's own handler.
        expect((await f.call('bank-mail/bank/log', {}, BANK)).status).toBe(405);
        expect((await f.call('bank-mail/bank/log/events', {}, BANK)).status).toBe(404);
        expect((await f.add([event('PAYMENT_ADDED', `payment:${BOOK}`)], BANK, 'bank-mail/bank/log/events')).status).toBe(404);
        expect(f.asked).toEqual([]);
    });
});

describe('an integration that adds events', () => {
    it('adds events of any feature of its module under its own name', async () => {
        const f = site();
        const events = [event(), event('SHELF_UPDATED', `library_shelf:${BOOK}`), event('LIBRARY_BOOK_REMOVED')];
        expect((await f.add(events)).status).toBe(200);
        expect(f.asked).toEqual([{ method: 'POST', url: `https://ledger.internal/logs/${LOG}/events`, actor: 'service:mac', token: 'Bearer app-token', body: { requestId: BOOK, events } }]);
    });

    it('passes on nothing but the request id and the events', async () => {
        const f = site();
        await f.call('mac/runner/log/events', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: BOOK, actionId: APP, expectedLogVersion: 0, events: [event()] }) });
        expect(Object.keys(f.asked[0]!.body as object)).toEqual(['requestId', 'events']);
    });

    it('refuses the whole request for one event of another module, the core, or no module', async () => {
        const f = site();
        for (const type of ['PAYMENT_ADDED', 'CALENDAR_EVENT_ADDED', 'EVENT_TOMBSTONED', 'EVENTS_EXCISED', 'WORKSPACE_RESTORED', 'ENTITY_TYPE_DEFINED', 'LIBRARY_BOOK_BURNED', 'constructor', 7]) {
            expect(await code(await f.add([event(), event(type as string)])), String(type)).toEqual([400, 'event_not_allowed']);
        }
        expect(f.asked).toEqual([]);
    });

    it('refuses an event about a record of another kind, so it cannot block that record', async () => {
        const f = site();
        for (const [entityId, payload] of [[`payment:${BOOK}`, { id: BOOK }], [`library_book:${APP}`, { id: BOOK }], [`library_book:${BOOK} `, { id: BOOK }], ['library_book:undefined', {}], [`library_book:${BOOK}`, null]] as const) {
            expect(await code(await f.add([event('LIBRARY_BOOK_ADDED', entityId, payload)])), entityId).toEqual([400, 'invalid_events']);
        }
        expect(await code(await f.add([]))).toEqual([400, 'invalid_events']);
        expect(await code(await f.add(Array(513).fill(event())))).toEqual([400, 'invalid_events']);
        expect(await code(await f.add('all'))).toEqual([400, 'invalid_events']);
        expect(f.asked).toEqual([]);
    });

    it('takes a larger message than other kinds, up to a limit', async () => {
        const f = site();
        const large = (length: number) => [event('LIBRARY_BOOK_ADDED', `library_book:${BOOK}`, { id: BOOK, title: 'x'.repeat(length) })];
        expect((await f.add(large(200_000))).status).toBe(200);
        expect(await code(await f.add(large(300_000)))).toEqual([413, 'body_too_large']);
        expect(await code(await f.add(large(2_000), BANK, 'bank-mail/bank/x'))).toEqual([413, 'body_too_large']);
    });
});
