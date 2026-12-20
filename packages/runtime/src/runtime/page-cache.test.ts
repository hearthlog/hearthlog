import { describe, expect, it } from 'vitest';
import { deferLocalPage, forgetChangedPages } from './page-data.svelte.js';

const open = (path: string, value: string) => {
    const { pageResource } = deferLocalPage(new URL(`http://local${path}`), '', async () => value);
    return pageResource;
};

describe('recently visited pages', () => {
    it('comes back to a page with the resource that holds its last data', async () => {
        const first = open('/finance', 'finance 1');
        await first.promise;
        open('/stash', 'stash');
        const again = open('/finance', 'finance 2');
        expect(again).toBe(first);
        expect(again.value).toBe('finance 1');
        await again.promise;
        expect(again.value).toBe('finance 2');
    });

    it('forgets pages that show a change, but never the open one', async () => {
        const finance = open('/finance', 'finance');
        await finance.promise;
        const stash = open('/stash', 'stash');
        await stash.promise;
        forgetChangedPages((route) => route.startsWith('/finance') || route.startsWith('/stash'));
        expect(open('/stash', 'stash')).toBe(stash);
        expect(open('/finance', 'finance')).not.toBe(finance);
    });

    it('keeps at most eight pages, dropping the least recent', async () => {
        const first = open('/page-0', '0');
        for (let index = 1; index <= 8; index += 1) open(`/page-${index}`, String(index));
        expect(open('/page-0', '0')).not.toBe(first);
        const recent = open('/page-8', '8');
        open('/page-x', 'x');
        expect(open('/page-8', '8')).toBe(recent);
    });
});

it('records each module loader’s actual dependencies without replacing the router callback', async () => {
    const { deferPage, trackPageDependencies } = await import('./page-data.svelte.js');
    const seen: string[] = [];
    type Event = Parameters<typeof deferPage>[0];
    const load = trackPageDependencies((event: Event) => {
        event.depends('app:foods');
        if (event.url.search) event.depends('app:calories');
        return deferPage(event, '', async () => 'ready');
    });
    const event = {
        url: new URL('http://local/foods?more'), params: {},
        depends: (...keys: string[]) => { seen.push(...keys); },
        parent: async () => ({ workspace: { ready: Promise.resolve() } }),
    };
    const first = load(event).pageResource;
    await first.promise;
    expect([...first.dependencies!]).toEqual(['app:foods', 'app:calories']);
    const second = load({ ...event, url: new URL('http://local/foods') }).pageResource;
    await second.promise;
    expect([...second.dependencies!]).toEqual(['app:foods']);
    expect(seen).toEqual(['app:foods', 'app:calories', 'app:foods']);
    expect(load(event).pageResource.measurement.cached).toBe(true);
});
