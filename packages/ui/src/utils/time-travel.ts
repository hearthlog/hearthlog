import { animate, motion, motionAllowed, pageSurfaces } from './motion.js';

let last = -Infinity;
let moving: Animation[] = [];
let revision = 0;

/** Time changes keep the header still. Endless navigators opt out at the caller.
 * Legacy time travel: a month or day change moves the page's content 16px against the direction of time while it
 * cross-fades (the View Transitions API; styles in recipes.css). Without the API, or under reduced motion, the
 * change just happens.
 */
export function timeTravel(direction: -1 | 1, update: () => void | Promise<void>): void | Promise<void> {
    if (typeof document !== 'undefined' && document.documentElement.hasAttribute('data-stor-motion')) {
        const now = performance.now();
        const continuous = now - last < motion.time;
        last = now;
        const id = ++revision;
        for (const animation of moving) animation.cancel();
        moving = [];
        const result = update();
        if (!continuous && motionAllowed()) void Promise.resolve(result).then(() => {
            if (id !== revision || !motionAllowed()) return;
            moving = pageSurfaces().map(node => animate(node, [
                { translate: `${6 * direction}px 0`, opacity: .8 }, { translate: '0 0', opacity: 1 },
            ], motion.time));
        }, () => {});
        return result;
    }
    const start = typeof document !== 'undefined' ? document.startViewTransition?.bind(document) : undefined;
    if (!start || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return update();
    const root = document.documentElement;
    root.dataset.timeDirection = direction > 0 ? 'forward' : 'back';
    const transition = start(async () => {
        await update();
    });
    const clear = () => delete root.dataset.timeDirection;
    void transition.finished.then(clear, clear);
}
