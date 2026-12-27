<script lang="ts">
    import JsonViewer from "@hearthlog/ui/components/JsonViewer.svelte";
    import type { AppEvent } from "@hearthlog/runtime/event/index.js";
    import IconChevronDown from "~icons/mdi/chevron-down";

    let { event, expanded = $bindable() } = $props<{
        event: AppEvent;
        expanded?: boolean;
    }>();

    function toggle() {
        expanded = !expanded;
    }
</script>

<li class="shadow-[inset_0_-1px_0_var(--stor-hairline)] last:shadow-none">
    <button
        type="button"
        class="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-[var(--stor-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--stor-focus)] sm:px-5"
        onclick={toggle}
        aria-expanded={expanded}
    >
        <div class="min-w-0">
            <div class="truncate text-sm font-semibold text-[var(--stor-ink)]">
                {event.type}
            </div>
            <div class="mt-0.5 text-xs tabular-nums text-[var(--stor-muted-text)]">
                {new Date(event.timestamp).toLocaleString()}
            </div>
        </div>
        <div class="flex shrink-0 items-center gap-2">
            {#if event.id}
                <span
                    class="hidden rounded-md bg-[var(--stor-surface-muted)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--stor-muted-text)] sm:inline"
                >
                    {String(event.id).slice(0, 8)}
                </span>
            {/if}
            <span
                class="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors {expanded
                    ? 'bg-[var(--stor-accent-soft)] text-[var(--stor-accent-strong)]'
                    : 'bg-[var(--stor-surface-muted)] text-[var(--stor-muted-text)]'}"
            >
                {expanded ? "Hide" : "Payload"}
                <IconChevronDown
                    class="h-3.5 w-3.5 transition-transform {expanded ? 'rotate-180' : ''}"
                    aria-hidden="true"
                />
            </span>
        </div>
    </button>
    {#if expanded}
        <div class="bg-[var(--stor-surface-muted)]/45 px-4 pb-4 pt-3 sm:px-5">
            <JsonViewer
                value={event.payload}
                label={`${event.type} event payload`}
            />
        </div>
    {/if}
</li>
