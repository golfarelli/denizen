import { test, expect } from '@playwright/test';
import { answerPrompt } from './helpers/dialog';

test('"Open in new tab" opens a file and a folder in a new tab and leaves the current tab untouched', async ({
	page,
	context
}) => {
	await page.goto('/');

	const folderName = `E2E NewTab Folder ${Date.now()}`;
	await page.getByRole('button', { name: '+ New' }).click();
	await page.getByRole('menuitem', { name: 'New folder' }).click();
	await answerPrompt(page, folderName);
	const folderRow = page.locator('.item-row', { hasText: folderName });
	await expect(folderRow).toBeVisible();

	const fileName = `newtab-${Date.now()}.txt`;
	await page.locator('input[type="file"]').setInputFiles({
		name: fileName,
		mimeType: 'text/plain',
		buffer: Buffer.from('open me elsewhere')
	});
	const fileRow = page.locator('.item-row', { hasText: fileName });
	await expect(fileRow).toBeVisible({ timeout: 15_000 });
	const startUrl = page.url();

	// --- file ---------------------------------------------------------------------------
	await fileRow.getByRole('button', { name: 'Actions for' }).click();
	const [filePage] = await Promise.all([
		context.waitForEvent('page'),
		fileRow.locator('.dropdown-menu').getByRole('menuitem', { name: 'Open in new tab' }).click()
	]);
	await expect(filePage).toHaveURL(/\/file\/[^/?]+$/);
	await expect(fileRow.locator('.dropdown-menu')).toHaveCount(0);
	expect(page.url()).toBe(startUrl);
	await filePage.close();

	// --- folder -------------------------------------------------------------------------
	await folderRow.getByRole('button', { name: 'Actions for' }).click();
	const [folderPage] = await Promise.all([
		context.waitForEvent('page'),
		folderRow.locator('.dropdown-menu').getByRole('menuitem', { name: 'Open in new tab' }).click()
	]);
	await expect(folderPage).toHaveURL(/\/\?folder=[^&]+$/);
	await expect(folderPage.getByRole('heading', { name: folderName }).or(folderPage.getByText(folderName)).first()).toBeVisible();
	expect(page.url()).toBe(startUrl);
});

test('"Open in new tab" on /favorites opens the favorite in a new tab', async ({ page, context }) => {
	await page.goto('/');
	const fileName = `newtab-fav-${Date.now()}.txt`;
	await page.locator('input[type="file"]').setInputFiles({
		name: fileName,
		mimeType: 'text/plain',
		buffer: Buffer.from('starred')
	});
	const row = page.locator('.item-row', { hasText: fileName });
	await expect(row).toBeVisible({ timeout: 15_000 });
	await row.getByRole('button', { name: 'Actions for' }).click();
	await row.locator('.dropdown-menu').getByRole('menuitem', { name: 'Add to favorites' }).click();

	await page.getByRole('link', { name: 'Favorites' }).click();
	const favRow = page.locator('.item-row', { hasText: fileName });
	await favRow.getByRole('button', { name: 'Actions for' }).click();
	const [newTab] = await Promise.all([
		context.waitForEvent('page'),
		favRow.locator('.dropdown-menu').getByRole('menuitem', { name: 'Open in new tab' }).click()
	]);
	await expect(newTab).toHaveURL(/\/file\/[^/?]+\?from=favorites$/);
	await expect(page).toHaveURL(/\/favorites$/);
});
