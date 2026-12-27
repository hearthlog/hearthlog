/**
 * Keeps the files of the version being replaced.
 *
 * A new worker takes over at once and drops its predecessor's precache, and the server only has the new build. A page
 * still running the old version would then fail to open any page whose code it had not loaded yet. The hashed files
 * that only the old version used are therefore moved aside, and served until every such page is long gone.
 */
const PREFIX = 'stor-previous-version-';
const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1_000;
const MAX_VERSIONS = 3;
const IMMUTABLE = '/_app/immutable/';

/** The kept caches to delete, given their names and that one more is about to be added. */
export function expiredVersions(names: readonly string[], now: number): string[] {
    const kept = names
        .filter((name) => name.startsWith(PREFIX))
        .map((name) => ({ name, at: Number(name.slice(PREFIX.length)) }))
        .sort((a, b) => b.at - a.at);
    return kept.filter(({ at }, index) => index >= MAX_VERSIONS - 1 || !(now - at < MAX_AGE_MS)).map(({ name }) => name);
}

/** Call while installing, before the outgoing precache is cleaned up. Never fails the install: the copy is a courtesy. */
export async function keepOutgoingVersion(storage: CacheStorage, precacheName: string, current: ReadonlySet<string>): Promise<void> {
    try {
        const now = Date.now();
        await Promise.all(expiredVersions(await storage.keys(), now).map((name) => storage.delete(name)));
        if (!await storage.has(precacheName)) return;
        const precache = await storage.open(precacheName);
        const outgoing = (await precache.keys()).filter(({ url }) => {
            const { pathname } = new URL(url);
            return pathname.startsWith(IMMUTABLE) && !current.has(pathname);
        });
        if (!outgoing.length) return;
        const kept = await storage.open(`${PREFIX}${now}`);
        for (const request of outgoing) {
            const response = await precache.match(request);
            if (response) await kept.put(request, response);
        }
    } catch (error) {
        console.warn('[PWA] Could not keep the previous version:', error);
    }
}

export async function matchPreviousVersion(storage: CacheStorage, request: Request): Promise<Response | undefined> {
    for (const name of await storage.keys()) {
        if (!name.startsWith(PREFIX)) continue;
        const response = await (await storage.open(name)).match(request, { ignoreVary: true });
        if (response) return response;
    }
    return undefined;
}
