<script lang="ts">
    import { fly } from "svelte/transition";
    import type { EntityTypeRecord } from "@hearthlog/runtime/db/dynamic-ddl.js";
    import type {
        DynamicFieldDefinition,
        DynamicFieldType,
    } from "@hearthlog/runtime/event/meta-entity-types.js";
    import {
        emptyCalendarDraft,
        type CalendarSourceDraft,
    } from "@hearthlog/runtime/calendar/draft.js";
    import CommandDrawer from "@hearthlog/ui/components/commands/CommandDrawer.svelte";
    import Badge from "@hearthlog/ui/components/ui/Badge.svelte";
    import Button from "@hearthlog/ui/components/ui/Button.svelte";
    import Field from "@hearthlog/ui/components/ui/Field.svelte";
    import Input from "@hearthlog/ui/components/ui/Input.svelte";
    import Notice from "@hearthlog/ui/components/ui/Notice.svelte";
    import Select from "@hearthlog/ui/components/ui/Select.svelte";
    import Switch from "@hearthlog/ui/components/ui/Switch.svelte";
    import CalendarSourceFields from "@hearthlog/shell/components/entities/CalendarSourceFields.svelte";
    import IconAlert from "~icons/mdi/alert-outline";
    import IconCheck from "~icons/mdi/check";
    import IconPencil from "~icons/mdi/pencil-outline";
    import IconPlus from "~icons/mdi/plus";
    import IconTrash from "~icons/mdi/trash-can-outline";

    const FIELD_TYPE_OPTIONS: Array<{ value: DynamicFieldType; label: string }> = [
        { value: "string", label: "String" },
        { value: "number", label: "Number" },
        { value: "boolean", label: "Boolean" },
        { value: "datetime", label: "Datetime" },
        { value: "reference", label: "Reference" },
    ];

    const uid = $props.id();

    let {
        show = false,
        editingType = null,
        entityTypes = [],
        name = $bindable(""),
        displayName = $bindable(""),
        fields = $bindable<DynamicFieldDefinition[]>([]),
        calendarDraft = $bindable<CalendarSourceDraft>(emptyCalendarDraft()),
        calendarInvalid = false,
        onClose,
        onSubmit,
    }: {
        show?: boolean;
        editingType?: EntityTypeRecord | null;
        entityTypes?: readonly EntityTypeRecord[];
        name?: string;
        displayName?: string;
        fields?: DynamicFieldDefinition[];
        calendarDraft?: CalendarSourceDraft;
        calendarInvalid?: boolean;
        onClose: () => void;
        onSubmit: () => void;
    } = $props();

    const isEdit = $derived(editingType !== null);
    const drawerTitle = $derived(
        isEdit ? "Edit entity schema" : "Define new entity",
    );
    const drawerDescription = $derived(
        isEdit
            ? "Review the schema carefully before redefining this entity type."
            : "Create a reusable schema for a new kind of record.",
    );
    const canSubmit = $derived(
        fields.length > 0 &&
            !calendarInvalid &&
            (isEdit || name.trim().length > 0),
    );
    const referenceOptions = $derived([
        { value: "", label: "Select entity…" },
        ...entityTypes.map((entity) => ({
            value: entity.name,
            label: entity.display_name,
        })),
    ]);

    let editingFieldIndex = $state<number | null>(null);
    let editingField = $state<DynamicFieldDefinition>({
        name: "",
        type: "string",
        payloadKey: "",
    });

    $effect(() => {
        if (!show) {
            editingFieldIndex = null;
            editingField = { name: "", type: "string", payloadKey: "" };
        }
    });

    function toSnakeCase(str: string): string {
        return str
            .toLowerCase()
            .replace(/\s+/g, "_")
            .replace(/[^a-z0-9_]/g, "");
    }

    function toCamelCase(str: string): string {
        return str.replace(/_([a-z])/g, (_, letter: string) =>
            letter.toUpperCase(),
        );
    }

    function handleFieldTypeChange(nextType: string): void {
        const typed = nextType as DynamicFieldType;
        editingField.type = typed;
        if (typed !== "reference") {
            editingField.referenceTo = undefined;
        }
        if (typed !== "datetime" && editingField.default === "datetime('now')") {
            editingField.default = undefined;
        }
    }

    function setFieldDefault(raw: string): void {
        editingField.default = raw === "" ? undefined : raw;
    }

    function addField(): void {
        const normalizedName = toSnakeCase(editingField.name.trim());
        if (!normalizedName) return;

        const previous =
            editingFieldIndex !== null ? fields[editingFieldIndex] : null;
        const payloadKey =
            previous && previous.name === normalizedName && editingField.payloadKey
                ? editingField.payloadKey
                : toCamelCase(normalizedName);

        const field: DynamicFieldDefinition = {
            ...editingField,
            name: normalizedName,
            payloadKey,
        };

        if (editingFieldIndex !== null) {
            fields = fields.map((existing, index) =>
                index === editingFieldIndex ? field : existing,
            );
        } else {
            fields = [...fields, field];
        }

        editingField = { name: "", type: "string", payloadKey: "" };
        editingFieldIndex = null;
    }

    function editField(index: number): void {
        editingFieldIndex = index;
        editingField = { ...fields[index] };
    }

    function cancelFieldEdit(): void {
        editingFieldIndex = null;
        editingField = { name: "", type: "string", payloadKey: "" };
    }

    function removeField(index: number): void {
        fields = fields.filter((_, i) => i !== index);
        if (editingFieldIndex === index) {
            cancelFieldEdit();
        } else if (editingFieldIndex !== null && index < editingFieldIndex) {
            editingFieldIndex -= 1;
        }
    }

    function handleFieldKeydown(event: KeyboardEvent): void {
        if (
            event.key === "Enter" &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.shiftKey
        ) {
            event.preventDefault();
            addField();
        }
    }
</script>

<CommandDrawer
    {show}
    size="lg"
    title={drawerTitle}
    description={drawerDescription}
    {onClose}
>
    <div class="space-y-6">
        {#if editingType}
            <Notice tone="warning" title="Destructive operation" role="note">
                Saving changes will <strong>delete all existing {editingType.display_name} data</strong>.
                This is intended for the design phase only.
            </Notice>
        {/if}

        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field
                label="Entity ID"
                htmlFor="{uid}-entity-id"
                hint={isEdit ? "Cannot be changed" : "Lowercase snake_case, e.g. task"}
                required={!isEdit}
            >
                <Input
                    id="{uid}-entity-id"
                    placeholder="snake_case_name"
                    bind:value={name}
                    disabled={isEdit}
                />
            </Field>

            <Field
                label="Display name"
                htmlFor="{uid}-display-name"
                hint="Shown in navigation and headings"
            >
                <Input
                    id="{uid}-display-name"
                    placeholder="Task"
                    bind:value={displayName}
                />
            </Field>
        </div>

        <div class="space-y-3">
            <div class="flex items-center justify-between gap-2">
                <h3 class="text-title-3 text-[var(--stor-ink)]">Fields</h3>
                <span class="text-caption tabular-nums text-[var(--stor-muted-text)]">
                    {fields.length} {fields.length === 1 ? "field" : "fields"}
                </span>
            </div>

            <div class="space-y-4 rounded-xl bg-[var(--stor-surface-muted)] p-4">
                <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Field label="Field name" htmlFor="{uid}-field-name">
                        <Input
                            id="{uid}-field-name"
                            placeholder="title"
                            bind:value={editingField.name}
                            onkeydown={handleFieldKeydown}
                        />
                    </Field>

                    <Field label="Type" htmlFor="{uid}-field-type">
                        <Select
                            id="{uid}-field-type"
                            value={editingField.type}
                            options={FIELD_TYPE_OPTIONS}
                            onValueChange={handleFieldTypeChange}
                        />
                    </Field>

                    {#if editingField.type === "reference"}
                        <Field label="References" htmlFor="{uid}-field-ref">
                            <Select
                                id="{uid}-field-ref"
                                value={editingField.referenceTo ?? ""}
                                options={referenceOptions}
                                placeholder="Select entity…"
                                onValueChange={(value) =>
                                    (editingField.referenceTo = value || undefined)}
                            />
                        </Field>

                        <Field label="Default" htmlFor="{uid}-field-default">
                            <Input
                                id="{uid}-field-default"
                                placeholder="Optional"
                                value={String(editingField.default ?? "")}
                                oninput={(event) =>
                                    setFieldDefault(event.currentTarget.value)}
                                onkeydown={handleFieldKeydown}
                            />
                        </Field>
                    {:else if editingField.type === "datetime"}
                        <div class="sm:col-span-2">
                            <Switch
                                checked={editingField.default === "datetime('now')"}
                                label="Default to current time"
                                hint="Sets default to datetime('now') on new records"
                                onCheckedChange={(checked) =>
                                    (editingField.default = checked
                                        ? "datetime('now')"
                                        : undefined)}
                            />
                        </div>
                    {:else}
                        <Field
                            label="Default"
                            htmlFor="{uid}-field-default"
                            class="sm:col-span-2"
                        >
                            <Input
                                id="{uid}-field-default"
                                placeholder="Optional default value"
                                value={String(editingField.default ?? "")}
                                oninput={(event) =>
                                    setFieldDefault(event.currentTarget.value)}
                                onkeydown={handleFieldKeydown}
                            />
                        </Field>
                    {/if}
                </div>

                <div class="flex items-center justify-end gap-2">
                    {#if editingFieldIndex !== null}
                        <Button variant="ghost" size="sm" onclick={cancelFieldEdit}>
                            Cancel edit
                        </Button>
                    {/if}
                    <Button
                        variant="secondary"
                        size="sm"
                        onclick={addField}
                        disabled={!editingField.name.trim()}
                    >
                        {#if editingFieldIndex !== null}
                            <IconCheck class="h-4 w-4" />
                            Update field
                        {:else}
                            <IconPlus class="h-4 w-4" />
                            Add field
                        {/if}
                    </Button>
                </div>

                {#if fields.length > 0}
                    <ul class="schema-field-rows overflow-hidden rounded-xl bg-[var(--stor-surface)]">
                        {#each fields as field, index (field.name + ":" + index)}
                            <li
                                class="flex items-center gap-3 px-3 py-2 transition-colors {editingFieldIndex === index ? 'bg-[var(--stor-accent-soft)]' : ''}"
                                in:fly={{ x: -8, duration: 160 }}
                            >
                                <span class="w-5 shrink-0 text-right font-mono text-caption tabular-nums text-[var(--stor-faint-text)]">
                                    {index + 1}
                                </span>
                                <div class="min-w-0 flex-1">
                                    <div class="flex flex-wrap items-center gap-1.5">
                                        <span class="truncate text-body font-medium text-[var(--stor-ink)]">
                                            {field.name}
                                        </span>
                                        <Badge class="font-mono uppercase">{field.type}</Badge>
                                        {#if field.referenceTo}
                                            <span class="text-caption text-[var(--stor-accent-strong)]">
                                                → {field.referenceTo}
                                            </span>
                                        {/if}
                                        {#if field.default !== undefined && field.default !== ""}
                                            <span class="truncate font-mono text-caption text-[var(--stor-muted-text)]">
                                                = {String(field.default)}
                                            </span>
                                        {/if}
                                    </div>
                                </div>
                                <div class="flex shrink-0 items-center gap-0.5">
                                    <Button
                                        variant="ghost"
                                        size="icon"
                                        onclick={() => editField(index)}
                                        title="Edit field"
                                        aria-label={`Edit field ${field.name}`}
                                    >
                                        <IconPencil class="h-4 w-4" />
                                    </Button>
                                    <Button
                                        variant="ghost"
                                        size="icon"
                                        onclick={() => removeField(index)}
                                        class="hover:bg-[var(--stor-negative-soft)] hover:text-[var(--stor-negative)]"
                                        title="Remove field"
                                        aria-label={`Remove field ${field.name}`}
                                    >
                                        <IconTrash class="h-4 w-4" />
                                    </Button>
                                </div>
                            </li>
                        {/each}
                    </ul>
                {/if}
            </div>
        </div>

        <CalendarSourceFields
            {fields}
            bind:draft={calendarDraft}
            defaultLabel={displayName}
        />
    </div>

    {#snippet footer()}
        <Button variant="secondary" onclick={onClose}>Cancel</Button>
        {#if isEdit}
            <Button
                variant="destructive"
                class="max-sm:flex-1"
                onclick={onSubmit}
                disabled={!canSubmit}
            >
                <IconAlert class="h-4 w-4" />
                Save & reset data
            </Button>
        {:else}
            <Button onclick={onSubmit} disabled={!canSubmit}>
                Define type
            </Button>
        {/if}
    {/snippet}
</CommandDrawer>

<style>
    .schema-field-rows > li + li {
        box-shadow: inset 0 1px 0 var(--stor-border);
    }
</style>
