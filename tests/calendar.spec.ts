// @ts-nocheck
import { test, expect } from './fixtures';

test.setTimeout(60_000);

function localNoon(date = new Date()) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12);
}

function addDays(date, amount) {
    const result = localNoon(date);
    result.setDate(result.getDate() + amount);
    return result;
}

function dateKey(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function monthKey(date) {
    return dateKey(date).slice(0, 7);
}

function addEventLabel(date) {
    const part = (options) => date.toLocaleDateString('en-US', options);
    return `${part({ weekday: 'long' })} ${date.getDate()} ${part({ month: 'long' })} ${date.getFullYear()}`;
}

async function openAddForDate(page, date) {
    await page.locator(`[data-calendar-day="${dateKey(date)}"]`)
        .getByRole('button', { name: `Add event on ${addEventLabel(date)}` })
        .click();
}

async function addEvent(page, title, options = {}) {
    const dialog = page.getByRole('dialog', { name: 'Add event' });
    await dialog.getByLabel('Event title').fill(title);
    if (options.time) await dialog.getByLabel('Time').fill(options.time);
    if (options.notes) {
        await dialog.getByRole('button', { name: 'Notes' }).click();
        await dialog.getByLabel('Notes').fill(options.notes);
    }
    if (options.pinned) await dialog.getByRole('switch', { name: 'Pin this event' }).click();
    await dialog.getByRole('button', { name: 'Add event' }).click();
    // The day shows the title while it is typed; the form closes once the event is stored.
    await expect(dialog).toBeHidden();
}

async function addEventOnDate(page, date, title, options = {}) {
    const targetMonth = monthKey(date);
    const currentUrl = new URL(page.url());
    if (currentUrl.pathname !== '/calendar' || currentUrl.searchParams.get('month') !== targetMonth) {
        await page.goto(`/calendar?month=${targetMonth}`);
    }
    await openAddForDate(page, date);
    await addEvent(page, title, options);
    await expect(page.locator(`[data-calendar-day="${dateKey(date)}"]`).getByText(title, { exact: true })).toBeVisible();
}

test('creates, pins, edits, and deletes a calendar event', async ({ page }) => {
    const today = localNoon();
    const primaryDate = addDays(today, 3);
    const suffix = String(Date.now());
    const primaryTitle = `Team offsite ${suffix}`;

    await addEventOnDate(page, primaryDate, primaryTitle, {
        time: '09:30',
        notes: 'Bring the launch notes',
        pinned: true,
    });
    await page.goto(`/calendar?month=${monthKey(primaryDate)}`);
    const day = page.locator(`[data-calendar-day="${dateKey(primaryDate)}"]`);
    await expect(day.getByText(primaryTitle, { exact: true })).toBeVisible();

    await day.getByRole('button', { name: `${primaryTitle}, 09:30, pinned` }).click();
    const editDialog = page.getByRole('dialog', { name: 'Edit event' });
    const editedTitle = `Team planning day ${suffix}`;
    await editDialog.getByLabel('Event title').fill(editedTitle);
    await editDialog.getByLabel('Time').fill('');
    await editDialog.getByRole('button', { name: 'Save changes' }).click();
    await expect(day.getByText(editedTitle, { exact: true })).toBeVisible();

    await page.getByTestId('calendar-glance').click();
    const pinned = page.getByRole('region', { name: 'Pinned events' });
    await pinned.getByRole('button', { name: `Unpin ${editedTitle}` }).click();
    await expect(pinned.getByText(editedTitle, { exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');

    await day.getByRole('button', { name: `${editedTitle}, All day` }).click();
    await page.getByRole('dialog', { name: 'Edit event' })
        .getByRole('button', { name: 'Delete' }).click();
    await page.getByRole('alertdialog', { name: 'Delete event?' })
        .getByRole('button', { name: 'Confirm' }).click();
    await expect(day.getByText(editedTitle, { exact: true })).toHaveCount(0);

});


test('creates a snapshot, confirms compaction, and retains the receipt after reload', async ({ page }) => {
    let state = { compactedThroughVersion: 0, storageGeneration: 0, checkpoint: null, job: null, available: true };
    const calls = [];
    let polls = 0;
    await page.route('**/api/ledger/session', route => route.fulfill({ json: { appId: 'e2e', principalId: 'owner',
        capabilities: ['action-metadata-v1', 'workspace-restore-v1', 'event-excision-v1', 'snapshot-baseline-v1'] } }));
    // The Ledger advances jobs by itself: reads (GET) show progress, and only a stopped job is stepped by the page.
    await page.route('**/api/ledger/logs/*/maintenance**', async route => {
        const request = route.request(), path = new URL(request.url()).pathname;
        if (path.endsWith('/maintenance-preview')) return route.fulfill({ json: { checkpointId: state.checkpoint.id, storageGeneration: state.storageGeneration, throughVersion: 10, activePayloadEvents: 10, activePayloadBytes: 10000, snapshotBytes: 1000 } });
        if (request.method() === 'POST' && !path.endsWith('/step')) {
            const body = request.postDataJSON(); calls.push(body.kind);
            polls = 0;
            state.job = { id: body.requestId, kind: body.kind, logId: 'e2e00000-0000-4000-8000-000000000000',
                throughVersion: 10, status: body.kind === 'snapshot' ? 'building' : 'archiving', cursor: 0, error: null, updatedAt: new Date().toISOString() };
        } else if (request.method() === 'GET' && state.job && !['complete', 'failed'].includes(state.job.status)) {
            polls++;
            if (state.job.kind === 'snapshot' && polls === 1) Object.assign(state.job, { error: 'Archive storage unavailable', attempts: 1, retryAt: new Date(Date.now() + 5000).toISOString() });
            else if (state.job.kind === 'snapshot' && polls === 2) Object.assign(state.job, { status: 'failed', attempts: 5, retryAt: null });
            else {
                Object.assign(state.job, { status: 'complete', cursor: 10, error: null });
                if (state.job.kind === 'snapshot') state.checkpoint = { id: state.job.id, throughVersion: 10, eventCount: 2 };
                else { state.compactedThroughVersion = 10; state.storageGeneration++; }
            }
        } else if (path.endsWith('/step') && state.job.status === 'failed') {
            Object.assign(state.job, { status: 'building', error: null, attempts: 0 });
        }
        await route.fulfill({ json: state });
    });
    await page.goto('/calendar?logPanel=activity');
    await page.getByText('Log maintenance', { exact: true }).click();
    await page.getByRole('button', { name: 'Create snapshot', exact: true }).click();
    await expect(page.getByText('Archive storage unavailable', { exact: false })).toBeVisible();
    await expect(page.getByText('Snapshot stopped after 5 attempts', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(page.getByText('Snapshot: complete', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Compact log…', exact: true }).click();
    const confirmation = page.getByRole('alertdialog', { name: 'Compact this log?' });
    await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(calls).toEqual(['snapshot']);
    await page.getByRole('button', { name: 'Compact log…', exact: true }).click();
    await confirmation.getByRole('button', { name: 'Archive and compact', exact: true }).click();
    await expect(page.getByText('Compaction: complete', { exact: false })).toBeVisible();
    expect(calls).toEqual(['snapshot', 'compact']);
    await page.reload();
    await page.getByText('Log maintenance', { exact: true }).click();
    await expect(page.getByText('Archived through version 10.', { exact: false })).toBeVisible();
});
