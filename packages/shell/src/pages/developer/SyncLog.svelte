<script lang="ts">
    import { onMount } from "svelte";
    import Badge from "@hearthlog/ui/components/ui/Badge.svelte";
    import Button from "@hearthlog/ui/components/ui/Button.svelte";
    import {
        syncLog,
        clearSyncLog,
        loadSyncLog,
        loadMoreSyncLog,
        type SyncLogType,
    } from "@hearthlog/runtime/store/sync.svelte.js";
    import IconChevronRight from "~icons/mdi/chevron-right";
    import IconDeleteOutline from "~icons/mdi/delete-outline";

    type SyncBadgeVariant = "success" | "info" | "warning" | "danger" | "default";

    const typeConfig: Record<
        SyncLogType,
        { label: string; variant: SyncBadgeVariant }
    > = {
        upload: { label: "UPLOAD", variant: "success" },
        download: { label: "DOWNLOAD", variant: "info" },
        ws_receive: { label: "WEBSOCKET", variant: "info" },
        ws_ready: { label: "READY", variant: "success" },
        ws_close: { label: "DISCONNECT", variant: "default" },
        ws_error: { label: "WS ERROR", variant: "warning" },
        ws_resync: { label: "RESYNC", variant: "info" },
        drain: { label: "DRAIN", variant: "warning" },
        error: { label: "ERROR", variant: "danger" },
    };

    let expandedIds = $state<Set<string>>(new Set());
    let isLoadingMore = $state(false);

    onMount(() => {
        loadSyncLog();
    });

    function toggleExpanded(id: string) {
        const newSet = new Set(expandedIds);
        if (newSet.has(id)) {
            newSet.delete(id);
        } else {
            newSet.add(id);
        }
        expandedIds = newSet;
    }

    function formatTime(date: Date): string {
        return date.toLocaleTimeString("en-US", {
            hour12: false,
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
        });
    }

    async function handleLoadMore() {
        isLoadingMore = true;
        try {
            await loadMoreSyncLog();
        } finally {
            isLoadingMore = false;
        }
    }
</script>

<section class="min-w-0 p-[var(--stor-panel-padding)]">
    <div class="mb-3 flex items-center justify-between gap-3">
        <h2 class="text-base font-semibold text-[var(--stor-ink)]">
            Recent sync
        </h2>
        <div class="flex items-center gap-2">
            <span class="text-xs tabular-nums text-[var(--stor-muted-text)]">
                {syncLog.entries.length} entries{syncLog.hasMore ? "+" : ""}
            </span>
            {#if syncLog.entries.length > 0}
                <Button
                    variant="ghost"
                    size="sm"
                    onclick={clearSyncLog}
                >
                    <IconDeleteOutline class="h-4 w-4" />
                    Clear
                </Button>
            {/if}
        </div>
    </div>

    {#if syncLog.entries.length > 0}
        <div
            class="max-h-80 overflow-y-auto rounded-xl bg-[var(--stor-surface-muted)]/60"
        >
            {#each syncLog.entries as entry (entry.id)}
                {@const config = typeConfig[entry.type]}
                <button
                    type="button"
                    class="w-full px-3 py-2 text-left shadow-[inset_0_-1px_0_var(--stor-hairline)] transition-colors last:shadow-none hover:bg-[var(--stor-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--stor-focus)]"
                    onclick={() => entry.details && toggleExpanded(entry.id)}
                    aria-expanded={entry.details
                        ? expandedIds.has(entry.id)
                        : undefined}
                >
                    <div class="flex items-center gap-2">
                        <span
                            class="w-14 shrink-0 font-mono text-[11px] tabular-nums text-[var(--stor-muted-text)]"
                        >
                            {formatTime(entry.timestamp)}
                        </span>
                        <Badge
                            variant={config.variant}
                            dot={false}
                            class="shrink-0 text-[10px] font-semibold uppercase tracking-wide"
                        >
                            {config.label}
                        </Badge>
                        <span class="flex-1 truncate text-xs text-[var(--stor-ink)]">
                            {entry.message}
                        </span>
                        {#if entry.details}
                            <IconChevronRight
                                class="h-4 w-4 shrink-0 text-[var(--stor-faint-text)] transition-transform {expandedIds.has(entry.id)
                                    ? 'rotate-90 text-[var(--stor-muted-text)]'
                                    : ''}"
                                aria-hidden="true"
                            />
                        {/if}
                    </div>
                    {#if entry.details && expandedIds.has(entry.id)}
                        <div
                            class="mt-2 ml-[4rem] rounded-lg bg-[var(--stor-surface)] px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-[var(--stor-muted-text)]"
                        >
                            {entry.details}
                        </div>
                    {/if}
                </button>
            {/each}

            {#if syncLog.hasMore}
                <div class="flex justify-center py-2">
                    <Button
                        variant="ghost"
                        size="sm"
                        onclick={handleLoadMore}
                        disabled={isLoadingMore}
                    >
                        {isLoadingMore ? "Loading…" : "Load more"}
                    </Button>
                </div>
            {/if}
        </div>
    {:else}
        <div
            class="rounded-xl bg-[var(--stor-surface-muted)] py-6 text-center"
        >
            <p class="text-sm text-[var(--stor-muted-text)]">No sync events</p>
        </div>
    {/if}
</section>
