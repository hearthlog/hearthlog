<script lang="ts">
    import { invalidate } from "$app/navigation";
    import { MODULE_REFRESH_KEYS } from '#generated/modules';
    import Drawer from "@hearthlog/ui/components/Drawer.svelte";
    import Button from "@hearthlog/ui/components/ui/Button.svelte";
    import Badge from "@hearthlog/ui/components/ui/Badge.svelte";
    import Notice from "@hearthlog/ui/components/ui/Notice.svelte";
    import {
        discardSyncIssue,
        getSyncIssues,
        reapplyLocalSyncIssue,
        rebaseSyncIssue,
        useTheirsSyncIssue,
        type SyncIssue,
    } from "@hearthlog/runtime/store/sync-issues.js";
    import { describeClash, formatClashValue, humanizeField } from "@hearthlog/runtime/store/conflict-merge.js";
    import { refreshEntitySyncState } from "@hearthlog/runtime/store/entity-sync-state.svelte.js";
    import { notify } from "@hearthlog/ui/state/notifications.svelte.js";
    import { runSyncCoordinator, signalLocalChange } from "@hearthlog/runtime/store/sync.svelte.js";

    let { show, onClose }: { show: boolean; onClose: () => void } = $props();
    let issues = $state<SyncIssue[]>([]);
    let loading = $state(false);
    let actingOn = $state<string | null>(null);

    async function load(): Promise<void> {
        loading = true;
        try {
            issues = await getSyncIssues();
        } catch (error) {
            notify.error(error instanceof Error ? error.message : "Could not load sync issues");
        } finally {
            loading = false;
        }
    }

    async function refreshApp(): Promise<void> {
        await refreshEntitySyncState();
        await Promise.all([
            ...MODULE_REFRESH_KEYS.map((key) => invalidate(key)),
            invalidate("app:entities"),
        ]);
        await load();
    }

    async function act(issue: SyncIssue, action: "rebase" | "reapply" | "discard" | "theirs"): Promise<void> {
        actingOn = issue.operationId;
        try {
            if (action === "rebase") await rebaseSyncIssue(issue.operationId);
            if (action === "reapply") await reapplyLocalSyncIssue(issue.operationId);
            if (action === "discard") await discardSyncIssue(issue.operationId);
            if (action === "theirs") await useTheirsSyncIssue(issue.operationId);
            if (action !== "discard") {
                signalLocalChange();
                await runSyncCoordinator("manual");
            }
            await refreshApp();
            notify.success(action === "discard" ? "Local change discarded"
                : action === "theirs" ? "Kept the other device's values"
                : "Local change queued again");
        } catch (error) {
            notify.error(error instanceof Error ? error.message : "Could not resolve sync issue");
        } finally {
            actingOn = null;
        }
    }

    function formatTime(value: string): string {
        return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
    }

    $effect(() => {
        if (show) void load();
    });
</script>

<Drawer {show} title="Sync issues" description="Resolve local changes the Ledger could not accept." {onClose}>
    {#if loading && issues.length === 0}
        <p class="py-10 text-center text-sm text-[var(--stor-muted-text)]">Loading sync issues…</p>
    {:else if issues.length === 0}
        <Notice tone="positive" title="No blocked changes">
            Local changes can sync normally.
        </Notice>
    {:else}
        <div class="space-y-4">
            {#each issues as issue (issue.operationId)}
                <article class="rounded-2xl bg-[var(--stor-surface-muted)] p-4">
                    <div class="flex items-start justify-between gap-3">
                        <div class="min-w-0">
                            <div class="text-sm font-semibold text-[var(--stor-ink)]">{issue.conflicts.length > 0 ? "Edited on two devices" : issue.errorCode ?? "Ledger rejected this change"}</div>
                            {#if issue.conflicts.length === 0}
                                <p class="mt-1 text-sm leading-5 text-[var(--stor-muted-text)]">{issue.errorMessage ?? "The remote log could not accept this local operation."}</p>
                            {/if}
                        </div>
                        <Badge variant="danger">Blocked</Badge>
                    </div>
                    {#if issue.conflicts.length > 0}
                        <ul class="mt-3 space-y-2" aria-label="Conflicting changes">
                            {#each issue.conflicts as clash}
                                <li class="rounded-xl bg-[var(--stor-surface)] p-3 text-sm shadow-[var(--stor-elevation-1)]">
                                    {#if clash.kind === "field"}
                                        <div class="font-semibold text-[var(--stor-ink)]">{humanizeField(clash.field)}</div>
                                        <dl class="mt-1 grid grid-cols-2 gap-3 text-xs">
                                            <div><dt class="text-[var(--stor-muted-text)]">Yours</dt><dd class="break-words text-[var(--stor-ink)]">{formatClashValue(clash.mine)}</dd></div>
                                            <div><dt class="text-[var(--stor-muted-text)]">Theirs</dt><dd class="break-words text-[var(--stor-ink)]">{formatClashValue(clash.theirs)}</dd></div>
                                        </dl>
                                    {:else}
                                        <p class="text-[var(--stor-ink)]">{describeClash(clash)}</p>
                                    {/if}
                                </li>
                            {/each}
                        </ul>
                    {/if}
                    <dl class="mt-3 grid grid-cols-2 gap-2 text-xs text-[var(--stor-muted-text)]">
                        <div><dt class="font-semibold text-[var(--stor-ink)]">Attempts</dt><dd>{issue.retryCount} retries · {issue.rebaseCount} rebases</dd></div>
                        <div><dt class="font-semibold text-[var(--stor-ink)]">Last attempt</dt><dd>{formatTime(issue.updatedAt)}</dd></div>
                    </dl>
                    {#if issue.affectedEntities.length > 0}
                        <div class="mt-3 flex flex-wrap gap-1.5">
                            {#each issue.affectedEntities as entity}
                                <span class="rounded-md bg-[var(--stor-surface)] px-2 py-1 font-mono text-[10.5px] text-[var(--stor-muted-text)]">{entity}</span>
                            {/each}
                        </div>
                    {/if}
                    <details class="mt-3 rounded-xl bg-[var(--stor-surface)] p-3 text-xs text-[var(--stor-muted-text)]">
                        <summary class="cursor-pointer font-semibold text-[var(--stor-ink)]">Inspect events and history</summary>
                        <div class="mt-3 space-y-2">
                            {#each issue.events as event}
                                <div class="rounded-lg bg-[var(--stor-surface-muted)] p-2"><span class="font-mono font-semibold text-[var(--stor-ink)]">{event.type}</span><div class="mt-1 break-all text-[var(--stor-muted-text)]">{event.id}</div></div>
                            {/each}
                            {#each issue.history as entry}
                                <div class="pl-2 shadow-[inset_2px_0_0_var(--stor-border-strong)]"><span class="font-semibold text-[var(--stor-ink)]">{entry.action}</span> · {formatTime(entry.createdAt)}</div>
                            {/each}
                        </div>
                    </details>
                    <div class="mt-4 grid gap-2 sm:grid-cols-2">
                        {#if issue.canRebase}
                            <Button disabled={actingOn !== null} onclick={() => void act(issue, "rebase")}>{issue.conflicts.length > 0 ? "Keep mine" : "Retry with latest"}</Button>
                        {/if}
                        {#if issue.conflicts.length > 0}
                            <Button variant="secondary" disabled={actingOn !== null} onclick={() => void act(issue, "theirs")}>Use theirs</Button>
                        {:else if issue.canReapply}
                            <Button variant="secondary" disabled={actingOn !== null} onclick={() => void act(issue, "reapply")}>Reapply as new</Button>
                        {/if}
                        <Button variant="ghost" class="bg-[var(--stor-negative-soft)] text-[var(--stor-negative)] hover:bg-[var(--stor-negative-soft)]" disabled={actingOn !== null} onclick={() => void act(issue, "discard")}>Discard local</Button>
                    </div>
                </article>
            {/each}
        </div>
    {/if}
</Drawer>
