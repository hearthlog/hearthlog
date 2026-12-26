/**
 * Whether the page counts as in front of the person: the tab is visible. Sync, realtime and the Access probe run only
 * while it is.
 */

export function pageVisible(): boolean {
    return typeof document === 'undefined' || document.visibilityState === 'visible';
}

/** Calls `handler` when `pageVisible()` may have changed. */
export function onPageVisibilityChange(handler: () => void): () => void {
    if (typeof window === 'undefined') return () => {};
    const listener = () => handler();
    document.addEventListener('visibilitychange', listener);
    return () => document.removeEventListener('visibilitychange', listener);
}
