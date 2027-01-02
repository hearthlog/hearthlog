import { test, expect } from './fixtures';

// Only the owner closes a panel, window or question: bits-ui must not close it by itself when the owner
// answers a close request by staying open (an unsaved draft, a save still running).

for (const name of ['panel', 'window'] as const) {
    test(`a ${name} whose owner refuses stays open on Esc, × and a click outside`, async ({ page }) => {
        await page.goto('/refused-close');
        const opener = page.getByRole('button', { name: `Open ${name}`, exact: true });
        const surface = page.getByRole('dialog', { name });
        const asked = page.getByTestId('asked');
        await page.getByLabel('Refuse to close').check();
        await opener.press('Enter'); // Safari does not focus a button on click
        await surface.getByLabel(/draft/).fill('unsaved');

        await page.keyboard.press('Escape');
        await expect(asked).toHaveText('1');
        await expect(surface).toHaveAttribute('data-state', 'open');
        await surface.getByRole('button', { name: /^Close/ }).click();
        await expect(asked).toHaveText('2');
        await expect(surface).toHaveAttribute('data-state', 'open');
        await page.mouse.click(8, 300);
        await expect(asked).toHaveText('3');
        await expect(surface).toHaveAttribute('data-state', 'open');
        await expect(surface.getByLabel(/draft/)).toHaveValue('unsaved');

        // Once the owner agrees it closes, and focus goes back to where it came from.
        await surface.getByRole('button', { name: /^Allow closing/ }).click();
        await page.keyboard.press('Escape');
        await expect(surface).toHaveCount(0);
        await expect(opener).toBeFocused();
    });
}

test('× on a stacked window closes every sheet, down to the first that refuses', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/refused-close');
    const panel = page.locator('[data-stor-drawer]');
    const over = page.getByRole('dialog', { name: 'Over' });
    const refuse = over.getByLabel('Refuse to close this window');
    const close = over.getByRole('button', { name: /^Close/ });
    await page.getByRole('button', { name: 'Open panel' }).click();
    await panel.getByRole('button', { name: 'Open window over panel' }).click();
    await refuse.check();
    await close.click();
    await expect(page.getByTestId('asked')).toHaveText('1');
    await expect(over).toHaveAttribute('data-state', 'open');
    await expect(panel).toHaveAttribute('data-state', 'open');

    await refuse.uncheck();
    await close.click();
    await expect(page.getByTestId('asked')).toHaveText('3');
    await expect(over).toHaveCount(0);
    await expect(panel).toHaveCount(0);
});

test('a question asks its owner once for every Cancel and Esc', async ({ page }) => {
    await page.goto('/refused-close');
    const opener = page.getByRole('button', { name: 'Open question' });
    const question = page.getByRole('alertdialog', { name: 'Question' });
    const asked = page.getByTestId('asked');
    await opener.click();
    await question.getByRole('button', { name: 'Cancel' }).click();
    await expect(asked).toHaveText('1');
    await expect(question).toHaveCount(0);

    await opener.click();
    await question.getByRole('button', { name: 'Confirm' }).click();
    await page.keyboard.press('Escape');
    await expect(asked).toHaveText('2');
    await expect(question).toHaveCount(0);

    await page.getByLabel('Refuse to close').check();
    await opener.click();
    await question.getByRole('button', { name: 'Cancel' }).click();
    await expect(asked).toHaveText('3');
    await page.keyboard.press('Escape');
    await expect(asked).toHaveText('4');
    await expect(question).toHaveAttribute('data-state', 'open');
});
