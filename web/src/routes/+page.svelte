<script lang="ts">
	import { onDestroy, untrack, tick } from 'svelte';
	import { loadPersisted, savePersisted } from '$lib/persistedState';
	import { page } from '$app/stores';
	import { goto } from '$app/navigation';
	import { itemHref } from '$lib/itemHref';
	import { newMenuActions } from '$lib/newMenu';
	import { promptDialog, confirmDialog } from '$lib/dialog';
	import { api, ApiError, type Item } from '$lib/api';
	import { auth } from '$lib/auth';
	import { startUpload } from '$lib/upload';
	import { readDrop, readFolder, readPicked, uploadFolder, type FolderTree } from '$lib/folderUpload';
	import ShareDialog from '$lib/ShareDialog.svelte';
	import BulkShareDialog from '$lib/BulkShareDialog.svelte';
	import MoveDialog from '$lib/MoveDialog.svelte';
	import ScanDialog from '$lib/ScanDialog.svelte';
	import AdvancedSearchDialog from '$lib/AdvancedSearchDialog.svelte';
	import FileIcon from '$lib/FileIcon.svelte';
	import Thumbnail from '$lib/Thumbnail.svelte';
	import SkeletonList from '$lib/SkeletonList.svelte';
	import { fileKind } from '$lib/fileKind';
	import {
		dateFilterCutoff,
		isSearchFilterActive,
		type TypeFilter,
		type DateFilter,
		type OwnerFilter
	} from '$lib/searchFilters';
	import { copyShareLink } from '$lib/copyShareLink';
	import { sortItems, type SortField, type SortDirection } from '$lib/sortItems';
	import { viewMode } from '$lib/viewMode';
	import { walkAncestors } from '$lib/ancestorChain';
	import { invalidateTree } from '$lib/folderTree';
	import { dragItems, lastMoveResult, DRAG_MIME, endDrag, dropTarget } from '$lib/dragMove';
	import SortArrow from '$lib/SortArrow.svelte';
	import SortMenu from '$lib/SortMenu.svelte';
	import { t } from '$lib/i18n';
	import { IS_MAC, CHORD_TIMEOUT_MS, matchShortcut, shortcutsBlocked, type ShortcutId } from '$lib/shortcuts';

	interface Crumb {
		id: string | null;
		name: string;
	}

	// Sentinel breadcrumb id for a root crumb reached via a share rather than
	// the caller's own drive (see buildBreadcrumb) — distinct from `null`
	// (real Home) so goToCrumb routes it to /shared-with-me instead of /.
	const SHARED_ROOT_CRUMB_ID = '__shared-with-me__';

	interface UploadEntry {
		id: string;
		name: string;
		progress: number;
		status: 'uploading' | 'done' | 'error';
		error?: string;
		// A whole folder is one entry (see uploadTree): its file count, and the
		// paths that failed.
		count?: string;
		failed?: string[];
	}

	let items = $state<Item[]>([]);
	// The root crumb's label is snapshotted at whatever locale was active
	// when it was (re)built (on every folder navigation, see buildBreadcrumb
	// below) — switching language mid-browse without navigating leaves it
	// stale until the next folder change. Not worth extra reactive
	// plumbing for a single-user app where that's a rare, harmless edge.
	let breadcrumb = $state<Crumb[]>([{ id: null, name: $t('common.home') }]);
	// Whether the *current folder itself* may be written to — always true
	// at root (the caller's own), and for an owned folder anywhere, false
	// when browsing into a folder shared with the caller at view-only
	// permission. Gates Upload/Scan/New folder (see load, which sets this
	// from the same GET the breadcrumb chain already does — no extra
	// request).
	let currentFolderCanEdit = $state(true);
	let loading = $state(true);
	let error = $state('');
	let uploads = $state<UploadEntry[]>([]);
	let dragging = $state(false);
	let fileInput: HTMLInputElement;
	let searchInput: HTMLInputElement;
	let sharingItem = $state<Item | null>(null);
	let movingItems = $state<Item[] | null>(null);
	// Which of MoveDialog's two behaviors movingItems is currently open
	// for — "Move" and "Aggiungi collegamento" share the exact same
	// folder-picker dialog/instance (see MoveDialog.svelte's own mode
	// prop), only this flag distinguishes the two triggers below.
	let moveDialogMode = $state<'move' | 'shortcut'>('move');
	let sharingItems = $state<Item[] | null>(null);
	let scanOpen = $state(false);

	// The sidebar's global "+ New" button (routes/+layout.svelte) calls into
	// these — see lib/newMenu.ts's own doc comment for why the trigger and
	// its actions live in different components now. Registered only while
	// this page is actually mounted, so navigating to Trash/Shares (which
	// don't register anything) correctly hides the button there instead of
	// leaving it wired to a page that's gone.
	// $effect, not a one-time onMount: canCreate needs to track
	// currentFolderCanEdit live as it changes (navigating between folders
	// with different permissions), not just its value at mount time.
	$effect(() => {
		newMenuActions.set({
			upload: () => fileInput.click(),
			uploadFolder: pickFolder,
			scan: () => (scanOpen = true),
			newFolder: () => handleNewFolder(),
			newBlankDocument: (ext) => handleNewBlankDocument(ext),
			canCreate: currentFolderCanEdit
		});
	});
	onDestroy(() => newMenuActions.set(null));
	// Multi-select for bulk actions (Share/Move/Download/Delete) — ids
	// rather than Items so it survives a `load()` refresh (a fresh array
	// of Item objects each time) without losing track of what's selected.
	let selectedIds = $state<Set<string>>(new Set());
	// Measured height of the fixed .selection-toolbar, used below to reserve
	// exactly that much room under the listing. app.css used to hard-code the
	// reserve and was wrong twice: the bar wraps to a different number of
	// lines depending on the viewport width and the translated label widths.
	let selectionToolbarHeight = $state(0);
	// Same idea for the mobile .fab: measured (0 when not rendered or
	// display:none on desktop) so the last row can scroll clear of it.
	let fabHeight = $state(0);
	// Bottom reserve under the listing: the selection toolbar while selecting,
	// else the FAB. main.with-topbar's own padding already clears the tab bar,
	// so only the FAB's height plus a margin is added on top of it.
	const listPaddingBottom = $derived(
		selectedIds.size > 0
			? `calc(${selectionToolbarHeight}px + var(--space-4))`
			: currentFolderCanEdit && fabHeight > 0
				? `calc(${fabHeight}px + var(--space-4))`
				: undefined
	);
	// The last item explicitly clicked or Ctrl/Cmd-clicked (not
	// Shift-clicked) — Shift+click selects the whole range between this and
	// the new target, same anchor Drive/Finder both use, kept until a plain
	// click or Ctrl/Cmd+click moves it. Desktop-only (see handleItemClick).
	let selectionAnchorId: string | null = $state(null);
	// A real, whole-drive search (GET /api/v1/search — name and indexed
	// file content, see internal/service/item.go's Search), not a filter
	// over whatever's already loaded for the current folder. null =
	// showing the current folder's own `items` as normal; non-null =
	// showing these search results instead (see the debounced $effect
	// below, and searchResultsFor's own comment on the staleness guard).
	let searchQuery = $state('');
	let searchResults = $state<Item[] | null>(null);
	let searching = $state(false);

	// Advanced search's own filters — entirely client-side, over whatever
	// searchResults already holds. The backend caps a search at 50 results
	// (see ItemService's own searchResultLimit comment: "plenty for a
	// personal-scale drive"), so filtering after the fact rather than
	// pushing type/date/owner down into the query is a deliberate
	// simplification riding on that same assumption, not a separate one —
	// ponytail: a query matching more than 50 things *and* needing a
	// filter to find the right one is the case this would miss, add
	// server-side filtering if that combination ever actually comes up.
	let advancedSearchOpen = $state(false);
	let searchTypeFilter = $state<TypeFilter>('any');
	let searchDateFilter = $state<DateFilter>('any');
	let searchOwnerFilter = $state<OwnerFilter>('any');

	let filteredSearchResults = $derived.by(() => {
		if (searchResults === null) return null;
		const cutoff = dateFilterCutoff(searchDateFilter);
		return searchResults.filter((item) => {
			if (searchTypeFilter !== 'any' && fileKind(item.type, item.name, item.mime_type) !== searchTypeFilter) return false;
			if (searchOwnerFilter === 'mine' && !item.owned) return false;
			if (searchOwnerFilter === 'shared' && item.owned) return false;
			if (cutoff !== null && item.updated_at < cutoff) return false;
			return true;
		});
	});

	// Each active filter's own chip label (routes' own results-chips row,
	// mirroring the advanced-search dialog's own option labels one to
	// one — a plain capitalized-key lookup since every TypeFilter/
	// DateFilter/OwnerFilter value already matches its i18n key's own
	// suffix exactly, e.g. 'word' -> 'dialogs.advancedSearch.typeWord').
	function capitalize(s: string): string {
		return s.charAt(0).toUpperCase() + s.slice(1);
	}
	function typeFilterLabel(filter: TypeFilter): string {
		return $t(`dialogs.advancedSearch.type${capitalize(filter)}`);
	}
	function dateFilterLabel(filter: DateFilter): string {
		return $t(`dialogs.advancedSearch.modified${capitalize(filter)}`);
	}
	function ownerFilterLabel(filter: OwnerFilter): string {
		return $t(`dialogs.advancedSearch.owner${capitalize(filter)}`);
	}

	function clearSearchFilters() {
		searchTypeFilter = 'any';
		searchDateFilter = 'any';
		searchOwnerFilter = 'any';
	}

	// Persisted (same reasoning as $viewMode in lib/viewMode.ts — see
	// lib/persistedState.ts's own doc comment) — having it reset on every
	// visit was more annoying than useful.
	const storedSort = loadPersisted<{ field: SortField; direction: SortDirection }>('denizen.sort.files', {
		field: 'name',
		direction: 'asc'
	});
	let sortField = $state<SortField>(storedSort.field);
	let sortDirection = $state<SortDirection>(storedSort.direction);

	$effect(() => savePersisted('denizen.sort.files', { field: sortField, direction: sortDirection }));

	function toggleSort(field: SortField) {
		if (sortField === field) {
			sortDirection = sortDirection === 'asc' ? 'desc' : 'asc';
		} else {
			sortField = field;
			sortDirection = 'asc';
		}
	}

	let visibleItems = $derived(sortItems(filteredSearchResults ?? items, sortField, sortDirection));
	let selectedItems = $derived(visibleItems.filter((item) => selectedIds.has(item.id)));

	function toggleSelect(id: string, event?: Event) {
		event?.stopPropagation();
		const next = new Set(selectedIds);
		if (next.has(id)) next.delete(id);
		else next.add(id);
		selectedIds = next;
	}

	function clearSelection() {
		selectedIds = new Set();
	}

	function toggleSelectAll() {
		selectedIds =
			selectedIds.size === visibleItems.length
				? new Set()
				: new Set(visibleItems.map((item) => item.id));
	}

	// Long-press to select on mobile, instead of a checkbox sitting on
	// every row all the time — see .row-checkbox's own CSS comment for
	// why it's hidden on mobile too until a selection is already active
	// (desktop hides it outright now, see below).
	//
	// Also cancels the browser's own contextmenu event (fired on a real
	// touch-and-hold, separately from anything here) — Android otherwise
	// leaves the gesture half-eaten by its native long-press handling.
	//
	// The handlers themselves live on .item-row/.item-tile as a whole, not
	// on .item-name — an earlier version only wired them to the name text,
	// a fairly narrow column, and a real device's long-press landing
	// anywhere else in the row (the icon, the padding, ...) reached
	// nothing at all.
	//
	// MOVE_TOLERANCE_PX matters as much as the timer itself: a finger held
	// "still" for 500ms never actually reads as zero movement (hand tremor
	// alone produces several pointermove events), so cancelling on *any*
	// pointermove cancelled nearly every real long-press before its timer
	// could fire. Only a real drag/scroll (movement past this tolerance)
	// should cancel it.
	const LONG_PRESS_MS = 500;
	const MOVE_TOLERANCE_PX = 10;
	let longPressTimer: ReturnType<typeof setTimeout> | undefined;
	let longPressTriggered = false;
	let longPressStartX = 0;
	let longPressStartY = 0;
	// Which pointer type most recently pressed down on a row — a real mouse
	// now gets instant Drive/Finder-style click selection (handleItemClick
	// below) instead of the long-press flow, which stays exactly as it was
	// for touch/pen (no shift/ctrl/drag equivalent on a touchscreen, and
	// Drive's own mobile app doesn't try to fake one either).
	let lastPointerType = 'mouse';

	function startLongPress(id: string, e: PointerEvent) {
		lastPointerType = e.pointerType;
		if (e.pointerType === 'mouse') return;
		longPressTriggered = false;
		longPressStartX = e.clientX;
		longPressStartY = e.clientY;
		clearTimeout(longPressTimer);
		longPressTimer = setTimeout(() => {
			longPressTriggered = true;
			toggleSelect(id);
		}, LONG_PRESS_MS);
	}

	function cancelLongPress(e?: Event) {
		if (e?.type === 'pointermove') {
			const { clientX, clientY } = e as PointerEvent;
			const moved = Math.hypot(clientX - longPressStartX, clientY - longPressStartY);
			if (moved < MOVE_TOLERANCE_PX) return;
		}
		clearTimeout(longPressTimer);
		longPressTimer = undefined;
	}

	// Touch/pen's own activation handler, unchanged from before this pass:
	// a long-press just finished selecting this item (longPressTriggered,
	// reset here so it doesn't leak into the next tap), or a selection is
	// already active (any further tap keeps selecting instead of
	// navigating away from it) — either way, don't open. A plain tap with
	// nothing selected opens normally.
	// Opens item — a shortcut redirects straight to its real target's id
	// instead of its own (folder-scorciatoia jumps to /?folder=<target>,
	// same breadcrumb/ownership logic that already runs for a real folder
	// takes over from there with zero extra code; file-scorciatoia opens
	// /file/<target> the same way). Shared by both the touch tap-to-open
	// flow below and the desktop double-click one further down.
	function openItem(item: Item) {
		const id = item.target_id ?? item.id;
		if (item.type === 'folder') openFolder(id);
		else openFile(id);
	}

	function handleItemActivate(item: Item) {
		if (longPressTriggered) {
			longPressTriggered = false;
			return;
		}
		if (selectedIds.size > 0) {
			toggleSelect(item.id);
			return;
		}
		openItem(item);
	}

	// Desktop's Drive/Finder-style selection: a plain click selects just
	// this item (replacing whatever was selected before), Ctrl/Cmd+click
	// toggles it without disturbing the rest, Shift+click selects the
	// whole range between the last anchor and this item. Never opens
	// anything itself — see handleItemDblClick.
	function handleItemClick(item: Item, event: MouseEvent) {
		if (event.shiftKey && selectionAnchorId) {
			const anchorIndex = visibleItems.findIndex((i) => i.id === selectionAnchorId);
			const targetIndex = visibleItems.findIndex((i) => i.id === item.id);
			if (anchorIndex !== -1 && targetIndex !== -1) {
				const [from, to] = anchorIndex < targetIndex ? [anchorIndex, targetIndex] : [targetIndex, anchorIndex];
				selectedIds = new Set(visibleItems.slice(from, to + 1).map((i) => i.id));
				return;
			}
		}
		if (event.ctrlKey || event.metaKey) {
			toggleSelect(item.id);
			selectionAnchorId = item.id;
			return;
		}
		selectedIds = new Set([item.id]);
		selectionAnchorId = item.id;
	}

	function handleItemDblClick(item: Item) {
		clearSelection();
		openItem(item);
	}

	// Row/tile click dispatcher: touch/pen keeps the existing long-press
	// flow above untouched, a real mouse gets the click-select model
	// instead — there, a plain click never opens anything, only a
	// double-click does.
	function handleRowClick(item: Item, event: MouseEvent) {
		if (lastPointerType !== 'mouse') {
			handleItemActivate(item);
			return;
		}
		handleItemClick(item, event);
	}

	// Drag-and-drop moving (desktop): rows/tiles are draggable, folders in
	// this listing and in the sidebar tree are drop targets — see
	// lib/dragMove.ts. Native drag-and-drop doesn't do touch well and
	// clashes with the long-press-to-select flow above, so this is gated on
	// a fine pointer with hover; touch keeps using "Move to…".
	let canDragMove = $state(false);
	$effect(() => {
		canDragMove = window.matchMedia('(hover: hover) and (pointer: fine)').matches;
	});

	// Same convention as Drive/Finder: dragging something that's part of the
	// selection drags the whole selection; dragging something that isn't
	// selects just that one (replacing the selection) and drags it. Items the
	// caller can't edit are left out of the drag; if nothing is left, no drag.
	function handleDragStart(item: Item, e: DragEvent) {
		if (!canDragMove || !e.dataTransfer) return;
		let dragged: Item[];
		if (selectedIds.has(item.id)) {
			dragged = selectedItems;
		} else {
			selectedIds = new Set([item.id]);
			selectionAnchorId = item.id;
			dragged = [item];
		}
		dragged = dragged.filter((i) => i.can_edit);
		if (dragged.length === 0) {
			e.preventDefault();
			return;
		}
		e.dataTransfer.effectAllowed = 'move';
		e.dataTransfer.setData(DRAG_MIME, JSON.stringify(dragged.map((i) => i.id)));
		dragItems.set(dragged);
		if (dragged.length > 1) {
			// The browser's own drag image is just the one row grabbed —
			// show how many items are actually travelling.
			const badge = document.createElement('div');
			badge.className = 'drag-badge';
			badge.textContent = $t('fileBrowser.dragMove.badge', { count: dragged.length });
			document.body.appendChild(badge);
			e.dataTransfer.setDragImage(badge, 12, 12);
			setTimeout(() => badge.remove(), 0);
		}
	}

	// A drop-move (here or onto the sidebar tree — lib/dragMove.ts) finished:
	// refresh this listing and say what happened. lastSeenMoveSeq starts at
	// whatever the store already holds so remounting this page (navigating
	// back to it) doesn't replay an old result.
	let lastSeenMoveSeq = $state($lastMoveResult?.seq ?? 0);
	$effect(() => {
		const result = $lastMoveResult;
		if (!result || result.seq === lastSeenMoveSeq) return;
		lastSeenMoveSeq = result.seq;
		untrack(() => {
			clearSelection();
			load(currentFolderId);
			if (result.failed === 0) {
				showStatus(
					result.moved === 1
						? $t('fileBrowser.dragMove.movedOne', { name: result.firstName, folder: result.folderName })
						: $t('fileBrowser.dragMove.movedMany', { count: result.moved, folder: result.folderName })
				);
			} else {
				error =
					result.moved === 0
						? $t('common.errors.couldNotMove')
						: $t('dialogs.move.errors.someFailed', { count: result.failed });
			}
		});
	});

	// Click-and-drag over empty space rubber-band-selects everything the
	// rectangle touches, same as Drive's own desktop list/grid. Mouse-only
	// (touch scrolling would otherwise fight it), and only starts from
	// genuinely empty space — e.currentTarget is the dropzone container
	// itself, e.target is whatever was actually pressed; a row/tile's own
	// pointerdown bubbles up here too, but on the row itself, so this
	// check tells the two apart without every row needing its own
	// stopPropagation.
	let marqueeActive = $state(false);
	let marqueeStartX = $state(0);
	let marqueeStartY = $state(0);
	let marqueeCurrentX = $state(0);
	let marqueeCurrentY = $state(0);
	let marqueeContainer: HTMLElement | null = null;
	let marqueeBaseSelection: Set<string> = new Set();
	let marqueeAdditive = false;

	function startMarquee(e: PointerEvent) {
		if (e.pointerType !== 'mouse' || e.target !== e.currentTarget) return;
		marqueeAdditive = e.ctrlKey || e.metaKey;
		marqueeBaseSelection = marqueeAdditive ? new Set(selectedIds) : new Set();
		marqueeContainer = e.currentTarget as HTMLElement;
		marqueeStartX = e.clientX;
		marqueeStartY = e.clientY;
		marqueeCurrentX = e.clientX;
		marqueeCurrentY = e.clientY;
		marqueeActive = true;
		marqueeContainer.setPointerCapture(e.pointerId);
	}

	function moveMarquee(e: PointerEvent) {
		if (!marqueeActive || !marqueeContainer) return;
		marqueeCurrentX = e.clientX;
		marqueeCurrentY = e.clientY;
		const left = Math.min(marqueeStartX, marqueeCurrentX);
		const right = Math.max(marqueeStartX, marqueeCurrentX);
		const top = Math.min(marqueeStartY, marqueeCurrentY);
		const bottom = Math.max(marqueeStartY, marqueeCurrentY);
		const intersecting = new Set<string>();
		for (const el of marqueeContainer.querySelectorAll<HTMLElement>('[data-item-id]')) {
			const r = el.getBoundingClientRect();
			if (r.left < right && r.right > left && r.top < bottom && r.bottom > top) {
				intersecting.add(el.dataset.itemId!);
			}
		}
		selectedIds = marqueeAdditive ? new Set([...marqueeBaseSelection, ...intersecting]) : intersecting;
	}

	function endMarquee() {
		marqueeActive = false;
		marqueeContainer = null;
	}

	// Ctrl/Cmd+A selects everything currently visible — the Drive/Finder
	// keyboard equivalent of the header checkbox this replaced (removed
	// along with the per-row ones, see .row-checkbox's own CSS comment).
	// Skipped while focus is in a real text input (the search box) so the
	// browser's own "select all text" still works there instead of being
	// hijacked.
	$effect(() => {
		function handleKeydown(e: KeyboardEvent) {
			if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== 'a') return; // Ctrl+Alt+A is Share
			const target = e.target;
			if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
			e.preventDefault();
			selectedIds = new Set(visibleItems.map((item) => item.id));
		}
		window.addEventListener('keydown', handleKeydown);
		return () => window.removeEventListener('keydown', handleKeydown);
	});

	// Keyboard shortcuts (lib/shortcuts.ts has the key matching and the list
	// shown in the shortcuts dialog). Capture phase so it sees Esc/Enter before
	// a menu's own handler closes it, or a row's handler acts on it. Every
	// action goes through the same handler the menu/toolbar uses, with the
	// same permission checks.
	let chordPending = false;
	let chordTimer: ReturnType<typeof setTimeout> | undefined;
	let selectionCursorId: string | null = null; // the end of the selection that arrows move
	const ARROWS: ShortcutId[] = ['up', 'down', 'left', 'right'];

	function cancelChord() {
		clearTimeout(chordTimer);
		chordPending = false;
	}

	// Tiles per visual row of the grid, measured: it depends on the viewport.
	function gridColumns(): number {
		const tiles = document.querySelectorAll<HTMLElement>('.item-tile');
		let n = 0;
		while (n < tiles.length && tiles[n].offsetTop === tiles[0].offsetTop) n++;
		return Math.max(n, 1);
	}

	async function scrollToItem(id: string) {
		await tick();
		const el = document.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(id)}"]`);
		if (!el) return;
		const height = (selector: string) => document.querySelector(selector)?.getBoundingClientRect().height ?? 0;
		// Keep it clear of the sticky top bar + list header and the fixed selection toolbar.
		el.style.scrollMarginTop = `${height('.topbar') + height('.item-list-header')}px`;
		el.style.scrollMarginBottom = `${height('.selection-toolbar') + 16}px`;
		el.scrollIntoView({ block: 'nearest' });
	}

	function moveSelection(delta: number, extend: boolean) {
		const ids = visibleItems.map((i) => i.id);
		const cursorId =
			[selectionCursorId, selectionAnchorId].find((id) => id && selectedIds.has(id)) ?? ids.find((id) => selectedIds.has(id));
		const from = cursorId ? ids.indexOf(cursorId) : -1;
		if (from !== -1 && Math.abs(delta) > 1 && (from + delta < 0 || from + delta >= ids.length)) return; // grid: no row above/below, stay put
		const to = from === -1 ? (delta > 0 ? 0 : ids.length - 1) : Math.min(Math.max(from + delta, 0), ids.length - 1);
		const anchorId = extend && selectionAnchorId && selectedIds.has(selectionAnchorId) ? selectionAnchorId : ids[to];
		if (anchorId !== ids[to]) {
			const [a, b] = [ids.indexOf(anchorId), to].sort((x, y) => x - y);
			selectedIds = new Set(ids.slice(a, b + 1));
		} else {
			selectedIds = new Set([ids[to]]);
		}
		selectionAnchorId = anchorId;
		selectionCursorId = ids[to];
		scrollToItem(ids[to]);
	}

	// Returns whether the shortcut applied (the caller then preventDefaults).
	function runShortcut(id: ShortcutId, shift: boolean): boolean {
		const items = selectedItems;
		const one = items.length === 1 ? items[0] : null;
		const grid = $viewMode === 'grid';
		switch (id) {
			case 'search':
				searchInput?.focus();
				return !!searchInput;
			case 'up':
			case 'down':
			case 'left':
			case 'right': {
				if (visibleItems.length === 0 || ((id === 'left' || id === 'right') && !grid)) return false;
				const step = id === 'up' || id === 'down' ? (grid ? gridColumns() : 1) : 1;
				moveSelection(id === 'up' || id === 'left' ? -step : step, shift);
				return true;
			}
			case 'open':
				if (!one) return false;
				handleItemDblClick(one);
				return true;
			case 'openNewTab':
				if (!one) return false;
				window.open(itemHref(one.type, one.target_id ?? one.id, currentFolderId), '_blank', 'noopener');
				return true;
			case 'rename':
				if (!one?.can_edit) return false;
				handleRename(one);
				return true;
			case 'delete':
				if (items.length === 0 || !items.every((i) => i.can_edit)) return false;
				if (one) handleDelete(one);
				else handleBulkDelete();
				return true;
			case 'move':
				if (items.length === 0 || !items.every((i) => i.can_edit)) return false;
				handleBulkMove();
				return true;
			case 'share':
				if (items.length === 0 || !items.every((i) => i.owned)) return false;
				if (!one) handleBulkShare();
				else if (one.target_id) return false; // same as the menu: a shortcut is not shared itself
				else handleStartShare(one);
				return true;
			case 'favorite':
				if (items.length === 0) return false;
				if (one) handleToggleFavorite(one);
				else handleBulkFavorite();
				return true;
			case 'chord':
				if (!$newMenuActions?.canCreate) return false;
				chordPending = true;
				chordTimer = setTimeout(cancelChord, CHORD_TIMEOUT_MS);
				return true;
			case 'newFolder':
			case 'upload':
				if (!$newMenuActions?.canCreate) return false;
				if (id === 'newFolder') $newMenuActions.newFolder();
				else $newMenuActions.upload();
				return true;
			case 'clear':
				if (selectedIds.size === 0) return false;
				clearSelection();
				return true;
		}
		return false;
	}

	$effect(() => {
		function handleShortcut(e: KeyboardEvent) {
			if (['Shift', 'Control', 'Alt', 'Meta', 'AltGraph'].includes(e.key)) return; // a modifier alone doesn't cancel a sequence
			const afterChord = chordPending;
			cancelChord();
			if (shortcutsBlocked(e)) return;
			const id = matchShortcut(e, IS_MAC, afterChord);
			if (!id || id === 'help' || (e.repeat && !ARROWS.includes(id))) return;
			const target = e.target as HTMLElement;
			// A focused control keeps its native behavior, except on an item itself
			// (a row, or a tile's button) where Enter must open the *selected* item.
			if (target.closest('[role=separator]')) return;
			const onControl = target.closest('a, button, input, summary') && !target.closest('.item-row, .item-tile-main');
			if ((id === 'open' || id === 'openNewTab') && (onControl || target.closest('.row-menu'))) return;
			if (runShortcut(id, e.shiftKey)) e.preventDefault();
		}
		window.addEventListener('keydown', handleShortcut, true);
		return () => {
			window.removeEventListener('keydown', handleShortcut, true);
			cancelChord();
		};
	});

	// Debounced so every keystroke doesn't fire a request — 300ms is short
	// enough to feel responsive, long enough that typing a whole word
	// only actually searches once. The `current === searchQuery.trim()`
	// checks below guard against a slower, earlier request's response
	// landing after a faster, later one's and clobbering it — no
	// AbortController: a personal-scale SQLite query is fast enough that
	// this is a defensive nicety, not something that actually races often.
	$effect(() => {
		const current = searchQuery.trim();
		if (!current) {
			searchResults = null;
			searching = false;
			return;
		}
		searching = true;
		const timer = setTimeout(async () => {
			try {
				const results = await api.search(current);
				if (searchQuery.trim() === current) searchResults = results;
			} catch (err) {
				if (searchQuery.trim() === current) {
					error = err instanceof ApiError ? err.message : $t('fileBrowser.errors.couldNotSearch');
				}
			} finally {
				if (searchQuery.trim() === current) searching = false;
			}
		}, 300);
		return () => clearTimeout(timer);
	});

	// Which row's action menu is open, by item id — null means none. Only
	// one at a time, mirroring how a real menu behaves (opening another
	// row's menu closes whichever one was already open, see toggleMenu).
	let openMenuFor = $state<string | null>(null);

	function toggleMenu(id: string, event: MouseEvent) {
		event.stopPropagation();
		openMenuFor = openMenuFor === id ? null : id;
	}

	function closeMenu() {
		openMenuFor = null;
	}

	// A plain hand-rolled outside-click/Escape close, not the native Popover
	// API: Popover's own light-dismiss would solve this for free, but
	// positioning a popover next to its trigger button relies on CSS anchor
	// positioning, which isn't reliably supported across mobile browsers yet
	// — and a mispositioned action menu on the one platform this feature is
	// explicitly for (mobile) would be worse than not using the new API.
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

	// Mobile-only floating action button (see app.css's .fab) — replaces
	// the always-visible Upload/Scan/New folder row on a phone-width
	// screen. A separate open/close state and effect from the row action
	// menu above (openMenuFor) since it's not per-item and the two can be
	// open independently of each other, though in practice a click
	// anywhere closes whichever one is open.
	let fabMenuOpen = $state(false);

	$effect(() => {
		if (!fabMenuOpen) return;
		function handlePointerDown() {
			fabMenuOpen = false;
		}
		function handleKeydown(e: KeyboardEvent) {
			if (e.key === 'Escape') fabMenuOpen = false;
		}
		window.addEventListener('click', handlePointerDown);
		window.addEventListener('keydown', handleKeydown);
		return () => {
			window.removeEventListener('click', handlePointerDown);
			window.removeEventListener('keydown', handleKeydown);
		};
	});


	// A local tracking key for the upload progress panel below — doesn't
	// need to be globally unique or unguessable, just distinct within this
	// tab's own `uploads` array, so crypto.randomUUID() would be overkill
	// even where it works. It also *doesn't* work everywhere: it's a
	// secure-context-only API (HTTPS or localhost), so on a home server
	// reached over plain http via its LAN IP — a real deployment shape for
	// this app, not a hypothetical one — it throws, silently aborting the
	// whole upload before startUpload() is ever called. Caught by exactly
	// that: a real user on the real deployment clicking "+ Upload" and
	// seeing nothing happen.
	let nextUploadId = 0;
	function newUploadId(): string {
		nextUploadId += 1;
		return `upload-${Date.now()}-${nextUploadId}`;
	}

	// The current folder lives in the URL (?folder=<id>, absent = root) so a
	// reload or a shared link lands back in the same place.
	let currentFolderId = $derived($page.url.searchParams.get('folder'));

	// Also reports the target folder's own can_edit (from the same GET that
	// already fetches it while walking the ancestor chain) — load below
	// uses it for currentFolderCanEdit, no separate request needed.
	async function buildBreadcrumb(folderId: string | null): Promise<{ crumbs: Crumb[]; canEdit: boolean }> {
		if (!folderId) return { crumbs: [{ id: null, name: $t('common.home') }], canEdit: true };
		const chain = await walkAncestors(folderId);
		const target = chain.find((item) => item.id === folderId);
		// The highest ancestor we could actually reach either is ours (a
		// normal folder somewhere under our own root) or isn't (we only got
		// this far via a share) — root the crumb trail accordingly instead
		// of always labeling it Home, and send it back to /shared-with-me
		// rather than / (see goToCrumb). chain[0] is empty only if folderId
		// itself 404s (deleted from under us) — canEdit/root both fall back
		// to their safe defaults in that case.
		const root: Crumb =
			chain.length > 0 && !chain[0].owned
				? { id: SHARED_ROOT_CRUMB_ID, name: $t('nav.sharedWithMe') }
				: { id: null, name: $t('common.home') };
		return {
			crumbs: [root, ...chain.map((item) => ({ id: item.id, name: item.name }))],
			canEdit: target?.can_edit ?? true
		};
	}

	async function load(folderId: string | null) {
		loading = true;
		error = '';
		try {
			const [listing, folder] = await Promise.all([api.listItems(folderId), buildBreadcrumb(folderId)]);
			items = listing ?? [];
			breadcrumb = folder.crumbs;
			currentFolderCanEdit = folder.canEdit;
			// The one place every folder-affecting mutation on this page
			// (create/rename/move/copy/delete, bulk included) already funnels
			// through to refresh its own view — piggybacking the sidebar
			// tree's own invalidation here, rather than at each mutation's
			// own call site, covers all of them from one spot. Also fires on
			// plain navigation, not just a mutation — harmless (see
			// lib/folderTree.ts's own comment on why this doesn't need to be
			// precise).
			invalidateTree();
		} catch (err) {
			error = err instanceof ApiError ? err.message : $t('fileBrowser.errors.couldNotLoadFolder');
		} finally {
			loading = false;
		}
	}

	$effect(() => {
		if ($auth) load(currentFolderId);
		searchQuery = ''; // a filter scoped to the folder you were just in shouldn't silently apply to the one you navigate to next
		searchTypeFilter = 'any'; // same reasoning — advanced search filters from a previous search shouldn't linger into the next one
		searchDateFilter = 'any';
		searchOwnerFilter = 'any';
		clearSelection(); // a selection from the folder you were just in shouldn't silently apply to the one you navigate to next either
	});

	function openFolder(id: string) {
		goto(itemHref('folder', id));
	}

	// The "from" param is how /file/[id] knows which folder's "← Back" link
	// to build — it can't just always mean root, and browser-history back()
	// isn't reliable for that either (a bookmark or a page reload before
	// this navigation both have no history entry to go back to).
	function openFile(id: string) {
		goto(itemHref('file', id, currentFolderId));
	}

	function goToCrumb(id: string | null) {
		if (id === SHARED_ROOT_CRUMB_ID) {
			goto('/shared-with-me');
			return;
		}
		goto(id ? itemHref('folder', id) : '/');
	}

	async function handleNewFolder() {
		const name = await promptDialog($t('fileBrowser.folderNamePrompt'), { confirmLabel: $t('common.create') });
		if (!name) return;
		try {
			await api.createFolder(name, currentFolderId);
			await load(currentFolderId);
		} catch (err) {
			error = err instanceof ApiError ? err.message : $t('fileBrowser.errors.couldNotCreateFolder');
		}
	}

	// No naming prompt, unlike handleNewFolder above — same as Drive's own
	// "New > Google Docs" flow, straight into the editor with a default
	// name rather than asking first; the name is just as renameable
	// afterward as anything else. Navigates instead of reloading the
	// current listing (openFile, same as double-clicking any other file)
	// since the whole point is landing in OnlyOffice immediately — see
	// routes/file/[id]/+page.svelte's own OnlyOfficeViewer dispatch, which
	// needs nothing extra here to pick a docx/xlsx/pptx up as editable.
	const BLANK_DOCUMENT_DEFAULT_NAME_KEYS = {
		docx: 'fileBrowser.newDocxDefaultName',
		xlsx: 'fileBrowser.newXlsxDefaultName',
		pptx: 'fileBrowser.newPptxDefaultName'
	} as const;

	const BLANK_DOCUMENT_MENU_LABEL_KEYS = {
		docx: 'fileBrowser.newDocxPlain',
		xlsx: 'fileBrowser.newXlsxPlain',
		pptx: 'fileBrowser.newPptxPlain'
	} as const;

	async function handleNewBlankDocument(ext: keyof typeof BLANK_DOCUMENT_DEFAULT_NAME_KEYS) {
		try {
			const item = await api.createBlankDocument(ext, $t(BLANK_DOCUMENT_DEFAULT_NAME_KEYS[ext]), currentFolderId);
			openFile(item.id);
		} catch (err) {
			error = err instanceof ApiError ? err.message : $t('fileBrowser.errors.couldNotCreateDocument');
		}
	}

	async function handleDelete(item: Item, event?: MouseEvent) {
		event?.stopPropagation();
		closeMenu();
		if (!(await confirmDialog($t('common.confirmTrash', { name: item.name }), { confirmLabel: $t('common.delete'), danger: true }))) return;
		try {
			await api.deleteItem(item.id);
			selectedIds = new Set([...selectedIds].filter((id) => id !== item.id)); // no stale "1 selected" bar
			await load(currentFolderId);
		} catch (err) {
			error = err instanceof ApiError ? err.message : $t('common.errors.couldNotDelete');
		}
	}

	// api.move (PATCH /items/{id}) is a full replacement of name + location
	// (see CONTRIBUTING.md on why that's items' convention, unlike users'
	// partial-update PATCH) — a rename is just that call with the same
	// folder it's already in, only the name actually changing.
	async function handleRename(item: Item, event?: MouseEvent) {
		event?.stopPropagation();
		closeMenu();
		const newName = await promptDialog($t('common.newNamePrompt'), { defaultValue: item.name, confirmLabel: $t('common.rename') });
		if (!newName || newName === item.name) return;
		try {
			await api.move(item.id, newName, item.parent_id); // not currentFolderId: a search result can live elsewhere
			await load(currentFolderId);
		} catch (err) {
			error = err instanceof ApiError ? err.message : $t('common.errors.couldNotRename');
		}
	}

	function handleStartMove(item: Item, event?: MouseEvent) {
		event?.stopPropagation();
		closeMenu();
		moveDialogMode = 'move';
		movingItems = [item];
	}

	// Always offered, owned or not — the wishlist's own two entry points:
	// a shared item you want organized into your own tree, or your own
	// item you want reachable from somewhere else too. Passing item.id
	// unchanged even when item is itself a shortcut is fine — the backend
	// flattens to the real target on its own (CreateShortcut never chains,
	// see model.Item's own TargetID comment).
	function handleStartShortcut(item: Item, event: MouseEvent) {
		event.stopPropagation();
		closeMenu();
		moveDialogMode = 'shortcut';
		movingItems = [item];
	}

	function handleStartShare(item: Item, event?: MouseEvent) {
		event?.stopPropagation();
		closeMenu();
		sharingItem = item;
	}

	let statusMessage = $state('');
	let statusMessageTimeout: ReturnType<typeof setTimeout> | undefined;

	function showStatus(message: string) {
		statusMessage = message;
		clearTimeout(statusMessageTimeout);
		statusMessageTimeout = setTimeout(() => (statusMessage = ''), 4000);
	}

	async function handleCopyLink(item: Item, event: MouseEvent) {
		event.stopPropagation();
		closeMenu();
		try {
			const { url, copied } = await copyShareLink(item.id);
			showStatus(
				copied
					? $t('fileBrowser.linkCopied', { name: item.name })
					: $t('common.linkCreatedManualCopy', { url })
			);
		} catch (err) {
			error = err instanceof ApiError ? err.message : $t('common.errors.couldNotCreateShareLink');
		}
	}

	// Mirrors Google Drive's own "Make a copy": duplicates into the same
	// folder the original is currently sitting in (which, for any row
	// visible here, is exactly currentFolderId), auto-suffixed by the
	// backend since the name is guaranteed to collide with the original.
	async function handleCopy(item: Item, event: MouseEvent) {
		event.stopPropagation();
		closeMenu();
		try {
			await api.copyItem(item.id, currentFolderId);
			await load(currentFolderId);
		} catch (err) {
			error = err instanceof ApiError ? err.message : $t('common.errors.couldNotCopy');
		}
	}

	// A plain <a href> can't carry the Authorization header a download
	// needs, so the file is fetched as a blob and handed to the browser via
	// a throwaway object URL instead.
	// Mutates item.is_favorite in place rather than reloading the list —
	// items is a $state array, so this alone is enough to flip the star
	// icon/menu label immediately (same reactivity Svelte 5 already gives
	// any other in-place object mutation inside a $state array).
	async function handleToggleFavorite(item: Item, event?: MouseEvent) {
		event?.stopPropagation();
		closeMenu();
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

	async function handleDownload(item: Item, event: MouseEvent) {
		event.stopPropagation();
		closeMenu();
		try {
			const blob = await api.downloadContent(item.id);
			const url = URL.createObjectURL(blob);
			const a = document.createElement('a');
			a.href = url;
			a.download = item.name;
			a.click();
			URL.revokeObjectURL(url);
		} catch {
			error = $t('common.errors.couldNotDownload');
		}
	}

	// --- bulk actions (selection toolbar) --------------------------------------

	async function handleBulkDelete() {
		const targets = selectedItems;
		if (targets.length === 0) return;
		if (!(await confirmDialog($t('common.confirmTrashMultiple', { count: targets.length }), { confirmLabel: $t('common.delete'), danger: true }))) return;
		const results = await Promise.allSettled(targets.map((item) => api.deleteItem(item.id)));
		const failed = results.filter((r) => r.status === 'rejected').length;
		clearSelection();
		await load(currentFolderId);
		if (failed > 0) error = $t('common.errors.couldNotDeleteSome', { count: failed });
	}

	// Each file triggers its own real browser download (same blob+<a>
	// trick as the single-file handleDownload above) — there's no backend
	// support for bundling several files into one zip, so a browser may
	// still show its own "this site is downloading multiple files"
	// permission prompt after the first couple. Folders are skipped
	// outright (downloading a whole folder isn't supported anywhere else
	// in this app either — see the file-preview page's own comment on the
	// public share landing page).
	async function handleBulkDownload() {
		for (const item of selectedItems) {
			if (item.type !== 'file') continue;
			try {
				const blob = await api.downloadContent(item.id);
				const url = URL.createObjectURL(blob);
				const a = document.createElement('a');
				a.href = url;
				a.download = item.name;
				a.click();
				URL.revokeObjectURL(url);
			} catch {
				error = $t('common.errors.couldNotDownload');
			}
		}
	}

	function handleBulkMove() {
		if (selectedItems.length > 0) {
			moveDialogMode = 'move';
			movingItems = selectedItems;
		}
	}

	function handleBulkShortcut() {
		if (selectedItems.length > 0) {
			moveDialogMode = 'shortcut';
			movingItems = selectedItems;
		}
	}

	function handleBulkShare() {
		if (selectedItems.length > 0) sharingItems = selectedItems;
	}

	// Always adds, never toggles — Drive's own bulk selection doesn't offer
	// a mixed-state "un-favorite the starred ones, star the rest" either,
	// and selectedItems here can already be a mix of favorited/not.
	async function handleBulkFavorite() {
		const targets = selectedItems;
		if (targets.length === 0) return;
		const results = await Promise.allSettled(targets.map((item) => api.addFavorite(item.id)));
		targets.forEach((item, i) => {
			if (results[i].status === 'fulfilled') item.is_favorite = true;
		});
		const failed = results.filter((r) => r.status === 'rejected').length;
		if (failed > 0) error = $t('common.errors.couldNotFavoriteSome', { count: failed });
	}

	function uploadFiles(fileList: FileList | File[]) {
		for (const file of fileList) {
			const entryId = newUploadId();
			uploads.push({ id: entryId, name: file.name, progress: 0, status: 'uploading' });

			startUpload(file, currentFolderId, {
				onProgress: (percent) => {
					const entry = uploads.find((u) => u.id === entryId);
					if (entry) entry.progress = percent;
				},
				onSuccess: () => {
					const entry = uploads.find((u) => u.id === entryId);
					if (entry) {
						entry.status = 'done';
						entry.progress = 100;
					}
					// Only the current folder's own listing needs refreshing —
					// an upload started elsewhere and finishing later shouldn't
					// yank the view out from under whatever the user is looking
					// at now, so this deliberately doesn't force-navigate.
					load(currentFolderId);
				},
				onError: (message) => {
					const entry = uploads.find((u) => u.id === entryId);
					if (entry) {
						entry.status = 'error';
						entry.error = message;
					}
				}
			});
		}
	}

	// ScanDialog hands back one already-built PDF File — from here it's a
	// normal upload into the current folder, same as anything picked via
	// "+ Upload" or dropped in, reusing the exact same progress-tracked path.
	function handleScanned(file: File) {
		uploadFiles([file]);
	}

	// The upload panel's "Done"/error rows never went away on their own —
	// there was no button that actually removed a settled entry, just a
	// static status label that happened to be sitting where a dismiss
	// button would go, easy to mistake for one. An entry can only be
	// dismissed once it's settled (done or error): dismissing mid-upload
	// wouldn't stop the transfer, just hide it, so an error partway through
	// would silently vanish instead of surfacing.
	function dismissUpload(id: string) {
		uploads = uploads.filter((u) => u.id !== id);
	}

	function handleFileInputChange(event: Event) {
		const input = event.target as HTMLInputElement;
		if (input.files?.length) uploadFiles(input.files);
		input.value = ''; // allow re-selecting the same file later
	}

	function handleDrop(event: DragEvent) {
		event.preventDefault();
		dragging = false;
		if (!event.dataTransfer) return;
		const { files, folders } = readDrop(event.dataTransfer);
		uploadFiles(files);
		uploadTrees(folders.map((dir) => ({ name: dir.name, read: () => readFolder(dir) })));
	}

	// Created on demand rather than sitting in the markup next to fileInput:
	// webkitdirectory turns an input into a folders-only picker.
	function pickFolder() {
		const input = document.createElement('input');
		input.type = 'file';
		input.webkitdirectory = true;
		input.onchange = () => {
			const { files, folders } = readPicked(input.files ?? []);
			uploadFiles(files);
			uploadTrees(folders.map((tree) => ({ name: tree.name, read: async () => tree })));
		};
		input.click();
	}

	// One folder after the other, so that the limit on parallel uploads
	// (lib/folderUpload.ts) holds for the whole drop.
	async function uploadTrees(sources: { name: string; read: () => Promise<FolderTree> }[]) {
		const parentId = currentFolderId; // the user may navigate away meanwhile
		const queued = sources.map((source) => {
			const id = newUploadId();
			uploads.push({ id, name: source.name, progress: 0, status: 'uploading' });
			return { ...source, id };
		});
		for (const { id, read } of queued) {
			const update = (patch: Partial<UploadEntry>) => {
				const entry = uploads.find((u) => u.id === id);
				if (entry) Object.assign(entry, patch);
			};
			try {
				const { failed, total } = await uploadFolder(
					await read(),
					parentId,
					() => load(currentFolderId),
					({ percent, done, total }) => update({ progress: percent, count: total ? `${done}/${total}` : undefined })
				);
				if (failed.length === 0) update({ status: 'done', progress: 100 });
				else update({ status: 'error', failed, error: $t('fileBrowser.errors.folderIncomplete', { count: failed.length }) });
			} catch (err) {
				update({ status: 'error', error: err instanceof ApiError ? err.message : $t('fileBrowser.errors.couldNotUploadFolder') });
			}
			load(currentFolderId);
		}
	}

	function formatSize(bytes: number): string {
		if (bytes === 0) return '';
		const units = ['B', 'KB', 'MB', 'GB'];
		let value = bytes;
		let unit = 0;
		while (value >= 1024 && unit < units.length - 1) {
			value /= 1024;
			unit++;
		}
		return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
	}

	// No forced locale: the browser's own locale (whatever the visiting
	// device is set to) decides the actual date format, the same way Drive/
	// Nextcloud's own "Last modified" column does — not hardcoded to any
	// one language.
	function formatDate(unixSeconds: number): string {
		return new Date(unixSeconds * 1000).toLocaleDateString(undefined, {
			year: 'numeric',
			month: 'short',
			day: 'numeric'
		});
	}
</script>

<svelte:head>
	<title>Denizen</title>
</svelte:head>

<nav class="breadcrumb">
	{#each breadcrumb as crumb, i (crumb.id ?? 'root')}
		{#if i > 0}<span>/</span>{/if}
		<button onclick={() => goToCrumb(crumb.id)} disabled={i === breadcrumb.length - 1}>
			{crumb.name}
		</button>
	{/each}
</nav>

<!-- Its own full-width row, not sharing space with a title/sort/view —
     giving the search bar the importance Drive gives it: a title here
     would be redundant with the breadcrumb above anyway. -->
<div class="search-bar-row">
	<div class="search-box">
		<svg class="search-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
			<circle cx="11" cy="11" r="6" />
			<path d="m20 20-3.5-3.5" stroke-linecap="round" />
		</svg>
		<input
			bind:this={searchInput}
			type="search"
			placeholder={$t('fileBrowser.searchPlaceholder')}
			bind:value={searchQuery}
			aria-label={$t('fileBrowser.searchAriaLabel')}
		/>
		<button
			class="icon-btn advanced-search-btn"
			class:active={isSearchFilterActive(searchTypeFilter, searchDateFilter, searchOwnerFilter)}
			aria-label={$t('fileBrowser.advancedSearchAriaLabel')}
			onclick={() => (advancedSearchOpen = true)}
		>
			<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
				<path d="M4 7h9M17 7h3M4 12h3M9 12h11M4 17h13M19 17h1" stroke-linecap="round" />
				<circle cx="14" cy="7" r="2" fill="var(--color-bg)" stroke="currentColor" stroke-width="1.5" />
				<circle cx="7" cy="12" r="2" fill="var(--color-bg)" stroke="currentColor" stroke-width="1.5" />
				<circle cx="16" cy="17" r="2" fill="var(--color-bg)" stroke="currentColor" stroke-width="1.5" />
			</svg>
		</button>
	</div>
</div>

<!-- Sort (left) / view toggle (right) — .toolbar's own justify-content:
     space-between already does exactly this with just these two children,
     no extra layout needed now that the title and search box are gone. -->
<!-- Sort — its own row now; the view toggle used to share this row but
     moved below (where "+ Nuovo" used to be), and "+ Nuovo" itself moved
     again from there to the sidebar (routes/+layout.svelte) — see
     lib/newMenu.ts. .toolbar's own justify-content:space-between puts a
     single child like this at the start (left) with nothing to push it
     anywhere else. -->
<div class="toolbar">
	<SortMenu
		fields={[
			{ key: 'name', label: $t('common.name') },
			{ key: 'modified', label: $t('common.modified') },
			{ key: 'size', label: $t('common.size') }
		]}
		bind:sortField
		bind:sortDirection
	/>
</div>

<!-- View toggle — where "+ Nuovo" used to sit. Right-aligned (unlike the
     old row, which had "+ Nuovo" as its only/rightmost child by luck of
     being alone) via .toolbar-actions' own justify-content:flex-end. Not
     gated by currentFolderCanEdit — that only ever applied to the creation
     actions that lived here before, switching views needs no edit right. -->
<div class="toolbar-actions view-toggle-row">
	<div class="view-toggle" role="group" aria-label={$t('fileBrowser.viewGroupLabel')}>
		<button
			class="view-toggle-btn"
			class:active={$viewMode === 'list'}
			aria-label={$t('fileBrowser.listView')}
			aria-pressed={$viewMode === 'list'}
			onclick={() => viewMode.set('list')}
		>
			<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
				<path d="M4 6h16M4 12h16M4 18h16" stroke-linecap="round" />
			</svg>
		</button>
		<button
			class="view-toggle-btn"
			class:active={$viewMode === 'grid'}
			aria-label={$t('fileBrowser.gridView')}
			aria-pressed={$viewMode === 'grid'}
			onclick={() => viewMode.set('grid')}
		>
			<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
				<rect x="4" y="4" width="7" height="7" rx="1.5" />
				<rect x="13" y="4" width="7" height="7" rx="1.5" />
				<rect x="4" y="13" width="7" height="7" rx="1.5" />
				<rect x="13" y="13" width="7" height="7" rx="1.5" />
			</svg>
		</button>
	</div>
</div>

{#if searchResults !== null}
	<p class="hint">
		{$t('fileBrowser.searchResultsHint', { query: searchQuery.trim(), count: (filteredSearchResults ?? []).length })}
	</p>
	{#if isSearchFilterActive(searchTypeFilter, searchDateFilter, searchOwnerFilter)}
		<div class="search-filter-chips">
			{#if searchTypeFilter !== 'any'}
				<button class="chip" onclick={() => (searchTypeFilter = 'any')}>
					{typeFilterLabel(searchTypeFilter)}
					<span aria-hidden="true">✕</span>
				</button>
			{/if}
			{#if searchDateFilter !== 'any'}
				<button class="chip" onclick={() => (searchDateFilter = 'any')}>
					{dateFilterLabel(searchDateFilter)}
					<span aria-hidden="true">✕</span>
				</button>
			{/if}
			{#if searchOwnerFilter !== 'any'}
				<button class="chip" onclick={() => (searchOwnerFilter = 'any')}>
					{ownerFilterLabel(searchOwnerFilter)}
					<span aria-hidden="true">✕</span>
				</button>
			{/if}
			<button class="chip-clear" onclick={clearSearchFilters}>{$t('fileBrowser.clearFilters')}</button>
		</div>
	{/if}
{/if}

{#if selectedIds.size > 0}
	<div class="selection-toolbar" bind:clientHeight={selectionToolbarHeight}>
		<button class="btn icon-btn" aria-label={$t('common.cancel')} onclick={clearSelection}>✕</button>
		<span>{$t('fileBrowser.selection.count', { count: selectedIds.size })}</span>
		<button class="btn" onclick={toggleSelectAll}>
			{selectedIds.size === visibleItems.length
				? $t('fileBrowser.selection.deselectAll')
				: $t('fileBrowser.selection.selectAll')}
		</button>
		<div class="selection-toolbar-actions">
			<button class="btn" onclick={handleBulkDownload} disabled={!selectedItems.some((i) => i.type === 'file')}>
				{$t('common.download')}
			</button>
			<button class="btn" onclick={handleBulkMove} disabled={!selectedItems.every((i) => i.can_edit)}>
				{$t('common.move')}
			</button>
			<button class="btn" onclick={handleBulkShortcut}>
				{$t('common.addShortcut')}
			</button>
			<button class="btn" onclick={handleBulkShare} disabled={!selectedItems.every((i) => i.owned)}>
				{$t('common.share')}
			</button>
			<button class="btn" onclick={handleBulkFavorite}>
				{$t('common.addToFavorites')}
			</button>
			<button
				class="btn danger"
				onclick={handleBulkDelete}
				disabled={!selectedItems.every((i) => i.can_edit)}
			>
				{$t('common.delete')}
			</button>
		</div>
	</div>
{/if}

<input
	bind:this={fileInput}
	type="file"
	multiple
	hidden
	onchange={handleFileInputChange}
/>

{#if uploads.length > 0}
	<div class="card" style="margin-bottom: var(--space-4)">
		{#each uploads as entry (entry.id)}
			<div class="upload-entry">
				<span class="upload-name">{entry.name}</span>
				{#if entry.count}<span class="upload-percent">{entry.count}</span>{/if}
				{#if entry.status === 'uploading'}
					<div class="upload-bar"><div class="upload-bar-fill" style="width: {entry.progress}%"></div></div>
					<span class="upload-percent">{entry.progress}%</span>
				{:else if entry.status === 'done'}
					<span class="upload-status-done">{$t('common.done')}</span>
					<button class="btn icon-btn" aria-label={$t('fileBrowser.dismiss')} onclick={() => dismissUpload(entry.id)}>✕</button>
				{:else}
					<span class="error-text">{entry.error ?? $t('common.failed')}</span>
					<button class="btn icon-btn" aria-label={$t('fileBrowser.dismiss')} onclick={() => dismissUpload(entry.id)}>✕</button>
				{/if}
			</div>
			{#if entry.failed}
				<ul class="upload-failed">
					{#each entry.failed as path}<li>{path}</li>{/each}
				</ul>
			{/if}
		{/each}
	</div>
{/if}

{#if error}
	<p class="error-text">{error}</p>
{/if}
{#if statusMessage}
	<p class="status-text">{statusMessage}</p>
{/if}

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
	class="dropzone"
	ondragover={(e) => {
		// Only files dragged in from the OS are an upload — an item drag
		// inside Denizen (lib/dragMove.ts) must not light up "drop to upload".
		if (!e.dataTransfer?.types.includes('Files')) return;
		e.preventDefault();
		dragging = true;
	}}
	ondragleave={() => (dragging = false)}
	ondrop={handleDrop}
	class:dropzone-active={dragging}
	onpointerdown={startMarquee}
	onpointermove={moveMarquee}
	onpointerup={endMarquee}
	onpointercancel={endMarquee}
>
	{#if dragging}
		<div class="dropzone-overlay" aria-hidden="true">
			<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
				<path d="M12 15V4M8 8l4-4 4 4M5 20h14" stroke-linecap="round" stroke-linejoin="round" />
			</svg>
			<span>{$t('fileBrowser.dropOverlay')}</span>
		</div>
	{/if}
	{#if marqueeActive}
		<div
			class="marquee"
			style:left="{Math.min(marqueeStartX, marqueeCurrentX)}px"
			style:top="{Math.min(marqueeStartY, marqueeCurrentY)}px"
			style:width="{Math.abs(marqueeCurrentX - marqueeStartX)}px"
			style:height="{Math.abs(marqueeCurrentY - marqueeStartY)}px"
		></div>
	{/if}
	{#if loading || (searching && searchResults === null)}
		<SkeletonList />
	{:else if visibleItems.length === 0}
		<div class="empty-state">
			{searchQuery.trim() ? $t('fileBrowser.noSearchMatches', { query: searchQuery }) : $t('fileBrowser.emptyFolder')}
		</div>
	{:else}
		{#snippet rowMenu(item: Item)}
			<div class="row-menu">
				<!-- "Who has access" at a glance — only ever set on an owned
				     item (see Item.shared_with's own comment); hover for the
				     full list, click to jump straight into the dialog that
				     manages it. -->
				{#if item.shared_with && item.shared_with.length > 0}
					<button
						class="shared-badge"
						title={item.shared_with.join(', ')}
						aria-label={$t('dialogs.share.sharedWithBadge', { names: item.shared_with.join(', ') })}
						onpointerdown={(e) => e.stopPropagation()}
						onclick={(e) => handleStartShare(item, e)}
					>
						<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
							<circle cx="6" cy="12" r="2.2" />
							<circle cx="17" cy="6" r="2.2" />
							<circle cx="17" cy="18" r="2.2" />
							<path d="M8 10.8 15 7M8 13.2 15 17" stroke-linecap="round" />
						</svg>
					</button>
				{/if}
				<button
					class="btn icon-btn"
					aria-label={$t('common.actionsFor', { name: item.name })}
					aria-haspopup="true"
					aria-expanded={openMenuFor === item.id}
					onpointerdown={(e) => e.stopPropagation()}
					onclick={(e) => toggleMenu(item.id, e)}
				>
					<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
						<circle cx="12" cy="5" r="1.6" fill="currentColor" />
						<circle cx="12" cy="12" r="1.6" fill="currentColor" />
						<circle cx="12" cy="19" r="1.6" fill="currentColor" />
					</svg>
				</button>
				{#if openMenuFor === item.id}
					<!-- svelte-ignore a11y_no_static_element_interactions -->
					<!-- svelte-ignore a11y_click_events_have_key_events -->
					<div class="menu-backdrop" onclick={closeMenu}></div>
					<!-- svelte-ignore a11y_no_static_element_interactions -->
					<!-- svelte-ignore a11y_interactive_supports_focus -->
					<!-- svelte-ignore a11y_click_events_have_key_events -->
					<div class="dropdown-menu" onclick={(e) => e.stopPropagation()} role="menu">
						<a
							role="menuitem"
							href={itemHref(item.type, item.target_id ?? item.id, currentFolderId)}
							target="_blank"
							rel="noopener"
							onclick={closeMenu}
						>
							<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
								<path d="M14 4h6v6M20 4l-8 8M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" stroke-linecap="round" stroke-linejoin="round" />
							</svg>
							{$t('common.openInNewTab')}
						</a>
						{#if item.type === 'file'}
							<button role="menuitem" onclick={(e) => handleDownload(item, e)}>
								<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
									<path d="M12 4v11M8 11l4 4 4-4M5 19h14" stroke-linecap="round" stroke-linejoin="round" />
								</svg>
								{$t('common.download')}
							</button>
						{/if}
						<button role="menuitem" onclick={(e) => handleToggleFavorite(item, e)}>
							<svg
								width="16"
								height="16"
								viewBox="0 0 24 24"
								fill={item.is_favorite ? 'currentColor' : 'none'}
								stroke="currentColor"
								stroke-width="1.8"
								aria-hidden="true"
							>
								<path d="M12 3.5l2.7 5.9 6.3.7-4.7 4.4 1.3 6.2-5.6-3.2-5.6 3.2 1.3-6.2-4.7-4.4 6.3-.7L12 3.5Z" stroke-linejoin="round" />
							</svg>
							{$t(item.is_favorite ? 'common.removeFromFavorites' : 'common.addToFavorites')}
						</button>
						{#if item.can_edit}
							<button role="menuitem" onclick={(e) => handleRename(item, e)}>
								<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
									<path
										d="M4 20h4L18.5 9.5a1.5 1.5 0 0 0 0-2.1l-1.9-1.9a1.5 1.5 0 0 0-2.1 0L4 16v4Z"
										stroke-linecap="round"
										stroke-linejoin="round"
									/>
									<path d="M13 6.5l4 4" stroke-linecap="round" />
								</svg>
								{$t('common.rename')}
							</button>
							<button role="menuitem" onclick={(e) => handleStartMove(item, e)}>
								<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
									<path
										d="M3 7a1 1 0 0 1 1-1h4l1.5 1.5H20a1 1 0 0 1 1 1V17a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7Z"
										stroke-linecap="round"
										stroke-linejoin="round"
									/>
									<path d="M9 13h6M12 10l3 3-3 3" stroke-linecap="round" stroke-linejoin="round" />
								</svg>
								{$t('common.move')}
							</button>
						{/if}
						<button role="menuitem" onclick={(e) => handleCopy(item, e)}>
							<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
								<rect x="8" y="8" width="12" height="12" rx="2" stroke-linecap="round" stroke-linejoin="round" />
								<path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3" stroke-linecap="round" stroke-linejoin="round" />
							</svg>
							{$t('common.makeACopy')}
						</button>
						<button role="menuitem" onclick={(e) => handleStartShortcut(item, e)}>
							<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
								<path d="M8 16 16 8M10.5 8H16v5.5" stroke-linecap="round" stroke-linejoin="round" />
							</svg>
							{$t('common.addShortcut')}
						</button>
						{#if item.owned && !item.target_id}
							<button role="menuitem" onclick={(e) => handleStartShare(item, e)}>
								<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
									<circle cx="6" cy="12" r="2.2" />
									<circle cx="17" cy="6" r="2.2" />
									<circle cx="17" cy="18" r="2.2" />
									<path d="M8 10.8 15 7M8 13.2 15 17" stroke-linecap="round" />
								</svg>
								{$t('common.share')}
							</button>
							<button role="menuitem" onclick={(e) => handleCopyLink(item, e)}>
								<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
									<path
										d="M9.5 14.5 14.5 9.5M8 12.5l-2 2a3 3 0 0 0 4.24 4.24l2-2M16 11.5l2-2a3 3 0 0 0-4.24-4.24l-2 2"
										stroke-linecap="round"
										stroke-linejoin="round"
									/>
								</svg>
								{$t('common.copyLink')}
							</button>
						{/if}
						{#if item.can_edit}
							<button role="menuitem" class="danger" onclick={(e) => handleDelete(item, e)}>
								<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
									<path
										d="M5 7h14M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M7 7l1 13a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1l1-13"
										stroke-linecap="round"
										stroke-linejoin="round"
									/>
								</svg>
								{$t(item.target_id ? 'common.removeShortcut' : 'common.delete')}
							</button>
						{/if}
						<button class="dropdown-menu-cancel" onclick={closeMenu}>{$t('common.cancel')}</button>
					</div>
				{/if}
			</div>
		{/snippet}

		{#if $viewMode === 'list'}
			<div class="item-list-header">
				<span class="item-icon"></span>
				<button class="sort-header item-name-header" onclick={() => toggleSort('name')}>
					{$t('common.name')}
					{#if sortField === 'name'}<SortArrow direction={sortDirection} />{/if}
				</button>
				<button class="sort-header item-modified" onclick={() => toggleSort('modified')}>
					{$t('common.modified')}
					{#if sortField === 'modified'}<SortArrow direction={sortDirection} />{/if}
				</button>
				<button class="sort-header item-size" onclick={() => toggleSort('size')}>
					{$t('common.size')}
					{#if sortField === 'size'}<SortArrow direction={sortDirection} />{/if}
				</button>
				<span class="row-menu"></span>
			</div>
			<div
				class="item-list"
				class:has-selection={selectedIds.size > 0}
				style:padding-bottom={listPaddingBottom}
			>
				{#each visibleItems as item (item.id)}
				<!-- svelte-ignore a11y_no_static_element_interactions -->
				<div
					class="item-row"
					class:item-row-selected={selectedIds.has(item.id)}
					data-item-id={item.id}
					role="button"
					tabindex="0"
					draggable={canDragMove && item.can_edit}
					ondragstart={(e) => handleDragStart(item, e)}
					ondragend={endDrag}
					use:dropTarget={{
						folderId: item.id,
						folderName: item.name,
						enabled: item.type === 'folder' && !item.target_id && item.can_edit
					}}
					onpointerdown={(e) => startLongPress(item.id, e)}
					onpointerup={cancelLongPress}
					onpointerleave={cancelLongPress}
					onpointercancel={cancelLongPress}
					onpointermove={cancelLongPress}
					oncontextmenu={(e) => e.preventDefault()}
					onclick={(e) => handleRowClick(item, e)}
					ondblclick={() => handleItemDblClick(item)}
					onkeydown={(e) => {
						if (e.defaultPrevented) return; // the Enter shortcut already handled it
						if (e.key === 'Enter' || e.key === ' ') {
							e.preventDefault();
							handleItemActivate(item);
						}
					}}
				>
					<span class="item-icon">
						<input
							type="checkbox"
							class="row-checkbox"
							checked={selectedIds.has(item.id)}
							aria-label={$t('fileBrowser.selection.selectAriaLabel', { name: item.name })}
							onpointerdown={(e) => e.stopPropagation()}
							onclick={(e) => toggleSelect(item.id, e)}
						/>
						<span class="icon-wrap">
							<FileIcon type={item.type} name={item.name} mimeType={item.mime_type} />
							{#if item.target_id}
								<span class="shortcut-badge" aria-hidden="true">
									<svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" aria-hidden="true">
										<path d="M8 16 16 8M10.5 8H16v5.5" stroke-linecap="round" stroke-linejoin="round" />
									</svg>
								</span>
							{/if}
						</span>
					</span>
					<span class="item-name">{item.name}</span>
					<span class="item-modified">{formatDate(item.updated_at)}</span>
					<span class="item-size">{formatSize(item.size_bytes)}</span>
					{@render rowMenu(item)}
				</div>
				{/each}
			</div>
		{:else}
			<div
				class="item-grid"
				class:has-selection={selectedIds.size > 0}
				style:padding-bottom={listPaddingBottom}
			>
				{#each visibleItems as item (item.id)}
					<!-- svelte-ignore a11y_no_static_element_interactions -->
					<div
						class="item-tile"
						class:item-row-selected={selectedIds.has(item.id)}
						data-item-id={item.id}
						draggable={canDragMove && item.can_edit}
						ondragstart={(e) => handleDragStart(item, e)}
						ondragend={endDrag}
						use:dropTarget={{
							folderId: item.id,
							folderName: item.name,
							enabled: item.type === 'folder' && !item.target_id && item.can_edit
						}}
					>
						<input
							type="checkbox"
							class="row-checkbox tile-checkbox"
							checked={selectedIds.has(item.id)}
							aria-label={$t('fileBrowser.selection.selectAriaLabel', { name: item.name })}
							onclick={(e) => toggleSelect(item.id, e)}
						/>
						{@render rowMenu(item)}
						<button
							class="item-tile-main"
							onpointerdown={(e) => startLongPress(item.id, e)}
							onpointerup={cancelLongPress}
							onpointerleave={cancelLongPress}
							onpointercancel={cancelLongPress}
							onpointermove={cancelLongPress}
							oncontextmenu={(e) => e.preventDefault()}
							onclick={(e) => handleRowClick(item, e)}
							ondblclick={() => handleItemDblClick(item)}
						>
							<span class="icon-wrap">
								<Thumbnail id={item.id} type={item.type} name={item.name} mimeType={item.mime_type} />
								{#if item.target_id}
									<span class="shortcut-badge" aria-hidden="true">
										<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" aria-hidden="true">
											<path d="M8 16 16 8M10.5 8H16v5.5" stroke-linecap="round" stroke-linejoin="round" />
										</svg>
									</span>
								{/if}
							</span>
							<span class="item-tile-name">{item.name}</span>
							{#if item.type === 'file'}
								<span class="item-tile-size">{formatSize(item.size_bytes)}</span>
							{/if}
						</button>
					</div>
				{/each}
			</div>
		{/if}
	{/if}
</div>

{#if currentFolderCanEdit && selectedIds.size === 0}
	<button
		class="fab"
		bind:clientHeight={fabHeight}
		aria-label={$t('fileBrowser.addAriaLabel')}
		aria-haspopup="true"
		aria-expanded={fabMenuOpen}
		onclick={(e) => {
			e.stopPropagation();
			fabMenuOpen = !fabMenuOpen;
		}}
	>
		<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true">
			<path d="M12 5v14M5 12h14" stroke-linecap="round" />
		</svg>
	</button>
{/if}
{#if fabMenuOpen}
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<div class="menu-backdrop" onclick={() => (fabMenuOpen = false)}></div>
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<!-- svelte-ignore a11y_interactive_supports_focus -->
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<div class="dropdown-menu fab-menu" onclick={(e) => e.stopPropagation()} role="menu">
		<button
			role="menuitem"
			onclick={() => {
				fabMenuOpen = false;
				fileInput.click();
			}}
		>
			<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
				<path d="M12 15V4M8 8l4-4 4 4M5 20h14" stroke-linecap="round" stroke-linejoin="round" />
			</svg>
			{$t('fileBrowser.uploadFilesPlain')}
		</button>
		<button
			role="menuitem"
			onclick={() => {
				fabMenuOpen = false;
				pickFolder();
			}}
		>
			<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
				<path
					d="M4 6a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6Z"
					stroke-linejoin="round"
				/>
				<path d="M12 16v-5M10 13l2-2 2 2" stroke-linecap="round" stroke-linejoin="round" />
			</svg>
			{$t('fileBrowser.uploadFolderPlain')}
		</button>
		<button
			role="menuitem"
			onclick={() => {
				fabMenuOpen = false;
				scanOpen = true;
			}}
		>
			<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
				<path d="M8 7l1.2-2h5.6L16 7h3a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h3Z" stroke-linejoin="round" />
				<circle cx="12" cy="13.5" r="3.2" />
			</svg>
			{$t('fileBrowser.scanPlain')}
		</button>
		<button
			role="menuitem"
			onclick={() => {
				fabMenuOpen = false;
				handleNewFolder();
			}}
		>
			<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
				<path
					d="M4 6a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6Z"
					stroke-linejoin="round"
				/>
				<path d="M12 11v4M10 13h4" stroke-linecap="round" />
			</svg>
			{$t('fileBrowser.newFolderPlain')}
		</button>
		{#each ['docx', 'xlsx', 'pptx'] as const as ext}
			<button
				role="menuitem"
				onclick={() => {
					fabMenuOpen = false;
					handleNewBlankDocument(ext);
				}}
			>
				<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
					<path d="M7 3h7l4 4v13a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" stroke-linejoin="round" />
					<path d="M14 3v4h4" stroke-linejoin="round" />
				</svg>
				{$t(BLANK_DOCUMENT_MENU_LABEL_KEYS[ext])}
			</button>
		{/each}
		<button class="dropdown-menu-cancel" onclick={() => (fabMenuOpen = false)}>{$t('common.cancel')}</button>
	</div>
{/if}

<ShareDialog bind:item={sharingItem} />
<BulkShareDialog bind:items={sharingItems} />
<MoveDialog
	bind:items={movingItems}
	mode={moveDialogMode}
	onMoved={() => {
		clearSelection();
		load(currentFolderId);
	}}
/>
<ScanDialog bind:open={scanOpen} onScanned={handleScanned} />
<AdvancedSearchDialog
	bind:open={advancedSearchOpen}
	bind:typeFilter={searchTypeFilter}
	bind:dateFilter={searchDateFilter}
	bind:ownerFilter={searchOwnerFilter}
/>
