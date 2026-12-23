// Keyboard shortcuts of the file browser: the list shown in the shortcuts
// dialog and the pure key matching share this file, so a label/key can never
// drift from what is actually handled. Modelled on Google Drive. Handling
// (what a match *does*) stays in routes/+page.svelte, which owns the items.

export type ShortcutId =
	| 'help'
	| 'search'
	| 'up'
	| 'down'
	| 'left'
	| 'right'
	| 'open'
	| 'openNewTab'
	| 'rename'
	| 'delete'
	| 'move'
	| 'share'
	| 'favorite'
	| 'chord' // Alt+C, the first half of the two-key sequences below
	| 'newFolder'
	| 'upload'
	| 'clear';

export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

export const CHORD_TIMEOUT_MS = 1500;

// The dialog's rows. `keys` are alternatives; inside one, ' ' separates the
// steps of a sequence and '+' the keys pressed together. "Mod" is Ctrl, or Cmd
// on macOS; "Alt" is Option there (see formatKey).
export const SHORTCUTS: { labelKey: string; keys: string[] }[] = [
	{ labelKey: 'shortcuts.help', keys: ['Mod+/', '?'] },
	{ labelKey: 'shortcuts.search', keys: ['/'] },
	{ labelKey: 'shortcuts.moveSelection', keys: ['Up', 'Down'] },
	{ labelKey: 'shortcuts.moveSelectionGrid', keys: ['Left', 'Right'] },
	{ labelKey: 'shortcuts.extendSelection', keys: ['Shift+Up', 'Shift+Down'] },
	{ labelKey: 'shortcuts.selectAll', keys: ['Mod+A'] },
	{ labelKey: 'shortcuts.clearSelection', keys: ['Esc'] },
	{ labelKey: 'shortcuts.open', keys: ['Enter'] },
	{ labelKey: 'shortcuts.openNewTab', keys: ['Mod+Enter'] },
	{ labelKey: 'shortcuts.rename', keys: ['F2'] },
	{ labelKey: 'shortcuts.delete', keys: ['Delete'] },
	{ labelKey: 'shortcuts.move', keys: ['Mod+Alt+M'] },
	{ labelKey: 'shortcuts.share', keys: ['Mod+Alt+A'] },
	{ labelKey: 'shortcuts.favorite', keys: ['Mod+Alt+S'] },
	{ labelKey: 'shortcuts.newFolder', keys: ['Alt+C F'] },
	{ labelKey: 'shortcuts.upload', keys: ['Alt+C U'] }
];

const KEY_SYMBOLS: Record<string, string> = { Up: '↑', Down: '↓', Left: '←', Right: '→' };

export function formatKey(key: string, mac = IS_MAC): string {
	if (key === 'Mod') return mac ? 'Cmd' : 'Ctrl';
	if (key === 'Alt') return mac ? 'Option' : 'Alt';
	return KEY_SYMBOLS[key] ?? key;
}

export function isTypingTarget(target: EventTarget | null): boolean {
	return (
		target instanceof HTMLElement &&
		// Focus lingers for a moment on the field of a dialog that just closed.
		!target.closest('dialog:not([open])') &&
		(target.isContentEditable ||
			target.matches('textarea, select, input:not([type=checkbox], [type=radio], [type=button], [type=submit], [type=file], [type=range])'))
	);
}

// True when a shortcut must stay out of the way: someone is typing, a native
// <dialog> or a .dropdown-menu is open (Esc and the keys belong to it), or
// something already handled the event.
export function shortcutsBlocked(e: KeyboardEvent): boolean {
	return (
		e.defaultPrevented ||
		e.isComposing ||
		isTypingTarget(e.target) ||
		document.querySelector('dialog[open], .dropdown-menu') !== null
	);
}

// Matches one keydown. `afterChord`: Alt+C was pressed within CHORD_TIMEOUT_MS,
// so only the sequence's second key can match.
//
// Letters match on event.key or event.code: Option (macOS) and AltGr
// (Windows reports it as Ctrl+Alt) can change event.key to another character.
// "/" and "?" are matched on event.key and shift is not rejected: on an Italian
// keyboard they are Shift+7 and Shift+'.
export function matchShortcut(e: KeyboardEvent, mac: boolean, afterChord: boolean): ShortcutId | null {
	const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
	const bare = !e.ctrlKey && !e.metaKey && !e.altKey;
	const letter = (l: string) => e.key.toLowerCase() === l || e.code === `Key${l.toUpperCase()}`;

	if (afterChord) {
		if (!bare || e.shiftKey) return null;
		return letter('f') ? 'newFolder' : letter('u') ? 'upload' : null;
	}
	if (e.key === '/') return mod && !e.altKey ? 'help' : bare ? 'search' : null;
	if (e.key === '?') return bare ? 'help' : null;
	if (e.shiftKey && !bare) return null;
	if (mod && e.altKey) return letter('m') ? 'move' : letter('a') ? 'share' : letter('s') ? 'favorite' : null;
	if (e.altKey && !e.ctrlKey && !e.metaKey) return letter('c') ? 'chord' : null;
	if (mod) return e.key === 'Enter' ? 'openNewTab' : null;
	if (!bare) return null;
	switch (e.key) {
		case 'ArrowUp':
			return 'up';
		case 'ArrowDown':
			return 'down';
		case 'ArrowLeft':
			return 'left';
		case 'ArrowRight':
			return 'right';
		case 'Enter':
			return e.shiftKey ? null : 'open';
		case 'F2':
			return 'rename';
		case 'Delete':
			return 'delete';
		case 'Escape':
			return 'clear';
	}
	return null;
}
