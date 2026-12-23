import { test, expect } from '@playwright/test';

// Mobile-only floating "+" (.fab in routes/+page.svelte) sits over the
// bottom-right corner, right where a row's three-dot menu button is — the
// listing reserves a measured amount of space under itself so the last row
// can be scrolled clear of it.

test('the last row’s menu button can be scrolled clear of the FAB and tapped', async ({ page }) => {
	await page.setViewportSize({ width: 360, height: 640 });
	await page.goto('/');

	// Enough rows that the page scrolls on a phone-sized viewport.
	const stamp = Date.now();
	await page.locator('input[type="file"]').setInputFiles(
		Array.from({ length: 12 }, (_, i) => ({
			name: `fab-clearance-${stamp}-${i}.txt`,
			mimeType: 'text/plain',
			buffer: Buffer.from('for the FAB clearance test')
		}))
	);
	const rows = page.locator('.item-row');
	await expect(rows.filter({ hasText: `fab-clearance-${stamp}-11.txt` })).toBeVisible({ timeout: 30_000 });

	const fab = page.locator('.fab');
	await expect(fab).toBeVisible();

	const lastMenuButton = rows.last().locator('.row-menu button');
	await lastMenuButton.scrollIntoViewIfNeeded();
	await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));

	const fabBox = (await fab.boundingBox())!;
	const btnBox = (await lastMenuButton.boundingBox())!;
	expect(btnBox.y + btnBox.height).toBeLessThanOrEqual(fabBox.y);

	// A real (actionability-checked) click fails if anything covers the button.
	await lastMenuButton.click({ timeout: 3_000 });
	await expect(page.locator('.dropdown-menu:not(.fab-menu)')).toBeVisible();
});

test('no extra bottom space is reserved at desktop width, where the FAB is hidden', async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.goto('/');
	await expect(page.locator('.item-list')).toBeVisible();
	await expect(page.locator('.fab')).not.toBeVisible();
	expect(await page.locator('.item-list').evaluate((el) => getComputedStyle(el).paddingBottom)).toBe('0px');
});
