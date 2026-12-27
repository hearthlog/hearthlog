<script lang="ts">
    const drawerId = $props.id();
    const drawerFormId0 = drawerId + "-0";

    import { onMount } from "svelte";
    import CommandConfirmDialog from "@hearthlog/ui/components/commands/CommandConfirmDialog.svelte";
    import CommandDrawer from "@hearthlog/ui/components/commands/CommandDrawer.svelte";
    import EmptyState from "@hearthlog/ui/components/EmptyState.svelte";
    import JsonViewer from "@hearthlog/ui/components/JsonViewer.svelte";
    import Badge from "@hearthlog/ui/components/ui/Badge.svelte";
    import Button from "@hearthlog/ui/components/ui/Button.svelte";
    import Field from "@hearthlog/ui/components/ui/Field.svelte";
    import Input from "@hearthlog/ui/components/ui/Input.svelte";
    import Notice from "@hearthlog/ui/components/ui/Notice.svelte";
    import {
        LedgerAdminClient,
        LedgerAdminError,
        LedgerAdminUnauthorizedError,
        type AdminApplicationExport,
        type AdminAppSummary,
        type AdminAppTokenResponse,
        type AdminLogSummary,
        type AdminSession,
    } from "@hearthlog/runtime/ledger/admin-client.js";
    import IconCheck from "~icons/mdi/check";
    import IconCodeJson from "~icons/mdi/code-json";
    import IconContentCopy from "~icons/mdi/content-copy";
    import IconDatabaseEye from "~icons/mdi/database-eye-outline";
    import IconKeyChange from "~icons/mdi/key-change";
    import IconPlus from "~icons/mdi/plus";
    import IconRefresh from "~icons/mdi/refresh";
    import IconServerSecurity from "~icons/mdi/server-security";
    import IconShieldLock from "~icons/mdi/shield-lock-outline";

    type ViewState =
        | "authorized"
        | "error"
        | "loading"
        | "unauthorized"
        | "unavailable";
    type PendingAction = {
        app: AdminAppSummary;
        kind: "revoke" | "rotate";
    };

    const client = new LedgerAdminClient();

    let viewState = $state<ViewState>("loading");
    let session = $state<AdminSession | null>(null);
    let apps = $state<AdminAppSummary[]>([]);
    let pageError = $state("");
    let refreshing = $state(false);
    let operationAppId = $state<string | null>(null);

    let drawerOpen = $state(false);
    let createName = $state("");
    let drawerError = $state("");
    let submitting = $state(false);
    let outcomeUnknown = $state(false);
    let tokenResult = $state<AdminAppTokenResponse | null>(null);
    let copied = $state(false);

    let pendingAction = $state<PendingAction | null>(null);

    let detailsOpen = $state(false);
    let detailsApp = $state<AdminAppSummary | null>(null);
    let detailsLogs = $state<AdminLogSummary[]>([]);
    let detailsLoading = $state(false);
    let detailsError = $state("");

    let exportOpen = $state(false);
    let exportApp = $state<AdminAppSummary | null>(null);
    let exportValue = $state<AdminApplicationExport | null>(null);
    let exportLoading = $state(false);
    let exportError = $state("");

    const activeApps = $derived(
        apps.filter((app) => app.revokedAt === null).length,
    );
    const revokedApps = $derived(apps.length - activeApps);
    const drawerTitle = $derived(
        tokenResult ? "Save application token" : "Create Ledger application",
    );
    const drawerDescription = $derived(
        tokenResult
            ? "This token is returned once and cannot be recovered later."
            : "Provision an isolated Ledger application and its first credential.",
    );
    const confirmTitle = $derived(
        pendingAction?.kind === "rotate"
            ? "Rotate application token?"
            : "Revoke Ledger application?",
    );
    const confirmMessage = $derived(
        pendingAction?.kind === "rotate"
            ? `Rotate the token for ${pendingAction.app.name}? The current token will stop working immediately.`
            : pendingAction
              ? `Revoke ${pendingAction.app.name}? All of its active credentials and connections will stop working.`
              : "",
    );

    onMount(() => {
        void initialize();
        return () => {
            clearSensitiveState();
            clearExportState();
        };
    });

    async function initialize(): Promise<void> {
        viewState = "loading";
        pageError = "";
        session = null;
        apps = [];
        try {
            session = await client.getSession();
            apps = sortApps(await client.listApps());
            viewState = "authorized";
        } catch (error) {
            setViewError(error);
        }
    }

    async function refreshApps(): Promise<void> {
        if (refreshing) return;
        refreshing = true;
        pageError = "";
        try {
            apps = sortApps(await client.listApps());
        } catch (error) {
            setViewError(error);
        } finally {
            refreshing = false;
        }
    }

    function openCreateDrawer(): void {
        closeDetailsDrawer();
        closeExportViewer();
        clearSensitiveState();
        createName = "";
        drawerOpen = true;
    }

    function closeDrawer(): void {
        if (submitting) return;
        drawerOpen = false;
        clearSensitiveState();
        createName = "";
    }

    async function openDetailsDrawer(app: AdminAppSummary): Promise<void> {
        closeDrawer();
        closeExportViewer();
        detailsApp = app;
        detailsLogs = [];
        detailsError = "";
        detailsLoading = true;
        detailsOpen = true;
        try {
            detailsLogs = await client.listAppLogs(app.id);
        } catch (error) {
            if (error instanceof LedgerAdminUnauthorizedError) {
                closeDetailsDrawer();
                setViewError(error);
                return;
            }
            detailsError = errorMessage(error);
        } finally {
            detailsLoading = false;
        }
    }

    function closeDetailsDrawer(): void {
        detailsOpen = false;
        detailsApp = null;
        detailsLogs = [];
        detailsError = "";
        detailsLoading = false;
    }

    async function openExportViewer(app: AdminAppSummary): Promise<void> {
        closeDetailsDrawer();
        exportApp = app;
        exportOpen = true;
        await loadApplicationExport(app);
    }

    async function loadApplicationExport(app: AdminAppSummary): Promise<void> {
        exportValue = null;
        exportError = "";
        exportLoading = true;
        try {
            exportValue = await client.getAppExport(app.id);
        } catch (error) {
            if (error instanceof LedgerAdminUnauthorizedError) {
                closeExportViewer();
                setViewError(error);
                return;
            }
            exportError = errorMessage(error);
        } finally {
            exportLoading = false;
        }
    }

    function closeExportViewer(): void {
        exportOpen = false;
        clearExportState();
    }

    function clearExportState(): void {
        exportApp = null;
        exportValue = null;
        exportLoading = false;
        exportError = "";
    }

    function rotateFromDetails(app: AdminAppSummary): void {
        if (app.revokedAt !== null) return;
        closeDetailsDrawer();
        requestAction("rotate", app);
    }

    async function createApplication(event: SubmitEvent): Promise<void> {
        event.preventDefault();
        const name = createName.trim();
        if (!name || submitting || outcomeUnknown) return;

        submitting = true;
        drawerError = "";
        try {
            const result = await client.createApp(name);
            upsertApp(result.app);
            showToken(result);
        } catch (error) {
            setDrawerError(error);
            if (error instanceof LedgerAdminError && error.outcomeUnknown) {
                await reconcileUnknownOutcome();
            }
        } finally {
            submitting = false;
        }
    }

    function requestAction(
        kind: PendingAction["kind"],
        app: AdminAppSummary,
    ): void {
        if (app.revokedAt !== null || operationAppId !== null) return;
        pendingAction = { app, kind };
    }

    async function executeAction(): Promise<void> {
        const action = pendingAction;
        pendingAction = null;
        if (!action || operationAppId !== null) return;

        operationAppId = action.app.id;
        pageError = "";
        try {
            if (action.kind === "rotate") {
                const result = await client.rotateAppToken(action.app.id);
                upsertApp(result.app);
                showToken(result);
            } else {
                upsertApp(await client.revokeApp(action.app.id));
            }
        } catch (error) {
            setOperationError(error);
            if (error instanceof LedgerAdminError && error.outcomeUnknown) {
                await reconcileUnknownOutcome();
            }
        } finally {
            operationAppId = null;
        }
    }

    function showToken(result: AdminAppTokenResponse): void {
        closeDetailsDrawer();
        clearSensitiveState();
        tokenResult = result;
        copied = false;
        drawerOpen = true;
    }

    async function copyToken(): Promise<void> {
        if (!tokenResult) return;
        try {
            await navigator.clipboard.writeText(tokenResult.token);
            copied = true;
            drawerError = "";
        } catch {
            drawerError = "Copy failed. Select and copy the token manually.";
        }
    }

    async function recoverUnknownOutcome(): Promise<void> {
        closeDrawer();
        await refreshApps();
    }

    async function reconcileUnknownOutcome(): Promise<void> {
        try {
            apps = sortApps(await client.listApps());
        } catch {
            // Keep the mutation warning visible. Refresh remains available for
            // another read-only reconciliation attempt.
        }
    }

    function upsertApp(app: AdminAppSummary): void {
        const next = apps.filter((current) => current.id !== app.id);
        next.push(app);
        apps = sortApps(next);
        if (detailsApp?.id === app.id) detailsApp = app;
    }

    function setViewError(error: unknown): void {
        drawerOpen = false;
        closeDetailsDrawer();
        closeExportViewer();
        pendingAction = null;
        clearSensitiveState();
        session = null;
        apps = [];
        if (error instanceof LedgerAdminUnauthorizedError) {
            viewState = "unauthorized";
            return;
        }
        if (
            error instanceof LedgerAdminError &&
            error.code === "ledger_admin_gateway_unconfigured"
        ) {
            viewState = "unavailable";
            return;
        }
        viewState = "error";
        pageError = errorMessage(error);
    }

    function setDrawerError(error: unknown): void {
        if (error instanceof LedgerAdminUnauthorizedError) {
            closeDrawer();
            setViewError(error);
            return;
        }
        drawerError = errorMessage(error);
        outcomeUnknown =
            error instanceof LedgerAdminError && error.outcomeUnknown;
    }

    function setOperationError(error: unknown): void {
        if (error instanceof LedgerAdminUnauthorizedError) {
            setViewError(error);
            return;
        }
        pageError = errorMessage(error);
        if (error instanceof LedgerAdminError && error.outcomeUnknown) {
            pageError += " Refresh the list before trying another action.";
        }
    }

    function clearSensitiveState(): void {
        tokenResult = null;
        copied = false;
        drawerError = "";
        outcomeUnknown = false;
    }

    function errorMessage(error: unknown): string {
        return error instanceof Error
            ? error.message
            : "Ledger administrator request failed.";
    }

    function sortApps(values: AdminAppSummary[]): AdminAppSummary[] {
        return [...values].sort((left, right) =>
            right.createdAt.localeCompare(left.createdAt),
        );
    }

    function formatDate(value: string | null): string {
        if (!value) return "Never";
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return value;
        return new Intl.DateTimeFormat(undefined, {
            dateStyle: "medium",
            timeStyle: "short",
        }).format(date);
    }

    function formatEventCount(value: number): string {
        return new Intl.NumberFormat().format(value);
    }
</script>

<section class="min-w-0" data-testid="ledger-admin">
    {#if viewState === "loading"}
        <div class="px-5 py-16 text-center">
            <svg
                class="mx-auto h-7 w-7 animate-spin text-[var(--stor-accent)]"
                viewBox="0 0 24 24"
                fill="none"
                aria-hidden="true"
            >
                <path
                    d="M12 3a9 9 0 1 0 9 9"
                    stroke="currentColor"
                    stroke-width="2.5"
                    stroke-linecap="round"
                />
            </svg>
            <p class="mt-4 text-sm font-medium text-[var(--stor-muted-text)]">
                Checking Ledger administrator access…
            </p>
        </div>
    {:else if viewState === "unauthorized"}
        <EmptyState
            surface={false}
            icon={IconShieldLock}
            title="You don’t have Ledger administrator access"
            description="Ledger application data and administrator actions are limited to the configured administrator."
        />
    {:else if viewState === "unavailable"}
        <EmptyState
            surface={false}
            icon={IconServerSecurity}
            title="Ledger admin is not configured"
            description="The Access verifier or server-side Ledger administrator credential is missing."
        />
    {:else if viewState === "error"}
        <EmptyState
            surface={false}
            icon={IconServerSecurity}
            title="Ledger admin could not be loaded"
            description={pageError}
        >
            <Button variant="secondary" onclick={initialize}>
                <IconRefresh class="h-4 w-4" />
                Try again
            </Button>
        </EmptyState>
    {:else}
        <div class="min-w-0">
            <header
                class="p-[var(--stor-panel-padding)] shadow-[inset_0_-1px_0_var(--stor-hairline)]"
            >
                <div class="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                    <div>
                        <div class="flex items-center gap-2.5">
                            <IconServerSecurity class="h-5 w-5 text-[var(--stor-accent-strong)]" />
                            <h2 class="text-base font-semibold text-[var(--stor-ink)]">
                                Ledger applications
                            </h2>
                        </div>
                        <p class="mt-1 text-sm text-[var(--stor-muted-text)]">
                            Signed in as <span class="font-medium text-[var(--stor-ink)]">{session?.email}</span>
                        </p>
                    </div>
                    <div class="flex flex-wrap gap-2">
                        <Button
                            variant="secondary"
                            size="sm"
                            onclick={refreshApps}
                            disabled={refreshing || operationAppId !== null}
                        >
                            <IconRefresh class="h-4 w-4 {refreshing ? 'animate-spin' : ''}" />
                            Refresh
                        </Button>
                        <Button
                            size="sm"
                            onclick={openCreateDrawer}
                            disabled={operationAppId !== null}
                        >
                            <IconPlus class="h-4 w-4" />
                            Create Ledger app
                        </Button>
                    </div>
                </div>

                <div class="mt-4 grid grid-cols-3 gap-2">
                    <div class="rounded-xl bg-[var(--stor-surface-muted)] px-3.5 py-2.5">
                        <p class="stor-overline">Total</p>
                        <p class="mt-1 text-lg font-semibold tabular-nums text-[var(--stor-ink)]">
                            {apps.length}
                        </p>
                    </div>
                    <div class="rounded-xl bg-[var(--stor-positive-soft)] px-3.5 py-2.5">
                        <p class="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--stor-positive)]">
                            Active
                        </p>
                        <p class="mt-1 text-lg font-semibold tabular-nums text-[var(--stor-positive)]">
                            {activeApps}
                        </p>
                    </div>
                    <div class="rounded-xl bg-[var(--stor-surface-muted)] px-3.5 py-2.5">
                        <p class="stor-overline">Revoked</p>
                        <p class="mt-1 text-lg font-semibold tabular-nums text-[var(--stor-ink)]">
                            {revokedApps}
                        </p>
                    </div>
                </div>
            </header>

            {#if pageError}
                <div class="px-[var(--stor-panel-padding)] pt-4">
                    <Notice tone="negative" role="alert">
                        {pageError}
                    </Notice>
                </div>
            {/if}

            {#if apps.length === 0}
                <div class="p-[var(--stor-panel-padding)]">
                    <EmptyState
                        surface={false}
                        icon={IconServerSecurity}
                        title="No Ledger applications"
                        description="Create the first application to receive its initial token."
                    >
                        <Button onclick={openCreateDrawer}>
                            <IconPlus class="h-4 w-4" />
                            Create Ledger app
                        </Button>
                    </EmptyState>
                </div>
            {:else}
                <div class="hidden overflow-x-auto md:block" data-testid="ledger-admin-table">
                    <table class="w-full min-w-[56rem] border-collapse text-left text-sm">
                        <thead
                            class="bg-[var(--stor-surface-muted)]/60 text-[11px] uppercase tracking-[0.08em] text-[var(--stor-muted-text)] shadow-[inset_0_-1px_0_var(--stor-hairline)]"
                        >
                            <tr>
                                <th class="px-[var(--stor-panel-padding)] py-3 font-semibold">Application</th>
                                <th class="px-4 py-3 font-semibold">Status</th>
                                <th class="px-4 py-3 font-semibold">Created</th>
                                <th class="px-4 py-3 font-semibold">Token issued</th>
                                <th class="px-[var(--stor-panel-padding)] py-3 text-right font-semibold">Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            {#each apps as app (app.id)}
                                <tr
                                    class="shadow-[inset_0_-1px_0_var(--stor-hairline)] transition-colors last:shadow-none hover:bg-[var(--stor-surface-hover)]"
                                >
                                    <td class="px-[var(--stor-panel-padding)] py-3">
                                        <p class="font-semibold text-[var(--stor-ink)]">{app.name}</p>
                                        <code
                                            class="mt-0.5 block max-w-64 truncate text-xs text-[var(--stor-muted-text)]"
                                            title={app.id}>{app.id}</code
                                        >
                                    </td>
                                    <td class="px-4 py-3">
                                        <Badge variant={app.revokedAt ? "default" : "success"}>
                                            {app.revokedAt ? "Revoked" : "Active"}
                                        </Badge>
                                    </td>
                                    <td class="whitespace-nowrap px-4 py-3 tabular-nums text-[var(--stor-muted-text)]">
                                        {formatDate(app.createdAt)}
                                    </td>
                                    <td class="whitespace-nowrap px-4 py-3 tabular-nums text-[var(--stor-muted-text)]">
                                        {formatDate(app.activeTokenCreatedAt)}
                                    </td>
                                    <td class="px-[var(--stor-panel-padding)] py-3">
                                        <div class="flex justify-end gap-1.5">
                                            <Button
                                                variant="ghost"
                                                size="sm"
                                                aria-label={`View logs and data for ${app.name}`}
                                                onclick={() => void openDetailsDrawer(app)}
                                                disabled={operationAppId !== null}
                                            >
                                                <IconDatabaseEye class="h-4 w-4" />
                                                View
                                            </Button>
                                            <Button
                                                variant="secondary"
                                                size="sm"
                                                aria-label={`Rotate token for ${app.name}`}
                                                onclick={() => requestAction("rotate", app)}
                                                disabled={app.revokedAt !== null || operationAppId !== null}
                                            >
                                                <IconKeyChange class="h-4 w-4" />
                                                Rotate
                                            </Button>
                                            <Button
                                                variant="ghost"
                                                size="sm"
                                                class="text-[var(--stor-negative)] hover:bg-[var(--stor-negative-soft)] hover:text-[var(--stor-negative)]"
                                                aria-label={`Revoke ${app.name}`}
                                                onclick={() => requestAction("revoke", app)}
                                                disabled={app.revokedAt !== null || operationAppId !== null}
                                            >
                                                Revoke
                                            </Button>
                                        </div>
                                    </td>
                                </tr>
                            {/each}
                        </tbody>
                    </table>
                </div>

                <div class="md:hidden" data-testid="ledger-admin-cards">
                    {#each apps as app (app.id)}
                        <article
                            class="p-4 shadow-[inset_0_-1px_0_var(--stor-hairline)] last:shadow-none"
                        >
                            <div class="flex items-start justify-between gap-3">
                                <div class="min-w-0">
                                    <h3 class="truncate font-semibold text-[var(--stor-ink)]">
                                        {app.name}
                                    </h3>
                                    <code class="mt-1 block truncate text-xs text-[var(--stor-muted-text)]">
                                        {app.id}
                                    </code>
                                </div>
                                <Badge
                                    variant={app.revokedAt ? "default" : "success"}
                                    class="shrink-0"
                                >
                                    {app.revokedAt ? "Revoked" : "Active"}
                                </Badge>
                            </div>
                            <dl class="mt-4 grid grid-cols-2 gap-3 text-xs">
                                <div>
                                    <dt class="text-[var(--stor-muted-text)]">Created</dt>
                                    <dd class="mt-1 font-medium tabular-nums text-[var(--stor-ink)]">
                                        {formatDate(app.createdAt)}
                                    </dd>
                                </div>
                                <div>
                                    <dt class="text-[var(--stor-muted-text)]">Token issued</dt>
                                    <dd class="mt-1 font-medium tabular-nums text-[var(--stor-ink)]">
                                        {formatDate(app.activeTokenCreatedAt)}
                                    </dd>
                                </div>
                            </dl>
                            <div class="mt-4 grid grid-cols-2 gap-2">
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    class="col-span-2"
                                    aria-label={`View logs and data for ${app.name}`}
                                    onclick={() => void openDetailsDrawer(app)}
                                    disabled={operationAppId !== null}
                                >
                                    <IconDatabaseEye class="h-4 w-4" />
                                    View logs and data
                                </Button>
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    aria-label={`Rotate token for ${app.name}`}
                                    onclick={() => requestAction("rotate", app)}
                                    disabled={app.revokedAt !== null || operationAppId !== null}
                                >
                                    <IconKeyChange class="h-4 w-4" />
                                    Rotate
                                </Button>
                                <Button
                                    variant="destructive"
                                    size="sm"
                                    aria-label={`Revoke ${app.name}`}
                                    onclick={() => requestAction("revoke", app)}
                                    disabled={app.revokedAt !== null || operationAppId !== null}
                                >
                                    Revoke
                                </Button>
                            </div>
                        </article>
                    {/each}
                </div>
            {/if}
        </div>
    {/if}
</section>

<CommandDrawer
    show={drawerOpen}
    title={drawerTitle}
    description={drawerDescription}
    onClose={closeDrawer}
>
    {#if tokenResult}
        <div class="space-y-5">
            <Notice tone="warning" role="note">
                Save the token for <strong>{tokenResult.app.name}</strong> now. Closing this drawer permanently removes it from the UI.
            </Notice>
            <Field label="One-time application token" htmlFor="ledger-one-time-token">
                <textarea
                    id="ledger-one-time-token"
                    data-testid="ledger-one-time-token"
                    readonly
                    rows="7"
                    value={tokenResult.token}
                    class="stor-field-control w-full resize-none p-3 font-mono text-xs leading-5 text-[var(--stor-ink)]"
                ></textarea>
            </Field>
            {#if drawerError}
                <Notice tone="negative" role="alert">{drawerError}</Notice>
            {/if}
            <div class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                <Button variant="secondary" onclick={closeDrawer}>Done</Button>
                <Button onclick={copyToken}>
                    {#if copied}
                        <IconCheck class="h-4 w-4" />
                        Copied
                    {:else}
                        <IconContentCopy class="h-4 w-4" />
                        Copy token
                    {/if}
                </Button>
            </div>
        </div>
    {:else}
        <form id={drawerFormId0} class="space-y-5" onsubmit={createApplication}>
            <Field label="Application name" htmlFor="ledger-app-name">
                <Input
                    id="ledger-app-name"
                    name="name"
                    type="text"
                    autocomplete="off"
                    bind:value={createName}
                    disabled={submitting || outcomeUnknown}
                    placeholder="e.g. reporting"
                />
            </Field>
            {#if drawerError}
                <Notice tone="negative" role="alert">
                    {drawerError}
                </Notice>
            {/if}
        </form>
    {/if}
    {#snippet footer()}
        {#if !tokenResult}
            <Button
                variant="secondary"
                type="button"
                onclick={outcomeUnknown ? recoverUnknownOutcome : closeDrawer}
                disabled={submitting}
            >
                {outcomeUnknown ? "Close and refresh" : "Cancel"}
            </Button>
            {#if !outcomeUnknown}
                <Button
                    type="submit"
                    form={drawerFormId0}
                    disabled={!createName.trim() || submitting}
                >
                    <IconPlus class="h-4 w-4" />
                    {submitting ? "Creating…" : "Create app"}
                </Button>
            {/if}
        {/if}
    {/snippet}
</CommandDrawer>

<CommandDrawer
    show={detailsOpen}
    title={detailsApp ? `${detailsApp.name} data` : "Application data"}
    description="Inspect Ledger logs, credential status, and the complete logical dataset."
    size="lg"
    onClose={closeDetailsDrawer}
>
    {#if detailsApp}
        <div class="space-y-5" data-testid="ledger-app-details">
            <div class="rounded-xl bg-[var(--stor-surface-muted)] p-4">
                <div class="flex items-start justify-between gap-3">
                    <div class="min-w-0">
                        <p class="font-semibold text-[var(--stor-ink)]">{detailsApp.name}</p>
                        <code class="mt-1 block break-all text-xs text-[var(--stor-muted-text)]">
                            {detailsApp.id}
                        </code>
                    </div>
                    <Badge
                        variant={detailsApp.revokedAt ? "default" : "success"}
                        class="shrink-0"
                    >
                        {detailsApp.revokedAt ? "Revoked" : "Active"}
                    </Badge>
                </div>
                <dl class="mt-4 grid grid-cols-2 gap-3 text-xs">
                    <div>
                        <dt class="text-[var(--stor-muted-text)]">Created</dt>
                        <dd class="mt-1 font-medium tabular-nums text-[var(--stor-ink)]">
                            {formatDate(detailsApp.createdAt)}
                        </dd>
                    </div>
                    <div>
                        <dt class="text-[var(--stor-muted-text)]">Key issued</dt>
                        <dd class="mt-1 font-medium tabular-nums text-[var(--stor-ink)]">
                            {formatDate(detailsApp.activeTokenCreatedAt)}
                        </dd>
                    </div>
                </dl>
            </div>

            <div class="rounded-xl bg-[var(--stor-warning-soft)] p-4">
                <p class="text-sm font-semibold text-[var(--stor-warning)]">
                    Application key
                </p>
                <div
                    class="mt-2 rounded-lg bg-[var(--stor-surface)] px-3 py-2 font-mono text-sm tracking-[0.1em] text-[var(--stor-muted-text)]"
                >
                    ••••••••••••••••
                </div>
                <p class="mt-2 text-xs leading-5 text-[var(--stor-ink)]">
                    Ledger shows a key only once when it is created or rotated. The current key cannot be recovered from this workspace.
                </p>
                {#if detailsApp.revokedAt === null}
                    <Button
                        variant="secondary"
                        size="sm"
                        class="mt-3"
                        onclick={() => rotateFromDetails(detailsApp!)}
                    >
                        <IconKeyChange class="h-4 w-4" />
                        Rotate and reveal new key
                    </Button>
                {/if}
            </div>

            <div>
                <div class="flex items-center justify-between gap-3">
                    <div>
                        <h3 class="font-semibold text-[var(--stor-ink)]">Logs</h3>
                        <p class="mt-0.5 text-xs text-[var(--stor-muted-text)]">
                            {detailsLoading
                                ? "Loading…"
                                : `${detailsLogs.length} ${detailsLogs.length === 1 ? "log" : "logs"}`}
                        </p>
                    </div>
                    <Button
                        size="sm"
                        onclick={() => void openExportViewer(detailsApp!)}
                        aria-label={`View JSON export for ${detailsApp.name}`}
                    >
                        <IconCodeJson class="h-4 w-4" />
                        View JSON export
                    </Button>
                </div>

                {#if detailsLoading}
                    <div
                        class="mt-3 rounded-xl bg-[var(--stor-surface-muted)] px-4 py-8 text-center text-sm text-[var(--stor-muted-text)]"
                    >
                        Loading application logs…
                    </div>
                {:else if detailsError}
                    <Notice tone="negative" role="alert" class="mt-3">
                        {detailsError}
                    </Notice>
                {:else if detailsLogs.length === 0}
                    <div
                        class="mt-3 rounded-xl bg-[var(--stor-surface-muted)] px-4 py-8 text-center text-sm text-[var(--stor-muted-text)]"
                    >
                        This application has no logs.
                    </div>
                {:else}
                    <div class="mt-3 space-y-2" data-testid="ledger-app-logs">
                        {#each detailsLogs as log (log.id)}
                            <article class="rounded-xl bg-[var(--stor-surface-muted)] p-3.5">
                                <div class="flex items-start justify-between gap-3">
                                    <div class="min-w-0">
                                        <p class="truncate text-sm font-semibold text-[var(--stor-ink)]">
                                            {log.name}
                                        </p>
                                        <code class="mt-1 block break-all text-[11px] text-[var(--stor-muted-text)]">
                                            {log.id}
                                        </code>
                                    </div>
                                    <Badge class="shrink-0">
                                        {formatEventCount(log.headVersion)} {log.headVersion === 1 ? "event" : "events"}
                                    </Badge>
                                </div>
                                <dl class="mt-3 grid grid-cols-2 gap-3 text-xs">
                                    <div>
                                        <dt class="text-[var(--stor-muted-text)]">Created</dt>
                                        <dd class="mt-1 tabular-nums text-[var(--stor-ink)]">
                                            {formatDate(log.createdAt)}
                                        </dd>
                                    </div>
                                    <div>
                                        <dt class="text-[var(--stor-muted-text)]">Last updated</dt>
                                        <dd class="mt-1 tabular-nums text-[var(--stor-ink)]">
                                            {formatDate(log.lastUpdatedAt)}
                                        </dd>
                                    </div>
                                </dl>
                            </article>
                        {/each}
                    </div>
                {/if}
            </div>
        </div>
    {/if}
</CommandDrawer>

<CommandDrawer
    show={exportOpen}
    title={exportApp ? `${exportApp.name} export` : "Ledger export"}
    description="Read-only logical snapshot of the application, its logs, and every exported event."
    size="lg"
    onClose={closeExportViewer}
>
    <div data-testid="ledger-export-viewer">
        {#if exportLoading}
            <div class="rounded-xl bg-[var(--stor-surface-muted)] px-4 py-12 text-center">
                <svg
                    class="mx-auto h-7 w-7 animate-spin text-[var(--stor-accent)]"
                    viewBox="0 0 24 24"
                    fill="none"
                    aria-hidden="true"
                >
                    <path
                        d="M12 3a9 9 0 1 0 9 9"
                        stroke="currentColor"
                        stroke-width="2.5"
                        stroke-linecap="round"
                    />
                </svg>
                <p class="mt-3 text-sm font-medium text-[var(--stor-muted-text)]">
                    Preparing JSON export…
                </p>
            </div>
        {:else if exportError}
            <Notice tone="negative" role="alert">
                {exportError}
                {#snippet action()}
                    {#if exportApp}
                        <Button
                            variant="secondary"
                            size="sm"
                            onclick={() => void loadApplicationExport(exportApp!)}
                        >
                            <IconRefresh class="h-4 w-4" />
                            Try again
                        </Button>
                    {/if}
                {/snippet}
            </Notice>
        {:else if exportValue}
            <div
                class="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums text-[var(--stor-muted-text)]"
            >
                <span>
                    {exportValue.logs.length}
                    {exportValue.logs.length === 1 ? "log" : "logs"}
                </span>
                <span>Exported {formatDate(exportValue.exportedAt)}</span>
            </div>
            <JsonViewer
                value={exportValue}
                label={`${exportValue.application.name} Ledger export JSON`}
                maxHeight="calc(100dvh - 15rem)"
            />
        {/if}
    </div>
</CommandDrawer>

<CommandConfirmDialog
    show={pendingAction !== null}
    title={confirmTitle}
    message={confirmMessage}
    onConfirm={executeAction}
    onCancel={() => (pendingAction = null)}
/>
