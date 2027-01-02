<script lang="ts">
    import type { Snippet } from 'svelte';
    import { MediaQuery } from 'svelte/reactivity';
    import { Popover } from 'bits-ui';
    import IconChevronDown from '~icons/mdi/chevron-down';
    import PhoneGlance from './PhoneGlance.svelte';

    /**
     * One live figure in `PageHeader` (desktop Popover) paired automatically with
     * `PhoneGlance` (phone top-bar sheet), rendering the exact same panel content
     * on both form factors.
     */
    let {
        label = '',
        value = '',
        unit = '',
        tone = 'default',
        title,
        ariaLabel,
        phoneLabel,
        phoneValue,
        phoneUnit,
        phoneTone,
        context = null,
        hideLog = false,
        width = '372px',
        open = $bindable(false),
        testId,
        trigger,
        chip,
        more,
        children,
    }: {
        label?: string;
        value?: string;
        unit?: string;
        tone?: 'default' | 'warning' | 'negative' | 'positive';
        /** Popover accessible label and phone modal sheet title. */
        title: string;
        ariaLabel?: string;
        /** Optional tighter phrasing for the phone top bar chip. */
        phoneLabel?: string;
        phoneValue?: string;
        phoneUnit?: string;
        phoneTone?: 'default' | 'warning' | 'negative' | 'positive';
        context?: string | null;
        hideLog?: boolean;
        /** Popover panel width on desktop (capped at viewport width minus 24px). */
        width?: string;
        open?: boolean;
        testId?: string;
        /** Custom desktop trigger contents inside the figure button. */
        trigger?: Snippet;
        /** Custom phone top-bar chip contents. */
        chip?: Snippet;
        /** Extra footer action(s) on the phone modal sheet. */
        more?: { label: string; run: () => void } | { label: string; run: () => void }[];
        children: Snippet;
    } = $props();

    const phone = new MediaQuery('max-width: 767px');
    const dotClass = $derived({
        default: '',
        warning: 'bg-[var(--stor-warning)]',
        negative: 'bg-[var(--stor-negative)]',
        positive: 'bg-[var(--stor-positive)]',
    }[tone]);
    const valueToneClass = $derived({
        default: '',
        warning: 'text-[var(--stor-warning)]',
        negative: 'text-[var(--stor-negative)]',
        positive: 'text-[var(--stor-positive)]',
    }[tone]);
</script>

{#if phone.current}
    <PhoneGlance
        label={phoneLabel ?? label}
        value={phoneValue ?? value}
        unit={phoneUnit ?? unit}
        tone={phoneTone ?? tone}
        {title}
        {ariaLabel}
        {context}
        {hideLog}
        {chip}
        {more}
    >
        {@render children()}
    </PhoneGlance>
{:else}
    <Popover.Root bind:open>
        <Popover.Trigger class="stor-header-glance" data-testid={testId} aria-label={ariaLabel}>
            {#if trigger}
                {@render trigger()}
            {:else}
                {#if dotClass}<span class="stor-header-glance-dot {dotClass}" aria-hidden="true"></span>{/if}
                {#if label}<span>{label}</span>{/if}
                {#if value}<b class={valueToneClass}>{value}</b>{/if}
                {#if unit}<span>{unit}</span>{/if}
            {/if}
            <IconChevronDown class="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
        </Popover.Trigger>
        <Popover.Portal>
            <Popover.Content
                side="bottom"
                align="end"
                sideOffset={6}
                collisionPadding={12}
                class="stor-header-glance-panel"
                style="width: {width};"
                aria-label={title}
            >
                {@render children()}
            </Popover.Content>
        </Popover.Portal>
    </Popover.Root>
{/if}
