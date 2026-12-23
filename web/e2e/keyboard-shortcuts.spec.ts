import { test, expect, type Page } from '@playwright/test';
import { answerPrompt, acceptConfirm, cancelDialog } from './helpers/dialog';

// File browser keyboard shortcuts and the dialog listing them (lib/shortcuts.ts).
// Not to be confused with shortcuts.spec.ts, which is about item shortcuts
// ("Add shortcut" links). Items are folders so no upload is needed to set up.

async function createFolder(page: Page, name: string) {
	await page.getByRole('button', { name: '+ New' }).click();
	await page.getByRole('menuitem', { name: 'New folder' }).click();
	await answerPrompt(page, name);
	await expect(page.locator('.item-row', { hasText: name })).toBeVisible();
}

const selected = (page: Page) => page.locator('.item-row-selected');

test('the shortcuts dialog opens from the sidebar, Ctrl+/ and ?, on any page, and closes with Esc', async ({ page }) => {
	await page.goto('/');
	const dialog = page.locator('dialog[open]');

	await page.getByRole('button', { name: 'Keyboard shortcuts' }).click();
	await expect(dialog.getByRole('heading', { name: 'Keyboard shortcuts' })).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(dialog).toHaveCount(0);

	await page.keyboard.press('Control+/');
	await expect(dialog).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(dialog).toHaveCount(0);

	await page.goto('/settings');
	await expect(page.getByRole('button', { name: 'Keyboard shortcuts' })).toBeVisible();
	await page.keyboard.press('Shift+Slash'); // "?"
	await expect(dialog).toBeVisible();
});

test('arrows move and extend the selection, Esc clears it, Enter opens once, Ctrl+Enter opens in a new tab', async ({
	page,
	context
}) => {
	await page.goto('/');
	const base = `E2E Kbd ${Date.now()}`;
	for (const suffix of ['a', 'b', 'c']) await createFolder(page, `${base} ${suffix}`);
	const row = (suffix: string) => page.locator('.item-row', { hasText: `${base} ${suffix}` });

	await row('a').click();
	await page.keyboard.press('ArrowDown');
	await expect(selected(page)).toHaveCount(1);
	await expect(row('b')).toHaveClass(/item-row-selected/);
	await page.keyboard.press('Shift+ArrowDown');
	await expect(selected(page)).toHaveCount(2);
	await expect(row('c')).toHaveClass(/item-row-selected/);
	await page.keyboard.press('Escape');
	await expect(selected(page)).toHaveCount(0);

	// Ctrl+Enter: a new tab, this one stays where it is
	await row('b').click();
	const startUrl = page.url();
	const [newTab] = await Promise.all([context.waitForEvent('page'), page.keyboard.press('Control+Enter')]);
	await expect(newTab).toHaveURL(/\/\?folder=[^&]+$/);
	expect(page.url()).toBe(startUrl);
	await newTab.close();

	// Enter opens once: a single "back" returns to where we started
	await row('b').click();
	await page.keyboard.press('Enter');
	await expect(page).toHaveURL(/\/\?folder=/);
	await page.goBack();
	await expect(page).toHaveURL(startUrl);
});

test('F2 renames, Delete asks first, Alt+C then F creates a folder, Alt+C then U opens the file picker', async ({ page }) => {
	await page.goto('/');
	const base = `E2E Kbd ${Date.now()}`;
	await createFolder(page, `${base} a`);
	const row = (name: string) => page.locator('.item-row', { hasText: name });

	await row(`${base} a`).click();
	await page.keyboard.press('F2');
	await answerPrompt(page, `${base} renamed`);
	await expect(row(`${base} renamed`)).toBeVisible();

	// Delete cancelled: the item stays and so does the selection
	await row(`${base} renamed`).click();
	await page.keyboard.press('Delete');
	await cancelDialog(page);
	await expect(page.locator('dialog[open]')).toHaveCount(0);
	await expect(row(`${base} renamed`)).toBeVisible();
	await expect(selected(page)).toHaveCount(1);
	await page.keyboard.press('Delete');
	await acceptConfirm(page);
	await expect(row(`${base} renamed`)).toHaveCount(0);

	await page.keyboard.press('Alt+c');
	await page.keyboard.press('f');
	await answerPrompt(page, `${base} chord`);
	await expect(row(`${base} chord`)).toBeVisible();

	const chooser = page.waitForEvent('filechooser');
	await page.keyboard.press('Alt+c');
	await page.keyboard.press('u');
	await chooser;
});

test('shortcuts stay out of the way while typing and while a dialog is open', async ({ page }) => {
	await page.goto('/');
	const name = `E2E Kbd ${Date.now()} typing`;
	await createFolder(page, name);
	await page.locator('.item-row', { hasText: name }).click();

	// "/" focuses search; "?" and Delete typed there are plain input
	await page.keyboard.press('/');
	const search = page.getByRole('searchbox');
	await expect(search).toBeFocused();
	await page.keyboard.type('a?b');
	await expect(search).toHaveValue('a?b');
	await expect(page.locator('dialog[open]')).toHaveCount(0);
	await search.fill('');
	await search.blur();

	// Esc with a dialog open closes only the dialog, the selection stays
	await page.keyboard.press('F2');
	await expect(page.locator('dialog[open]')).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(page.locator('dialog[open]')).toHaveCount(0);
	await expect(selected(page)).toHaveCount(1);
	await page.keyboard.press('Escape');
	await expect(selected(page)).toHaveCount(0);
});
