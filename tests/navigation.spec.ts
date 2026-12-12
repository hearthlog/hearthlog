import { test, expect } from './fixtures';

test('compact table preference survives a reload and is available on phones', async ({ page }) => {
    await page.goto('/calendar');
    await page.getByRole('button', { name: /Account and settings/ }).click();
    await page.getByLabel('Compact tables').check();
    await page.setViewportSize({ width: 360, height: 740 });
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');
    await page.getByRole('button', { name: 'Open menu' }).click();
    await expect(page.getByLabel('Compact tables')).toBeChecked();
    await page.getByLabel('Compact tables').uncheck();
    await expect(page.locator('html')).toHaveAttribute('data-density', 'comfortable');
});

test('invoice tabs stay on the page and the dock resumes the selected tab', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const invoices = page.locator('aside [data-nav-link][href^="/invoices"]');
    test.skip(!await invoices.count(), 'Requires the Invoices module');
    await invoices.click();
    const header = page.locator('main .stor-page-header').first();
    await expect(header.locator('h1')).toHaveText('Invoices');
    await expect(header.locator('.stor-page-label, .stor-page-header-condensed')).toHaveCount(0);
    const parties = page.getByRole('tab', { name: 'Parties' });
    await expect(parties).toBeVisible();
    await page.keyboard.press('[');
    await expect(parties).toBeVisible();
    await parties.click();
    await expect(page).toHaveURL(/tab=parties/);
    await page.locator('aside [data-nav-link][href^="/calendar"]').click();
    await expect(page).toHaveURL(/calendar/);
    await page.setViewportSize({ width: 360, height: 740 });
    await page.getByRole('navigation', { name: 'Mobile navigation' }).getByText('Invoices').click();
    await expect(page).toHaveURL(/tab=parties/);
    await expect(page.getByTestId('phone-top-bar')).not.toContainText('Invoices');
    await expect(page.getByRole('navigation', { name: 'Invoices pages' }).getByRole('link', { name: 'Parties' })).toHaveAttribute('aria-current', 'page');
});
