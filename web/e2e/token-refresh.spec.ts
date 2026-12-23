import { test, expect } from '@playwright/test';
import { registerSecondUser } from './helpers/secondUser';

// lib/api.ts's refreshAccessToken + lib/auth.ts's `storage` sync. The backend
// rotates refresh tokens on use, so a tab still holding a token another tab
// already rotated used to get rejected and wipe the valid tokens (logging
// the user out of both tabs). Uses its own throwaway user (registerSecondUser)
// so rotating its tokens can't revoke the shared admin storageState's.
//
// Waiting out the real 15-minute access TTL isn't practical, so the access
// token's expiry is simulated by making one request answer 401 via
// page.route; everything after that (the refresh call and its rotation) is
// the real backend.

const STORAGE_KEY = 'denizen.auth';

test('a tab that missed another tab\'s token rotation stays logged in', async ({ page, browser }) => {
	const { page: tabA } = await registerSecondUser(page, browser);
	const context = tabA.context();
	const tabB = await context.newPage();
	await tabB.goto('/');
	await expect(tabB.getByPlaceholder('Search your whole drive…')).toBeVisible();

	// Tab A rotates the refresh token for real, as a 401 there would.
	const before = await tabB.evaluate((k) => localStorage.getItem(k), STORAGE_KEY);
	await tabA.evaluate(async (k) => {
		const cur = JSON.parse(localStorage.getItem(k)!);
		const r = await fetch('/api/v1/auth/refresh', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ refresh_token: cur.refreshToken })
		});
		const t = await r.json();
		localStorage.setItem(k, JSON.stringify({ accessToken: t.access_token, refreshToken: t.refresh_token }));
	}, STORAGE_KEY);
	const rotated = await tabB.evaluate((k) => localStorage.getItem(k), STORAGE_KEY);
	expect(rotated).not.toBe(before);

	// Tab B's next request gets a 401 and has to refresh: it must adopt the
	// rotated pair rather than present its (now revoked) old token.
	await tabB.route('**/api/v1/recent', (route) => route.fulfill({ status: 401, json: { error: { code: 'unauthorized', message: 'expired' } } }), { times: 1 });
	await tabB.getByRole('link', { name: 'Recent' }).click();
	await tabB.waitForTimeout(1000);

	await expect(tabB).not.toHaveURL(/\/login/);
	expect(await tabB.evaluate((k) => localStorage.getItem(k), STORAGE_KEY)).not.toBeNull();
});

test('logging out in one tab logs out the other', async ({ page, browser }) => {
	const { page: tabA } = await registerSecondUser(page, browser);
	const tabB = await tabA.context().newPage();
	await tabB.goto('/');
	await expect(tabB.getByPlaceholder('Search your whole drive…')).toBeVisible();

	await tabA.evaluate((k) => localStorage.removeItem(k), STORAGE_KEY);
	await expect(tabB).toHaveURL(/\/login/);
});
