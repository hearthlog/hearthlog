<script module lang="ts">
    export interface SegmentedOption<T extends string = string> {
        value: T;
        label: string;
        count?: number | string | null;
        href?: string;
        disabled?: boolean;
        title?: string;
    }
</script>

<script lang="ts" generics="T extends string">
    import { cn } from '../../utils/cn.js';
    import { tabIndicator } from './tab-indicator.js';

    /**
     * A recessed segmented switch (`--stor-surface-well` track with a raised
     * active pill). Supports button mode (`onChange`) and link mode (`option.href`),
     * optional quiet tabular counts, and keyboard arrow navigation.
     */
    let {
        options,
        value,
        label,
        onChange,
        size = 'md',
        sliding = false,
        class: className = '',
    }: {
        options: readonly SegmentedOption<T>[];
        value: T;
        /** Accessible group/navigation label. */
        label: string;
        onChange?: (value: T) => void;
        size?: 'sm' | 'md';
        /** Animate the active pill between options with `tabIndicator`. */
        sliding?: boolean;
        class?: string;
    } = $props();

    const isLinks = $derived(options.some((option) => option.href !== undefined));

    function moveFocus(event: KeyboardEvent): void {
        const step = event.key === 'ArrowRight' || event.key === 'ArrowDown'
            ? 1
            : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
                ? -1
                : 0;
        if (!step) return;
        const items = [...(event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('button:not(:disabled), a')];
        const index = items.indexOf(document.activeElement as HTMLElement);
        if (index === -1) return;
        const next = items[(index + step + items.length) % items.length];
        if (!next) return;
        event.preventDefault();
        next.focus();
    }
</script>

{#if isLinks}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <nav
        class={cn('stor-seg', size === 'sm' && 'stor-seg-sm', className)}
        aria-label={label}
        onkeydown={moveFocus}
        use:tabIndicator={{ enabled: sliding, active: '[aria-current="page"]' }}
    >
        {#if sliding}<span class="stor-tab-indicator" aria-hidden="true"></span>{/if}
        {#each options as option (option.value)}
            {@const active = value === option.value}
            <a
                href={option.href ?? '#'}
                class="stor-seg-item"
                aria-current={active ? 'page' : undefined}
                data-state={active ? 'active' : undefined}
                data-sveltekit-reset="false"
                title={option.title}
                onclick={() => onChange?.(option.value)}
            >
                <span>{option.label}</span>
                {#if option.count !== undefined && option.count !== null && option.count !== ''}
                    <small class="stor-seg-count">{option.count}</small>
                {/if}
            </a>
        {/each}
    </nav>
{:else}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
        class={cn('stor-seg', size === 'sm' && 'stor-seg-sm', className)}
        role="group"
        aria-label={label}
        onkeydown={moveFocus}
        use:tabIndicator={{ enabled: sliding, active: '[aria-pressed="true"]' }}
    >
        {#if sliding}<span class="stor-tab-indicator" aria-hidden="true"></span>{/if}
        {#each options as option (option.value)}
            {@const active = value === option.value}
            <button
                type="button"
                class="stor-seg-item"
                aria-pressed={active}
                data-state={active ? 'active' : undefined}
                disabled={option.disabled}
                title={option.title}
                onclick={() => onChange?.(option.value)}
            >
                <span>{option.label}</span>
                {#if option.count !== undefined && option.count !== null && option.count !== ''}
                    <small class="stor-seg-count">{option.count}</small>
                {/if}
            </button>
        {/each}
    </div>
{/if}
