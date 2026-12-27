<script lang="ts">
    import { cn } from '../../utils/cn.js';
    import IconClose from '~icons/mdi/close';
    import IconSearch from '~icons/mdi/magnify';

    /**
     * Compact recessed search bar meant to sit directly inside a `PageSheet`
     * toolbar row. Provides a consistent clear button, Escape-to-clear, and an
     * optional keyboard shortcut (commonly `/`) to focus the field.
     */
    let {
        value = $bindable(''),
        inputElement = $bindable<HTMLInputElement | undefined>(undefined),
        placeholder = 'Search…',
        ariaLabel = 'Search',
        id,
        shortcut,
        compact = false,
        class: className = '',
        onInput,
        onClear,
        onEscape,
    }: {
        value?: string;
        inputElement?: HTMLInputElement;
        placeholder?: string;
        ariaLabel?: string;
        id?: string;
        /** Optional single-character shortcut (e.g. `"/"`) to focus the input. */
        shortcut?: string;
        compact?: boolean;
        class?: string;
        onInput?: (value: string) => void;
        onClear?: () => void;
        onEscape?: () => void;
    } = $props();

    function handleInput(event: Event & { currentTarget: HTMLInputElement }): void {
        value = event.currentTarget.value;
        onInput?.(value);
    }

    function clear(): void {
        value = '';
        onInput?.('');
        onClear?.();
        inputElement?.focus();
    }

    function handleKeydown(event: KeyboardEvent): void {
        if (event.key !== 'Escape') return;
        if (value) {
            event.stopPropagation();
            value = '';
            onInput?.('');
            onClear?.();
            return;
        }
        onEscape?.();
    }

    function handleWindowKeydown(event: KeyboardEvent): void {
        if (!shortcut || event.metaKey || event.ctrlKey || event.altKey) return;
        if (event.key !== shortcut) return;
        const target = event.target as HTMLElement | null;
        if (target?.closest("input, textarea, select, [contenteditable='true'], [role='dialog'], [role='menu']")) return;
        event.preventDefault();
        inputElement?.focus();
    }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<label class={cn('stor-search-field', compact && 'stor-search-field-compact', className)}>
    <IconSearch class="stor-search-icon" aria-hidden="true" />
    <span class="sr-only">{ariaLabel}</span>
    <input
        bind:this={inputElement}
        {id}
        type="text"
        enterkeyhint="search"
        autocomplete="off"
        {placeholder}
        {value}
        oninput={handleInput}
        onkeydown={handleKeydown}
    />
    {#if value}
        <button type="button" class="stor-search-clear" aria-label="Clear search" onclick={clear}>
            <IconClose class="h-[18px] w-[18px]" />
        </button>
    {:else if shortcut}
        <kbd class="stor-kbd stor-search-kbd" aria-hidden="true">{shortcut}</kbd>
    {/if}
</label>
