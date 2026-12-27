<script lang="ts">
    import { onMount, tick, untrack } from "svelte";
    import { MediaQuery } from "svelte/reactivity";
    import { page } from "$app/state";
    import { arrive, cancelArrival, headerText } from '../../components/layout/page-motion.js';
    import { foldSidebar, stopFold } from '../../components/layout/sidebar-motion.js';
    import { stopMotion } from '@hearthlog/ui/utils/motion.js';
    import { trackJoints } from '@hearthlog/ui/utils/joined-surfaces.js';
    import { trackOrigins } from '@hearthlog/ui/utils/surface-motion.js';
    import { goto, beforeNavigate, onNavigate } from "$app/navigation";
    import { installShortcuts } from "@hearthlog/shell/components/layout/shortcuts.js";
    import { eventLogFilename } from "@hearthlog/runtime/store/event-log.svelte.js";
    import {
        syncStatus,
        getSyncPhase,
    } from "@hearthlog/runtime/store/sync.svelte.js";
    import { localStoreStatus } from "@hearthlog/runtime/store/local-store.svelte.js";
    import { logs } from "@hearthlog/runtime/store/logs.svelte.js";
    import NavBar from "@hearthlog/shell/components/layout/NavBar.svelte";
    import LastChangeBar from "@hearthlog/shell/components/layout/LastChangeBar.svelte";
    import { SIDEBAR_WIDTH_KEY, readSidebarWidth } from "@hearthlog/shell/components/layout/sidebar-size.js";
    import LogCreateDrawer from "@hearthlog/shell/components/layout/LogCreateDrawer.svelte";
    import ShortcutsDialog from "@hearthlog/shell/components/layout/ShortcutsDialog.svelte";
    import Drawer from "@hearthlog/ui/components/Drawer.svelte";
    import DataPlaceholder from "@hearthlog/ui/components/data/DataPlaceholder.svelte";
    import NotificationCenter from "@hearthlog/ui/components/NotificationCenter.svelte";
    import Announcer from "@hearthlog/ui/components/Announcer.svelte";
    import MovedBanner from "@hearthlog/shell/components/layout/MovedBanner.svelte";
    import { notify } from "@hearthlog/ui/state/notifications.svelte.js";
    import { scrollEdge } from "@hearthlog/ui/utils/scroll-edge.js";
    import { recordTiming, measurementMetadata, beginNavigationTiming } from "@hearthlog/runtime/utils/perf.js";
    import { workspaceReadiness, workspaceIsReady } from "@hearthlog/ui/state/readiness.js";
    import ErrorPage from "../error/ErrorPage.svelte";
    import { offlineReadiness } from "@hearthlog/runtime/store/offline-readiness.svelte.js";
    import { featureForPath, ENTITIES_PATH } from "@hearthlog/contracts/features/registry";
    import { attention } from "@hearthlog/runtime/store/attention.svelte.js";
    import { isFeatureEnabled, tenant } from "@hearthlog/contracts/tenant/config";
    import { calendarAttention } from "@hearthlog/shell/components/calendar/calendar-attention.js";
    import { createAndActivateLog } from "@hearthlog/runtime/log-management.js";
    import {
        isLocalDevelopmentHostname,
        loadCurrentUserEmail,
        LOCAL_USER_EMAIL,
    } from "@hearthlog/runtime/access/user-session.js";
    import { accessSessionState } from "@hearthlog/runtime/store/sync.svelte.js";
    import { retryAccessReauthentication } from "@hearthlog/runtime/access/session.js";
    import { initializeAppearance } from "@hearthlog/runtime/theme/appearance.svelte.js";
    import { rememberSection } from '@hearthlog/runtime/runtime/start-page.js';
    import { startWorkspaceClock } from '@hearthlog/runtime/runtime/clock.js';
    import { startAppUpdates, updateOnPageChange } from '@hearthlog/runtime/pwa/app-update.svelte.js';
    import { startNativeShell } from '@hearthlog/runtime/native/shell.svelte.js';
    import { startWorkspaceSync } from './workspace-sync.js';
    import { switchLog } from './switch-log.js';
    import { MODULE_ROUTES } from '#generated/modules';
    import { matchesPattern } from '@hearthlog/contracts/features/route-patterns';

    type SyncIssuesDrawerComponent =
        typeof import("@hearthlog/shell/components/sync/SyncIssuesDrawer.svelte").default;

    /** `startup` is the tenant's composed modules: the host imports them and passes them in. */
    const { data, children, startup }: { data: any; children: import("svelte").Snippet; startup: { attentionContributions: Parameters<typeof attention.configure>[0]; startModules: () => (() => void) | void } } = $props();

    let startupSlow = $state(false);
    $effect(() => {
        if ($workspaceReadiness.ready || $workspaceReadiness.error) { startupSlow = false; return; }
        const timer = setTimeout(() => startupSlow = true, 8000);
        return () => clearTimeout(timer);
    });

    let hasRecordedFirstContentfulPaintBaseline = false;
    let hasRecordedShellInteractiveBaseline = false;
    let hasRecordedFirstSyncCompleteBaseline = false;
    let lastNotifiedSyncError = "";
    // The sidebar is a rail below 1024px, where tablets start. From there it opens
    // expanded from 1280px, and a choice made with the toggle always wins.
    const expandable = new MediaQuery("min-width: 1024px");
    const roomy = new MediaQuery("min-width: 1280px");
    let sidebarChoice = $state<boolean | null>((() => {
        try {
            const stored = localStorage.getItem("stor:sidebar-collapsed");
            return stored === null ? null : stored === "true";
        } catch { return null; }
    })());
    const sidebarCollapsed = $derived(!expandable.current || (sidebarChoice ?? !roomy.current));
    let sidebarWidth = $state(readSidebarWidth(localStorage));
    let syncIssuesOpen = $state(false);
    let createLogDrawerOpen = $state(false);
    let shortcutsOpen = $state(false);
    let SyncIssuesDrawer = $state<SyncIssuesDrawerComponent | null>(null);
    let syncIssuesLoadPromise: Promise<void> | null = null;
    let userEmail = $state(
        typeof window !== "undefined" &&
            isLocalDevelopmentHostname(window.location.hostname)
            ? LOCAL_USER_EMAIL
            : "Loading account…",
    );

    const syncPhase = $derived.by(() => getSyncPhase());
    /** Pages whose single sheets scroll themselves, so the page fits the screen from lg. */
    const FIT_SECTIONS = ["/calendar", "/entities", "/developer"];
    /** Module pages that fit (Finance's months, Health's day pages; `/calories/foods` is an ordinary page). */
    const FIT_PAGES = MODULE_ROUTES.filter((route) => route.fitsScreen).map((route) => route.path);
    function pageFitsScreen(pathname: string): boolean {
        const path = pathname.length > 1 ? pathname.replace(/\/$/, "") : pathname;
        return FIT_SECTIONS.some((section) => path.startsWith(section)) || FIT_PAGES.some((pattern) => matchesPattern(pattern, path));
    }

    const pageRenderKey = $derived.by(() => {
        // A route a module marks `keepMounted` (Finance's month workbench) stays mounted while only its params change.
        const kept = MODULE_ROUTES.find((route) => route.keepMounted && matchesPattern(route.path, page.url.pathname));
        return kept ? kept.path : page.url.pathname;
    });

    // Navigation badges, figures and native reminders come from the composed modules, plus the calendar's own figure.
    // `startup` is the host's composed module list and never changes for a running page.
    // svelte-ignore state_referenced_locally
    attention.configure([...(isFeatureEnabled("calendar") ? [calendarAttention] : []), ...startup.attentionContributions]);

    // Private sections keep their own transitions, including portalled overlays.
    $effect.pre(() => {
        const enabled = !featureForPath(page.url.pathname)?.page?.nsfw;
        document.documentElement.toggleAttribute('data-stor-motion', enabled);
        if (!enabled) { cancelArrival(); stopFold(); stopMotion(); }
    });
    onMount(() => {
        const preference = matchMedia('(prefers-reduced-motion: reduce)');
        const stop = () => { cancelArrival(); stopFold(); stopMotion(); };
        const release = trackOrigins();
        const separate = trackJoints();
        preference.addEventListener('change', stop);
        window.addEventListener('resize', stopFold);
        document.addEventListener('pointerdown', cancelArrival, true);
        return () => {
            stop();
            release();
            separate();
            preference.removeEventListener('change', stop);
            window.removeEventListener('resize', stopFold);
            document.removeEventListener('pointerdown', cancelArrival, true);
            document.documentElement.removeAttribute('data-stor-motion');
        };
    });

    onMount(() => initializeAppearance(tenant.id));

    onMount(() => startup.startModules());
    let navigation: ReturnType<typeof NavBar>;
    onMount(() => installShortcuts((href) => goto(navigation.sectionHref(href)), {
        toggleSidebar: () => { if (expandable.current) toggleSidebar(); },
        openShortcuts: () => { shortcutsOpen = true; },
    }));
    onMount(() => startWorkspaceClock());
    onMount(() => startAppUpdates());
    onMount(() => startNativeShell({ toggleSidebar: () => toggleSidebar() }));

    onMount(() => {
        if (import.meta.env.VITE_E2E === "1") {
            void data.workspace.ready.then(() => import("@hearthlog/runtime/testing/e2e-seed.js"))
                .then(({ installE2ESeedHelper }) => installE2ESeedHelper())
                .catch(() => undefined);
        }
        window.dispatchEvent(new CustomEvent("stor:app-mounted"));
        void logs.loadCached();
        let frameId = 0;
        let paintObserver: PerformanceObserver | null = null;

        if (!hasRecordedFirstContentfulPaintBaseline) {
            const recordFirstContentfulPaint = (entry: PerformanceEntry) => {
                if (hasRecordedFirstContentfulPaintBaseline) return;
                recordTiming(
                    "startup",
                    "firstContentfulPaint",
                    entry.startTime,
                    {
                        ...measurementMetadata(),
                        baselineMetric: "firstContentfulPaint",
                        route: page.url.pathname,
                    },
                );
                hasRecordedFirstContentfulPaintBaseline = true;
                paintObserver?.disconnect();
            };
            const firstContentfulPaint = performance.getEntriesByName(
                "first-contentful-paint",
            )[0];
            if (firstContentfulPaint) {
                recordFirstContentfulPaint(firstContentfulPaint);
            } else if ("PerformanceObserver" in window) {
                paintObserver = new PerformanceObserver((list) => {
                    const entry = list.getEntriesByName(
                        "first-contentful-paint",
                    )[0];
                    if (entry) recordFirstContentfulPaint(entry);
                });
                paintObserver.observe({ type: "paint", buffered: true });
            }
        }

        if (
            typeof window !== "undefined" &&
            !hasRecordedShellInteractiveBaseline
        ) {
            void tick().then(() => {
                frameId = window.requestAnimationFrame(() => {
                    frameId = window.requestAnimationFrame(() => {
                        recordTiming(
                            "startup",
                            "shellInteractive",
                            performance.now(),
                            {
                                ...measurementMetadata(),
                                baselineMetric: "shellInteractive",
                                route: page.url.pathname,
                            },
                        );
                        hasRecordedShellInteractiveBaseline = true;
                    });
                });
            });
        }

        return () => {
            if (frameId) {
                window.cancelAnimationFrame(frameId);
            }
            paintObserver?.disconnect();
        };
    });

    onMount(() => {
        let mounted = true;
        void loadCurrentUserEmail()
            .then((email) => {
            if (mounted) userEmail = email;
            })
            .catch((error) => {
            if (mounted) userEmail = "Account unavailable";
            console.warn("[Layout] Could not load Access identity:", error);
        });

        return () => {
            mounted = false;
        };
    });

    function afterFirstPaint(callback: () => void): () => void {
        if (typeof window === "undefined") {
            callback();
            return () => {};
        }

        let firstFrame = 0;
        let secondFrame = 0;
        let idleHandle: number | null = null;
        const requestIdle = (
            window as Window & {
                requestIdleCallback?: (
                    callback: () => void,
                    options?: { timeout: number },
                ) => number;
                cancelIdleCallback?: (handle: number) => void;
            }
        ).requestIdleCallback;
        const cancelIdle = (
            window as Window & {
                cancelIdleCallback?: (handle: number) => void;
            }
        ).cancelIdleCallback;

        firstFrame = window.requestAnimationFrame(() => {
            secondFrame = window.requestAnimationFrame(() => {
                if (requestIdle) {
                    idleHandle = requestIdle(callback, { timeout: 1000 });
                } else {
                    callback();
                }
            });
        });

        return () => {
            if (firstFrame) window.cancelAnimationFrame(firstFrame);
            if (secondFrame) window.cancelAnimationFrame(secondFrame);
            if (idleHandle !== null && cancelIdle) cancelIdle(idleHandle);
        };
    }

    beforeNavigate((navigation) => {
        const { from, to, shallow } = navigation;
        if (shallow) return;
        if (!from || !to || from.url.pathname === to.url.pathname && from.url.search === to.url.search) return;

        // A route that redirects at once (Finance's `/finance` to the current month) completes the navigation already in progress.
        const resolved = MODULE_ROUTES.find((route) => route.resolvesTo && route.path === from.url.pathname);
        if (resolved && matchesPattern(resolved.resolvesTo!, to.url.pathname) && from.url.search === to.url.search) return;
        beginNavigationTiming(navigation.type === "link" ? navigation.event.timeStamp : undefined);
    });

    let redirectedFrom: string | undefined;
    onNavigate(({ from, to, shallow }) => {
        if (shallow || !to) return;
        // The page is reloading in the new version at this address; never finish the change in the old one.
        if (from && updateOnPageChange(from.url, to.url)) return new Promise<never>(() => {});
        const resolving = MODULE_ROUTES.find(route => route.resolvesTo && route.path === from?.url.pathname);
        const origin = resolving && matchesPattern(resolving.resolvesTo!, to.url.pathname)
            ? redirectedFrom : from?.url.pathname;
        const previous = origin && featureForPath(origin);
        const next = featureForPath(to.url.pathname);
        const redirect = MODULE_ROUTES.some(route => route.resolvesTo && route.path === to.url.pathname);
        redirectedFrom = redirect ? origin : undefined;
        // A module landing page can group several features without having an ID of its own.
        const change = origin && origin !== '/' && !redirect && !next?.page?.nsfw && !(previous && previous.page?.nsfw)
            && origin.split('/')[1] !== to.url.pathname.split('/')[1];
        const order = (path: string) => [...document.querySelectorAll<HTMLAnchorElement>('[data-nav-link]')]
            .findIndex(link => link.pathname.split('/')[1] === path.split('/')[1]);
        const direction = change && order(origin) > order(to.url.pathname) ? -1 : 1;
        const header = change ? headerText() : [];
        const start = performance.now();
        const metadata = measurementMetadata();
        return () => {
            recordTiming("ui", "routeTransition", performance.now() - start, {
                ...metadata, baselineMetric: "routeTransition", route: to.url.pathname, kind: "navigation",
            });
            if (change) arrive(direction, header);
            else cancelArrival();
        };
    });

    $effect(() => {
        const workspace = data.workspace;
        return untrack(() => {
            const route = page.url.pathname;
            return startWorkspaceSync(workspace, {
                defer: afterFirstPaint,
                onInitialSync: (outcome) => {
                    if (hasRecordedFirstSyncCompleteBaseline) return;
                    recordTiming("startup", "firstSyncComplete", performance.now(), {
                        ...measurementMetadata(), baselineMetric: "firstSyncComplete", route,
                        logId: eventLogFilename.value, outcome,
                    });
                    hasRecordedFirstSyncCompleteBaseline = true;
                },
            });
        });
    });

    async function handleSwitchLog(logId: string): Promise<void> {
        try {
            await switchLog(logId, { onPreparing: (name) => notify.info(`Preparing ${name}…`) });
        } catch (error) {
            console.error("[Layout] Failed to switch log:", error);
            notify.error(error instanceof Error ? error.message : 'Could not open this log');
            throw error;
        }
    }

    function openCreateLogDrawer(): void {
        if (!workspaceIsReady()) return;
        createLogDrawerOpen = true;
    }

    async function handleCreateLog(name: string): Promise<void> {
        if (!workspaceIsReady()) return;
        const response = await createAndActivateLog(name);
        notify.success(`Created and switched to "${response.name || name}".`);
    }

    function loadSyncIssues(): Promise<void> {
        syncIssuesLoadPromise ??= import(
            "@hearthlog/shell/components/sync/SyncIssuesDrawer.svelte"
        ).then((module) => {
            SyncIssuesDrawer = module.default;
        });
        return syncIssuesLoadPromise;
    }

    function openSyncIssues(): void {
        if (!workspaceIsReady()) return;
        syncIssuesOpen = true;
        void loadSyncIssues();
    }

    $effect(() => {
        rememberSection(page.url, tenant, localStorage);
    });

    function toggleSidebar(): void {
        const next = !sidebarCollapsed;
        void foldSidebar(next, () => { sidebarChoice = next; });
        try { localStorage.setItem("stor:sidebar-collapsed", String(next)); }
        catch { /* The current session still keeps the preference. */ }
    }

    // Dragging the edge previews live and saves on release; folding saves the same choice as the toggle.
    function resizeSidebar(width: number, folded: boolean, final: boolean): void {
        stopFold();
        sidebarWidth = width;
        sidebarChoice = folded;
        if (!final) return;
        try {
            localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width));
            localStorage.setItem("stor:sidebar-collapsed", String(folded));
        } catch { /* The current session still keeps the preference. */ }
    }

    $effect(() => {
        document.documentElement.style.setProperty("--stor-sidebar-width", `${sidebarWidth}px`);
    });

    $effect(() => {
        try {
            if (localStorage.getItem('stor:density') === 'compact') document.documentElement.dataset.density = 'compact';
        } catch { /* Default spacing when storage is unavailable. */ }
    });

    $effect(() => {
        document.documentElement.dataset.sidebarCollapsed = String(sidebarCollapsed);
    });

    $effect(() => {
        const message = syncStatus.errorMessage;
        if (syncStatus.hasError && message && message !== lastNotifiedSyncError) {
            lastNotifiedSyncError = message;
            // An expired Cloudflare Access session parks sync until the user
            // re-authenticates. Attach the recovery action directly to the
            // toast so the user is never stuck without a way to sign in.
            notify.error(
                message,
                accessSessionState.expired
                    ? {
                          label: "Sign in again",
                          run: () => {
                              void retryAccessReauthentication();
                          },
                      }
                    : undefined,
            );
        }
        if (!syncStatus.hasError) lastNotifiedSyncError = "";
    });
</script>

<svelte:head>
    <title>{tenant.title}</title>
    <!-- Tenant-branded favicon (the static favicon.ico stays as fallback). -->
    <link rel="icon" type="image/svg+xml" href={tenant.faviconHref} />
</svelte:head>

<div
    data-stor-root
    class="flex h-dvh w-full flex-col bg-[var(--stor-bg)] transition-[padding] duration-[var(--stor-dur-2)] ease-out motion-reduce:transition-none {sidebarCollapsed
        ? 'md:pl-20'
        : 'lg:pl-[var(--stor-sidebar-width)]'}"
>
    <a href="#stor-main-content" class="stor-skip-link">Skip to main content</a>
    <NavBar
        bind:this={navigation}
        userEmail={userEmail}
        logs={logs.value}
        lineage={logs.lineage}
        currentLogId={eventLogFilename.value}
        currentLogName={eventLogFilename.name}
        dataReady={$workspaceReadiness.ready}
        localStorePhase={localStoreStatus.phase}
        localStoreErrorMessage={localStoreStatus.errorMessage}
        syncPhase={syncPhase}
        syncErrorMessage={syncStatus.errorMessage}
        pendingUploads={syncStatus.pendingUploads}
        needsAttention={syncStatus.needsAttention}
        offlineAvailable={offlineReadiness.phase === "available" && localStoreStatus.storageType !== "memory"}
        lastSyncedAt={syncStatus.lastSyncedAt}
        collapsed={sidebarCollapsed}
        onToggleCollapsed={toggleSidebar}
        {sidebarWidth}
        onResizeSidebar={resizeSidebar}
        onOpenSyncIssues={openSyncIssues}
        onSwitchLog={handleSwitchLog}
        onCreateLog={openCreateLogDrawer}
        onOpenShortcuts={() => (shortcutsOpen = true)}
    />

    <main
        id="stor-main-content"
        tabindex="-1"
        data-stor-main
        {@attach scrollEdge({ threshold: 0, onChange: (scrolled) => document.documentElement.toggleAttribute("data-stor-scrolled", scrolled) })}
        class="min-h-0 flex-1 overflow-y-auto pt-[var(--stor-mobile-header-height)] focus:outline-none lg:pt-0"
        data-page-fit={pageFitsScreen(page.url.pathname) ? "" : undefined}
    >
        {#if localStoreStatus.storageType === "memory"}
            <div class="m-2.5 rounded-xl bg-[var(--stor-surface-muted)] p-3 text-sm" role="alert">
                Local storage is unavailable. You can browse this workspace. Saving requires persistent storage.
            </div>
        {/if}
        <MovedBanner />
        <!-- The page head: a section page's PageHeader moves in here from 768px (see PageHeader), so every module's
             tabs, actions and views sit in the same place with the same insets, and stay in view while the page scrolls. -->
        <div class="stor-page-head" data-stor-page-head></div>
        {#if $workspaceReadiness.error}
            <ErrorPage error={$workspaceReadiness.error} />
        {:else}
            {#key pageRenderKey}
                {@render children()}
            {/key}
        {/if}
    </main>
    {#if startupSlow}
        <aside class="stor-panel fixed bottom-24 right-4 z-50 max-w-sm p-4 text-sm lg:bottom-4" role="status">
            Local data is taking longer than expected to open.
            <button class="mt-2 block font-semibold underline" onclick={() => window.location.reload()}>Retry loading</button>
        </aside>
    {/if}
    <LastChangeBar collapsed={sidebarCollapsed} logId={eventLogFilename.value} />
    <NotificationCenter />
    <Announcer />
    <ShortcutsDialog show={shortcutsOpen} onClose={() => (shortcutsOpen = false)} />
    <LogCreateDrawer
        show={createLogDrawerOpen}
        onClose={() => createLogDrawerOpen = false}
        onCreate={handleCreateLog}
    />
    {#if SyncIssuesDrawer}
        <SyncIssuesDrawer
            show={syncIssuesOpen}
            onClose={() => syncIssuesOpen = false}
        />
    {:else if syncIssuesOpen}
        <Drawer show={syncIssuesOpen} title="Sync issues" onClose={() => (syncIssuesOpen = false)}>
            <DataPlaceholder rows={4} label="Loading sync issues" />
        </Drawer>
    {/if}
</div>
