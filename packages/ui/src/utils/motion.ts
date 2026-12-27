/** Shared timings in milliseconds. Use a single animation on the live destination. */
export const motion = {
    arrive: 175, interrupt: 119, pill: 185, time: 165, fold: 215, unfold: 255,
    expand: 255, return: 190, picker: 210, dismiss: 155, fade: 90,
    ease: 'cubic-bezier(.18,.76,.22,1)',
};

export function motionAllowed(): boolean {
    return typeof document !== 'undefined' && document.documentElement.hasAttribute('data-stor-motion')
        && typeof Element.prototype.animate === 'function' && !matchMedia('(prefers-reduced-motion: reduce)').matches;
}

const running = new Set<Animation>();

export function animate(node: Element, frames: Keyframe[], duration: number, done?: () => void): Animation {
    const animation = node.animate(frames, { duration, easing: motion.ease });
    running.add(animation);
    const cleanup = () => { running.delete(animation); done?.(); };
    void animation.finished.then(cleanup, cleanup);
    return animation;
}

export function stopMotion(): void {
    for (const animation of running) animation.cancel();
    running.clear();
}

type Rect = Pick<DOMRect, 'x' | 'y' | 'width' | 'height'>;
export function pillMotion(node: HTMLElement, from: Rect, to: Rect, vertical = false): Animation {
    const delta = vertical ? to.y - from.y : to.x - from.x;
    const stretch = Math.min(16, Math.abs(delta) * .24);
    const frames = [0, .25, .5, .75, 1].map(t => {
        const extra = stretch * Math.sin(t * Math.PI);
        const dx = vertical ? 0 : extra;
        const dy = vertical ? extra : 0;
        const x = from.x + (to.x - from.x) * t - dx / 2;
        const y = from.y + (to.y - from.y) * t - dy / 2;
        return {
            transform: `translate(${x}px, ${y}px)`,
            width: `${from.width + (to.width - from.width) * t + dx}px`,
            height: `${from.height + (to.height - from.height) * t + dy}px`,
        };
    });
    return animate(node, frames, motion.pill);
}

/** Leave sticky controls and fixed overlays out of the moving layer. */
export function pageSurfaces(): HTMLElement[] {
    const main = document.querySelector<HTMLElement>('[data-stor-main]');
    if (!main) return [];
    const sheets = [...main.querySelectorAll<HTMLElement>('.stor-page-sheet,[data-motion-page]')];
    if (sheets.length) return sheets;
    const panels = [...main.querySelectorAll<HTMLElement>(':scope > * > section[aria-label], :scope > section[aria-label], :scope > .stor-page > :not(.stor-page-header, .stor-mobile-action, .stor-dock-place)')];
    return panels
        .filter(el => el.offsetHeight && !['fixed', 'sticky', 'absolute'].includes(getComputedStyle(el).position)).slice(0, 3);
}
