<script lang="ts">
    import type { Snippet } from 'svelte';
    import { cn } from '../../utils/cn.js';

    /**
     * A calm tokenized inline notice for warnings, errors, info, or confirmations.
     * Replaces ad-hoc `bg-red-50` / `bg-amber-50` / `bg-emerald-50` boxes.
     */
    let {
        tone = 'muted',
        title,
        role,
        class: className = '',
        action,
        children,
    }: {
        tone?: 'muted' | 'info' | 'warning' | 'negative' | 'positive';
        title?: string;
        role?: 'status' | 'alert' | 'note';
        class?: string;
        action?: Snippet;
        children?: Snippet;
    } = $props();

    const toneClass: Record<typeof tone, string> = {
        muted: 'bg-[var(--stor-surface-muted)] text-[var(--stor-ink)]',
        info: 'bg-[var(--stor-info-soft)] text-[var(--stor-info)]',
        warning: 'bg-[var(--stor-warning-soft)] text-[var(--stor-warning)]',
        negative: 'bg-[var(--stor-negative-soft)] text-[var(--stor-negative)]',
        positive: 'bg-[var(--stor-positive-soft)] text-[var(--stor-positive)]',
    };
</script>

<div class={cn('flex flex-wrap items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-sm', toneClass[tone], className)} {role}>
    <div class="min-w-0 flex-1 space-y-0.5">
        {#if title}<p class="font-semibold leading-5">{title}</p>{/if}
        {#if children}<div class="leading-5">{@render children()}</div>{/if}
    </div>
    {#if action}<div class="flex shrink-0 items-center gap-2">{@render action()}</div>{/if}
</div>
