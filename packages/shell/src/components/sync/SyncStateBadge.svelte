<script lang="ts">
    import { getEntitySyncState } from "@hearthlog/runtime/store/entity-sync-state.svelte.js";

    let { entityId }: { entityId: string } = $props();
    const state = $derived(getEntitySyncState(entityId));
</script>

{#if state}
    <span
        class="shrink-0 rounded-full px-1.5 py-0.5 text-[10.5px] font-semibold {state === 'blocked'
            ? 'bg-[var(--stor-negative-soft)] text-[var(--stor-negative)]'
            : 'bg-[var(--stor-warning-soft)] text-[var(--stor-warning)]'}"
        title={state === "blocked" ? "This local change needs attention" : "Waiting to sync"}
    >
        {state === "blocked" ? "Blocked" : "Pending"}
    </span>
{/if}
