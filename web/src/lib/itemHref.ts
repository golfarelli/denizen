// The one place that builds the URL a normal open of an item navigates to,
// shared by goto() calls and the "Open in new tab" menu entry (a real <a
// href>, so the new tab lands exactly where a normal open would).
//
// `from` is the /file/[id] page's own "Back"/"Close" hint: a folder id, or a
// list page name such as 'favorites' — see routes/file/[id]/+page.svelte.
export function itemHref(type: 'file' | 'folder', id: string, from?: string | null): string {
	if (type === 'folder') return `/?folder=${encodeURIComponent(id)}`;
	return `/file/${id}${from ? `?from=${encodeURIComponent(from)}` : ''}`;
}
