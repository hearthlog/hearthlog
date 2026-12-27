<script lang="ts">
    import { onMount } from "svelte";
    import { page } from "$app/state";
    import { workspaceReadiness } from "@hearthlog/ui/state/readiness.js";
    import { currentPageResource } from "@hearthlog/ui/state/page-context.js";
    import Badge from "@hearthlog/ui/components/ui/Badge.svelte";
    import Button from "@hearthlog/ui/components/ui/Button.svelte";
    import {
        clearPerfEntries,
        formatDuration,
        getBaselineMetricLabel,
        getBaselineMetricDescription,
        measurementMetadata,
        getPerfEntries,
        subscribeToPerfEntries,
        summarizeBaselineMetrics,
        type PerfEntry,
        type PerfBaselineMetric,
    } from "@hearthlog/runtime/utils/perf.js";
    import IconDeleteOutline from "~icons/mdi/delete-outline";
    import IconDownload from "~icons/mdi/download";
    import IconRefresh from "~icons/mdi/refresh";

    let entries = $state<PerfEntry[]>([]);
    const documentId = measurementMetadata().documentId as string;
    const resource = currentPageResource();
    const launchMetrics: PerfBaselineMetric[] = [
        "firstContentfulPaint",
        "shellInteractive",
        "dataReady",
        "firstSyncComplete",
    ];
    const buildEntries = $derived(
        entries.filter((entry) => entry.metadata?.build === __BUILD_TIMESTAMP__),
    );
    const currentEntries = $derived(
        buildEntries.filter(
            (entry) => entry.metadata?.documentId === documentId,
        ),
    );
    const pageEntry = $derived(
        currentEntries.find(
            (entry) =>
                entry.baselineMetric === "pageContentReady" &&
                entry.metadata?.loadId === resource?.().measurement?.id,
        ),
    );
    const pageFailed = $derived(
        pageEntry?.metadata?.outcome === "failed" || resource?.().error,
    );
    let summaries = $derived(summarizeBaselineMetrics(buildEntries));
    let activeSummaries = $derived(
        summaries.filter((summary) => summary.sampleCount > 0),
    );
    let idleMetricCount = $derived(summaries.length - activeSummaries.length);
    let recentEntries = $derived(
        buildEntries
            .filter((entry) => entry.baselineMetric)
            .sort((left, right) => right.timestamp - left.timestamp)
            .slice(0, 8),
    );

    function refreshEntries() {
        entries = getPerfEntries();
    }

    function exportEntries() {
        const payload = JSON.stringify(
            {
                exportedAt: new Date().toISOString(),
                entries,
            },
            null,
            2,
        );
        const blob = new Blob([payload], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "performance-baseline.json";
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    }

    onMount(() => {
        refreshEntries();
        return subscribeToPerfEntries((nextEntries) => {
            entries = nextEntries;
        });
    });
</script>

<div class="min-w-0">
    <header
        class="flex flex-col gap-3 px-[var(--stor-panel-padding)] py-4 shadow-[inset_0_-1px_0_var(--stor-hairline)] sm:flex-row sm:items-center sm:justify-between"
    >
        <div>
            <h2 class="text-base font-semibold text-[var(--stor-ink)]">
                Performance
            </h2>
            {#if idleMetricCount > 0}
                <p class="mt-0.5 text-xs text-[var(--stor-muted-text)]">
                    {idleMetricCount} idle metric{idleMetricCount === 1 ? "" : "s"}
                </p>
            {/if}
        </div>

        <div class="flex flex-wrap gap-2">
            <Button variant="secondary" size="sm" onclick={refreshEntries}>
                <IconRefresh class="h-4 w-4" />
                Refresh
            </Button>
            <Button
                variant="secondary"
                size="sm"
                onclick={exportEntries}
                disabled={entries.length === 0}
            >
                <IconDownload class="h-4 w-4" />
                Export
            </Button>
            <Button
                variant="destructive"
                size="sm"
                onclick={() => {
                    clearPerfEntries();
                    refreshEntries();
                }}
                disabled={entries.length === 0}
            >
                <IconDeleteOutline class="h-4 w-4" />
                Clear
            </Button>
        </div>
    </header>

    <div class="space-y-6 p-[var(--stor-panel-padding)]">
        <div class="grid gap-4 lg:grid-cols-2">
            <section
                class="rounded-2xl bg-[var(--stor-surface-muted)] p-4"
                aria-label="Current page performance"
            >
                <h3 class="text-sm font-semibold text-[var(--stor-ink)]">
                    Current page
                </h3>
                <p class="mt-1 break-all font-mono text-xs text-[var(--stor-muted-text)]">
                    {page.url.pathname}{page.url.search}
                </p>
                <dl class="mt-3">
                    <div class="flex justify-between gap-3 text-xs">
                        <dt class="font-medium text-[var(--stor-ink)]">
                            {getBaselineMetricLabel("pageContentReady")}
                        </dt>
                        <dd
                            class="shrink-0 font-semibold tabular-nums {pageFailed
                                ? 'text-[var(--stor-negative)]'
                                : 'text-[var(--stor-ink)]'}"
                        >
                            {pageFailed
                                ? "Failed"
                                : pageEntry
                                  ? formatDuration(pageEntry.durationMs)
                                  : resource?.().loading
                                    ? "Pending"
                                    : "Not recorded"}
                        </dd>
                    </div>
                </dl>
                <p class="mt-1.5 text-xs text-[var(--stor-muted-text)]">
                    {#if pageEntry?.metadata?.kind === "startup"}
                        From opening the app, including local workspace setup.
                    {:else if pageEntry?.metadata?.kind === "navigation"}
                        From navigating to this page until its required data has rendered.
                    {:else if pageEntry?.metadata?.kind === "refresh"}
                        Background refresh; previously loaded content stays visible.
                    {:else if resource?.().loading}
                        Waiting for this page's required data to render.
                    {:else}
                        No retained sample for this page. Navigate or reload to record one.
                    {/if}
                </p>
            </section>

            <section
                class="rounded-2xl bg-[var(--stor-surface-muted)] p-4"
                aria-label="App launch performance"
            >
                <h3 class="text-sm font-semibold text-[var(--stor-ink)]">
                    App launch
                </h3>
                <p class="mt-1 text-xs text-[var(--stor-muted-text)]">
                    Elapsed since opening the app. These milestones overlap; do not add them together.
                </p>
                <dl class="mt-3 space-y-3">
                    {#each launchMetrics as metric}
                        {@const entry = currentEntries.find(
                            (item) => item.baselineMetric === metric,
                        )}
                        {@const failed =
                            entry?.metadata?.outcome === "failed" ||
                            (metric === "dataReady" && $workspaceReadiness.error)}
                        <div>
                            <div class="flex justify-between gap-3 text-xs">
                                <dt class="font-medium text-[var(--stor-ink)]">
                                    {getBaselineMetricLabel(metric)}
                                </dt>
                                <dd
                                    class="shrink-0 font-semibold tabular-nums {failed
                                        ? 'text-[var(--stor-negative)]'
                                        : 'text-[var(--stor-ink)]'}"
                                >
                                    {failed
                                        ? "Failed"
                                        : entry?.metadata?.outcome === "offline"
                                          ? "Offline"
                                          : entry?.metadata?.outcome === "skipped"
                                            ? "Skipped"
                                            : entry
                                              ? formatDuration(entry.durationMs)
                                              : "Pending"}
                                </dd>
                            </div>
                            <p class="mt-0.5 text-xs text-[var(--stor-muted-text)]">
                                {getBaselineMetricDescription(metric)}
                            </p>
                            {#if entry}
                                <p class="mt-0.5 break-all font-mono text-[11px] text-[var(--stor-muted-text)]">
                                    {entry.metadata?.kind} · {entry.metadata?.route}
                                </p>
                            {/if}
                        </div>
                    {/each}
                </dl>
            </section>
        </div>

        <section>
            <h3 class="text-sm font-semibold text-[var(--stor-ink)]">
                History for this build
            </h3>
            {#if activeSummaries.length > 0}
                <div class="mt-3 overflow-hidden rounded-2xl bg-[var(--stor-surface-muted)]/60">
                    {#each activeSummaries as summary}
                        <section
                            class="grid gap-3 p-3.5 shadow-[inset_0_-1px_0_var(--stor-hairline)] last:shadow-none sm:grid-cols-[minmax(0,1fr)_5.5rem_5.5rem_4rem] sm:items-center"
                        >
                            <div class="min-w-0">
                                <h4 class="truncate text-sm font-semibold text-[var(--stor-ink)]">
                                    {summary.label}
                                </h4>
                                <p class="mt-0.5 text-xs text-[var(--stor-muted-text)]">
                                    {summary.group} · {summary.sampleCount} sample{summary.sampleCount === 1
                                        ? ""
                                        : "s"}
                                </p>
                                <p class="mt-1 text-xs text-[var(--stor-muted-text)]">
                                    {summary.description}
                                </p>
                            </div>
                            <div>
                                <div class="stor-overline">Latest</div>
                                <div class="text-sm font-semibold tabular-nums text-[var(--stor-ink)]">
                                    {summary.latestMs !== null
                                        ? formatDuration(summary.latestMs)
                                        : "—"}
                                </div>
                            </div>
                            <div>
                                <div class="stor-overline">Avg</div>
                                <div class="text-sm font-semibold tabular-nums text-[var(--stor-ink)]">
                                    {summary.averageMs !== null
                                        ? formatDuration(summary.averageMs)
                                        : "—"}
                                </div>
                            </div>
                            <div>
                                <div class="stor-overline">Slow</div>
                                <div
                                    class="text-sm font-semibold tabular-nums {summary.slowCount > 0
                                        ? 'text-[var(--stor-warning)]'
                                        : 'text-[var(--stor-ink)]'}"
                                >
                                    {summary.slowCount}
                                </div>
                            </div>
                        </section>
                    {/each}
                </div>
            {:else}
                <div class="mt-3 rounded-2xl bg-[var(--stor-surface-muted)] py-6 text-center">
                    <p class="text-sm text-[var(--stor-muted-text)]">
                        No performance samples yet.
                    </p>
                </div>
            {/if}
        </section>

        <section>
            <div class="mb-3 flex items-center justify-between gap-3">
                <h3 class="text-sm font-semibold text-[var(--stor-ink)]">
                    Recent samples
                </h3>
                <Badge>{recentEntries.length}</Badge>
            </div>

            {#if recentEntries.length > 0}
                <div class="overflow-hidden rounded-2xl bg-[var(--stor-surface-muted)]/60">
                    {#each recentEntries as entry}
                        <div
                            class="grid gap-1 px-3.5 py-2.5 text-xs shadow-[inset_0_-1px_0_var(--stor-hairline)] last:shadow-none sm:grid-cols-[minmax(0,1fr)_7rem_10rem] sm:items-center"
                        >
                            <div class="min-w-0">
                                <div class="truncate font-medium text-[var(--stor-ink)]">
                                    {entry.baselineMetric
                                        ? getBaselineMetricLabel(
                                              entry.baselineMetric,
                                          )
                                        : entry.operation}
                                </div>
                                <div class="truncate font-mono text-[11px] text-[var(--stor-muted-text)]">
                                    {entry.metadata?.route ?? "Legacy sample"} · {entry.metadata?.kind ?? entry.category} · {entry.metadata?.outcome ?? "success"}
                                </div>
                            </div>
                            <div class="font-semibold tabular-nums text-[var(--stor-ink)]">
                                {formatDuration(entry.durationMs)}
                            </div>
                            <div class="tabular-nums text-[var(--stor-muted-text)] sm:text-right">
                                {new Date(entry.timestamp).toLocaleTimeString()}
                            </div>
                        </div>
                    {/each}
                </div>
            {:else}
                <div class="rounded-2xl bg-[var(--stor-surface-muted)] py-8 text-center">
                    <p class="text-sm text-[var(--stor-muted-text)]">
                        No samples yet.
                    </p>
                </div>
            {/if}
        </section>
    </div>
</div>
