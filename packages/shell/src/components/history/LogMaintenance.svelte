<script lang="ts">
    import { onMount } from 'svelte';
    import { getLedgerClient } from '@hearthlog/runtime/ledger/client.js';
    import { loadArchivedHistory, baselineVersion } from '@hearthlog/runtime/history/baseline.js';
    import { requireActiveContext } from '@hearthlog/runtime/db/index.js';
    import type { LogMaintenance, CompactionPreview } from '@hearthlog/contracts/history/checkpoint';
    import Button from '@hearthlog/ui/components/ui/Button.svelte';
    import ConfirmDialog from '@hearthlog/ui/components/ConfirmDialog.svelte';
    import CommandOnly from '@hearthlog/ui/components/commands/CommandOnly.svelte';
    import { formatNumber } from '@hearthlog/ui/utils/number-format.js';

    let { logId, onHistoryLoaded, onArchivePresence }: { logId: string; onHistoryLoaded: () => void; onArchivePresence: (present: boolean) => void } = $props();
    let state = $state<LogMaintenance | null>(null);
    let busy = $state(false);
    let error = $state('');
    let confirm = $state(false);
    let preview = $state<CompactionPreview | null>(null);
    let archived = $state(false);
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    onMount(() => {
        void refresh();
        return () => { alive = false; clearTimeout(timer); };
    });
    // The Ledger carries a job to completion on its own; this view only reads its progress.
    const active = (job: LogMaintenance['job']) => Boolean(job) && !['complete', 'failed'].includes(job!.status);
    function watch() {
        clearTimeout(timer);
        if (!alive || !active(state?.job ?? null)) return;
        // A paused job waits for its daily budget; check back rarely.
        timer = setTimeout(() => { void refresh(); }, state?.job?.status === 'paused' ? 60_000 : 1000);
    }
    async function refresh() {
        try {
            state = await getLedgerClient().getLogMaintenance(logId);
            archived = await baselineVersion(await requireActiveContext()) > 0;
            onArchivePresence(archived);
            error = '';
        } catch (cause) { error = message(cause); }
        watch();
    }
    async function run(kind?: 'snapshot' | 'compact') {
        confirm = false;
        busy = true;
        error = '';
        try {
            if (kind) state = await getLedgerClient().startLogMaintenance(logId, kind, crypto.randomUUID(), kind === 'compact' ? preview?.checkpointId ?? undefined : state?.checkpoint?.id, kind === 'compact' ? preview?.storageGeneration : state?.storageGeneration);
            // Retry after repeated failures restarts the stopped step.
            else if (state?.job) state = await getLedgerClient().stepLogMaintenance(logId, state.job.id);
        } catch (cause) { error = message(cause); }
        finally { busy = false; }
        watch();
    }
    async function reviewCompaction() {
        busy = true;
        error = '';
        try { preview = await getLedgerClient().getCompactionPreview(logId); confirm = true; }
        catch (cause) { error = message(cause); }
        finally { busy = false; }
    }
    async function history() {
        busy = true;
        error = '';
        try { await loadArchivedHistory(); archived = false; onArchivePresence(false); onHistoryLoaded(); }
        catch (cause) { error = message(cause); }
        finally { busy = false; }
    }
    function message(cause: unknown) { return cause instanceof Error ? cause.message : 'Log maintenance failed'; }
    const running = $derived(active(state?.job ?? null));
    const retry = $derived(state?.job?.status === 'failed');
    const statusLine = $derived.by(() => {
        const job = state?.job;
        if (!job) return '';
        const name = job.kind === 'snapshot' ? 'Snapshot' : 'Compaction';
        if (job.status === 'paused') {
            const budget = job.pauseReason === 'reads' ? 'read' : 'write';
            return `${name}: paused, the daily ${budget} budget is used up${job.resumeAt ? ` · resumes ${new Date(job.resumeAt).toLocaleString()}` : ''} · ${formatNumber(job.cursor)} processed`;
        }
        if (job.status === 'failed') return `${name} stopped after ${job.attempts ?? 0} attempts · ${formatNumber(job.cursor)} processed`;
        return `${name}: ${job.status} · ${formatNumber(job.cursor)} processed`;
    });
</script>

{#if archived}
    <p class="mb-2 text-sm text-[var(--stor-muted-text)]">Earlier actions are archived.
        <Button size="sm" variant="ghost" disabled={busy} onclick={history}>Load archived history</Button>
    </p>
{/if}
{#if state?.available}
    <details class="group mb-4 rounded-xl bg-[var(--stor-surface-muted)] px-3 py-1">
        <summary class="flex min-h-10 cursor-pointer list-none items-center justify-between text-sm font-medium text-[var(--stor-muted-text)] hover:text-[var(--stor-ink)] [&::-webkit-details-marker]:hidden">
            <span>Log maintenance</span>
            <span class="text-xs transition-transform group-open:rotate-180" aria-hidden="true">▾</span>
        </summary>
        <div class="pb-2">
            <div class="flex flex-wrap items-center gap-2 py-2">
                <CommandOnly>
                    <Button size="sm" variant="secondary" disabled={busy || running || retry} onclick={() => run('snapshot')}>Create snapshot</Button>
                    <Button size="sm" variant="secondary" disabled={busy || running || retry || !state.checkpoint || state.checkpoint.throughVersion <= state.compactedThroughVersion}
                        onclick={reviewCompaction}>Compact log…</Button>
                    {#if retry}<Button size="sm" disabled={busy} onclick={() => run()}>Retry</Button>{/if}
                </CommandOnly>
            </div>
            {#if state.checkpoint}<p class="text-xs text-[var(--stor-muted-text)]">Snapshot through version {formatNumber(state.checkpoint.throughVersion)} · {formatNumber(state.checkpoint.eventCount)} replay facts</p>{/if}
            {#if state.compactedThroughVersion}<p class="text-xs text-[var(--stor-muted-text)]">Archived through version {formatNumber(state.compactedThroughVersion)}. Older history remains available online.</p>{/if}
            {#if state.job}<p role="status" class="mt-1 text-xs text-[var(--stor-muted-text)]">{statusLine}</p>{/if}
            {#if state.job?.error}<p role="alert" class="mt-1 text-xs text-[var(--stor-negative)]">{state.job.error}{#if state.job.status !== 'failed' && state.job.retryAt} · retrying {new Date(state.job.retryAt).toLocaleTimeString()}{/if}</p>{/if}
            {#if error}<p role="alert" class="mt-2 text-sm text-[var(--stor-negative)]">{error}</p>{/if}
        </div>
    </details>
{/if}

<ConfirmDialog show={confirm} title="Compact this log?"
    message={`Archive ${formatNumber(preview?.activePayloadEvents ?? 0)} event payloads (${formatNumber(Math.ceil((preview?.activePayloadBytes ?? 0) / 1024))} KiB) through version ${formatNumber(preview?.throughVersion ?? 0)}. The snapshot uses ${formatNumber(Math.ceil((preview?.snapshotBytes ?? 0) / 1024))} KiB. Current records and log identity stay the same; older history remains available online.`}
    confirmLabel="Archive and compact" onConfirm={() => run('compact')} onCancel={() => confirm = false} />
