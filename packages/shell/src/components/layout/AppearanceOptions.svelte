<script lang="ts">
    import { appearance } from "@hearthlog/runtime/theme/appearance.svelte.js";
    import type { ThemePreference } from "@hearthlog/contracts/tenant/theme";
    import { tabIndicator } from "@hearthlog/ui/components/ui/tab-indicator.js";
    import IconDesktop from "~icons/mdi/monitor";
    import IconLight from "~icons/mdi/white-balance-sunny";
    import IconDark from "~icons/mdi/weather-night";

    let { compact = true }: { compact?: boolean } = $props();

    const options: {
        value: ThemePreference;
        label: string;
        icon: typeof IconDesktop;
    }[] = [
        { value: "system", label: "System", icon: IconDesktop },
        { value: "light", label: "Light", icon: IconLight },
        { value: "dark", label: "Dark", icon: IconDark },
    ];
    let dense = $state(typeof document !== "undefined" && document.documentElement.dataset.density === "compact");

    function changeDensity(compactRows: boolean): void {
        dense = compactRows;
        const value = dense ? "compact" : "comfortable";
        document.documentElement.dataset.density = value;
        try { localStorage.setItem("stor:density", value); }
        catch { /* Still apply the choice in this window. */ }
    }
</script>

<fieldset
    class="stor-segmented-control grid grid-cols-3 gap-1 rounded-xl p-1"
    data-compact={compact ? "" : undefined}
    aria-label="Appearance"
    {@attach tabIndicator}
>
    <legend class="sr-only">Appearance</legend>
    {#each options as option (option.value)}
        {@const Icon = option.icon}
        {@const selected = appearance.preference === option.value}
        <label
            data-checked={selected ? "true" : undefined}
            class="stor-segmented-option flex min-h-11 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg px-1 py-1.5 text-xs font-semibold has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--stor-focus)] sm:min-h-14"
        >
            <input
                class="sr-only"
                type="radio"
                name="stor-appearance-compact"
                value={option.value}
                checked={selected}
                onchange={() => appearance.setPreference(option.value)}
            />
            <Icon class="h-4 w-4" />
            <span>{option.label}</span>
        </label>
    {/each}
</fieldset>

<label class="mt-2 flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-[10px] px-1.5 text-sm font-medium text-[var(--stor-ink)] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--stor-focus)]">
    <span>Compact tables</span>
    <span class="relative inline-flex h-6 w-10 shrink-0 items-center">
        <input
            type="checkbox"
            class="absolute inset-0 z-10 m-0 h-full w-full cursor-pointer opacity-0"
            checked={dense}
            onchange={(event) => changeDensity(event.currentTarget.checked)}
        />
        <span
            class="pointer-events-none relative h-6 w-10 rounded-full transition-colors duration-[var(--stor-dur-2)] {dense ? 'bg-[var(--stor-action)]' : 'bg-[var(--stor-surface-well)] shadow-[inset_0_0_0_1.5px_var(--stor-field-line)]'}"
            aria-hidden="true"
        >
            <span
                class="absolute top-[3px] h-[18px] w-[18px] rounded-full shadow-[0_1px_2px_rgb(0_0_0/.2)] transition-[left] duration-[var(--stor-dur-2)] {dense ? 'left-[19px] bg-[var(--stor-action-text)]' : 'left-[3px] bg-[var(--stor-surface-raised)]'}"
            ></span>
        </span>
    </span>
</label>
