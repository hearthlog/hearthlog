<script lang="ts">
    import type { Snippet } from "svelte";
    import { scrollEdge } from "../utils/scroll-edge.js";
    import RouteTabs from "./ui/RouteTabs.svelte";
    import { sectionTabs } from "../state/section-tabs.svelte.js";

    let { title, showTitle = false, children, context, tabs, views, tools, condensed, sticky = false, sections = true, sidebarTabs = false, class: className = "" }: {
        title: string;
        /**
         * The open section's pages (from the manifest) lead the header row on tablet and desktop; the shell shows
         * them on phones. Turn off for a page that is not one of them, such as a full-screen editor.
         */
        sections?: boolean;
        /** @deprecated Modules no longer draw their own section tabs; a page that still passes them in `tabs` sets this. */
        sidebarTabs?: boolean;
        /** Detail pages name their subject, so the title stays visible. */
        showTitle?: boolean;
        /**
         * Keeps the header row in view while the page scrolls (from 768px): once it reaches the top of the page panel
         * it turns into a glass capsule, and the title and context step aside without moving
         * anything below. For pages that scroll the page itself; a list that scrolls on its own keeps its header above it.
         */
        sticky?: boolean;
        /** Shown in the capsule after the page's name while a sticky header is stuck: one short figure. */
        condensed?: Snippet;
        /** `tabs`: controls that follow the section tabs in the first row (a month switcher). `children`: the page's actions, at the row's end. */
        children?: Snippet; context?: Snippet; tabs?: Snippet;
        /** A second row for ways to look at this page (views) on the left and its tools (search, filters, sort) on the right. */
        views?: Snippet; tools?: Snippet;
        class?: string;
    } = $props();

    let stuck = $state(false);
    const ownSections = $derived(sections && !sidebarTabs && !showTitle && sectionTabs.tabs.length > 1);

    /** How far the row sits below the header's top, so the row (not the title above it) sticks 10px from the edge. */
    function measureLead(header: HTMLElement): () => void {
        const row = header.querySelector<HTMLElement>(":scope > .stor-page-header-row");
        if (!row) return () => {};
        const observer = new ResizeObserver(() => header.style.setProperty("--stor-header-lead", `${row.offsetTop}px`));
        observer.observe(header);
        return () => observer.disconnect();
    }
</script>
<header
    class="stor-page-header {className}"
    data-stor-drag
    data-sticky={sticky ? "" : undefined}
    data-section-tabs={ownSections ? "" : undefined}
    {@attach sticky && measureLead}
    {@attach sticky && scrollEdge({ edge: "stuck", onChange: (value) => (stuck = value) })}
>
    {#if showTitle}
        <h1 class="stor-page-title">{title}</h1>
    {:else}
        <h1 class="sr-only">{title}</h1>
    {/if}
    <div class={["stor-page-header-row", stuck && "stor-glass-strong"]}>
        {#if sticky && (showTitle || condensed)}
            <span class="stor-page-header-condensed">
                {#if showTitle}<span class="stor-serif-title" aria-hidden="true">{title}</span>{/if}
                {@render condensed?.()}
            </span>
        {/if}
        {#if ownSections}<div class="stor-sidebar-owned-tabs min-w-0 max-w-full"><RouteTabs label={sectionTabs.label} tabs={sectionTabs.tabs} /></div>{/if}
        {#if tabs}<div class="min-w-0 max-w-full {sidebarTabs ? 'stor-sidebar-owned-tabs' : ''}">{@render tabs()}</div>{/if}
        {#if children}<div class="stor-toolbar ml-auto justify-end">{@render children()}</div>{/if}
        {#if views || tools}
            <!-- A full-width line inside the row, so a stuck header's glass capsule holds both rows. -->
            <div class="stor-page-header-views">
                {#if views}<div class="min-w-0 max-w-full">{@render views()}</div>{/if}
                {#if tools}<div class="stor-toolbar ml-auto justify-end">{@render tools()}</div>{/if}
            </div>
        {/if}
    </div>
    {#if context}<div class={tabs || ownSections || views ? 'mt-3' : ''}>{@render context()}</div>{/if}
</header>
