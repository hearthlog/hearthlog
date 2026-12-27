import { tick } from 'svelte';
import { animate, motion, motionAllowed } from '@hearthlog/ui/utils/motion.js';

let folding: Animation[] = [];
let revision = 0;

export function stopFold(): void {
    revision++;
    for (const animation of folding) animation.cancel();
    folding = [];
    delete document.documentElement.dataset.sidebarFolding;
}

function parts(side: HTMLElement) {
    const nodes = new Map<string, HTMLElement>();
    for (const link of side.querySelectorAll<HTMLElement>('[data-nav-link]')) {
        const key = link.getAttribute('href');
        const icon = link.querySelector<HTMLElement>('svg');
        const label = link.querySelector<HTMLElement>('[data-nav-label]');
        if (icon) nodes.set('icon:' + key, icon);
        if (label) nodes.set('label:' + key, label);
        if (link.matches('[aria-current="page"]')) nodes.set('selection', link);
    }
    for (const selector of ['[data-stor-brand]', '[aria-keyshortcuts="["]']) {
        const node = side.querySelector<HTMLElement>(selector);
        if (node) nodes.set(selector, node);
    }
    return nodes;
}

/** Measure both layouts once. Keep the nav at its final width during the fold so
 * flex alignment cannot move the labels a second time as the page inset changes. */
export async function foldSidebar(collapsing: boolean, update: () => void): Promise<void> {
    const side = document.querySelector<HTMLElement>('[data-testid="desktop-sidebar"]');
    const root = document.querySelector<HTMLElement>('[data-stor-root]');
    const nav = side?.querySelector('nav');
    if (!side || !root || !nav || !motionAllowed() || !side.offsetWidth) { update(); return; }
    const before = new Map<string, DOMRect>();
    for (const [key, node] of parts(side)) before.set(key, node.getBoundingClientRect());
    const indicator = nav.querySelector<HTMLElement>('.stor-nav-indicator');
    if (indicator?.offsetWidth) before.set('selection', indicator.getBoundingClientRect());
    const width = side.getBoundingClientRect().width;
    stopFold();
    const id = revision;
    document.documentElement.dataset.sidebarFolding = '';
    update();
    await tick();
    if (revision !== id) return;
    if (!motionAllowed() || !side.isConnected) { stopFold(); return; }
    const end = side.offsetWidth;
    // Shorten a reversal to the remaining distance so repeated toggles cannot queue.
    const expanded = parseFloat(getComputedStyle(root).getPropertyValue('--stor-sidebar-width')) || 224;
    const distance = Math.min(1, Math.abs(end - width) / Math.max(1, expanded - 80));
    const duration = (collapsing ? motion.fold : motion.unfold) * Math.max(.35, Math.sqrt(distance));
    const after = parts(side);
    const rects = new Map([...after].map(([key, node]) => [key, node.getBoundingClientRect()]));
    const header = side.querySelector<HTMLElement>('[data-stor-drag]');
    const navRect = nav.getBoundingClientRect();
    const fixedWidth = { width: end + 'px' };
    for (const node of [nav, header]) if (node) folding.push(animate(node, [fixedWidth, fixedWidth], duration));
    for (const [key, node] of after) {
        const a = before.get(key), b = rects.get(key);
        if (!a?.width || !b?.width) continue;
        if (key === 'selection') {
            if (!indicator) continue;
            const frame = (r: DOMRect) => ({
                transform: `translate(${r.x - navRect.x}px,${r.y - navRect.y + nav.scrollTop}px)`,
                width: r.width + 'px', height: r.height + 'px',
            });
            folding.push(animate(indicator, [frame(a), frame(b)], duration));
            continue;
        }
        const label = key.startsWith('label:');
        const dx = a.left - b.left, dy = a.top + a.height / 2 - b.top - b.height / 2;
        const scale = label ? a.height / b.height : 1;
        const frame = (x: number, y: number, s: number) => ({
            transformOrigin: 'left center', transform: `translate(${x}px,${y}px) scale(${s})`,
        });
        const frames = [frame(dx, dy, scale)];
        if (label) frames.push(frame(collapsing ? dx * .87 : dx * .13, dy * .5 + 6, (scale + 1) / 2));
        frames.push(frame(0, 0, 1));
        folding.push(animate(node, frames, duration));
    }
    folding.push(animate(root, [{ paddingLeft: width + 'px' }, { paddingLeft: end + 'px' }], duration));
    folding.push(animate(side, [{ width: width + 'px' }, fixedWidth], duration, () => {
        if (revision === id) stopFold();
    }));
}
