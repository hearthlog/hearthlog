<script lang="ts" module>
    const OUTDATED_KEY = 'stor:mac-app-notice';

    function dismissedRevision(): string | null {
        try {
            return localStorage.getItem(OUTDATED_KEY);
        } catch {
            return null;
        }
    }
</script>

<script lang="ts">
    import { appUpdate, applyAppUpdate } from '@hearthlog/runtime/pwa/app-update.svelte.js';
    import { shell } from '@hearthlog/runtime/native/shell.js';
    import Tooltip from '@hearthlog/ui/components/ui/Tooltip.svelte';
    import { notify } from '@hearthlog/ui/state/notifications.svelte.js';
    import IconUpdate from '~icons/mdi/arrow-up-circle-outline';
    import IconApp from '~icons/mdi/application-outline';

    let { variant = 'foot' }: {
        /** `foot` in the sidebar, `tile` in the collapsed rail, `row` in the phone sheet. */
        variant?: 'foot' | 'tile' | 'row';
    } = $props();

    // The Mac app's own window code does not come with a deployment; the site knows which code it was released with.
    const current = __STACK_INFO__.macShell;
    let dismissed = $state(dismissedRevision());
    const appOutdated = $derived(shell?.kind === 'mac' && current !== null && shell.revision !== current && dismissed !== current);

    const notice = $derived(
        appUpdate.ready
            ? { label: 'Update ready', detail: 'Loads the new version. It also loads by itself when you change pages.', icon: IconUpdate, run: applyAppUpdate }
            : appOutdated
              ? { label: 'Mac app is out of date', detail: 'The window itself has changed since this app was built.', icon: IconApp, run: explainRebuild }
              : null,
    );

    function explainRebuild(): void {
        notify.info('Build the Mac app again with "pnpm apple:mac" to get its latest window and sign-in.');
        dismissed = current;
        try {
            if (current) localStorage.setItem(OUTDATED_KEY, current);
        } catch {
            // Storage blocked: the notice comes back with the next launch.
        }
    }
</script>

{#if notice}
    {@const Icon = notice.icon}
    <Tooltip content={variant === 'tile' ? `${notice.label}. ${notice.detail}` : notice.detail} side={variant === 'tile' ? 'right' : 'top'} delayDuration={150}>
        {#snippet trigger({ props })}
            <button
                {...props}
                type="button"
                class="flex items-center rounded-xl text-[13px] font-semibold text-[var(--stor-accent-text)] transition hover:bg-[var(--stor-nav-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--stor-focus)] {variant === 'tile'
                    ? 'mx-auto h-11 w-11 justify-center'
                    : variant === 'row'
                      ? 'min-h-11 w-full gap-2.5 bg-[var(--stor-accent-soft)] px-3'
                      : 'min-h-9 w-full gap-2 px-1.5'}"
                aria-label={variant === 'tile' ? notice.label : undefined}
                onclick={notice.run}
                data-testid="app-update"
            >
                <span class="flex size-6 shrink-0 items-center justify-center"><Icon class="size-[18px]" /></span>
                {#if variant !== 'tile'}<span class="min-w-0 truncate">{notice.label}</span>{/if}
            </button>
        {/snippet}
    </Tooltip>
{/if}
