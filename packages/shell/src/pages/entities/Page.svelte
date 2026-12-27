<script lang="ts">
    import { fade } from "svelte/transition";
    import { providePageResource } from "@hearthlog/runtime/runtime/page-data.svelte.js";
    import PageDataStatus from "@hearthlog/shell/components/layout/PageDataStatus.svelte";
    import MobilePageAction from "@hearthlog/shell/components/layout/MobilePageAction.svelte";
    import EntitySchemaDrawer from "@hearthlog/shell/components/entities/EntitySchemaDrawer.svelte";
    import DataPlaceholder from "@hearthlog/ui/components/data/DataPlaceholder.svelte";
    import DataValue from "@hearthlog/ui/components/data/DataValue.svelte";
    import {
        executeLocalCommand,
        type LocalCommandResult,
    } from "@hearthlog/runtime/commands/index.js";
    import { refreshPageData as invalidate } from "@hearthlog/runtime/runtime/refresh.js";
    import type { EntityTypeRecord } from "@hearthlog/runtime/db/dynamic-ddl.js";
    import { generateExportSnippet } from "@hearthlog/runtime/event/code-export.js";
    import type { DynamicFieldDefinition } from "@hearthlog/runtime/event/meta-entity-types.js";
    import { parseCalendarConfig } from "@hearthlog/contracts/calendar/config";
    import {
        calendarDraftError,
        calendarFromDraft,
        draftFromCalendar,
        emptyCalendarDraft,
        type CalendarSourceDraft,
    } from "@hearthlog/runtime/calendar/draft.js";
    import { contextualHref } from "@hearthlog/runtime/runtime/view.js";
    import { tenant } from "@hearthlog/contracts/tenant/config";
    import CommandConfirmDialog from "@hearthlog/ui/components/commands/CommandConfirmDialog.svelte";
    import CommandOnly from "@hearthlog/ui/components/commands/CommandOnly.svelte";
    import Modal from "@hearthlog/ui/components/Modal.svelte";
    import EmptyState from "@hearthlog/ui/components/EmptyState.svelte";
    import PageHeader from "@hearthlog/ui/components/PageHeader.svelte";
    import PageSheet from "@hearthlog/ui/components/ui/PageSheet.svelte";
    import SearchField from "@hearthlog/ui/components/ui/SearchField.svelte";
    import Notice from "@hearthlog/ui/components/ui/Notice.svelte";
    import Badge from "@hearthlog/ui/components/ui/Badge.svelte";
    import Button from "@hearthlog/ui/components/ui/Button.svelte";
    import { notify } from "@hearthlog/ui/state/notifications.svelte.js";
    import IconPlus from "~icons/mdi/plus";
    import IconPencil from "~icons/mdi/pencil-outline";
    import IconCode from "~icons/mdi/code-tags";
    import IconTrash from "~icons/mdi/trash-can-outline";
    import IconChevronRight from "~icons/mdi/chevron-right";
    import IconCopy from "~icons/mdi/content-copy";

    interface EntityTypeWithStatic extends EntityTypeRecord {
        is_static?: boolean;
    }

    let { data: routeData } = $props();
    const resource = $derived(routeData.pageResource);
    const data = $derived(resource.data);
    providePageResource(() => resource);
    const entityTypes = $derived(data.entityTypes as EntityTypeWithStatic[]);
    const entityHref = (name: string) => contextualHref(`/entities/${name}`);

    function safeParse(json: string, name: string): DynamicFieldDefinition[] {
        try {
            const parsed = JSON.parse(json);
            return Array.isArray(parsed) ? (parsed as DynamicFieldDefinition[]) : [];
        } catch (error) {
            console.error(`[Entities] Failed to parse fields for ${name}:`, error);
            return [];
        }
    }

    function isCalendarEnabled(entityType: EntityTypeWithStatic): boolean {
        if (!entityType.calendar_json) return false;
        if (parseCalendarConfig(entityType.calendar_json).length > 0) return true;
        try {
            const parsed = JSON.parse(entityType.calendar_json);
            return Array.isArray(parsed) && parsed.length > 0;
        } catch {
            return false;
        }
    }

    function fieldSummary(fields: readonly DynamicFieldDefinition[]): string {
        if (fields.length === 0) return "";
        const preview = fields
            .slice(0, 4)
            .map((field) => field.name)
            .join(", ");
        return fields.length > 4 ? `${preview} +${fields.length - 4}` : preview;
    }

    // Filter and Search
    let searchQuery = $state("");
    const filteredEntityTypes = $derived(
        entityTypes.filter((entityType: EntityTypeWithStatic) => {
            const query = searchQuery.trim().toLowerCase();
            if (!query) return true;
            return (
                entityType.display_name.toLowerCase().includes(query) ||
                entityType.name.toLowerCase().includes(query)
            );
        }),
    );

    // Schema drawer state (shared between Create and Edit)
    let isCreating = $state(false);
    let isEditing = $state<EntityTypeRecord | null>(null);
    const schemaDrawerOpen = $derived(isCreating || isEditing !== null);
    let newName = $state("");
    let newDisplayName = $state("");
    let newFields = $state<DynamicFieldDefinition[]>([]);
    let calendarDraft = $state<CalendarSourceDraft>(emptyCalendarDraft());
    const calendarDraftInvalid = $derived(
        calendarDraft.enabled &&
            calendarDraftError(calendarDraft, newFields) !== null,
    );

    // Export modal state
    let showExportModal = $state(false);
    let exportCode = $state("");

    // Confirmation dialog states
    let showArchiveConfirm = $state(false);
    let itemToArchive = $state<EntityTypeRecord | null>(null);
    let showRedefineConfirm = $state(false);

    function resetForm(): void {
        newName = "";
        newDisplayName = "";
        newFields = [];
        calendarDraft = emptyCalendarDraft();
        isCreating = false;
        isEditing = null;
    }

    function openCreate(): void {
        resetForm();
        isCreating = true;
    }

    function startEdit(entityType: EntityTypeRecord): void {
        isCreating = false;
        isEditing = entityType;
        newName = entityType.name;
        newDisplayName = entityType.display_name;
        newFields = safeParse(entityType.fields_json, entityType.name);
        calendarDraft = draftFromCalendar(
            parseCalendarConfig(entityType.calendar_json),
        );
    }

    function toSnakeCase(str: string): string {
        return str
            .toLowerCase()
            .replace(/\s+/g, "_")
            .replace(/[^a-z0-9_]/g, "");
    }

    function reportProjectionState(result: LocalCommandResult): void {
        if (result.projectionPending) {
            notify.info(
                "Definition saved locally. Its database projection will retry on startup.",
            );
        }
    }

    async function handleCreate(): Promise<void> {
        if (!newName.trim() || newFields.length === 0) return;
        if (calendarDraftInvalid) return;

        const name = toSnakeCase(newName);
        const tableName = name + "s";
        const calendar = calendarFromDraft(calendarDraft);

        const result = await executeLocalCommand({
            id: crypto.randomUUID(),
            type: "ENTITY_TYPE_DEFINED",
            timestamp: Date.now(),
            payload: {
                id: crypto.randomUUID(),
                name,
                displayName: newDisplayName || newName,
                tableName,
                fields: newFields,
                ...(calendar.length > 0 ? { calendar } : {}),
            },
        } as any);
        reportProjectionState(result);

        await invalidate("app:entity-types");
        resetForm();
    }

    function handleRedefinition(): void {
        if (!isEditing) return;
        showRedefineConfirm = true;
    }

    async function executeRedefinition(): Promise<void> {
        if (!isEditing) return;
        showRedefineConfirm = false;
        if (calendarDraftInvalid) return;

        // Archive and replace the definition as one durable local command.
        const name = toSnakeCase(newName);
        const tableName = name + "s";
        const timestamp = Date.now();
        const calendar = calendarFromDraft(calendarDraft);
        const result = await executeLocalCommand([
            {
                id: crypto.randomUUID(),
                type: "ENTITY_TYPE_ARCHIVED",
                timestamp,
                payload: { id: isEditing.id },
            },
            {
                id: crypto.randomUUID(),
                type: "ENTITY_TYPE_DEFINED",
                timestamp: timestamp + 1,
                payload: {
                    id: crypto.randomUUID(),
                    name,
                    displayName: newDisplayName || newName,
                    tableName,
                    fields: newFields,
                    ...(calendar.length > 0 ? { calendar } : {}),
                },
            },
        ] as any);
        reportProjectionState(result);

        await invalidate("app:entity-types");
        resetForm();
    }

    function handleSchemaSubmit(): void {
        if (isEditing) {
            handleRedefinition();
        } else {
            void handleCreate();
        }
    }

    function handleArchive(entityType: EntityTypeRecord): void {
        itemToArchive = entityType;
        showArchiveConfirm = true;
    }

    async function executeArchive(): Promise<void> {
        if (!itemToArchive) return;
        const entityType = itemToArchive;
        showArchiveConfirm = false;
        itemToArchive = null;

        const result = await executeLocalCommand({
            id: crypto.randomUUID(),
            type: "ENTITY_TYPE_ARCHIVED",
            timestamp: Date.now(),
            payload: {
                id: entityType.id,
            },
        } as any);
        reportProjectionState(result);

        await invalidate("app:entity-types");
    }

    function handleExport(entityType: EntityTypeRecord): void {
        exportCode = generateExportSnippet(entityType);
        showExportModal = true;
    }

    async function copyToClipboard(): Promise<void> {
        await navigator.clipboard.writeText(exportCode);
        notify.success("Entity definition copied");
    }
</script>

<svelte:head>
    <title>Entity types | {tenant.title}</title>
</svelte:head>

<PageDataStatus {resource} />

<div class="stor-sheet-page pt-2 md:pt-0">
    <PageHeader title="Entity types" class="max-md:sr-only">
        {#snippet tabs()}
            <span class="stor-title-2 text-[var(--stor-ink)]" aria-hidden="true">
                Entity types
            </span>
        {/snippet}
        <CommandOnly>
            {#if tenant.dynamicEntities}
                <Button
                    size="sm"
                    class="hidden lg:inline-flex"
                    data-stor-new
                    shortcut="N"
                    onclick={openCreate}
                >
                    <IconPlus class="h-4 w-4" />
                    New type
                </Button>
            {/if}
        </CommandOnly>
    </PageHeader>

    <PageSheet label="Entity types">
        <div
            class="tools flex shrink-0 flex-wrap items-center gap-3 px-4 py-3 shadow-[inset_0_-1px_0_var(--stor-border)] sm:px-5"
        >
            <SearchField
                bind:value={searchQuery}
                placeholder="Search entity types…"
                ariaLabel="Search entity types"
                shortcut="/"
                compact
                class="min-w-0 flex-1 sm:max-w-sm"
            />
            <p class="ml-auto text-small tabular-nums text-[var(--stor-muted-text)]">
                <DataValue>{filteredEntityTypes.length}</DataValue>
                {#if searchQuery.trim()}
                    <span>of <DataValue>{entityTypes.length}</DataValue></span>
                {/if}
                <span>{filteredEntityTypes.length === 1 ? "type" : "types"}</span>
            </p>
        </div>

        <div class="min-w-0 lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
            {#if resource.loading}
                <div class="p-4 sm:p-5">
                    <DataPlaceholder rows={6} label="Loading entity types" />
                </div>
            {:else if filteredEntityTypes.length === 0}
                <div in:fade={{ duration: 140 }}>
                    <EmptyState
                        surface={false}
                        title={searchQuery.trim()
                            ? "No matching entity types"
                            : "No entity types yet"}
                        description={searchQuery.trim()
                            ? `No entity types match “${searchQuery.trim()}”.`
                            : "Create a custom data structure to start storing specialized records."}
                    >
                        {#if searchQuery.trim()}
                            <Button
                                variant="secondary"
                                onclick={() => (searchQuery = "")}
                            >
                                Clear search
                            </Button>
                        {:else}
                            <CommandOnly>
                                {#if tenant.dynamicEntities}
                                    <Button onclick={openCreate}>
                                        <IconPlus class="h-4 w-4" />
                                        New type
                                    </Button>
                                {/if}
                            </CommandOnly>
                        {/if}
                    </EmptyState>
                </div>
            {:else}
                <ul class="entity-rows">
                    {#each filteredEntityTypes as entityType (entityType.id)}
                        {@const fields = safeParse(
                            entityType.fields_json,
                            entityType.name,
                        )}
                        {@const calendarEnabled = isCalendarEnabled(entityType)}
                        {@const preview = fieldSummary(fields)}
                        <li
                            class="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-[var(--stor-surface-hover)] sm:px-5"
                        >
                            <a
                                href={entityHref(entityType.name)}
                                class="group flex min-w-0 flex-1 items-center gap-3 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--stor-focus)]"
                            >
                                <div class="min-w-0 flex-1">
                                    <div class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                                        <span
                                            class="truncate text-body font-semibold text-[var(--stor-ink)] transition-colors group-hover:text-[var(--stor-accent-strong)]"
                                        >
                                            {entityType.display_name}
                                        </span>
                                        <span
                                            class="truncate font-mono text-caption text-[var(--stor-muted-text)]"
                                        >
                                            {entityType.name}
                                        </span>
                                    </div>
                                    <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-[var(--stor-muted-text)]">
                                        <span class="tabular-nums">
                                            {fields.length} {fields.length === 1 ? "field" : "fields"}
                                        </span>
                                        {#if preview}
                                            <span
                                                class="hidden text-[var(--stor-faint-text)] sm:inline"
                                                aria-hidden="true"
                                            >
                                                ·
                                            </span>
                                            <span class="hidden max-w-md truncate sm:inline">
                                                {preview}
                                            </span>
                                        {/if}
                                        {#if calendarEnabled}
                                            <Badge variant="info">Calendar</Badge>
                                        {/if}
                                        {#if entityType.is_static}
                                            <Badge>Built-in</Badge>
                                        {/if}
                                    </div>
                                </div>
                                {#if entityType.is_static}
                                    <IconChevronRight
                                        class="h-5 w-5 shrink-0 text-[var(--stor-faint-text)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--stor-muted-text)]"
                                        aria-hidden="true"
                                    />
                                {/if}
                            </a>

                            {#if !entityType.is_static}
                                <div class="flex shrink-0 items-center gap-0.5">
                                    <CommandOnly>
                                        <Button
                                            variant="ghost"
                                            size="icon"
                                            onclick={() => startEdit(entityType)}
                                            title="Edit schema"
                                            aria-label={`Edit ${entityType.display_name} schema`}
                                        >
                                            <IconPencil class="h-4 w-4" />
                                        </Button>
                                    </CommandOnly>
                                    <Button
                                        variant="ghost"
                                        size="icon"
                                        onclick={() => handleExport(entityType)}
                                        title="Export code"
                                        aria-label={`Export ${entityType.display_name} code`}
                                    >
                                        <IconCode class="h-4 w-4" />
                                    </Button>
                                    <CommandOnly>
                                        <Button
                                            variant="ghost"
                                            size="icon"
                                            onclick={() => handleArchive(entityType)}
                                            class="hover:bg-[var(--stor-negative-soft)] hover:text-[var(--stor-negative)]"
                                            title="Archive entity type"
                                            aria-label={`Archive ${entityType.display_name}`}
                                        >
                                            <IconTrash class="h-4 w-4" />
                                        </Button>
                                    </CommandOnly>
                                </div>
                            {/if}
                        </li>
                    {/each}
                </ul>
            {/if}
        </div>
    </PageSheet>
</div>

{#if tenant.dynamicEntities}
    <MobilePageAction
        hideWhenModalOpen
        isModalOpen={schemaDrawerOpen || showExportModal || showArchiveConfirm || showRedefineConfirm}
    >
        <Button class="text-[15px]" onclick={openCreate}>
            <IconPlus class="h-5 w-5" />
            <span class="stor-action-label">New type</span>
        </Button>
    </MobilePageAction>
{/if}

<EntitySchemaDrawer
    show={schemaDrawerOpen}
    editingType={isEditing}
    {entityTypes}
    bind:name={newName}
    bind:displayName={newDisplayName}
    bind:fields={newFields}
    bind:calendarDraft
    calendarInvalid={calendarDraftInvalid}
    onClose={resetForm}
    onSubmit={handleSchemaSubmit}
/>

<Modal
    show={showExportModal}
    title="Code export"
    onClose={() => (showExportModal = false)}
>
    <div class="space-y-4">
        <div class="overflow-hidden rounded-xl bg-[var(--stor-surface-muted)]">
            <div
                class="flex items-center justify-between gap-2 px-4 py-2.5 shadow-[inset_0_-1px_0_var(--stor-border)]"
            >
                <span class="font-mono text-caption text-[var(--stor-muted-text)]">
                    entity-definitions.ts
                </span>
                <Button variant="secondary" size="sm" onclick={copyToClipboard}>
                    <IconCopy class="h-4 w-4" />
                    Copy snippet
                </Button>
            </div>
            <pre
                class="max-h-80 overflow-x-auto p-4 font-mono text-small leading-relaxed text-[var(--stor-ink)]"
            ><code>{exportCode}</code></pre>
        </div>

        <Notice tone="info" role="note">
            Copy this snippet into your <code class="font-mono">entity-definitions.ts</code>
            file to convert this dynamic type into a typed static entity with
            auto-generated code.
        </Notice>
    </div>

    {#snippet footer()}
        <Button onclick={() => (showExportModal = false)}>Done</Button>
    {/snippet}
</Modal>

<CommandConfirmDialog
    show={showArchiveConfirm}
    title="Archive entity type"
    confirmLabel="Archive"
    message={`Archive "${itemToArchive?.display_name}"? The data will be preserved, and the entity type will be hidden.`}
    onConfirm={executeArchive}
    onCancel={() => (showArchiveConfirm = false)}
/>

<CommandConfirmDialog
    show={showRedefineConfirm}
    title="Confirm redefinition"
    confirmLabel="Save & reset data"
    message={`WARNING: This will DELETE ALL existing ${isEditing?.display_name} data!\n\nThe entity type will be redefined with the new schema, and all existing records will be permanently removed.\n\nAre you sure you want to continue?`}
    onConfirm={executeRedefinition}
    onCancel={() => (showRedefineConfirm = false)}
/>

<style>
    .entity-rows > li + li {
        box-shadow: inset 0 1px 0 var(--stor-border);
    }
</style>
