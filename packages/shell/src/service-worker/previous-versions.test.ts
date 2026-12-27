import { describe, expect, it } from 'vitest';
import { expiredVersions, keepOutgoingVersion, matchPreviousVersion } from './previous-versions.js';

const origin = 'https://site.test';

function cacheStorage(): CacheStorage {
    const caches = new Map<string, Map<string, string>>();
    const url = (request: RequestInfo | URL) => new URL(request instanceof Request ? request.url : String(request), origin).href;
    const open = (name: string) => {
        const entries = caches.get(name) ?? new Map<string, string>();
        caches.set(name, entries);
        return {
            keys: async () => [...entries.keys()].map((key) => new Request(key)),
            match: async (request: RequestInfo | URL) => entries.has(url(request)) ? new Response(entries.get(url(request))) : undefined,
            put: async (request: RequestInfo | URL, response: Response) => { entries.set(url(request), await response.text()); },
        };
    };
    return {
        keys: async () => [...caches.keys()],
        has: async (name: string) => caches.has(name),
        delete: async (name: string) => caches.delete(name),
        open: async (name: string) => open(name),
    } as unknown as CacheStorage;
}

describe('previous app versions', () => {
    it('keeps only hashed files the new version does not have', async () => {
        const storage = cacheStorage();
        const precache = await storage.open('precache');
        for (const path of ['/_app/immutable/old.js', '/_app/immutable/shared.js', '/index.html']) {
            await precache.put(`${origin}${path}`, new Response(path));
        }
        await keepOutgoingVersion(storage, 'precache', new Set(['/_app/immutable/shared.js']));
        await storage.delete('precache');

        const read = async (path: string) => (await matchPreviousVersion(storage, new Request(`${origin}${path}`)))?.text();
        expect(await read('/_app/immutable/old.js')).toBe('/_app/immutable/old.js');
        expect(await read('/_app/immutable/shared.js')).toBeUndefined();
        expect(await read('/index.html')).toBeUndefined();
    });

    it('does nothing on a first install', async () => {
        const storage = cacheStorage();
        await keepOutgoingVersion(storage, 'precache', new Set());
        expect(await storage.keys()).toEqual([]);
    });

    it('drops old versions and leaves other caches alone', () => {
        const day = 24 * 60 * 60 * 1_000;
        const now = 100 * day;
        const name = (at: number) => `stor-previous-version-${at}`;
        expect(expiredVersions(['assets-cache', name(now - 4 * day), name(now - day)], now)).toEqual([name(now - 4 * day)]);
        expect(expiredVersions([name(now - 3), name(now - 2), name(now - 1)], now)).toEqual([name(now - 3)]);
    });
});
