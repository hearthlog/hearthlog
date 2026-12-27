<script lang="ts">
    import { MediaQuery } from "svelte/reactivity";
    import { appearance } from "@hearthlog/runtime/theme/appearance.svelte.js";
    import type { ThemePreference } from "@hearthlog/contracts/tenant/theme";
    import Switch from "@hearthlog/ui/components/ui/Switch.svelte";
    import { tabIndicator } from "@hearthlog/ui/components/ui/tab-indicator.js";
    import IconDesktop from "~icons/mdi/monitor";
    import IconLight from "~icons/mdi/white-balance-sunny";
    import IconDark from "~icons/mdi/weather-night";

    let { compact = true }: { compact?: boolean } = $props();
    const finePointer = new MediaQuery("(pointer: fine)");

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

{#if finePointer.current}
    <div class="mt-2 px-1">
        <Switch checked={dense} label="Compact tables" onCheckedChange={changeDensity} />
    </div>
{/if}
