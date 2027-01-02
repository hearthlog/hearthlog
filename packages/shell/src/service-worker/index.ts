/// <reference lib="webworker" />
// SvelteKit bundles this reserved entry as a module worker; the precache list
// comes from $app/manifest instead of a build-time Workbox injection.

import { version } from '$app/env';
import { assets, immutable, prerendered } from '$app/manifest';
import { self } from '$app/service-worker';
import { workerAssets } from 'virtual:worker-assets';
import { cacheNames, clientsClaim, type RouteHandlerCallback } from 'workbox-core';
import { ExpirationPlugin } from 'workbox-expiration';
import {
    cleanupOutdatedCaches,
    createHandlerBoundToURL,
    matchPrecache,
    precacheAndRoute,
} from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { CacheFirst, NetworkOnly } from 'workbox-strategies';

import { ACCESS_REAUTH_QUERY_PARAM } from '@hearthlog/runtime/access/session.js';
import { isLaunch, launchPage } from './launch-page.js';
import { bypassesWorker } from './media-requests.js';
import { PRECACHE_EXTRA_PATHS, precacheEntries } from './offline-bundle.js';
import { keepOutgoingVersion, matchPreviousVersion } from './previous-versions.js';

const APP_SHELL_URL = '/index.html';

self.skipWaiting();
clientsClaim();

// SQLite WASM spawns its OPFS async proxy as `sqlite3-opfs-async-proxy-<hash>.js?vfs=opfs` (or `opfs-wl`) and the
// proxy reads `vfs` from its own `location`. A response taken straight from the cache carries the cached URL, without
// the query, and a worker's `location` is its response's URL: the proxy then throws "Expecting vfs=opfs|opfs-wl", no
// OPFS VFS installs, and SQLocal silently opens an in-memory database, so every launch downloads and rebuilds
// everything. A new Response has no URL, so the worker keeps the request's. Registered before the precache route so it
// answers first.
const OPFS_PROXY_PATH = /\/sqlite3-opfs-async-proxy-[^/]+\.js$/;
registerRoute(
    ({ url, sameOrigin }) => sameOrigin && OPFS_PROXY_PATH.test(url.pathname),
    async ({ request, url }) => {
        const cached = await matchPrecache(url.pathname);
        if (!cached) return fetch(request);
        return new Response(await cached.blob(), { status: cached.status, statusText: cached.statusText, headers: cached.headers });
    },
);

// Registered before the precache route, which would answer `/` with the saved page.
registerRoute(
    ({ request, url, sameOrigin }) => sameOrigin && isLaunch(request, url),
    (options) => launchPage(() => fetch(options.request), () => appShell(options)),
);

const manifest = precacheManifest();
self.addEventListener('install', (event) => {
    event.waitUntil(keepOutgoingVersion(caches, cacheNames.precache, new Set(manifest.map(({ url }) => url))));
});

precacheAndRoute(manifest, {
    ignoreURLParametersMatching: [/^utm_/, /^fbclid$/],
});
const appShell = createHandlerBoundToURL(APP_SHELL_URL);
cleanupOutdatedCaches();

// Hashed build output is content-addressed; static files and prerendered pages
// are revisioned with the deployment version. The SPA fallback shell is added
// explicitly for offline navigation.
function precacheManifest() {
    const withRevision = (revision: string | null) => ({ path }: { path: string }) => ({ path, revision });
    return precacheEntries([
        ...immutable.map(withRevision(null)),
        ...workerAssets.map(withRevision(null)),
        ...assets.map(withRevision(version)),
        ...prerendered.map(withRevision(version)),
        ...PRECACHE_EXTRA_PATHS.map((path) => ({ path, revision: version })),
    ], import.meta.env.VITE_STOR_TENANT);
}

const navigationHandler: RouteHandlerCallback = async (options) => {
    try {
        return await fetch(options.request);
    } catch {
        return appShell(options);
    }
};

registerRoute(new NavigationRoute(navigationHandler, {
    // Cloudflare Access login/logout must always reach the edge. Serving a
    // cached shell (or an offline fallback) for /cdn-cgi/* leaves the user
    // on a dead session with a logout button that appears to do nothing.
    // Recovery navigations are excluded for the same reason: they must reach
    // the edge, and the browser has to follow Access's cross-origin login
    // redirect natively instead of the route replaying a redirected response.
    denylist: [
        /\/api\//,
        /\/logs\/.*\/events\/stream/,
        /\/cdn-cgi\//,
        new RegExp(`[?&]${ACCESS_REAUTH_QUERY_PARAM}=`),
    ],
}));

const immutableAssetStrategy = new CacheFirst({
    cacheName: 'assets-cache',
    plugins: [
        {
            cacheWillUpdate: async ({ response }: { response: Response }) =>
                response.ok && !isHtmlResponse(response) ? response : null,
        },
        new ExpirationPlugin({
            maxEntries: 200,
            maxAgeSeconds: 60 * 60 * 24 * 90,
            purgeOnQuotaError: true,
        }),
    ],
});

registerRoute(
    ({ url, sameOrigin }) => sameOrigin && url.pathname.startsWith('/_app/immutable/'),
    async (options) => {
        const previous = await matchPreviousVersion(caches, options.request);
        if (previous) return previous;
        const response = await immutableAssetStrategy.handle(options);
        if (!isHtmlResponse(response)) return response;
        return new Response('Not found', {
            status: 404,
            headers: {
                'Cache-Control': 'no-store',
                'Content-Type': 'text/plain; charset=utf-8',
                'X-Content-Type-Options': 'nosniff',
            },
        });
    },
);

registerRoute(
    // Video/audio streams and range reads are left unrouted (see media-requests.ts),
    // so the browser fetches them natively and seeking works in WebKit.
    ({ url, sameOrigin, request }) => sameOrigin && url.pathname.startsWith('/api/') && !bypassesWorker(request),
    // Local SQLite plus the app shell provide offline operation. Caching a
    // protected API response risks retaining an Access login page as data.
    new NetworkOnly(),
);

function isHtmlResponse(response: Response): boolean {
    return response.headers.get('Content-Type')?.toLowerCase().includes('text/html') ?? false;
}
