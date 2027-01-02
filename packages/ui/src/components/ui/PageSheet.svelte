<script lang="ts">
    import type { Snippet } from 'svelte';
    import { cn } from '../../utils/cn.js';

    /**
     * A page's calm single content sheet beneath `PageHeader`.
     * From `lg` it fills the viewport height and scrolls internally; below `lg`
     * it stays a single floating surface (`fullHeight` keeps flex-1 filling on
     * phones too for endless lists and full-screen grids).
     */
    let {
        label,
        fullHeight = false,
        underAction = false,
        class: className = '',
        children,
        ...rest
    }: {
        label?: string;
        /** Keeps `flex: 1; min-height: 0` at every width (e.g. Calendar, Finance, Gallery). */
        fullHeight?: boolean;
        /** Marks the sheet so mobile endless lists can run cleanly down behind the page action. */
        underAction?: boolean;
        class?: string;
        children: Snippet;
        [key: string]: unknown;
    } = $props();
</script>

<section
    class={cn('stor-page-sheet', fullHeight && 'stor-page-sheet-fill', className)}
    aria-label={label}
    data-under-action={underAction ? '' : undefined}
    {...rest}
>
    {@render children()}
</section>
