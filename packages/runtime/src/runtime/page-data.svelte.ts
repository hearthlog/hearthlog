import type { LoadEvent } from '@sveltejs/kit';
import { get } from 'svelte/store';
import { workspaceReadiness } from '@hearthlog/ui/state/readiness.js';
import { recordTiming, measurementMetadata, getNavigationTiming } from '../utils/perf.js';
import type { WorkspaceTicket } from './workspace.js';

type RouteEvent = Pick<LoadEvent, 'url' | 'params' | 'depends' | 'parent'>;
export type PagePublisher<T> = (update: Partial<T>, region?: string) => void;
type Measurement = { cached: boolean; id: string; navigationId: string; kind: 'startup' | 'navigation' | 'refresh'; start: number; finish: () => void };
const pendingRenders = new Set<Promise<void>>();
let activeResource: PageResource<any> | undefined;
let hasRenderedPage = false;

/**
 * Recently visited pages, most recent last. Going back to one shows its last data at once while it loads again in
 * the background. An entry leaves when a change it may show is applied (see `forgetChangedPages`), when the workspace
 * (tenant and log) changes, or when it is the oldest of more than `RECENT_PAGE_LIMIT`.
 */
const RECENT_PAGE_LIMIT = 8;
const recentPages = new Map<string, PageResource<any>>();
let recentScope: string | undefined;

function recentPage<T>(key: string, create: () => PageResource<T>): PageResource<T> {
    const scope = get(workspaceReadiness).key;
    if (recentScope !== scope) {
        recentPages.clear();
        recentScope = scope;
    }
    const resource = (recentPages.get(key) as PageResource<T> | undefined) ?? create();
    // Re-insert so iteration order stays least recent first.
    recentPages.delete(key);
    recentPages.set(key, resource);
    while (recentPages.size > RECENT_PAGE_LIMIT) {
        const oldest = recentPages.keys().next().value!;
        recentPages.delete(oldest);
    }
    return resource;
}

/**
 * Forget recently visited pages other than the open one that may show these refresh keys, or all of them for `'all'`.
 * The open page reloads through SvelteKit's own invalidation.
 */
export function forgetChangedPages(affects: (route: string, dependencies?: ReadonlySet<string>) => boolean): void {
    for (const [key, resource] of recentPages) {
        if (resource !== activeResource && affects(resource.route, resource.dependencies)) recentPages.delete(key);
    }
}

// Module loaders call depends() before deferPage. Keep the actual keys for this
// invocation (including feature flags) without mutating SvelteKit's load event.
const dependencies = new WeakMap<object, Set<string>>();
export function trackPageDependencies<E extends object, R>(load: (event: E) => R) {
    return (event: E & Pick<LoadEvent, 'depends'>): R => {
        const keys = new Set<string>();
        const tracked: E = Object.create(event, {
            depends: { value: (...targets: Parameters<LoadEvent['depends']>) => {
                event.depends(...targets);
                for (const target of targets) if (target.startsWith('app:')) keys.add(target);
            } },
        });
        dependencies.set(tracked, keys);
        return load(tracked);
    };
}

export class PageResource<T> {
    dependencies?: ReadonlySet<string>;
    #firstPaint = '';
    get hasContent(): boolean {
        return this.usable || (this.#readiness.ready && this.#partialScope === this.#readiness.key && this.#regions.size > 0);
    }

    value = $state.raw<T>();
    error = $state.raw<unknown>(null);
    pending = $state(true);
    revision = $state(0);
    scope = $state('');
    promise!: Promise<T>;
    measurement = $state.raw<Measurement>(undefined!);
    #request = 0;
    #recordedMeasurement = '';
    #readiness = $state(get(workspaceReadiness));
    #unsubscribe?: () => void;
    #partial = $state.raw<Partial<T>>({});
    #partialScope = $state('');
    #regions = $state.raw(new Set<string>());

    constructor(public key: string, readonly route: string, readonly initial: T, readonly requiresWorkspace = true) {}

    get usable(): boolean {
        return this.value !== undefined && (!this.requiresWorkspace || (this.#readiness.ready && this.scope === this.#readiness.key));
    }
    get data(): T {
        if (this.usable) return this.value!;
        return this.#readiness.ready && this.#partialScope === this.#readiness.key
            ? { ...this.initial, ...this.#partial } : this.initial;
    }
    get loading(): boolean { return !this.usable; }
    get refreshing(): boolean { return this.usable && this.pending; }
    isRegionLoading(region: string): boolean {
        return !this.usable && !(this.#readiness.ready && this.#partialScope === this.#readiness.key && this.#regions.has(region));
    }

    attach(): () => void {
        this.#unsubscribe?.();
        this.#unsubscribe = workspaceReadiness.subscribe((state) => this.#readiness = state);
        return () => {
            this.#unsubscribe?.();
            this.measurement.finish();
        };
    }

    load(callback: (publish: PagePublisher<T>) => Promise<T>, revisiting = false): void {
        const request = ++this.#request;
        this.measurement?.finish();
        let finish!: () => void;
        const rendered = new Promise<void>((resolve) => finish = resolve);
        pendingRenders.add(rendered);
        void rendered.then(() => pendingRenders.delete(rendered));
        const navigation = getNavigationTiming();
        const cached = revisiting && this.value !== undefined;
        const kind = !revisiting && this.value !== undefined ? 'refresh' : navigation.start || hasRenderedPage ? 'navigation' : 'startup';
        this.measurement = {
            cached, id: crypto.randomUUID(),
            navigationId: navigation.id,
            kind,
            start: kind === 'startup' ? 0 : kind === 'navigation' ? navigation.start || performance.now() : performance.now(),
            finish,
        };
        this.pending = true;
        this.error = null;
        this.#partial = {};
        this.#regions = new Set();
        this.promise = callback((update, region) => {
            if (request !== this.#request || activeResource !== this) return;
            this.#partialScope = get(workspaceReadiness).key;
            this.#partial = { ...this.#partial, ...update };
            if (region) this.#regions = new Set([...this.#regions, region]);
        }).then((value) => {
            if (request !== this.#request || activeResource !== this) return value;
            this.scope = get(workspaceReadiness).key;
            if (this.requiresWorkspace) {
                const key = `${this.scope}:${this.route}`;
                // The initial route can start before bootstrap resolves the workspace.
                // Keep its completed resource under the resolved key for Back.
                if (this.key !== key) {
                    recentPages.delete(this.key);
                    this.key = key;
                    recentPage(key, () => this);
                }
            }
            this.value = value;
            this.pending = false;
            this.revision += 1;
            return value;
        }).catch((error) => {
            if (request === this.#request) {
                this.error = error;
                this.pending = false;
                finish();
            }
            throw error;
        });
        void this.promise.catch(() => undefined);
    }

    firstPaint(measurement: Measurement): void {
        if (measurement !== this.measurement || this.error || !this.hasContent || this.#firstPaint === measurement.id) return;
        this.#firstPaint = measurement.id;
        recordTiming(measurement.kind === 'startup' ? 'startup' : 'ui', 'firstUsefulPaint', performance.now() - measurement.start, {
            ...measurementMetadata(), baselineMetric: 'firstUsefulPaint', route: this.route,
            navigationId: measurement.navigationId, loadId: measurement.id,
            kind: measurement.cached ? 'cached navigation' : measurement.kind,
            region: measurement.cached ? undefined : this.#regions.values().next().value, cached: measurement.cached,
        });
    }

    rendered(measurement: Measurement): void {
        if (measurement !== this.measurement || this.pending || !this.usable || this.error || this.#recordedMeasurement === measurement.id) return;
        this.#recordedMeasurement = measurement.id;
        recordTiming(measurement.kind === 'startup' ? 'startup' : 'ui', 'pageContentReady', performance.now() - measurement.start, {
            ...measurementMetadata(), baselineMetric: 'pageContentReady', route: this.route,
            navigationId: measurement.navigationId, loadId: measurement.id, kind: measurement.kind, outcome: 'success',
        });
        hasRenderedPage = true;
        measurement.finish();
    }
}

/** Load functions finish immediately; only their resource waits for local data. */
export function deferPage<T>(event: RouteEvent, initial: NoInfer<T>, loader: (publish: PagePublisher<NoInfer<T>>) => Promise<T>): { pageResource: PageResource<T> } {
    // Snapshot tracked URL properties before deferring work. Action-only queries
    // must not discard a loaded page or an open drawer.
    const url = new URL(event.url.href);
    for (const key of [...url.searchParams.keys()]) {
        if (key.startsWith('new')) url.searchParams.delete(key);
    }
    const route = `${url.pathname}${url.search}`;
    const key = `${get(workspaceReadiness).key}:${route}`;
    const revisiting = activeResource?.key !== key;
    if (revisiting) {
        activeResource?.measurement?.finish();
        activeResource = recentPage(key, () => new PageResource<T>(key, route, initial));
    }
    const resource = activeResource as PageResource<T>;
    resource.dependencies = dependencies.get(event);
    // parent() itself is immediate; never await the parent's deferred payload
    // before returning from a load function.
    const parent = event.parent() as Promise<{ workspace: WorkspaceTicket }>;
    resource.load(async (publish) => {
        const data = await parent;
        await data.workspace.ready;
        const scope = get(workspaceReadiness).key;
        const result = await loader((update, region) => {
            if (scope === get(workspaceReadiness).key) publish(update, region);
        });
        if (scope !== get(workspaceReadiness).key) throw new DOMException('Workspace changed', 'AbortError');
        return result;
    }, revisiting);
    return { pageResource: resource };
}

/** Wait for data AND its visible consumer, rather than merely invalidate(). */
export async function waitForPageUpdates(): Promise<void> {
    while (pendingRenders.size) await Promise.all([...pendingRenders]);
    if (activeResource?.error) throw activeResource.error;
}

export { providePageResource } from '@hearthlog/ui/state/page-context.js';

export function deferLocalPage<T>(url: URL, initial: NoInfer<T>, loader: () => Promise<T>): { pageResource: PageResource<T> } {
    const route = `${url.pathname}${url.search}`;
    const key = `local:${route}`;
    const revisiting = activeResource?.key !== key;
    if (revisiting) {
        activeResource?.measurement?.finish();
        activeResource = recentPage(key, () => new PageResource<T>(key, route, initial, false));
    }
    const resource = activeResource as PageResource<T>;
    resource.load(loader, revisiting);
    return { pageResource: resource };
}
