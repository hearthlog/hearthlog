<script lang="ts">
    import { untrack } from "svelte";
    import { goto } from "$app/navigation";
    import { page } from "$app/state";
    import { Tabs } from "bits-ui";
    import { tenant } from "@hearthlog/contracts/tenant/config";
    import {
        formatSqliteBytes,
        type LocalSqliteStats as LocalSqliteStatsData,
    } from "@hearthlog/runtime/db/local-statistics.js";
    import type { AppEvent } from "@hearthlog/runtime/event/index.js";
    import {
        downloadLocalDatabase,
        getLocalRecoverySummary,
        resetLocalDataFromLedger,
        retryLocalMigration,
        type LocalRecoverySummary,
    } from "@hearthlog/runtime/recovery/local-recovery.js";
    import { providePageResource } from "@hearthlog/runtime/runtime/page-data.svelte.js";
    import { refreshPageData } from "@hearthlog/runtime/runtime/refresh.js";
    import { events as eventsSignal } from "@hearthlog/runtime/store/events.svelte.js";
    import { localStoreStatus } from "@hearthlog/runtime/store/local-store.svelte.js";
    import {
        clearOutbox,
        type OutboxEvent,
    } from "@hearthlog/runtime/store/outbox.js";
    import { describeAppDataState } from "@hearthlog/runtime/store/sync-state.js";
    import { getSyncPhase, syncStatus } from "@hearthlog/runtime/store/sync.svelte.js";
    import PageDataStatus from "@hearthlog/shell/components/layout/PageDataStatus.svelte";
    import ConfirmDialog from "@hearthlog/ui/components/ConfirmDialog.svelte";
    import EmptyState from "@hearthlog/ui/components/EmptyState.svelte";
    import PageHeader from "@hearthlog/ui/components/PageHeader.svelte";
    import DataPlaceholder from "@hearthlog/ui/components/data/DataPlaceholder.svelte";
    import DataValue from "@hearthlog/ui/components/data/DataValue.svelte";
    import Badge from "@hearthlog/ui/components/ui/Badge.svelte";
    import Button from "@hearthlog/ui/components/ui/Button.svelte";
    import Notice from "@hearthlog/ui/components/ui/Notice.svelte";
    import PageSheet from "@hearthlog/ui/components/ui/PageSheet.svelte";
    import SearchField from "@hearthlog/ui/components/ui/SearchField.svelte";
    import { tabIndicator } from "@hearthlog/ui/components/ui/tab-indicator.js";
    import { notify } from "@hearthlog/ui/state/notifications.svelte.js";
    import { workspaceReadiness } from "@hearthlog/ui/state/readiness.js";
    import IconArrowRight from "~icons/mdi/arrow-right";
    import IconDeleteOutline from "~icons/mdi/delete-outline";
    import IconDownload from "~icons/mdi/download";
    import IconRefresh from "~icons/mdi/refresh";
    import IconUpload from "~icons/mdi/upload";
    import DatabaseBrowser from "./DatabaseBrowser.svelte";
    import Event from "./Event.svelte";
    import EventLogManager from "./EventLogManager.svelte";
    import IndexedDbStats from "./IndexedDbStats.svelte";
    import LaunchHistory from "./LaunchHistory.svelte";
    import LedgerAdmin from "./LedgerAdmin.svelte";
    import LocalSqliteStats from "./LocalSqliteStats.svelte";
    import PendingWorkImport from "./PendingWorkImport.svelte";
    import PerformanceDashboard from "./PerformanceDashboard.svelte";
    import StackInfo from "./StackInfo.svelte";
    import StorageEngine from "./StorageEngine.svelte";
    import SyncLog from "./SyncLog.svelte";

    let { data } = $props();
    const resource = $derived(data.pageResource);
    providePageResource(() => resource);

    let isResetting = $state(false);
    let resetStatus = $state("");
    let recoverySummary = $state<LocalRecoverySummary>({
        pending: null,
        blocked: null,
    });
    const events = $derived(resource.data.events as AppEvent[]);
    const sqliteStats = $derived(
        resource.data.sqliteStats as LocalSqliteStatsData | null,
    );
    let eventSearch = $state("");
    let allExpanded = $state(false);
    let eventStates = $state<Record<string, boolean>>({});

    // Confirmation dialog states
    let showClearOutboxConfirm = $state(false);
    let showResetDbConfirm = $state(false);

    // Outbox debug state
    const outboxEvents = $derived(resource.data.outboxEvents as OutboxEvent[]);
    const queuedCount = $derived(
        sqliteStats?.activeLog?.pendingOperationCount ?? 0,
    );
    let isDrainingOutbox = $state(false);
    let outboxMessage = $state("");

    const buildDate = new Date(__BUILD_TIMESTAMP__).toLocaleString("en-US");
    type DeveloperTab =
        | "overview"
        | "events"
        | "database"
        | "performance"
        | "ledger";
    const activeTab = $derived.by(() => {
        const requested = parseDeveloperTab(page.url.searchParams.get("tab"));
        return requested === "ledger" && !tenant.admin ? "overview" : requested;
    });
    const pageTitle = $derived(
        activeTab === "database"
            ? `Local storage | ${tenant.title}`
            : activeTab === "ledger"
              ? `Ledger Admin | ${tenant.title}`
              : activeTab === "events"
                ? `Developer Events | ${tenant.title}`
                : activeTab === "performance"
                  ? `Developer Performance | ${tenant.title}`
                  : `Developer Overview | ${tenant.title}`,
    );
    const resetConfirmMessage = $derived.by(() => {
        const pending =
            recoverySummary.pending === null
                ? "an unknown number of"
                : recoverySummary.pending;
        const blocked =
            recoverySummary.blocked === null
                ? "an unknown number of"
                : recoverySummary.blocked;
        return `This deletes local data, including ${pending} pending events and ${blocked} blocked operations. Download SQLite first if you may need them. Remote events will be restored through normal sync after reload.`;
    });
    const syncSummary = $derived.by(() => {
        return describeAppDataState({
            localStorePhase: localStoreStatus.phase,
            localStoreErrorMessage: localStoreStatus.errorMessage,
            syncPhase: getSyncPhase(),
            syncErrorMessage: syncStatus.errorMessage,
            pendingUploads: syncStatus.pendingUploads,
            needsAttention: syncStatus.needsAttention,
            lastSyncedAt: syncStatus.lastSyncedAt,
        });
    });

    const outboxSummary = $derived.by(() => {
        if (queuedCount === 0) return "No queued operations";
        if (queuedCount === 1) return "1 queued operation";
        return `${queuedCount} queued operations`;
    });

    const storageSummaryValue = $derived(
        sqliteStats
            ? formatSqliteBytes(sqliteStats.allocatedBytes)
            : (localStoreStatus.storageType ?? "Inspect"),
    );

    const storageSummaryDetail = $derived.by(() => {
        const parts: string[] = [];
        if (localStoreStatus.storageType) parts.push(localStoreStatus.storageType);
        if (sqliteStats) {
            parts.push(
                `${sqliteStats.tableCount} ${sqliteStats.tableCount === 1 ? "table" : "tables"}`,
            );
        }
        return parts.length > 0 ? parts.join(" · ") : "SQLite & IndexedDB";
    });

    const filteredEvents = $derived(
        events.filter((e) => {
            if (!eventSearch) return true;
            const search = eventSearch.toLowerCase();
            const typeMatch = e.type?.toLowerCase().includes(search) ?? false;
            const idMatch = e.id?.toLowerCase().includes(search) ?? false;
            const payloadString = e.payload
                ? JSON.stringify(e.payload).toLowerCase()
                : "";
            const payloadMatch = payloadString.includes(search);
            return typeMatch || idMatch || payloadMatch;
        }),
    );

    function outboxBadgeVariant(
        status: OutboxEvent["status"],
    ): "warning" | "info" | "danger" | "default" {
        if (status === "pending") return "warning";
        if (status === "syncing") return "info";
        if (status === "failed" || status === "needs_attention") return "danger";
        return "default";
    }

    function toggleAllEvents() {
        allExpanded = !allExpanded;
        const newStates: Record<string, boolean> = {};
        events.forEach((e) => {
            newStates[e.id] = allExpanded;
        });
        eventStates = newStates;
    }

    async function refreshOutbox() {
        if (resource.loading) return;
        try {
            await refreshPageData("app:developer");
        } catch (error) {
            console.error("Failed to refresh outbox", error);
        }
    }

    async function handleClearOutbox() {
        if (resource.loading) return;
        showClearOutboxConfirm = true;
    }

    async function executeClearOutbox() {
        if (resource.loading) return;
        showClearOutboxConfirm = false;
        try {
            await clearOutbox();
            const { rebuildReadModel } = await import(
                "@hearthlog/runtime/event/index.js"
            );
            await rebuildReadModel();
            outboxMessage = "Outbox cleared";
            await refreshOutbox();
            syncStatus.pendingUploads = 0;
            setTimeout(() => (outboxMessage = ""), 2000);
        } catch (error) {
            outboxMessage = `Error: ${error instanceof Error ? error.message : String(error)}`;
        }
    }

    async function handleDrainOutbox() {
        if (!$workspaceReadiness.ready) return;
        isDrainingOutbox = true;
        outboxMessage = "Draining outbox...";
        try {
            // Import the drain function from sync to use the proper upload logic
            const { signalLocalChange } = await import(
                "@hearthlog/runtime/store/sync.svelte.js"
            );
            signalLocalChange();
            outboxMessage = "Drain triggered - check Network tab";
            await new Promise((resolve) => setTimeout(resolve, 2000));
            await refreshOutbox();
        } catch (error) {
            outboxMessage = `Error: ${error instanceof Error ? error.message : String(error)}`;
        } finally {
            isDrainingOutbox = false;
            setTimeout(() => (outboxMessage = ""), 3000);
        }
    }

    async function downloadSqliteDb() {
        if (resource.loading) return;
        try {
            await downloadLocalDatabase();
        } catch (error) {
            console.error("Failed to download SQLite DB:", error);
            notify.error("Failed to download the SQLite database");
        }
    }

    async function refreshEvents() {
        if (resource.loading) return;
        try {
            await refreshPageData("app:developer");
        } catch (error) {
            console.error("Failed to refresh events", error);
        }
    }

    let lastEventsUpdate = untrack(() => eventsSignal.updatedAt);
    $effect(() => {
        const updatedAt = eventsSignal.updatedAt;
        if (
            activeTab !== "events" ||
            resource.loading ||
            updatedAt === lastEventsUpdate
        ) {
            return;
        }
        lastEventsUpdate = updatedAt;
        void refreshEvents();
    });

    // Check if we just reset the database
    if (
        typeof window !== "undefined" &&
        sessionStorage.getItem("databaseReset") === "true"
    ) {
        resetStatus = "Database successfully reset from remote!";
        sessionStorage.removeItem("databaseReset");
        // Clear the status after 3 seconds
        setTimeout(() => {
            resetStatus = "";
        }, 3000);
    }

    async function resetDatabase() {
        if (!$workspaceReadiness.ready) return;
        recoverySummary = await getLocalRecoverySummary();
        showResetDbConfirm = true;
    }

    async function executeResetDatabase() {
        if (resource.loading) return;
        showResetDbConfirm = false;

        isResetting = true;
        resetStatus = "Stopping synchronization...";

        try {
            await resetLocalDataFromLedger();
        } catch (error: unknown) {
            resetStatus = `Error: ${error instanceof Error ? error.message : String(error)}`;
            console.error("Reset error:", error);
            isResetting = false;
        }
    }

    async function retryMigration(): Promise<void> {
        resetStatus = "Retrying local migration...";
        try {
            await retryLocalMigration();
            resetStatus = "Local migration completed.";
        } catch (error) {
            resetStatus = `Error: ${error instanceof Error ? error.message : String(error)}`;
        }
    }

    function parseDeveloperTab(value: string | null): DeveloperTab {
        return value === "events" ||
            value === "database" ||
            value === "performance" ||
            value === "ledger"
            ? value
            : "overview";
    }

    async function navigateToTab(value: string): Promise<void> {
        const tab = parseDeveloperTab(value);
        const nextUrl = new URL(page.url);
        nextUrl.searchParams.set("tab", tab);
        if (tab !== "database") {
            nextUrl.searchParams.delete("table");
            nextUrl.searchParams.delete("page");
            nextUrl.searchParams.delete("pageSize");
            nextUrl.searchParams.delete("sort");
            nextUrl.searchParams.delete("direction");
        }

        const nextPath = `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`;
        const currentPath = `${page.url.pathname}${page.url.search}${page.url.hash}`;
        if (nextPath === currentPath) return;

        await goto(nextPath, {
            reset: false,
        });
    }
</script>

<svelte:head>
    <title>{pageTitle}</title>
</svelte:head>
<PageDataStatus {resource} />

<div class="stor-sheet-page">
    <PageHeader title="Developer" class="stor-module-header">
        {#snippet tabs()}
            <Tabs.Root
                value={activeTab}
                onValueChange={(value) => void navigateToTab(value)}
            >
                <Tabs.List
                    class="stor-page-tabs stor-primary-tabs mobile-scroll flex max-w-full items-center overflow-x-auto"
                    aria-label="Developer view"
                    {@attach tabIndicator}
                >
                    <Tabs.Trigger value="overview" class="stor-page-tab">
                        Overview
                    </Tabs.Trigger>
                    <Tabs.Trigger value="events" class="stor-page-tab">
                        Events
                    </Tabs.Trigger>
                    <Tabs.Trigger value="database" class="stor-page-tab">
                        Storage
                    </Tabs.Trigger>
                    <Tabs.Trigger value="performance" class="stor-page-tab">
                        Performance
                    </Tabs.Trigger>
                    {#if tenant.admin}
                        <Tabs.Trigger value="ledger" class="stor-page-tab">
                            Ledger
                        </Tabs.Trigger>
                    {/if}
                </Tabs.List>
            </Tabs.Root>
        {/snippet}
        <span
            class="hidden text-xs tabular-nums text-[var(--stor-muted-text)] md:inline"
        >
            Build {buildDate}
        </span>
    </PageHeader>

    <PageSheet label="Developer tools">
        {#if localStoreStatus.storageType === "memory"}
            <div
                class="shrink-0 px-4 pt-4 sm:px-5 sm:pt-5"
                data-testid="storage-memory-banner"
            >
                <Notice
                    tone="negative"
                    role="alert"
                    title="Not saved on this device"
                >
                    <span class="text-[var(--stor-ink)]">
                        SQLite could not open the database file and is running in memory. Everything downloads and rebuilds again on the next launch.
                    </span>
                </Notice>
            </div>
        {/if}

        {#if activeTab === "overview"}
            <div class="dev-sheet-body min-h-0 flex-1 overflow-y-auto">
                <div
                    class="grid grid-cols-2 shadow-[inset_0_-1px_0_var(--stor-hairline)] sm:grid-cols-4"
                    aria-label="Local status"
                >
                    <div
                        class="min-w-0 px-4 py-3.5 shadow-[inset_-1px_-1px_0_var(--stor-hairline)] sm:px-[var(--stor-panel-padding)] sm:py-4 sm:shadow-[inset_-1px_0_0_var(--stor-hairline)]"
                    >
                        <p class="stor-overline">Sync</p>
                        <p
                            class="mt-1 truncate text-sm font-semibold text-[var(--stor-ink)]"
                            title={syncSummary.label}
                        >
                            {syncSummary.label}
                        </p>
                        <p class="mt-0.5 hidden text-xs text-[var(--stor-muted-text)] sm:block">
                            {syncSummary.description}
                        </p>
                    </div>

                    <div
                        class="min-w-0 px-4 py-3.5 shadow-[inset_0_-1px_0_var(--stor-hairline)] sm:px-[var(--stor-panel-padding)] sm:py-4 sm:shadow-[inset_-1px_0_0_var(--stor-hairline)]"
                    >
                        <p class="stor-overline">Outbox</p>
                        <p class="mt-1 text-sm font-semibold tabular-nums text-[var(--stor-ink)]">
                            <span class="sm:hidden">
                                <DataValue>{queuedCount}</DataValue> queued
                            </span>
                            <span class="hidden sm:inline">
                                <DataValue>{outboxSummary}</DataValue>
                            </span>
                        </p>
                        <p class="mt-0.5 hidden text-xs text-[var(--stor-muted-text)] sm:block">
                            Active log
                        </p>
                    </div>

                    <div
                        class="min-w-0 px-4 py-3.5 shadow-[inset_-1px_0_0_var(--stor-hairline)] sm:px-[var(--stor-panel-padding)] sm:py-4"
                    >
                        <p class="stor-overline">Local data</p>
                        <p class="mt-1 truncate text-sm font-semibold capitalize text-[var(--stor-ink)]">
                            {localStoreStatus.phase}
                        </p>
                        <p class="mt-0.5 hidden text-xs text-[var(--stor-muted-text)] sm:block">
                            {localStoreStatus.phase === "ready"
                                ? "SQLite opened"
                                : (localStoreStatus.errorMessage ??
                                  "Waiting for local storage")}
                        </p>
                    </div>

                    <button
                        type="button"
                        class="group min-w-0 px-4 py-3.5 text-left transition-colors hover:bg-[var(--stor-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--stor-focus)] sm:px-[var(--stor-panel-padding)] sm:py-4"
                        onclick={() => void navigateToTab("database")}
                    >
                        <p class="stor-overline flex items-center justify-between gap-2">
                            <span>Storage</span>
                            <IconArrowRight
                                class="h-3.5 w-3.5 text-[var(--stor-muted-text)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--stor-ink)]"
                                aria-hidden="true"
                            />
                        </p>
                        <p class="mt-1 truncate text-sm font-semibold tabular-nums text-[var(--stor-ink)]">
                            <DataValue>{storageSummaryValue}</DataValue>
                        </p>
                        <p class="mt-0.5 hidden truncate text-xs text-[var(--stor-muted-text)] sm:block">
                            {storageSummaryDetail}
                        </p>
                    </button>
                </div>

                <div class="shadow-[inset_0_-1px_0_var(--stor-hairline)]">
                    <StackInfo stats={sqliteStats} />
                </div>

                <div class="shadow-[inset_0_-1px_0_var(--stor-hairline)]">
                    <LaunchHistory />
                </div>

                <div
                    class="grid min-w-0 shadow-[inset_0_-1px_0_var(--stor-hairline)] xl:grid-cols-[minmax(0,1.35fr)_minmax(18rem,1fr)]"
                >
                    <div
                        class="min-w-0 shadow-[inset_0_-1px_0_var(--stor-hairline)] xl:shadow-[inset_-1px_0_0_var(--stor-hairline)]"
                    >
                        <SyncLog />
                    </div>

                    <section class="min-w-0 p-[var(--stor-panel-padding)]">
                        <div class="flex items-center justify-between gap-3">
                            <h2 class="text-base font-semibold text-[var(--stor-ink)]">
                                Sync queue
                            </h2>
                            <Badge>
                                <DataValue>{queuedCount}</DataValue>
                            </Badge>
                        </div>

                        <div class="mt-3 grid grid-cols-2 gap-2">
                            <Button
                                variant="secondary"
                                size="sm"
                                onclick={refreshOutbox}
                                disabled={resource.loading}
                            >
                                <IconRefresh class="h-4 w-4" />
                                Refresh
                            </Button>
                            <Button
                                size="sm"
                                onclick={handleDrainOutbox}
                                disabled={resource.loading ||
                                    isDrainingOutbox ||
                                    queuedCount === 0}
                            >
                                <IconUpload class="h-4 w-4" />
                                {isDrainingOutbox ? "Draining" : "Drain"}
                            </Button>
                        </div>

                        {#if outboxMessage}
                            <Notice
                                tone={outboxMessage.startsWith("Error:")
                                    ? "negative"
                                    : "muted"}
                                role="status"
                                class="mt-3"
                            >
                                {outboxMessage}
                            </Notice>
                        {/if}

                        <div class="mt-3">
                            {#if resource.loading}
                                <DataPlaceholder />
                            {:else if queuedCount > 0}
                                <div class="max-h-80 space-y-2 overflow-y-auto pr-1">
                                    {#each outboxEvents as item (item.eventId)}
                                        <article class="rounded-xl bg-[var(--stor-surface-muted)] p-3">
                                            <div class="flex items-start justify-between gap-3">
                                                <div class="min-w-0">
                                                    <div
                                                        class="truncate font-mono text-xs font-semibold text-[var(--stor-ink)]"
                                                        title={item.eventId}
                                                    >
                                                        {item.eventId}
                                                    </div>
                                                    <div class="mt-1 text-xs tabular-nums text-[var(--stor-muted-text)]">
                                                        {item.retryCount} retries
                                                    </div>
                                                </div>
                                                <Badge
                                                    variant={outboxBadgeVariant(item.status)}
                                                    class="shrink-0 uppercase"
                                                >
                                                    {item.status}
                                                </Badge>
                                            </div>
                                            {#if item.lastError}
                                                <div class="mt-2 line-clamp-2 text-xs text-[var(--stor-negative)]">
                                                    {item.lastError}
                                                </div>
                                            {/if}
                                        </article>
                                    {/each}
                                </div>
                                <Button
                                    variant="destructive"
                                    size="sm"
                                    class="mt-3 w-full"
                                    onclick={handleClearOutbox}
                                    disabled={resource.loading}
                                >
                                    <IconDeleteOutline class="h-4 w-4" />
                                    Clear pending events
                                </Button>
                            {:else}
                                <div
                                    class="rounded-xl bg-[var(--stor-surface-muted)] px-4 py-6 text-center text-sm text-[var(--stor-muted-text)]"
                                >
                                    No pending events
                                </div>
                            {/if}
                        </div>
                    </section>
                </div>

                <div class="grid min-w-0 xl:grid-cols-2">
                    <section
                        class="min-w-0 p-[var(--stor-panel-padding)] shadow-[inset_0_-1px_0_var(--stor-hairline)] xl:shadow-[inset_-1px_0_0_var(--stor-hairline)]"
                    >
                        <h2 class="text-base font-semibold text-[var(--stor-ink)]">
                            Inspect
                        </h2>
                        <p class="mt-1 text-sm text-[var(--stor-muted-text)]">
                            Explore local storage engine health, projected SQLite tables, IndexedDB files, and raw events.
                        </p>
                        <div class="mt-4 flex flex-wrap gap-2">
                            <Button
                                variant="secondary"
                                size="sm"
                                onclick={() => void navigateToTab("database")}
                            >
                                Browse storage &amp; tables
                            </Button>
                            <Button
                                variant="secondary"
                                size="sm"
                                onclick={() => void navigateToTab("events")}
                            >
                                View events
                            </Button>
                            <Button
                                variant="secondary"
                                size="sm"
                                onclick={() => void navigateToTab("performance")}
                            >
                                Performance
                            </Button>
                        </div>
                    </section>

                    <section class="min-w-0 p-[var(--stor-panel-padding)]">
                        <h2 class="text-base font-semibold text-[var(--stor-ink)]">
                            Recovery
                        </h2>
                        <p class="mt-1 text-sm text-[var(--stor-muted-text)]">
                            Back up or restore local data.
                        </p>
                        <div class="mt-4 flex flex-wrap gap-2">
                            <Button
                                variant="secondary"
                                size="sm"
                                onclick={downloadSqliteDb}
                                disabled={resource.loading}
                            >
                                <IconDownload class="h-4 w-4" />
                                Download SQLite
                            </Button>
                            <Button
                                variant="secondary"
                                size="sm"
                                onclick={retryMigration}
                            >
                                <IconRefresh class="h-4 w-4" />
                                Retry migration
                            </Button>
                            <Button
                                variant="destructive"
                                size="sm"
                                onclick={resetDatabase}
                                disabled={resource.loading || isResetting}
                            >
                                <IconDeleteOutline class="h-4 w-4" />
                                {isResetting ? "Resetting" : "Reset local data"}
                            </Button>
                        </div>
                        {#if resetStatus}
                            <Notice
                                tone={resetStatus.startsWith("Error:")
                                    ? "negative"
                                    : "info"}
                                role="status"
                                class="mt-3"
                            >
                                {resetStatus}
                            </Notice>
                        {/if}
                        <PendingWorkImport />
                    </section>
                </div>
            </div>
        {:else if activeTab === "events"}
            <div class="flex min-h-0 flex-1 flex-col">
                <div class="shrink-0 shadow-[inset_0_-1px_0_var(--stor-hairline)]">
                    <fieldset
                        disabled={resource.loading}
                        inert={resource.loading}
                        class="min-w-0 shadow-[inset_0_-1px_0_var(--stor-hairline)]"
                    >
                        <EventLogManager />
                    </fieldset>

                    <div
                        class="tools flex flex-wrap items-center gap-2 px-4 py-3 sm:px-5"
                    >
                        <SearchField
                            bind:value={eventSearch}
                            placeholder="Search events…"
                            ariaLabel="Search events"
                            shortcut="/"
                            compact
                            class="min-w-0 flex-1 sm:max-w-md"
                        />

                        <span class="text-xs tabular-nums text-[var(--stor-muted-text)]">
                            Showing
                            <strong class="font-semibold text-[var(--stor-ink)]">
                                <DataValue>{filteredEvents.length}</DataValue>
                            </strong>
                            of
                            <strong class="font-semibold text-[var(--stor-ink)]">
                                <DataValue>{events.length}</DataValue>
                            </strong>
                        </span>

                        <div class="ml-auto flex items-center gap-2">
                            <Button
                                variant="secondary"
                                size="sm"
                                onclick={toggleAllEvents}
                                disabled={events.length === 0}
                            >
                                {allExpanded ? "Collapse" : "Expand"}
                            </Button>
                            <Button
                                variant="secondary"
                                size="sm"
                                onclick={refreshEvents}
                                disabled={resource.loading}
                            >
                                <IconRefresh
                                    class="h-4 w-4 {resource.loading ? 'animate-spin' : ''}"
                                />
                                Refresh
                            </Button>
                        </div>
                    </div>
                </div>

                <section
                    class="min-h-0 flex-1 overflow-y-auto"
                    aria-label="Event stream"
                >
                    <svelte:boundary
                        onerror={(error: unknown) =>
                            console.error("Event Log Boundary Error:", error)}
                    >
                        <ul class="min-w-0">
                            {#each filteredEvents as event (event.id)}
                                <Event
                                    {event}
                                    bind:expanded={eventStates[event.id]}
                                />
                            {:else}
                                <li class="p-4">
                                    <EmptyState
                                        surface={false}
                                        title="No events found"
                                        description="No event type, payload, or identifier matches the current search."
                                    >
                                        {#if eventSearch}
                                            <Button
                                                variant="secondary"
                                                size="sm"
                                                onclick={() =>
                                                    (eventSearch = "")}
                                            >
                                                Clear filter
                                            </Button>
                                        {/if}
                                    </EmptyState>
                                </li>
                            {/each}
                        </ul>

                        {#snippet pending()}
                            <div class="flex justify-center py-20">
                                <svg
                                    class="h-7 w-7 animate-spin text-[var(--stor-accent)]"
                                    viewBox="0 0 24 24"
                                    fill="none"
                                    aria-hidden="true"
                                >
                                    <path
                                        d="M12 3a9 9 0 1 0 9 9"
                                        stroke="currentColor"
                                        stroke-width="2.5"
                                        stroke-linecap="round"
                                    />
                                </svg>
                            </div>
                        {/snippet}

                        {#snippet failed(error: unknown)}
                            <div class="p-4 sm:p-5">
                                <Notice
                                    tone="negative"
                                    role="alert"
                                    title="Error loading events"
                                >
                                    {error instanceof Error
                                        ? error.message
                                        : String(error || "Check the console for more details.")}
                                    {#snippet action()}
                                        <Button
                                            variant="secondary"
                                            size="sm"
                                            onclick={() => location.reload()}
                                        >
                                            Reload page
                                        </Button>
                                    {/snippet}
                                </Notice>
                            </div>
                        {/snippet}
                    </svelte:boundary>
                </section>
            </div>
        {:else if activeTab === "database"}
            <div class="dev-sheet-body min-h-0 flex-1 overflow-y-auto">
                <div class="shadow-[inset_0_-1px_0_var(--stor-hairline)]">
                    <StorageEngine />
                </div>
                <div class="grid min-w-0 xl:grid-cols-2">
                    <div
                        class="min-w-0 shadow-[inset_0_-1px_0_var(--stor-hairline)] xl:shadow-[inset_-1px_0_0_var(--stor-hairline)]"
                    >
                        <LocalSqliteStats
                            stats={sqliteStats}
                            loading={resource.loading}
                        />
                    </div>
                    <div class="min-w-0">
                        <IndexedDbStats />
                    </div>
                </div>
                <DatabaseBrowser
                    databasePage={resource.data.databasePage}
                    isLoading={resource.loading || resource.refreshing}
                />
            </div>
        {:else if activeTab === "performance"}
            <div class="dev-sheet-body min-h-0 flex-1 overflow-y-auto">
                <PerformanceDashboard />
            </div>
        {:else if activeTab === "ledger" && tenant.admin}
            <div class="dev-sheet-body min-h-0 flex-1 overflow-y-auto">
                <LedgerAdmin />
            </div>
        {/if}
    </PageSheet>
</div>

<ConfirmDialog
    show={showClearOutboxConfirm}
    title="Clear Outbox"
    message="Clear all pending outbox events? This will prevent them from syncing."
    onConfirm={executeClearOutbox}
    onCancel={() => (showClearOutboxConfirm = false)}
/>

<ConfirmDialog
    show={showResetDbConfirm}
    title="Reset Database"
    message={resetConfirmMessage}
    onConfirm={executeResetDatabase}
    onCancel={() => (showResetDbConfirm = false)}
/>

<style>
    .dev-sheet-body :global(.stor-panel) {
        border-radius: 0;
        background: transparent;
        box-shadow: none;
    }
</style>
