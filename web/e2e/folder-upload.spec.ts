import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

// Whole folders (lib/folderUpload.ts), from a drop and from the "Upload
// folder" picker. The drop goes through CDP with real paths on disk: a
// DataTransfer built in the page can't hold a directory entry.

const MANY = 130; // more than one readEntries() batch (100 in Chromium)

function makeFolder(name: string): string {
	const root = path.join(mkdtempSync(path.join(tmpdir(), 'denizen-folder-')), name);
	for (const dir of ['Sub/Deep', 'Empty', 'Many']) mkdirSync(path.join(root, dir), { recursive: true });
	writeFileSync(path.join(root, 'top.txt'), 'top');
	writeFileSync(path.join(root, 'zero.txt'), '');
	writeFileSync(path.join(root, 'Sub', 'middle.txt'), 'middle');
	writeFileSync(path.join(root, 'Sub', 'Deep', 'deep.txt'), 'deep!');
	for (let i = 0; i < MANY; i++) writeFileSync(path.join(root, 'Many', `f${i}.txt`), `${i}`);
	return root;
}

function expectedTree(empty = true): string[] {
	return [
		...(empty ? ['Empty/'] : []),
		'Many/',
		...Array.from({ length: MANY }, (_, i) => `Many/f${i}.txt=${`${i}`.length}`),
		'Sub/',
		'Sub/Deep/',
		'Sub/Deep/deep.txt=5',
		'Sub/middle.txt=6',
		'top.txt=3',
		'zero.txt=0'
	].sort();
}

async function drop(page: Page, files: string[]) {
	const box = (await page.locator('.dropzone').boundingBox())!;
	const cdp = await page.context().newCDPSession(page);
	const at = { x: box.x + box.width / 2, y: box.y + 20 };
	for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
		await cdp.send('Input.dispatchDragEvent', { type, ...at, data: { items: [], files, dragOperationsMask: 1 } });
	}
}

// Everything under the root folder called name, as "path/" or "path=size".
async function serverTree(page: Page, name: string): Promise<string[]> {
	return page.evaluate(async (rootName) => {
		const { accessToken } = JSON.parse(localStorage.getItem('denizen.auth')!);
		const list = async (id?: string) => {
			const res = await fetch(`/api/v1/items${id ? `?parent_id=${id}` : ''}`, { headers: { Authorization: `Bearer ${accessToken}` } });
			const body = await res.json();
			return (Array.isArray(body) ? body : body.items) as { id: string; name: string; type: string; size_bytes: number }[];
		};
		const out: string[] = [];
		const walk = async (id: string, prefix: string) => {
			for (const item of await list(id)) {
				if (item.type === 'folder') {
					out.push(`${prefix}${item.name}/`);
					await walk(item.id, `${prefix}${item.name}/`);
				} else out.push(`${prefix}${item.name}=${item.size_bytes}`);
			}
		};
		await walk((await list()).find((i) => i.name === rootName)!.id, '');
		return out.sort();
	}, name);
}

// The root is shared by the whole suite: leave it as it was, or later specs
// find their own rows pushed down the page.
test.afterEach(async ({ page }) => {
	await page.evaluate(async () => {
		const { accessToken } = JSON.parse(localStorage.getItem('denizen.auth')!);
		const headers = { Authorization: `Bearer ${accessToken}` };
		const body = await (await fetch('/api/v1/items', { headers })).json();
		const items = (Array.isArray(body) ? body : body.items) as { id: string; name: string }[];
		for (const item of items.filter((i) => /^(E2E Folder|loose-)/.test(i.name))) {
			await fetch(`/api/v1/items/${item.id}`, { method: 'DELETE', headers });
		}
	});
});

const entry = (page: Page, name: string) => page.locator('.upload-entry', { hasText: name });

test('dropping a folder recreates its whole tree; dropping it again makes a separate copy', async ({ page }) => {
	const name = `E2E Folder ${Date.now()}`;
	const loose = `loose-${Date.now()}.txt`;
	const folder = makeFolder(name);
	writeFileSync(path.join(path.dirname(folder), loose), 'loose');
	await page.goto('/');

	await drop(page, [folder, path.join(path.dirname(folder), loose)]);
	await expect(entry(page, name).getByText('Done')).toBeVisible({ timeout: 60_000 });
	await expect(page.locator('.item-row', { hasText: name })).toBeVisible();
	await expect(page.locator('.item-row', { hasText: loose })).toBeVisible();
	expect(await serverTree(page, name)).toEqual(expectedTree());

	await drop(page, [folder]);
	await expect(page.locator('.item-row', { hasText: `${name} (1)` })).toBeVisible();
	await expect(entry(page, name).getByText('Done')).toHaveCount(2, { timeout: 60_000 });
	expect(await serverTree(page, `${name} (1)`)).toEqual(expectedTree());
	expect(await serverTree(page, name)).toEqual(expectedTree());
});

test('a file that fails is named and does not stop the others', async ({ page }) => {
	const name = `E2E Folder fail ${Date.now()}`;
	await page.goto('/');
	const failing = Buffer.from('middle.txt').toString('base64');
	await page.route('**/api/v1/uploads/', (route) =>
		route.request().headers()['upload-metadata']?.includes(failing) ? route.fulfill({ status: 403 }) : route.continue()
	);

	await drop(page, [makeFolder(name)]);
	await expect(entry(page, name).getByText('Not uploaded: 1')).toBeVisible({ timeout: 60_000 });
	await expect(page.locator('.upload-failed li')).toHaveText([`${name}/Sub/middle.txt`]);
	expect(await serverTree(page, name)).toEqual(expectedTree().filter((p) => !p.includes('middle.txt')));
});

test('"Upload folder" in the New menu uploads the picked folder', async ({ page }) => {
	const name = `E2E Folder picked ${Date.now()}`;
	await page.goto('/');
	await page.getByRole('button', { name: '+ New' }).click();
	const chooser = page.waitForEvent('filechooser');
	await page.getByRole('menuitem', { name: 'Upload folder' }).click();
	await (await chooser).setFiles(makeFolder(name));

	await expect(entry(page, name).getByText('Done')).toBeVisible({ timeout: 60_000 });
	// A directory picker only reports files, so empty folders can't be recreated.
	expect(await serverTree(page, name)).toEqual(expectedTree(false));
});
