import { animate, motion, motionAllowed, pageSurfaces } from '@hearthlog/ui/utils/motion.js';

let arrivals: Animation[] = [];
let lastArrival = -Infinity;
const headerParts = () => [...document.querySelectorAll<HTMLElement>(
    '.stor-page-head .stor-page-header-condensed, .stor-page-head .stor-toolbar, .stor-page-head .stor-sidebar-owned-tabs'
)].filter(node => node.offsetWidth && !node.querySelector('[data-month-navigation]'));

export const headerText = () => headerParts().map(node => node.textContent);

export function cancelArrival(): void {
    for (const animation of arrivals) animation.cancel();
    arrivals = [];
}

/** The router has already committed. No snapshot or outgoing delay. */
export function arrive(direction: number, header: (string | null)[]): void {
    const interrupted = performance.now() - lastArrival < motion.arrive;
    cancelArrival();
    if (!motionAllowed()) return;
    lastArrival = performance.now();
    const duration = interrupted ? motion.interrupt : motion.arrive;
    const distance = direction * (interrupted ? 3 : 6);
    for (const surface of pageSurfaces()) {
        arrivals.push(animate(surface, [
            { translate: `0 ${distance}px`, opacity: interrupted ? .92 : .81, '--stor-tile-radius': '0px' },
            { translate: '0 0', opacity: 1, '--stor-tile-radius': '8px' },
        ], duration));
    }
    for (const [i, node] of headerParts().entries()) {
        if (header[i] !== node.textContent) arrivals.push(animate(node, [
            { translate: '0 ' + direction * 3 + 'px', opacity: .85 }, { translate: '0 0', opacity: 1 },
        ], duration));
    }
    if (interrupted) return;
    const main = document.querySelector<HTMLElement>('[data-stor-main]');
    if (!main) return;
    const area = main.getBoundingClientRect();
    const link = document.querySelector('[data-nav-link][aria-current="page"]')?.getBoundingClientRect();
    const glow = document.createElement('div');
    glow.className = 'stor-arrival-light';
    glow.setAttribute('aria-hidden', 'true');
    Object.assign(glow.style, { left: area.left + 'px', top: area.top + 'px', width: area.width + 'px', height: area.height + 'px' });
    glow.style.setProperty('--arrival-y', (link?.height ? link.y + link.height / 2 - area.top : 0) + 'px');
    document.body.appendChild(glow);
    arrivals.push(animate(glow, [{ opacity: .8 }, { opacity: 0 }], duration, () => glow.remove()));
}
