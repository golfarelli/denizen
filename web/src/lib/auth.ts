import { writable } from 'svelte/store';

// Both tokens are kept in localStorage rather than the access-token-in-memory
// + refresh-token-in-an-httpOnly-cookie split noted as the eventual hardening
// target in docs/ARCHITECTURE.md — the backend currently hands back both
// tokens in the JSON body, not a cookie, so this is the straightforward
// client-side counterpart to that as-built API shape, not the final design.
export interface AuthState {
	accessToken: string;
	refreshToken: string;
}

const STORAGE_KEY = 'denizen.auth';

function parse(raw: string | null): AuthState | null {
	if (!raw) return null;
	try {
		return JSON.parse(raw) as AuthState;
	} catch {
		return null;
	}
}

/** Reads the tokens straight from localStorage, bypassing the in-memory
 * store — another tab may have rotated them since this tab last looked. */
export function readStoredAuth(): AuthState | null {
	if (typeof localStorage === 'undefined') return null;
	return parse(localStorage.getItem(STORAGE_KEY));
}

export const auth = writable<AuthState | null>(readStoredAuth());

// Writes to localStorage happen only in setAuth/clearAuth below (never from
// a store subscription): the `storage` listener must be able to update the
// store from another tab's write without echoing it back, or two tabs would
// ping-pong the same value forever.
export function setAuth(state: AuthState) {
	if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
	auth.set(state);
}

export function clearAuth() {
	if (typeof localStorage !== 'undefined') localStorage.removeItem(STORAGE_KEY);
	auth.set(null);
}

// Mirror another tab's login/rotation/logout into this tab's store. `storage`
// only fires in *other* tabs, and we only set the store here, so no loop.
if (typeof window !== 'undefined') {
	window.addEventListener('storage', (e) => {
		if (e.key === STORAGE_KEY || e.key === null) auth.set(readStoredAuth());
	});
}
