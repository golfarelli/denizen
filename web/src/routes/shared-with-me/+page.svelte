<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { itemHref } from '$lib/itemHref';
	import { api, ApiError, type ReceivedShare, type Item } from '$lib/api';
	import FileIcon from '$lib/FileIcon.svelte';
	import SkeletonList from '$lib/SkeletonList.svelte';
	import MoveDialog from '$lib/MoveDialog.svelte';
	import { t } from '$lib/i18n';
	import SortArrow from '$lib/SortArrow.svelte';
	import SortMenu from '$lib/SortMenu.svelte';
	import { loadPersisted, savePersisted } from '$lib/persistedState';

	interface EnrichedReceivedShare extends ReceivedShare {
		item?: Item;
		// The owner trashed or permanently deleted it, or revoked the grant
		// out from under an already-loaded page — GetIncludingTrashed
		// (internal/service/item.go) 404s a grant recipient for a trashed
		// item on purpose (no trash-preview window for someone who isn't
		// the owner), so from here that looks identical to "gone for good"
		// either way — there's nothing more specific to tell the recipient.
		itemMissing?: boolean;
	}

	let shares = $state<EnrichedReceivedShare[]>([]);
	let loading = $state(true);
	let error = $state('');

	// Not the shared lib/sortItems.ts — this page's own Name/Shared by/
	// Shared on columns don't match its Name/Modified/Size shape (see
	// shares/+page.svelte's identical reasoning for the same choice).
	type SortField = 'name' | 'sharedBy' | 'sharedOn';
	type SortDirection = 'asc' | 'desc';
	const storedSort = loadPersisted<{ field: SortField; direction: SortDirection }>('denizen.sort.sharedWithMe', {
		field: 'sharedOn',
		direction: 'desc'
	});
	let sortField = $state<SortField>(storedSort.field);
	let sortDirection = $state<SortDirection>(storedSort.direction);

	$effect(() => savePersisted('denizen.sort.sharedWithMe', { field: sortField, direction: sortDirection }));

	function toggleSort(field: SortField) {
		if (sortField === field) {
			sortDirection = sortDirection === 'asc' ? 'desc' : 'asc';
		} else {
			sortField = field;
			sortDirection = 'asc';
		}
	}

	let sortedShares = $derived.by(() => {
		const sign = sortDirection === 'asc' ? 1 : -1;
		return [...shares].sort((a, b) => {
			if (sortField === 'name') {
				return sign * (a.item?.name ?? '').localeCompare(b.item?.name ?? '', undefined, { numeric: true, sensitivity: 'base' });
			}
			if (sortField === 'sharedBy') {
				return sign * a.owner_username.localeCompare(b.owner_username, undefined, { sensitivity: 'base' });
			}
			return sign * (a.created_at - b.created_at);
		});
	});

	let openMenuFor = $state<string | null>(null);

	function toggleMenu(id: string, event: MouseEvent) {
		event.stopPropagation();
		openMenuFor = openMenuFor === id ? null : id;
	}

	function closeMenu() {
		openMenuFor = null;
	}

	$effect(() => {
		if (!openMenuFor) return;
		function handlePointerDown() {
			closeMenu();
		}
		function handleKeydown(e: KeyboardEvent) {
			if (e.key === 'Escape') closeMenu();
		}
		window.addEventListener('click', handlePointerDown);
		window.addEventListener('keydown', handleKeydown);
		return () => {
			window.removeEventListener('click', handlePointerDown);
			window.removeEventListener('keydown', handleKeydown);
		};
	});

	async function load() {
		loading = true;
		error = '';
		try {
			const list = await api.listSharedWithMe();
			shares = await Promise.all(
				list.map(async (share) => {
					try {
						const item = await api.getItem(share.item_id);
						return { ...share, item };
					} catch {
						return { ...share, itemMissing: true };
					}
				})
			);
		} catch (err) {
			error = err instanceof ApiError ? err.message : $t('sharedWithMe.errors.couldNotLoad');
		} finally {
			loading = false;
		}
	}

	onMount(load);

	// The wishlist's other explicit entry point for shortcuts (the file
	// browser's own row menu is the first — see routes/+page.svelte) —
	// same MoveDialog instance/dialog, mode="shortcut". Nothing on this
	// page itself changes once one's added (it lands in the recipient's
	// own drive, not here), so onMoved below has nothing to refresh.
	let shortcutTarget = $state<Item[] | null>(null);

	function handleStartShortcut(share: EnrichedReceivedShare, event: MouseEvent) {
		event.stopPropagation();
		closeMenu();
		if (share.item) shortcutTarget = [share.item];
	}

	async function handleToggleFavorite(share: EnrichedReceivedShare, event: MouseEvent) {
		event.stopPropagation();
		closeMenu();
		const item = share.item;
		if (!item) return;
		try {
			if (item.is_favorite) {
				await api.removeFavorite(item.id);
			} else {
				await api.addFavorite(item.id);
			}
			item.is_favorite = !item.is_favorite;
		} catch (err) {
			error = err instanceof ApiError ? err.message : $t('common.errors.couldNotUpdateFavorite');
		}
	}

	function openItem(share: EnrichedReceivedShare) {
		if (!share.item) return;
		if (share.item.type === 'folder') {
			// The same file browser everything else uses (routes/+page.svelte)
			// — its ?folder= handling already resolves a shared folder's
			// owner and lists its children (see ItemService.ListChildren),
			// no dedicated "browsing someone else's drive" page needed.
			goto(itemHref('folder', share.item.id));
			return;
		}
		goto(itemHref('file', share.item.id, 'shared-with-me'));
	}

	function formatDate(unixSeconds: number): string {
		return new Date(unixSeconds * 1000).toLocaleDateString(undefined, {
			year: 'numeric',
			month: 'short',
			day: 'numeric'
		});
	}
</script>

<svelte:head>
	<title>{$t('nav.sharedWithMe')} · Denizen</title>
</svelte:head>

<div class="toolbar">
	<h1 style="margin:0">{$t('nav.sharedWithMe')}</h1>
	<SortMenu
		fields={[
			{ key: 'name', label: $t('common.name') },
			{ key: 'sharedBy', label: $t('sharedWithMe.sharedBy') },
			{ key: 'sharedOn', label: $t('sharedWithMe.sharedOn') }
		]}
		bind:sortField
		bind:sortDirection
	/>
</div>
<p class="hint">{$t('sharedWithMe.hint')}</p>

{#if error}
	<p class="error-text">{error}</p>
{/if}

{#if loading}
	<SkeletonList />
{:else if shares.length === 0}
	<div class="empty-state">{$t('sharedWithMe.empty')}</div>
{:else}
	<div class="item-list-header">
		<span class="item-icon"></span>
		<button class="sort-header item-name-header" onclick={() => toggleSort('name')}>
			{$t('common.name')}
			{#if sortField === 'name'}<SortArrow direction={sortDirection} />{/if}
		</button>
		<button class="sort-header item-modified" onclick={() => toggleSort('sharedBy')}>
			{$t('sharedWithMe.sharedBy')}
			{#if sortField === 'sharedBy'}<SortArrow direction={sortDirection} />{/if}
		</button>
		<button class="sort-header item-size" onclick={() => toggleSort('sharedOn')}>
			{$t('sharedWithMe.sharedOn')}
			{#if sortField === 'sharedOn'}<SortArrow direction={sortDirection} />{/if}
		</button>
		<span class="row-menu"></span>
	</div>
	<div class="item-list">
		{#each sortedShares as share (share.id)}
			<div class="item-row">
				<span class="item-icon">
					{#if share.item}
						<FileIcon type={share.item.type} name={share.item.name} mimeType={share.item.mime_type} />
					{/if}
				</span>
				<button class="item-name" disabled={!share.item} onclick={() => openItem(share)}>
					{#if share.itemMissing}
						{$t('sharedWithMe.itemMissing')}
					{:else}
						{share.item?.name}
						<span class="permission-tag">
							{share.permission === 'edit' ? $t('sharedWithMe.permissionEdit') : $t('sharedWithMe.permissionView')}
						</span>
					{/if}
				</button>
				<span class="item-modified">{share.owner_username}</span>
				<span class="item-size">{formatDate(share.created_at)}</span>
				<div class="row-menu">
					<button
						class="btn icon-btn"
						aria-label={$t('common.actionsFor', { name: share.item?.name ?? $t('shares.genericItemName') })}
						aria-haspopup="true"
						aria-expanded={openMenuFor === share.id}
						onclick={(e) => toggleMenu(share.id, e)}
					>
						<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
							<circle cx="12" cy="5" r="1.6" fill="currentColor" />
							<circle cx="12" cy="12" r="1.6" fill="currentColor" />
							<circle cx="12" cy="19" r="1.6" fill="currentColor" />
						</svg>
					</button>
					{#if openMenuFor === share.id}
						<!-- svelte-ignore a11y_no_static_element_interactions -->
						<!-- svelte-ignore a11y_click_events_have_key_events -->
						<div class="menu-backdrop" onclick={closeMenu}></div>
						<!-- svelte-ignore a11y_no_static_element_interactions -->
						<!-- svelte-ignore a11y_interactive_supports_focus -->
						<!-- svelte-ignore a11y_click_events_have_key_events -->
						<div class="dropdown-menu" onclick={(e) => e.stopPropagation()} role="menu">
							{#if share.item}
								<a
									role="menuitem"
									href={itemHref(share.item.type, share.item.id, 'shared-with-me')}
									target="_blank"
									rel="noopener"
									onclick={closeMenu}
								>
									<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
										<path d="M14 4h6v6M20 4l-8 8M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" stroke-linecap="round" stroke-linejoin="round" />
									</svg>
									{$t('common.openInNewTab')}
								</a>
								<button role="menuitem" onclick={() => openItem(share)}>
									<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
										<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" stroke-linejoin="round" />
										<circle cx="12" cy="12" r="3" />
									</svg>
									{$t('common.open')}
								</button>
								<button role="menuitem" onclick={(e) => handleStartShortcut(share, e)}>
									<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
										<path d="M8 16 16 8M10.5 8H16v5.5" stroke-linecap="round" stroke-linejoin="round" />
									</svg>
									{$t('common.addShortcut')}
								</button>
								<button role="menuitem" onclick={(e) => handleToggleFavorite(share, e)}>
									<svg
										width="16"
										height="16"
										viewBox="0 0 24 24"
										fill={share.item.is_favorite ? 'currentColor' : 'none'}
										stroke="currentColor"
										stroke-width="1.8"
										aria-hidden="true"
									>
										<path d="M12 3.5l2.7 5.9 6.3.7-4.7 4.4 1.3 6.2-5.6-3.2-5.6 3.2 1.3-6.2-4.7-4.4 6.3-.7L12 3.5Z" stroke-linejoin="round" />
									</svg>
									{$t(share.item.is_favorite ? 'common.removeFromFavorites' : 'common.addToFavorites')}
								</button>
							{/if}
							<button class="dropdown-menu-cancel" onclick={closeMenu}>{$t('common.cancel')}</button>
						</div>
					{/if}
				</div>
			</div>
		{/each}
	</div>
{/if}

<MoveDialog bind:items={shortcutTarget} mode="shortcut" onMoved={() => {}} />

<style>
	.permission-tag {
		margin-left: var(--space-2);
		padding: 0.05em 0.5em;
		border-radius: 1em;
		background: var(--color-border);
		color: var(--color-text-muted);
		font-size: 0.75em;
		font-weight: normal;
		vertical-align: middle;
	}
</style>
