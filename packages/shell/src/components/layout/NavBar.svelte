<script lang="ts">
    import { page } from "$app/state";
    import { historyRouteUrl, navigateHistory } from '@hearthlog/runtime/history/navigation.js';
    import { HISTORY_PARAMS } from '@hearthlog/runtime/history/url.js';
    import BrandWordmark from "./BrandWordmark.svelte";
    import type { Component } from "svelte";
    import type { LogLineageIndex, LogSummary } from "@hearthlog/runtime/ledger/index.js";
    import type { LocalStorePhase } from "@hearthlog/runtime/store/local-store.svelte.js";
    import {
        describeAppDataState,
        type SyncPhase,
    } from "@hearthlog/runtime/store/sync-state.js";
    import { navIndicator } from "./nav-indicator.js";
    import { placeHref, placeTitle, recentPlaces } from "./recent-places.svelte.js";
    import { nsfwToggle } from "./nsfw-toggle.svelte.js";
    import SidebarResizer from "./SidebarResizer.svelte";
    import NavItem from "./NavItem.svelte";
    import { visibleReader, type ReadingPosition } from "@hearthlog/ui/components/endless/reading-position.js";
    import RouteTabs from "@hearthlog/ui/components/ui/RouteTabs.svelte";
    import { sectionTabs } from "@hearthlog/ui/state/section-tabs.svelte.js";
    import Tooltip from "@hearthlog/ui/components/ui/Tooltip.svelte";
    import LogStatusChip from "./LogStatusChip.svelte";
    import AppUpdateNotice from "./AppUpdateNotice.svelte";
    import { logVersion, refreshLogVersion } from "@hearthlog/runtime/store/log-version.svelte.js";
    import Drawer from '@hearthlog/ui/components/Drawer.svelte';
    import Button from '@hearthlog/ui/components/ui/Button.svelte';
    import DataPlaceholder from '@hearthlog/ui/components/data/DataPlaceholder.svelte';
    import AccountMenu from "./AccountMenu.svelte";
    import { buildNavigation, type NavChild } from "@hearthlog/contracts/features/navigation";
    import { commandStorageError } from '@hearthlog/ui/state/commands.js';
    import { attention } from "@hearthlog/runtime/store/attention.svelte.js";
    import { events } from "@hearthlog/runtime/store/events.svelte.js";
    import { tenant } from "@hearthlog/contracts/tenant/config";
    import { DEVELOPER_ICON, ENTITIES_ICON, FEATURE_ICONS } from "./feature-icons.js";
    import { MODULE_SECTION_ICONS } from "#generated/module-icons";
    import IconDots from "~icons/mdi/dots-horizontal";
    import IconChevronDown from "~icons/mdi/chevron-down";
    import IconCheck from "~icons/mdi/check";
    import IconEyeOff from "~icons/mdi/eye-off-outline";
    import IconEye from "~icons/mdi/eye-outline";
    import { DropdownMenu } from "bits-ui";
    import { goto, beforeNavigate, afterNavigate } from "$app/navigation";
    import { phoneHeader } from "@hearthlog/runtime/runtime/phone-header.svelte.js";
    import IconDockLeft from "~icons/mdi/dock-left";
    import IconDockRight from "~icons/mdi/dock-right";

    type LogPanelComponent = typeof import('./LogPanel.svelte').default;

    type NavMoreDialogComponent =
        typeof import("./NavMoreDialog.svelte").default;

    interface NavLink {
        id: string;
        path: string;
        label: string;
        icon: Component;
        matchPaths?: string[];
        mobilePrimary?: boolean;
        mobileOrder?: number;
        children?: NavChild[];
    }

    interface NavGroup {
        label: string;
        links: NavLink[];
    }

    const navigation = buildNavigation(tenant);
    const navGroups: NavGroup[] = navigation.groups.map((group) => ({
        ...group,
        links: group.links.map((link) => ({ ...link, icon: link.section ? MODULE_SECTION_ICONS[link.section] : FEATURE_ICONS[link.id as keyof typeof FEATURE_ICONS] })),
    }));
    const settingsLinks = navigation.settings.map((link) => ({
        ...link,
        icon: link.id === "entities" ? ENTITIES_ICON : DEVELOPER_ICON,
    }));
    const navLinks = navGroups.flatMap((group) => group.links);
    /** NSFW sections: listed behind the toggle, never in Recently or the dock. */
    const nsfwLinks: NavLink[] = navigation.nsfw.map((link) => ({ ...link, icon: link.section ? MODULE_SECTION_ICONS[link.section] : FEATURE_ICONS[link.id as keyof typeof FEATURE_ICONS] }));
    const mobilePrimaryLinks = navLinks
        .filter((link) => link.mobilePrimary)
        .sort((left, right) => (left.mobileOrder ?? 99) - (right.mobileOrder ?? 99)).slice(0, 4);
    const moreNavLinks = navLinks.filter((link) => !mobilePrimaryLinks.includes(link));
    nsfwToggle.open(tenant.id);

    let {
        userEmail,
        logs,
        lineage,
        currentLogId,
        currentLogName,
        localStorePhase,
        localStoreErrorMessage,
        syncPhase,
        syncErrorMessage,
        pendingUploads,
        needsAttention,
        offlineAvailable = false,
        lastSyncedAt,
        collapsed,
        dataReady = false,
        onToggleCollapsed,
        sidebarWidth,
        onResizeSidebar,
        onOpenSyncIssues,
        onSwitchLog,
        onCreateLog,
        onOpenShortcuts,
    }: {
        userEmail: string;
        logs: LogSummary[];
        lineage: LogLineageIndex | null;
        currentLogId: string | null;
        currentLogName: string | null;
        localStorePhase: LocalStorePhase;
        localStoreErrorMessage: string | null;
        syncPhase: SyncPhase;
        syncErrorMessage: string | null;
        pendingUploads: number;
        needsAttention: number;
        offlineAvailable?: boolean;
        lastSyncedAt: Date | null;
        collapsed: boolean;
        dataReady?: boolean;
        onToggleCollapsed: () => void;
        sidebarWidth: number;
        onResizeSidebar: (width: number, folded: boolean, final: boolean) => void;
        onOpenSyncIssues: () => void;
        onSwitchLog: (logId: string) => Promise<void>;
        onCreateLog: () => void;
        onOpenShortcuts?: () => void;
    } = $props();

    let recentOpen = $state(true);
    let isMoreOpen = $state(false);
    const logTreeOpen = $derived(historyRouteUrl().searchParams.has('logPanel'));
    let NavMoreDialog = $state<NavMoreDialogComponent | null>(null);
    let navMoreDialogLoadPromise: Promise<void> | null = null;
    let LogPanel = $state<LogPanelComponent | null>(null);
    let logPanelLoadFailed = $state(false);
    let logPanelLoadPromise: Promise<void> | null = null;

    $effect(() => {
        if (!logTreeOpen || LogPanel) return;
        logPanelLoadPromise ??= import('./LogPanel.svelte')
            .then((module) => { LogPanel = module.default; })
            .catch(() => { logPanelLoadFailed = true; });
    });

    const activeMoreLink = $derived.by(() =>
        moreNavLinks.find(isLinkActive) ??
        nsfwLinks.find(isLinkActive) ??
        null,
    );

    /** The NSFW sections show while the toggle is on, and always while one of them is in view. */
    const nsfwActive = $derived(nsfwLinks.some(isLinkActive));
    const nsfwVisible = $derived(nsfwToggle.shown || nsfwActive);
    const nsfwToggleLabel = $derived(nsfwVisible ? "Hide NSFW sections" : "Show NSFW sections");

    const isMoreActive = $derived(isMoreOpen || activeMoreLink !== null);
    // Spatial spec: More keeps the visible label "More" even when the
    // current secondary page lives inside it (e.g. Calculator).
    const moreButtonLabel = "More";

    $effect(() => {
        if (!dataReady) return;
        const currentUrl = historyRouteUrl();
        const params = new URLSearchParams(currentUrl.hash.slice(1));
        const requestedPoint = params.get('open-history');
        if (requestedPoint === null) return;
        const version = Number(requestedPoint);
        const cleanUrl = new URL(currentUrl);
        cleanUrl.hash = '';
        cleanUrl.searchParams.set('logPanel', 'activity');
        if (Number.isSafeInteger(version) && version > 0) cleanUrl.searchParams.set('historyVersion', String(version));
        navigateHistory(cleanUrl, true);
    });

    const moreButtonAriaLabel = $derived(
        isMoreOpen
            ? "Close menu"
            : activeMoreLink
              ? `Open menu. Current page: ${activeMoreLink.label}`
              : "Open menu",
    );

    const syncPresentation = $derived.by(() => {
        // Truthful sync state: a local save is not proof of remote sync.
        // Never report "Synced" before local data is ready.
        if (!dataReady && localStorePhase !== "failed") {
            return { label: "Loading…", description: "Opening local data", tone: "neutral" as const };
        }
        if ($commandStorageError && localStorePhase === 'ready') {
            return { label: 'Read only', description: $commandStorageError, tone: 'warning' as const };
        }
        return describeAppDataState({
            localStorePhase,
            localStoreErrorMessage,
            syncPhase,
            syncErrorMessage,
            pendingUploads,
            needsAttention,
            lastSyncedAt,
        });
    });
    const syncLabel = $derived(syncPresentation.label);
    const syncDescription = $derived(syncPresentation.description);
    const syncTitle = $derived(
        `${syncLabel}. ${syncDescription}${offlineAvailable ? ". Available offline." : ""}`,
    );
    const createLogDisabledReason = $derived.by(() => {
        if (!dataReady) return "Wait for local data to open";
        if (syncPhase === "offline") return "Connect to the internet to create a log";
        return undefined;
    });
    const syncTone = $derived(syncPresentation.tone);
    /** Short state under the log name: "Synced 12:09", "3 pending", "Offline". */
    const syncLine = $derived(
        syncPhase === "synced" && lastSyncedAt && dataReady
            ? `Synced ${lastSyncedAt.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}`
            : syncLabel,
    );
    const syncShort = $derived(syncTone === "danger" ? "Review" : syncLabel);

    // Badges re-count after every event change, log switch, and once data opens.
    $effect(() => {
        void events.updatedAt;
        void currentLogId;
        if (!dataReady) return;
        void attention.refresh();
    });

    // The log's version moves with every accepted event and every local save.
    $effect(() => {
        void events.updatedAt;
        void currentLogId;
        if (!dataReady) return;
        void refreshLogVersion(currentLogId);
    });

    const version = $derived(logVersion.value);

    const showSyncDot = $derived(
        syncPresentation.tone === "warning" ||
        syncPresentation.tone === "danger" ||
        syncPhase === "syncing",
    );

    function pathMatches(pathname: string, path: string): boolean {
        if (path === "/") return pathname === "/";
        return pathname === path || pathname.startsWith(`${path}/`);
    }

    function isActive(path: string): boolean {
        return pathMatches(page.url.pathname, path);
    }

    // ---------------------------------------------------------------- recently
    /** The place in view, once its title settles: pages name it in `<title>` after their data loads. */
    function rememberPlace(): void {
        // An error page is no place to return to.
        if (page.error) return;
        const url = new URL(window.location.href);
        const link = navLinks.find((candidate) => (candidate.matchPaths ?? [candidate.path]).some((path) => pathMatches(url.pathname, path)));
        if (!link) return;
        const title = placeTitle(document.title, link.label, tenant.title)
            ?? link.children?.find(child => isChildActive(link, child))?.label;
        if (title) recentPlaces.record({ href: placeHref(url), title, section: link.id });
    }

    let rememberTimer: ReturnType<typeof setTimeout> | undefined;
    function settlePlace(): void {
        clearTimeout(rememberTimer);
        rememberTimer = setTimeout(rememberPlace, 700);
    }

    // The log's list opens with its data; a title change or a move to another address records the place.
    $effect(() => {
        if (!dataReady || !currentLogId) return;
        recentPlaces.open(tenant.id, currentLogId);
        const titles = new MutationObserver(settlePlace);
        titles.observe(document.head, { subtree: true, childList: true, characterData: true });
        settlePlace();
        return () => {
            clearTimeout(rememberTimer);
            titles.disconnect();
        };
    });

    $effect(() => {
        void page.url.href;
        if (dataReady && currentLogId) settlePlace();
    });

    /** Up to four places outside the section in view, each with its section's icon. */
    const recentShown = $derived.by(() => {
        const here = navLinks.find(isLinkActive)?.id ?? null;
        return recentPlaces.places
            .filter((place) => place.section !== here)
            .flatMap((place) => {
                const link = navLinks.find((candidate) => candidate.id === place.section);
                return link ? [{ ...place, icon: link.icon, sectionLabel: link.label }] : [];
            })
            .slice(0, 4);
    });

    function isLinkActive(link: NavLink): boolean {
        return (link.matchPaths ?? [link.path]).some(isActive);
    }

    // Keep the last working location only for this tab and log. Private destinations
    // are absent from navLinks. Read the actual address to include shallow changes.
    type Position = { href: string; top: number; reading?: ReadingPosition };
    let positions = $state<Record<string, Position>>({});
    let positionLog = $state<string | null>(null);
    $effect(() => {
        positionLog = currentLogId;
        positions = {};
    });

    export function sectionHref(path: string): string {
        const link = navLinks.find(item => item.path === path);
        return link ? linkHref(path) : path;
    }

    function linkHref(path: string): string {
        if (positionLog !== currentLogId) return path;
        return positions[path]?.href ?? path;
    }

    beforeNavigate(({ from, to, shallow, type }) => {
        if (shallow || !from || !to || !dataReady || !currentLogId || positionLog !== currentLogId) return;
        const link = navLinks.find(isLinkActive);
        if (!link || page.error || (link.matchPaths ?? [link.path]).some(path => pathMatches(to.url.pathname, path))) return;
        if (type !== 'popstate') rememberPlace();
        const url = new URL(type === "popstate" ? from.url : window.location.href);
        for (const key of ['log', 'invoice', 'view', 'edit', 'create', 'upload', 'import']) url.searchParams.delete(key);
        const main = document.querySelector<HTMLElement>('[data-stor-main]');
        positions[link.path] = {
            href: placeHref(url),
            top: main?.scrollTop ?? 0,
            reading: main ? visibleReader(main)?.read() : undefined,
        };
    });

    let stopRestore: (() => void) | undefined;
    afterNavigate(({ type, to }) => {
        stopRestore?.();
        if ((type !== 'link' && type !== 'goto') || !to || positionLog !== currentLogId) return;
        const link = navLinks.find(isLinkActive);
        const saved = link && positions[link.path];
        const main = document.querySelector<HTMLElement>('[data-stor-main]');
        if (!main || !saved || saved.href !== placeHref(to.url)) return;
        // Lists may arrive after navigation. Stop as soon as the offset fits or the user takes over.
        const restore = () => {
            main.scrollTop = saved.top;
            if (Math.abs(main.scrollTop - saved.top) >= 1) return;
            if (saved.reading) {
                const reader = visibleReader(main);
                if (!reader) return;
                reader.restore(saved.reading);
            }
            stopRestore?.();
        };
        const observer = new MutationObserver(restore);
        const abort = new AbortController();
        const timer = setTimeout(() => stopRestore?.(), 1500);
        stopRestore = () => {
            clearTimeout(timer);
            observer.disconnect();
            abort.abort();
        };
        for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
            main.addEventListener(event, stopRestore, { signal: abort.signal });
        }
        observer.observe(main, { childList: true, subtree: true });
        requestAnimationFrame(() => { if (!abort.signal.aborted) restore(); });
    });

    /** A query-only child keeps the section's current path, e.g. the viewed Finance month. */
    function childHref(link: NavLink, child: NavChild): string {
        if (child.tab === undefined) return child.href;
        const base = isLinkActive(link) ? page.url.pathname : link.path;
        return child.tab ? `${base}?tab=${child.tab}` : base;
    }

    /**
     * The selected sub-page. Invoices switches tabs with shallow routing, so its
     * page state is newer than the address the router last loaded.
     */
    function currentTab(): string | null {
        const shallow = (page.state as { invoiceRoute?: { tab?: string } }).invoiceRoute;
        return shallow?.tab ?? page.url.searchParams.get("tab");
    }

    function isChildActive(link: NavLink, child: NavChild): boolean {
        if (child.tab !== undefined) {
            const tab = currentTab();
            const known = link.children?.some((option) => option.tab && option.tab === tab);
            return child.tab ? tab === child.tab : !known;
        }
        // Path children: the longest matching route wins (/calories/foods over /calories).
        const matches = (link.children ?? []).filter((option) => isActive(option.href));
        const best = matches.sort((left, right) => right.href.length - left.href.length)[0];
        return best?.id === child.id;
    }

    // ---------------------------------------------------------------- phone top bar
    /** The section in view names the bar; its sub-pages open from the title. */
    const phoneSection = $derived(
        navLinks.find(isLinkActive) ?? nsfwLinks.find(isLinkActive) ?? settingsLinks.find((link) => isActive(link.path)) ?? null,
    );
    const phoneChildren = $derived(
        phoneSection && "children" in phoneSection && phoneSection.children && phoneSection.children.length > 1
            ? phoneSection.children
            : [],
    );
    const phoneChild = $derived(phoneChildren.find((child) => isChildActive(phoneSection as NavLink, child)) ?? null);
    const phoneTitle = $derived(phoneSection?.label ?? "");
    const phoneSmall = $derived(phoneHeader.context);
    const sectionPages = $derived(phoneChildren.map(child => {
        const badge = child.badgeId ? attention.badge(child.badgeId) : null;
        return {
            label: child.label,
            shortLabel: child.shortLabel ?? child.label,
            href: childHref(phoneSection as NavLink, child),
            active: phoneChild?.id === child.id,
            count: badge?.count,
        };
    }));
    /** The phone strip and bar: short names, so a section's pages fit a narrow row. */
    const pageTabs = $derived(sectionPages.map(({ shortLabel, href, active, count }) => ({ label: shortLabel, href, active, count })));
    // Every PageHeader draws the open section's pages from here on tablet and desktop.
    $effect(() => {
        sectionTabs.label = phoneTitle + " pages";
        sectionTabs.tabs = sectionPages.map(({ label, href, active, count }) => ({ label, href, active, count }));
    });
    /** A copied log keeps its name in sight; the first log needs only the status. */
    const inCopiedLog = $derived(!!lineage && !!currentLogId && !lineage.rootIds.includes(currentLogId));

    // A dock label already identifies the module. Use its header space for navigation.
    const docked = $derived(mobilePrimaryLinks.some(isLinkActive));
    const inlineTabs = $derived(docked && pageTabs.length > 0 && pageTabs.length <= 4 && !phoneSmall && !phoneHeader.glance && !inCopiedLog);

    function openLogChip(): void {
        openLogTree();
    }

    function loadNavMoreDialog(): Promise<void> {
        navMoreDialogLoadPromise ??= import("./NavMoreDialog.svelte").then(
            (module) => {
                NavMoreDialog = module.default;
            },
        );
        return navMoreDialogLoadPromise;
    }

    function setMoreOpen(open: boolean): void {
        isMoreOpen = open;
        if (open) void loadNavMoreDialog();
    }

    function openLogTree(): void {
        const url = new URL(window.location.href);
        url.searchParams.set('logPanel', 'activity');
        navigateHistory(url);
    }

    function closeLogTree(): void {
        const url = new URL(window.location.href);
        for (const key of HISTORY_PARAMS) url.searchParams.delete(key);
        navigateHistory(url, true);
    }

    function toggleMore(): void {
        setMoreOpen(!isMoreOpen);
    }


</script>

{#snippet navLink(link: NavLink)}
    {@const active = isLinkActive(link)}
    {@const badge = attention.badge(link.id)}
    {@const figure = attention.figure(link.id)}
    <Tooltip disabled={!collapsed && !badge && !figure} content={[link.label, badge?.label, figure?.label].filter(Boolean).join(' · ')} side="right" delayDuration={350}>
        {#snippet trigger({ props })}
            <NavItem {...props} href={linkHref(link.path)} icon={link.icon} label={link.label} {active} {collapsed} {badge} {figure} />
        {/snippet}
    </Tooltip>
{/snippet}

<aside
    class="fixed left-0 top-0 bottom-0 z-50 hidden flex-col bg-[var(--stor-sidebar)] transition-[width] duration-[var(--stor-dur-2)] ease-out motion-reduce:transition-none md:flex {collapsed
        ? 'w-20'
        : 'w-[var(--stor-sidebar-width)]'}"
    data-testid="desktop-sidebar"
>
    <div class="flex shrink-0 {collapsed ? 'flex-col items-center gap-2 px-2 pt-4' : 'h-[68px] items-center gap-2 pl-3.5 pr-3'}" data-stor-drag>
        <!-- Reserved for the native window controls; empty and hidden outside the Mac app. -->
        <span class="stor-lights" data-stor-lights aria-hidden="true"></span>
        <!-- The Mac app names itself in the menu bar, so its sidebar drops the brand (app.css). -->
        <a href={linkHref("/")} data-stor-brand class="flex min-w-0 items-center gap-3 rounded-xl font-semibold text-[var(--stor-ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--stor-focus)]" title={tenant.title} aria-label={collapsed ? undefined : tenant.title}>
            <span class="stor-brand-logo stor-sidebar-logo"><span class="stor-mark"></span></span>
        </a>
        <Tooltip content={collapsed ? "Expand sidebar ([)" : "Collapse sidebar ([)"} side={collapsed ? "right" : "bottom"} delayDuration={250}>
            {#snippet trigger({ props })}
                <button
                    {...props}
                    type="button"
                    class="hidden h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--stor-muted-text)] transition hover:bg-[var(--stor-nav-hover)] hover:text-[var(--stor-ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--stor-focus)] lg:flex {collapsed ? '' : 'ml-auto'}"
                    aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
                    aria-keyshortcuts="["
                    onclick={(event) => {
                        (props.onclick as ((event: MouseEvent) => void) | undefined)?.(event);
                        onToggleCollapsed();
                    }}
                >
                    {#if collapsed}<IconDockRight class="h-4.5 w-4.5" />{:else}<IconDockLeft class="h-4.5 w-4.5" />{/if}
                </button>
            {/snippet}
        </Tooltip>
    </div>

    <nav class="relative min-h-0 flex-1 overflow-y-auto pb-3 {collapsed ? 'px-2 pt-2' : 'flex flex-col px-3'}" aria-label="Main navigation" {@attach navIndicator}>
        {#each navGroups as group, groupIndex}
            {#if groupIndex > 0 && !collapsed}<div class="mx-[11px] my-[13px] shrink-0 border-t border-[var(--stor-border)]"></div>{/if}
            <section class={collapsed ? (groupIndex > 0 ? "mt-4" : "") : "shrink-0"} aria-label={group.label || "Pages"}>
                <div class="space-y-0.5">
                    {#each group.links as link}
                        {@render navLink(link)}
                    {/each}
                </div>
            </section>
        {/each}
        {#if nsfwLinks.length}
            <!-- NSFW sections sit apart, behind one quiet toggle that starts hidden in every new window. -->
            {#if !collapsed}<div class="mx-[11px] my-[13px] shrink-0 border-t border-[var(--stor-border)]"></div>{/if}
            <section class={collapsed ? "mt-4" : "shrink-0"} aria-label="NSFW">
                {#if collapsed}
                    <Tooltip content={nsfwToggleLabel} side="right" delayDuration={150}>
                        {#snippet trigger({ props })}
                            <button {...props} type="button" class="stor-nsfw-toggle mx-auto h-10 w-11 justify-center" aria-label={nsfwToggleLabel} aria-expanded={nsfwVisible} disabled={nsfwActive} onclick={() => nsfwToggle.toggle()}>
                                {#if nsfwVisible}<IconEye class="h-[18px] w-[18px]" />{:else}<IconEyeOff class="h-[18px] w-[18px]" />{/if}
                            </button>
                        {/snippet}
                    </Tooltip>
                {:else}
                    <button type="button" class="stor-nsfw-toggle min-h-[34px] w-full gap-[11px] px-[11px] text-xs font-medium tracking-normal pointer-coarse:min-h-11" aria-expanded={nsfwVisible} title={nsfwToggleLabel} disabled={nsfwActive} onclick={() => nsfwToggle.toggle()}>
                        {#if nsfwVisible}<IconEye class="size-[18px]" />{:else}<IconEyeOff class="size-[18px]" />{/if}
                        <span class="flex-1 text-left">NSFW</span>
                        <IconChevronDown class="size-3.5 {nsfwVisible ? '' : '-rotate-90'}" />
                    </button>
                {/if}
                {#if nsfwVisible}
                    <div class="space-y-0.5">
                        {#each nsfwLinks as link}
                            {@render navLink(link)}
                        {/each}
                    </div>
                {/if}
            </section>
        {/if}
        {#if !collapsed && recentShown.length > 0}
            <!-- Keep recent places in the scroll area so they never crowd out navigation on short screens. -->
            <section class="mt-auto shrink-0 pt-5 text-[var(--stor-muted-text)]" aria-label="Recent places">
                <button type="button" class="flex min-h-[30px] w-full items-center justify-between rounded-lg px-[11px] text-xs font-semibold hover:bg-[var(--stor-nav-hover)] hover:text-[var(--stor-ink)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--stor-focus)] pointer-coarse:min-h-11" aria-expanded={recentOpen} onclick={() => recentOpen = !recentOpen}>
                    Recent
                    <IconChevronDown class="size-3.5 {recentOpen ? '' : '-rotate-90'}" />
                </button>
                {#if recentOpen}
                    <ul>
                        {#each recentShown as place (place.href)}
                            {@const Icon = place.icon}
                            <li>
                                <a href={place.href} class="stor-recent-place min-h-8 px-3 text-[12.5px] font-medium hover:text-[var(--stor-ink)] pointer-coarse:min-h-11" aria-label={`${place.title}, ${place.sectionLabel}`} title={`${place.title} · ${place.sectionLabel}`}>
                                    <Icon class="size-4 shrink-0" />
                                    <span class="truncate">{place.title}</span>
                                </a>
                            </li>
                        {/each}
                    </ul>
                {/if}
            </section>
        {/if}
    </nav>

    <div class="shrink-0 {collapsed ? 'px-2' : 'mx-3 pb-1.5'} empty:hidden"><AppUpdateNotice variant={collapsed ? "tile" : "foot"} /></div>
    <div class="shrink-0 {collapsed ? 'flex flex-col items-center gap-0.5 px-2 py-2.5' : 'mx-3 flex items-center gap-1 border-t border-[var(--stor-border)] pt-2.5 pb-3'}">
        <LogStatusChip
            variant={collapsed ? "tile" : "foot"}
            {currentLogName}
            statusLine={syncLine}
            statusTitle={syncTitle}
            tone={syncTone}
            {version}
            pulsing={syncPhase === "syncing"}
            disabled={!dataReady}
            expanded={logTreeOpen}
            onOpen={openLogChip}
        />
        <AccountMenu {userEmail} settings={settingsLinks} {collapsed} {isActive} {onOpenShortcuts} />
    </div>
    <div class="hidden lg:block"><SidebarResizer width={sidebarWidth} folded={collapsed} onChange={onResizeSidebar} /></div>
</aside>

{#if logTreeOpen}
    {#if LogPanel}
        <LogPanel
            show={logTreeOpen}
            {logs}
            {lineage}
            {currentLogId}
            {currentLogName}
            onClose={closeLogTree}
            onSwitch={onSwitchLog}
            onCreate={onCreateLog}
            onOpenSyncIssues={onOpenSyncIssues}
            createDisabled={createLogDisabledReason !== undefined}
            createDisabledReason={createLogDisabledReason}
        />
    {:else}
        <Drawer show={logTreeOpen} title={currentLogName ?? 'Your log'} onClose={closeLogTree}>
            {#if logPanelLoadFailed}
                <p role="alert" class="text-sm text-[var(--stor-muted-text)]">Could not load log history.</p>
                <Button variant="secondary" class="mt-3" onclick={() => window.location.reload()}>Reload</Button>
            {:else}
                <DataPlaceholder rows={6} label="Loading log history" />
            {/if}
        </Drawer>
    {/if}
{/if}

{#snippet phoneTitleBlock(menu: boolean)}
    <span class="flex min-w-0 flex-col items-start leading-tight">
        {#if phoneSmall}<span class="max-w-full truncate text-[11.5px] font-medium text-[var(--stor-muted-text)]">{phoneSmall}</span>{/if}
        <span class="stor-serif-title flex min-w-0 max-w-full items-center gap-0.5 text-[21px] leading-[1.15] text-[var(--stor-ink)]">
            <span class="truncate">{phoneTitle}</span>
            {#if menu}<IconChevronDown class="h-[18px] w-[18px] shrink-0 text-[var(--stor-muted-text)]" />{/if}
        </span>
    </span>
{/snippet}

<!-- The phone bar keeps the log and the page figure reachable alongside local navigation. -->
<header class="stor-mobile-header fixed inset-x-0 top-0 z-50 flex h-[calc(3.25rem+env(safe-area-inset-top))] items-center gap-2 pl-4 pr-2.5 pt-[env(safe-area-inset-top)] md:hidden" data-testid="phone-top-bar">
    {#if phoneHeader.selection}
        {@const selecting = phoneHeader.selection}
        <p class="stor-serif-title mr-auto truncate text-[21px] text-[var(--stor-ink)]" role="status">{selecting.label}</p>
        {#if selecting.onSelectAll}<button type="button" class="min-h-11 px-2 text-[15px] font-semibold text-[var(--stor-accent-text)]" onclick={selecting.onSelectAll}>Select all</button>{/if}
        <button type="button" class="min-h-11 px-2 text-[15px] font-semibold text-[var(--stor-accent-text)]" onclick={selecting.onCancel}>Cancel</button>
    {:else if !phoneSection}
        <a href={linkHref("/")} class="flex min-w-0 shrink-0 items-center gap-2" title={tenant.title} aria-label={`Open ${tenant.title} start section`}>
            <span class="min-[360px]:hidden"><span class="stor-brand-logo"><span class="stor-mark"></span></span></span>
            <span class="stor-brand-title hidden min-w-0 truncate text-[var(--stor-ink)] min-[360px]:block"><BrandWordmark title={tenant.title} /></span>
        </a>
    {:else if inlineTabs}
        <RouteTabs label={phoneTitle + " pages"} tabs={pageTabs} />
    {:else if docked && pageTabs.length <= 4}
        {#if phoneSmall}<span class="truncate text-sm font-medium">{phoneSmall}</span>{/if}
    {:else if phoneChildren.length > 3}
        <DropdownMenu.Root>
            <DropdownMenu.Trigger
                class="-ml-1 flex min-w-0 shrink items-center rounded-xl px-1 py-0.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--stor-focus)]"
                aria-label={`${phoneSection.label}: ${phoneChild?.label ?? phoneTitle}. All pages`}
                data-testid="phone-section-menu"
            >
                {#if docked}
                    <span class="flex min-h-11 items-center gap-1 text-sm font-medium">{phoneSmall || "All pages"}<IconChevronDown class="h-4 w-4" /></span>
                {:else}
                    {@render phoneTitleBlock(true)}
                {/if}
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
                <DropdownMenu.Content side="bottom" align="start" sideOffset={6} loop class="stor-menu z-[var(--stor-layer-menu)] w-60 overflow-hidden p-1.5">
                    {#each phoneChildren as child (child.id)}
                        {@const childActive = phoneChild?.id === child.id}
                        {@const childBadge = child.badgeId ? attention.badge(child.badgeId) : null}
                        <DropdownMenu.Item
                            class="flex min-h-12 cursor-default items-center gap-2.5 rounded-xl px-3 text-[15.5px] outline-none data-[highlighted]:bg-[var(--stor-surface-muted)] {childActive ? 'bg-[var(--stor-accent-soft)] font-semibold text-[var(--stor-accent-strong)]' : 'font-medium text-[var(--stor-ink)]'}"
                            onSelect={() => void goto(childHref(phoneSection as NavLink, child))}
                        >
                            <span class="min-w-0 flex-1 truncate">{child.label}</span>
                            {#if childBadge}<span class="stor-dock-badge static {childBadge.tone === 'negative' ? 'stor-dock-badge-negative' : 'stor-dock-badge-warning'}" aria-label={childBadge.label}>{childBadge.count}</span>{/if}
                            {#if childActive}<IconCheck class="h-[18px] w-[18px] shrink-0" />{/if}
                        </DropdownMenu.Item>
                    {/each}
                </DropdownMenu.Content>
            </DropdownMenu.Portal>
        </DropdownMenu.Root>
    {:else}
        <div class="flex min-w-0 shrink">{@render phoneTitleBlock(false)}</div>
    {/if}
    {#if !phoneHeader.selection}
    <div class="ml-auto flex min-w-0 items-center gap-2 {docked && !inlineTabs && !phoneSmall && pageTabs.length <= 4 && phoneHeader.glance ? 'flex-1 justify-between' : 'justify-end'}">
        {#if phoneHeader.glance}{@render phoneHeader.glance()}{/if}
        {#if !phoneHeader.hideLog}
            <LogStatusChip
                variant={inCopiedLog ? "pill" : "round"}
                {currentLogName}
                statusLine={syncShort}
                statusTitle={syncTitle}
                tone={syncTone}
                {version}
                pulsing={syncPhase === "syncing"}
                disabled={!dataReady}
                expanded={logTreeOpen}
                onOpen={openLogChip}
            />
        {/if}
    </div>
    {/if}
</header>

{#if pageTabs.length && !phoneHeader.selection}
    <!-- Phones always; on wider screens only pages without a PageHeader, which draws these itself. -->
    <div class="stor-section-strip" class:stor-inline-tabs={inlineTabs}>
        <RouteTabs label={phoneTitle + " pages"} tabs={pageTabs} />
    </div>
{/if}

{#if isMoreOpen && NavMoreDialog}
    <NavMoreDialog
        open={isMoreOpen}
        {userEmail}
        links={moreNavLinks.map(link => ({ ...link, path: linkHref(link.path), matchPaths: link.matchPaths ?? [link.path] }))}
        recent={recentShown}
        {nsfwLinks}
        {nsfwVisible}
        nsfwLocked={nsfwActive}
        onToggleNsfw={() => nsfwToggle.toggle()}
        settings={settingsLinks}
        {currentLogName}
        {syncLabel}
        {syncDescription}
        statusLine={syncLine}
        statusTitle={syncTitle}
        tone={syncTone}
        {version}
        pulsing={syncPhase === "syncing"}
        {dataReady}
        {offlineAvailable}
        onOpenChange={setMoreOpen}
        onOpenSyncIssues={onOpenSyncIssues}
        onOpenLogs={() => { setMoreOpen(false); openLogTree(); }}
    />
{/if}

<nav
    class="stor-mobile-nav stor-glass-strong fixed z-[55] grid md:hidden"
    style={`grid-template-columns: repeat(${mobilePrimaryLinks.length + 1}, minmax(0, 1fr))`}
    aria-label="Mobile navigation"
>
    {#each mobilePrimaryLinks as link}
        {@const Icon = link.icon}
        <!-- While the More sheet is open it owns the selection, so only one dock item looks selected. -->
        {@const active = isLinkActive(link) && !isMoreOpen}
        {@const badge = attention.badge(link.id)}
        <a
            href={linkHref(link.path)}
            class="group flex min-w-0 flex-col items-center justify-center gap-0.5 rounded-xl text-[10.5px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--stor-focus)] {active ? 'text-[var(--stor-accent-strong)]' : 'text-[var(--stor-muted-text)]'}"
            aria-current={active ? "page" : undefined}
            aria-label={badge ? `${link.label}, ${badge.label}` : undefined}
        >
            <span class="relative flex h-7 min-w-11 items-center justify-center rounded-full transition {active ? 'stor-droplet text-[var(--stor-accent-text)]' : 'group-active:bg-[var(--stor-surface-muted)]'}">
                <Icon class="h-[18px] w-[18px]" />
                {#if badge}<span class="stor-dock-badge {badge.tone === 'negative' ? 'stor-dock-badge-negative' : 'stor-dock-badge-warning'}" aria-hidden="true">{badge.count}</span>{/if}
            </span>
            <span class="max-w-full truncate px-0.5">{link.label}</span>
        </a>
    {/each}
    <button
        type="button"
        class="group relative flex min-w-0 flex-col items-center justify-center gap-0.5 rounded-xl text-[10.5px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--stor-focus)] {isMoreActive ? 'text-[var(--stor-accent-strong)]' : 'text-[var(--stor-muted-text)]'}"
        onclick={toggleMore}
        aria-current={activeMoreLink ? "page" : undefined}
        aria-label={moreButtonAriaLabel}
        aria-expanded={isMoreOpen}
    >
        <span class="relative flex h-7 min-w-11 items-center justify-center rounded-full transition {isMoreActive ? 'stor-droplet text-[var(--stor-accent-text)]' : 'group-active:bg-[var(--stor-surface-muted)]'}">
            <IconDots class="h-[18px] w-[18px]" />
            {#if showSyncDot}
                <span class="absolute right-1 top-0.5 h-2 w-2 rounded-full shadow-[0_0_0_2px_var(--stor-surface-raised)] {syncPresentation.tone === 'danger' ? 'bg-[var(--stor-negative)]' : 'bg-[var(--stor-warning)]'}" aria-hidden="true"></span>
            {/if}
        </span>
        {moreButtonLabel}
    </button>
</nav>
