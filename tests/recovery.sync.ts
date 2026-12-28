import { expect, test, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test';
import type { AppendEventsRequest, StoredEvent } from '../packages/runtime/src/ledger/types.js';

const logId = 'e2e00000-0000-4000-8000-000000000000';
const calendar = '/calendar?month=2026-10';
const day = '[data-calendar-day="2026-10-12"]';

async function ledger(context: BrowserContext) {
    const events: StoredEvent[] = [];
    const sockets: WebSocketRoute[] = [];
    const appends: AppendEventsRequest[] = [];
    const reads: number[] = [];
    const transport = { silent: false };
    const received = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await context.routeWebSocket('**/events/socket**', socket => {
        sockets.push(socket);
        if (!transport.silent) socket.send(JSON.stringify({ type: 'ready', headVersion: events.length }));
    });
    await context.route('**/api/ledger/**', async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname.endsWith('/session')) return route.fulfill({ json: { appId: 'test', principalId: 'owner', capabilities: [] } });
        if (url.pathname.endsWith('/logs')) return route.fulfill({ json: { logs: [{ id: logId, name: 'default', headVersion: events.length, lastUpdatedAt: null }] } });
        if (!url.pathname.endsWith('/events')) return route.fulfill({ status: 404, json: {} });
        if (request.method() === 'GET') {
            const cursor = Number(url.searchParams.get('afterVersion'));
            reads.push(cursor);
            return route.fulfill({ json: { events: events.slice(cursor) } });
        }
        const body = request.postDataJSON() as AppendEventsRequest;
        appends.push(body);
        if (appends.length === 1) {
            for (const event of body.events) events.push({ ...event, id: event.id!, version: events.length + 1, entityVersion: 1, timestamp: event.timestamp ?? 1 });
            received.resolve();
            await release.promise;
        }
        return route.fulfill({ json: { events, newVersion: events.length } });
    });
    return { events, sockets, appends, received, release, reads, transport };
}

async function open(page: Page) {
    await page.goto(calendar);
    await expect(page.locator(day)).toBeVisible();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('hearthlog:launch-history')!)[0].storage))
        .toMatch(/^opfs(-wl)?$/);
}

async function submit(page: Page) {
    await page.locator(day).getByRole('button', { name: /Add event on/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Add event' });
    await dialog.getByLabel('Event title').fill('Offline rehearsal');
    await dialog.getByRole('button', { name: 'Add event' }).click();
}

async function crashRenderer(page: Page) {
    const session = await page.context().newCDPSession(page);
    const crashed = page.waitForEvent('crash');
    // Chromium can tear down the target before the CDP request returns.
    void session.send('Page.crash').catch(() => undefined);
    await crashed;
    await page.close();
}

test('a durable offline save survives a lost append response and another tab takes the realtime lease', async ({ context, page }) => {
    const server = await ledger(context);
    await open(page);
    await expect.poll(() => server.sockets.length).toBe(1);
    await context.setOffline(true);
    await submit(page);
    // The day shows the title while it is typed; the form closes once the event is stored.
    await expect(page.getByRole('dialog', { name: 'Add event' })).toBeHidden();
    await expect(page.locator(day).getByText('Offline rehearsal')).toBeVisible();
    expect(server.appends).toHaveLength(0);
    await context.setOffline(false);
    await server.received.promise;
    await crashRenderer(page);
    server.release.resolve();
    const next = await context.newPage();
    await open(next);
    await expect(next.locator(day).getByText('Offline rehearsal')).toBeVisible();
    await expect.poll(() => server.sockets.length).toBeGreaterThan(1);
    await expect.poll(() => countRows(next)).toEqual({ raw: 1, projected: 1, pending: 0 });
    const count = server.sockets.length;
    const follower = await context.newPage();
    await open(follower);
    await expect(follower.locator(day).getByText('Offline rehearsal')).toBeVisible();
    await expect.poll(() => follower.evaluate(async () => (await navigator.locks.query()).pending?.some(lock => lock.name?.startsWith('stor:realtime:')))).toBe(true);
    expect(server.sockets).toHaveLength(count);
    await next.close();
    await expect.poll(() => server.sockets.length).toBe(count + 1);
    expect(server.events).toHaveLength(1);
    for (const request of server.appends) expect(request).toEqual(server.appends[0]);
});

// Vite exposes the actual SQLocal connection in development. Pause a transaction
// after SQLite has written its rows but before the JS caller can commit.
interface TestDatabase {
    sql(query: string): Promise<unknown[]>;
    beginTransaction(): Promise<{ query(statement: { sql: string }): Promise<unknown> }>;
}
type TestWindow = Window & { sqlocalDb: TestDatabase };

async function countRows(page: Page) {
    return page.evaluate(async () => {
        const db = (window as unknown as TestWindow).sqlocalDb;
        return (await db.sql(`SELECT (SELECT count(*) FROM raw_events) AS raw,
            (SELECT count(*) FROM calendar_events) AS projected,
            (SELECT count(*) FROM local_batches WHERE status != 'synced') AS pending`))[0];
    });
}

for (const table of ['raw_events', 'calendar_events']) {
    test(`a renderer crash during a write to ${table} rolls the entire save back`, async ({ page, context }) => {
        const server = await ledger(context);
        await open(page);
        await expect.poll(() => server.sockets.length).toBe(1);
        await page.evaluate(target => {
            const db = (window as unknown as TestWindow).sqlocalDb;
            const begin = db.beginTransaction.bind(db);
            db.beginTransaction = async () => {
                const tx = await begin();
                const run = tx.query.bind(tx);
                tx.query = async statement => {
                    const result = await run(statement);
                    if (/insert/i.test(statement.sql) && statement.sql.includes(target)) {
                        document.documentElement.dataset.interrupted = target;
                        await new Promise(() => {});
                    }
                    return result;
                };
                return tx;
            };
        }, table);
        await submit(page);
        await expect(page.locator('html')).toHaveAttribute('data-interrupted', table);
        await crashRenderer(page);
        const restored = await context.newPage();
        await open(restored);
        await expect.poll(() => countRows(restored)).toEqual({ raw: 0, projected: 0, pending: 0 });
        expect(server.appends).toHaveLength(0);
    });
}

test('a silent warm socket recovers over HTTP and keeps the original launch cursor', async ({ context, page }) => {
    const server = await ledger(context);
    const event = (v: number): StoredEvent => ({
        version: v, entityVersion: 1, timestamp: v, type: 'CALENDAR_EVENT_ADDED',
        entityId: `calendar_event:ce-${v}`, id: `event-${v}`,
        payload: { id: `ce-${v}`, title: `Replay ${v}`, eventDate: '2026-10-12' },
    });
    server.events.push(event(1));
    await open(page);
    await expect(page.locator(day).getByText('Replay 1')).toBeVisible();
    await expect.poll(() => server.sockets.length).toBe(1);
    server.transport.silent = true;
    server.events.push(event(2));
    await page.reload();
    await expect.poll(() => server.sockets.length).toBe(2);
    expect(server.reads).toEqual([0]);
    await expect(page.locator(day).getByText('Replay 2')).toBeVisible();
    expect(server.reads).toEqual([0, 1]);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('hearthlog:launch-history')!)[0]))
        .toMatchObject({ logVersionAtStart: 1, downloaded: 1, finished: true });
});
