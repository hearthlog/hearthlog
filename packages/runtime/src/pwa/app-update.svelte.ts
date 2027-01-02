import { version } from '$app/env';
import { updated } from '$app/state';
import { onShellEvent } from '../native/shell.js';
import { syncStatus } from '../store/sync.svelte.js';
import { pendingWrites, trackUploads } from './pending-writes.js';
import { blocksPageChange, justArrived, leftAlone, recentlyTried, wasAway, type UpdateAttempt } from './update-policy.js';

const ATTEMPT_KEY = 'stor:app-update';
/** How long to wait for the offline copy of the new version before offering it anyway. */
const WORKER_WAIT_MS = 30_000;
const QUIET_CHECK_MS = 15_000;
const ARRIVAL_CHECK_MS = 500;
/** The assets can go live a moment after Ledger restarts. */
const RECONNECT_RECHECK_MS = 30_000;
const TOUCH_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;
/** Overlays that are open; one on its way out still has the attribute `data-state="closed"`. */
const OPEN_LAYERS = ['dialog', 'alertdialog', 'menu'].map((role) => `[role="${role}"]:not([data-state="closed"])`).join();

const state = $state({ ready: false });

/** A newer version is deployed and its files are here: the next load runs it. */
export const appUpdate = {
    get ready() { return state.ready; },
};

let lastActiveAt = Date.now();
let arrivedAt = Date.now();
let touched = false;
const editedFields = new Set<Element>();

function readAttempt(): UpdateAttempt | null {
    try {
        return JSON.parse(sessionStorage.getItem(ATTEMPT_KEY) ?? 'null') as UpdateAttempt | null;
    } catch {
        return null;
    }
}

/**
 * A page change waits while something plays, or has just ended: a queue then opens the next video, and a reload would
 * lose its permission to play. A page left alone also keeps a paused video where it is. Hover previews are hidden from
 * assistive technology and never count.
 */
function mediaInUse(moment: 'page-change' | 'left-alone'): boolean {
    if (document.fullscreenElement || document.pictureInPictureElement) return true;
    return [...document.querySelectorAll<HTMLMediaElement>('video, audio')].some((media) =>
        !media.closest('[aria-hidden="true"]')
        && (!media.paused || media.ended || (moment === 'left-alone' && media.currentTime > 0)));
}

function pageWork(moment: 'page-change' | 'left-alone') {
    return {
        now: Date.now(),
        writes: pendingWrites.count,
        lastWriteAt: pendingWrites.lastEndedAt,
        uploading: syncStatus.isSyncing && syncStatus.pendingUploads > 0,
        dialogOpen: document.querySelector(OPEN_LAYERS) !== null,
        mediaPlaying: mediaInUse(moment),
    };
}

/** Something typed into a field that is still on the page. A search box is not work. */
function hasEditedField(): boolean {
    for (const field of editedFields) {
        if (!field.isConnected) editedFields.delete(field);
    }
    return editedFields.size > 0;
}

/**
 * Asks the page's own leave guards (`beforeNavigate`, `beforeunload`) as closing the window would, without a prompt:
 * a guard that asks "Leave without saving?" gets "no" and cancels, which is the answer needed here.
 */
function guardsAllowLeaving(): boolean {
    const confirm = window.confirm;
    window.confirm = () => false;
    try {
        return window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    } finally {
        window.confirm = confirm;
    }
}

function mayApply(): boolean {
    return state.ready && navigator.onLine && !recentlyTried(readAttempt(), version, Date.now());
}

/** Loads the new version now, at the current address. */
export function applyAppUpdate(): void {
    try {
        sessionStorage.setItem(ATTEMPT_KEY, JSON.stringify({ version, at: Date.now() } satisfies UpdateAttempt));
    } catch {
        // Without session storage a stale copy cannot be told from a new one; the reload itself still works.
    }
    window.location.reload();
}

/**
 * Call from `onNavigate`, which runs once every leave guard has agreed and the address has changed. True means the
 * page is reloading at the new address, so the navigation must not finish in the old version.
 */
export function updateOnPageChange(from: URL, to: URL): boolean {
    if (from.pathname === to.pathname || !mayApply() || blocksPageChange(pageWork('page-change'))) return false;
    applyAppUpdate();
    return true;
}

function pageLeftAlone(): boolean {
    return leftAlone({ now: Date.now(), hidden: document.hidden, focused: document.hasFocus(), lastActiveAt });
}

function pageJustArrived(): boolean {
    return !document.hidden && justArrived({ now: Date.now(), arrivedAt, touched });
}

function updateWhenUnused(): void {
    if (!mayApply() || !(pageJustArrived() || pageLeftAlone())) return;
    if (blocksPageChange(pageWork('left-alone')) || hasEditedField() || !guardsAllowLeaving()) return;
    applyAppUpdate();
}

/** One whole check-and-update for the Mac app, which stops the page's timers while its window is covered. */
async function updateInBackground(): Promise<void> {
    if (!pageLeftAlone() || !navigator.onLine || !await updated.check()) return;
    const deadline = Date.now() + WORKER_WAIT_MS + 5_000;
    while (!state.ready && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 250));
    updateWhenUnused();
}

/** Fetches the new service worker and waits until its files are cached, so the reload is instant and works offline. */
async function prepareUpdate(): Promise<void> {
    const registration = await navigator.serviceWorker?.getRegistration();
    await registration?.update();
    const worker = registration?.installing ?? registration?.waiting;
    if (!worker) return;
    await new Promise<void>((resolve) => {
        const settle = () => { if (worker.state === 'activated' || worker.state === 'redundant') resolve(); };
        worker.addEventListener('statechange', settle);
        settle();
    });
}

/**
 * Watches for a new deployment. SvelteKit compares the deployed version when the window gains focus, becomes visible
 * and on a timer; this adds opening the app, coming back online, the Mac or iOS app waking, and Ledger's connection
 * returning, which a deployment itself causes.
 */
export function startAppUpdates(): () => void {
    const cleanups: Array<() => void> = [trackUploads()];
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let stopped = false;
    const later = (run: () => void, delay: number) => {
        const timer = setTimeout(() => { timers.delete(timer); run(); }, delay);
        timers.add(timer);
    };
    const listen = (target: EventTarget, type: string, handler: (event: Event) => void) => {
        const options = { capture: true, passive: true };
        target.addEventListener(type, handler, options);
        cleanups.push(() => target.removeEventListener(type, handler, options));
    };
    const check = () => { if (navigator.onLine) void updated.check(); };
    const active = () => { lastActiveAt = Date.now(); };

    // The first seconds after opening the app or coming back: look often, as the new version may be ready any moment.
    let arrival: ReturnType<typeof setInterval> | undefined;
    const arrive = () => {
        arrivedAt = Date.now();
        touched = false;
        clearInterval(arrival);
        arrival = setInterval(() => {
            if (pageJustArrived()) updateWhenUnused();
            else clearInterval(arrival);
        }, ARRIVAL_CHECK_MS);
    };
    cleanups.push(() => clearInterval(arrival));

    for (const type of TOUCH_EVENTS) listen(window, type, () => { active(); touched = true; });
    listen(window, 'focus', active);
    let hiddenAt: number | null = null;
    listen(document, 'visibilitychange', () => {
        active();
        if (document.hidden) {
            hiddenAt = Date.now();
            return;
        }
        if (wasAway(hiddenAt, Date.now())) {
            arrive();
            updateWhenUnused();
        }
        hiddenAt = null;
    });
    arrive();
    check();
    listen(window, 'online', check);
    listen(document, 'input', ({ target }) => {
        if (target instanceof HTMLInputElement && ['search', 'range', 'checkbox', 'radio'].includes(target.type)) return;
        if (target instanceof Element) editedFields.add(target);
    });
    cleanups.push(onShellEvent((event) => {
        if (event.type === 'resume') check();
        else if (event.type === 'background') event.waitUntil(updateInBackground());
    }));

    const quiet = setInterval(updateWhenUnused, QUIET_CHECK_MS);
    cleanups.push(() => clearInterval(quiet));

    let connected: boolean | null = null;
    cleanups.push($effect.root(() => {
        $effect(() => {
            const reachable = syncStatus.isLedgerReachable;
            if (reachable && connected === false) {
                check();
                later(check, RECONNECT_RECHECK_MS);
            }
            if (reachable !== null) connected = reachable;
        });
        $effect(() => {
            if (!updated.current) return;
            const ready = () => { if (!stopped) state.ready = true; };
            later(ready, WORKER_WAIT_MS);
            void prepareUpdate().catch(() => undefined).then(ready);
        });
    }));

    return () => {
        stopped = true;
        cleanups.forEach((cleanup) => cleanup());
        timers.forEach((timer) => clearTimeout(timer));
    };
}
