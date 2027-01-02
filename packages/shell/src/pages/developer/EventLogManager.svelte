<script lang="ts">
    import { onMount } from "svelte";
    import { eventLogFilename } from "@hearthlog/runtime/store/event-log.svelte.js";
    import { MODULE_REFRESH_KEYS } from "#generated/modules";
    import { LedgerClient, loadLedgerConfig } from "@hearthlog/runtime/ledger/index.js";
    import { createAndActivateLog } from "@hearthlog/runtime/log-management.js";
    import { logs } from "@hearthlog/runtime/store/logs.svelte.js";
    import { refreshPageData as invalidate } from "@hearthlog/runtime/runtime/refresh.js";
    import {
        syncStatus,
        loadStoredLogSnapshot,
        runSyncCoordinator,
        withLogSyncPaused,
    } from "@hearthlog/runtime/store/sync.svelte.js";
    import ConfirmDialog from "@hearthlog/ui/components/ConfirmDialog.svelte";
    import Badge from "@hearthlog/ui/components/ui/Badge.svelte";
    import Button from "@hearthlog/ui/components/ui/Button.svelte";
    import Input from "@hearthlog/ui/components/ui/Input.svelte";
    import Notice from "@hearthlog/ui/components/ui/Notice.svelte";
    import Select from "@hearthlog/ui/components/ui/Select.svelte";
    import IconDeleteOutline from "~icons/mdi/delete-outline";
    import IconPlus from "~icons/mdi/plus";
    import IconRefresh from "~icons/mdi/refresh";

    let files = $state(logs.value);
    let newFileName = $state("");
    let status = $state("");
    let showDeleteConfirm = $state(false);
    let logToDelete = $state<{ id: string; name: string } | null>(null);

    let client: LedgerClient | null = null;

    const logOptions = $derived(
        files.map((log) => ({ value: log.id, label: log.name })),
    );

    function getClient(): LedgerClient {
        if (!client) {
            const config = loadLedgerConfig();
            client = new LedgerClient(config);
        }
        return client;
    }

    function requestDeleteLog(logId: string, logName: string) {
        logToDelete = { id: logId, name: logName };
        showDeleteConfirm = true;
    }

    async function confirmDeleteLog() {
        if (!logToDelete) return;

        const { id, name } = logToDelete;
        showDeleteConfirm = false;

        try {
            status = `Deleting log "${name}"...`;

            const client = getClient();
            await client.deleteLog(id);

            // If we deleted the active log, clear it
            if (eventLogFilename.value === id) {
                await withLogSyncPaused(async () => {
                    await eventLogFilename.set("", "");
                    await loadStoredLogSnapshot(null, []);
                });
                await invalidateAllViews();
            }

            await logs.refresh();
            files = logs.value;
            status = `Successfully deleted "${name}".`;
        } catch (error) {
            status = `Error deleting log: ${error instanceof Error ? error.message : String(error)}`;
            syncStatus.hasError = true;
            syncStatus.errorMessage = "Failed to delete log";
        } finally {
            logToDelete = null;
        }
    }

    function cancelDeleteLog() {
        showDeleteConfirm = false;
        logToDelete = null;
    }

    async function invalidateAllViews() {
        await Promise.all([
            ...MODULE_REFRESH_KEYS.map((key) => invalidate(key)),
            invalidate("app:entities"),
            invalidate("app:entity-types"),
        ]);
    }

    async function loadFiles() {
        try {
            await logs.loadCached();
            files = logs.value;
            await logs.refresh();
            files = logs.value;
        } catch (error) {
            status = `Error loading logs: ${error instanceof Error ? error.message : String(error)}`;
        }
    }

    async function createNewLog() {
        const fileName = newFileName.trim();
        if (!fileName) return;
        try {
            status = `Creating new log "${fileName}"...`;

            await createAndActivateLog(fileName);

            newFileName = "";
            files = logs.value;
            status = `Successfully created and selected "${fileName}".`;
        } catch (error) {
            status = `Error creating new log: ${error instanceof Error ? error.message : String(error)}`;
            syncStatus.hasError = true;
            syncStatus.errorMessage = "Failed to create log";
        }
    }

    async function handleLogSelectionChange(selectedLogId: string) {
        if (!selectedLogId || selectedLogId === eventLogFilename.value) return;

        const selectedLog = files.find((log) => log.id === selectedLogId);
        if (!selectedLog) return;

        try {
            status = `Loading log "${selectedLog.name}"...`;
            await withLogSyncPaused(async () => {
                await eventLogFilename.set(selectedLog.id, selectedLog.name);

                await loadStoredLogSnapshot(selectedLog.id, []);
            });
            await runSyncCoordinator("manual");
            await invalidateAllViews();

            status = `Successfully loaded and applied "${selectedLog.name}".`;
        } catch (error) {
            status = `Error loading log: ${error instanceof Error ? error.message : String(error)}`;
            syncStatus.hasError = true;
            syncStatus.errorMessage = "Failed to load log";
        }
    }

    onMount(() => {
        void loadFiles();
    });
</script>

<div class="min-w-0 px-4 py-3 sm:px-5">
    <div class="flex flex-wrap items-center gap-2">
        <div class="flex min-w-0 flex-1 items-center gap-2 sm:flex-initial">
            <label
                for="event-log-select"
                class="shrink-0 text-xs font-semibold text-[var(--stor-muted-text)]"
            >
                Log
            </label>
            <Select
                id="event-log-select"
                ariaLabel="Active log"
                value={eventLogFilename.value}
                options={logOptions}
                placeholder={files.length === 0 ? "No logs in Ledger" : "Select log…"}
                disabled={files.length === 0}
                onValueChange={(value) => void handleLogSelectionChange(value)}
                class="min-w-40 flex-1 sm:w-52 sm:flex-initial"
            />
            <Badge class="hidden shrink-0 sm:inline-flex">
                {files.length} {files.length === 1 ? "log" : "logs"}
            </Badge>
        </div>

        <div class="flex min-w-0 flex-1 flex-wrap items-center gap-2 sm:justify-end">
            <label for="new-log-name" class="sr-only">New log name</label>
            <Input
                id="new-log-name"
                type="text"
                bind:value={newFileName}
                placeholder="New log name…"
                class="min-w-36 flex-1 sm:max-w-52"
                onkeydown={(event) => {
                    if (event.key === "Enter" && newFileName.trim()) {
                        event.preventDefault();
                        void createNewLog();
                    }
                }}
            />
            <div class="flex items-center gap-1.5">
                <Button
                    size="sm"
                    onclick={createNewLog}
                    disabled={!newFileName.trim()}
                >
                    <IconPlus class="h-4 w-4" />
                    Create
                </Button>
                <Button
                    variant="secondary"
                    size="sm"
                    onclick={loadFiles}
                    aria-label="Refresh event logs"
                >
                    <IconRefresh class="h-4 w-4" />
                    <span class="hidden sm:inline">Refresh</span>
                </Button>
                <Button
                    variant="destructive"
                    size="sm"
                    onclick={() => {
                        const log = files.find(
                            (f) => f.id === eventLogFilename.value,
                        );
                        if (log) requestDeleteLog(log.id, log.name);
                    }}
                    disabled={!eventLogFilename.value}
                >
                    <IconDeleteOutline class="h-4 w-4" />
                    Delete
                </Button>
            </div>
        </div>
    </div>

    {#if status}
        <Notice
            tone={status.startsWith("Error") ? "negative" : "muted"}
            role="status"
            class="mt-2.5"
        >
            {status}
        </Notice>
    {/if}
</div>

<ConfirmDialog
    show={showDeleteConfirm}
    title="Delete Event Log"
    message={`Are you sure you want to delete "${logToDelete?.name}"? This action cannot be undone.`}
    onConfirm={confirmDeleteLog}
    onCancel={cancelDeleteLog}
/>
