/**
 * When a waiting app version may replace the running page without anyone asking.
 *
 * Two moments are safe: a page change, which throws the old page away anyway, and a page nobody is looking at or
 * using. Both wait for work that a reload would lose.
 */

/** A hidden page counts as left alone after this long. */
export const HIDDEN_MS = 60_000;
/** A visible page behind another window may still be read, so it has to be untouched for longer. */
export const UNFOCUSED_MS = 5 * 60_000;
/** Work made of several requests has short gaps; a page is quiet only after this long without any. */
export const SETTLE_MS = 10_000;
/** After an update that left the same version running, wait this long before trying again without being asked. */
export const RETRY_MS = 10 * 60_000;

export interface PageActivity {
    now: number;
    hidden: boolean;
    focused: boolean;
    /** Last pointer, key, wheel or visibility change. */
    lastActiveAt: number;
}

export interface PageWork {
    now: number;
    /** Requests that write, in flight now. */
    writes: number;
    lastWriteAt: number;
    /** Local changes going up to Ledger. */
    uploading: boolean;
    dialogOpen: boolean;
    mediaPlaying: boolean;
}

export interface UpdateAttempt {
    version: string;
    at: number;
}

/** Work a page change would interrupt. */
export function blocksPageChange(work: PageWork): boolean {
    return work.writes > 0
        || work.now - work.lastWriteAt < SETTLE_MS
        || work.uploading
        || work.dialogOpen
        || work.mediaPlaying;
}

export function leftAlone({ now, hidden, focused, lastActiveAt }: PageActivity): boolean {
    if (hidden) return now - lastActiveAt >= HIDDEN_MS;
    return !focused && now - lastActiveAt >= UNFOCUSED_MS;
}

/** True when an update from this version was just tried and the same version came back: a stale copy, not a new one. */
export function recentlyTried(attempt: UpdateAttempt | null, version: string, now: number): boolean {
    return attempt?.version === version && now - attempt.at < RETRY_MS;
}
