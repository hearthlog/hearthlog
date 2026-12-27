import { motion } from './motion.js';

/**
 * Joined surfaces: a menu is one piece with the control that opened it, and the side panel is one piece with the row it
 * edits. One SVG behind the surface draws the outline of both and its shadow, with a hole where the real control or row
 * shows through. Any Bits popover on the overlay surface joins by itself; a row takes part with `data-motion-source` or
 * `data-panel-origin`.
 */
type Box = { left: number; top: number; right: number; bottom: number };
type Point = [number, number];

const FILLET = 14;
/** The hole stops this short of the seam, so the drawn surface overlaps the control and no hairline shows. */
const OVERLAP = 1;
/** Rows sit flush in their list, so their tab gets a corner of its own. */
const ROW_RADIUS = 16;
const DESKTOP = '(min-width: 1024px)';

const round = (value: number) => Math.round(value * 100) / 100;
const boxOf = (node: Element): Box => {
    const { left, top, right, bottom } = node.getBoundingClientRect();
    return { left, top, right, bottom };
};

/** A closed path through the points with every corner rounded, as far as its edges leave room. */
function roundedPath(points: Point[], radii: number[]): string {
    const kept = points.map((point, index) => ({ point, radius: radii[index] }))
        .filter(({ point }, index, all) => {
            const next = all[(index + 1) % all.length].point;
            return Math.hypot(point[0] - next[0], point[1] - next[1]) > 0.75;
        })
        .filter(({ point }, index, all) => {
            const a = all[(index + all.length - 1) % all.length].point;
            const b = all[(index + 1) % all.length].point;
            return Math.abs((point[0] - a[0]) * (b[1] - point[1]) - (point[1] - a[1]) * (b[0] - point[0])) > 1;
        });
    return kept.map(({ point, radius }, index) => {
        const a = kept[(index + kept.length - 1) % kept.length].point;
        const b = kept[(index + 1) % kept.length].point;
        const before = Math.hypot(point[0] - a[0], point[1] - a[1]);
        const after = Math.hypot(b[0] - point[0], b[1] - point[1]);
        const r = Math.min(radius, before / 2, after / 2);
        const from = [point[0] - (point[0] - a[0]) / before * r, point[1] - (point[1] - a[1]) / before * r];
        const to = [point[0] + (b[0] - point[0]) / after * r, point[1] + (b[1] - point[1]) / after * r];
        const sweep = (point[0] - a[0]) * (b[1] - point[1]) - (point[1] - a[1]) * (b[0] - point[0]) > 0 ? 1 : 0;
        return `${index ? 'L' : 'M'}${round(from[0])} ${round(from[1])}A${round(r)} ${round(r)} 0 0 ${sweep} ${round(to[0])} ${round(to[1])}`;
    }).join('') + 'Z';
}

type Side = 'above' | 'below' | 'left';

/** The outline of a panel and the tab that touches it on one side. */
export function joinedOutline(tab: Box, panel: Box, side: Side, tabRadius: number, radius: number): string {
    // Drawn as a tab on top of the panel, then turned: `left` swaps the axes, `below` mirrors them.
    const turn = (x: number, y: number): Point => side === 'left' ? [y, x] : side === 'below' ? [x, -y] : [x, y];
    const flat = (box: Box): Box => side === 'left' ? { left: box.top, right: box.bottom, top: box.left, bottom: box.right }
        : side === 'below' ? { left: box.left, right: box.right, top: -box.bottom, bottom: -box.top } : box;
    const t = flat(tab);
    const p = flat(panel);
    // Edges meant to line up can differ by a fraction of a pixel; a shoulder that small reads as a notch.
    if (Math.abs(t.left - p.left) < 3) t.left = p.left;
    if (Math.abs(t.right - p.right) < 3) t.right = p.right;
    const wideLeft = t.left < p.left;
    const wideRight = t.right > p.right;
    const points: [number, number, number][] = [
        [t.left, t.top, tabRadius], [t.right, t.top, tabRadius],
        [t.right, p.top, wideRight ? tabRadius : FILLET], [p.right, p.top, wideRight ? FILLET : radius],
        [p.right, p.bottom, radius], [p.left, p.bottom, radius],
        [p.left, p.top, wideLeft ? FILLET : radius], [t.left, p.top, wideLeft ? tabRadius : FILLET],
    ];
    return roundedPath(points.map(([x, y]) => turn(x, y)), points.map((point) => point[2]));
}

/** The part of the outline the real control paints itself: its rect, rounded away from the panel. */
function holePath(tab: Box, side: Side, radius: number): string {
    const box = { ...tab };
    if (side === 'above') box.bottom -= OVERLAP;
    else if (side === 'below') box.top += OVERLAP;
    else box.right -= OVERLAP;
    const points: Point[] = [[box.left, box.top], [box.right, box.top], [box.right, box.bottom], [box.left, box.bottom]];
    const radii = side === 'above' ? [radius, radius, 0, 0] : side === 'below' ? [0, 0, radius, radius] : [radius, 0, 0, radius];
    return roundedPath(points, radii);
}

/** Everything except the hole, for `clip-path` on an element whose corner is at (0, 0). */
function around(width: number, height: number, hole: string): string {
    return `path(evenodd, "M-200 -200H${width + 200}V${height + 200}H-200Z${hole}")`;
}

class Joint {
    #svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    #path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    #drawn = '';
    #clip = '';

    /** Drawn just before `before`, on the layer of the surface it carries. */
    constructor(before: HTMLElement, surface: HTMLElement, kind: 'menu' | 'panel', fill: string) {
        this.#svg.setAttribute('class', 'stor-joint');
        this.#svg.dataset.kind = kind;
        this.#svg.setAttribute('aria-hidden', 'true');
        this.#svg.style.zIndex = getComputedStyle(surface).zIndex;
        this.#path.style.fill = fill;
        this.#svg.appendChild(this.#path);
        before.parentNode?.insertBefore(this.#svg, before);
    }

    draw(tab: Box, panel: Box, side: Side, tabRadius: number, radius: number): void {
        const key = [tab, panel].flatMap((box) => [box.left, box.top, box.right, box.bottom]).map(round).join() + side;
        if (key === this.#drawn) return;
        this.#drawn = key;
        // The drawing always covers the window, so the hole keeps its place in it while the panel grows. Chromium leaves
        // stale pixels in the hole when the clipped box itself moves.
        this.#path.setAttribute('d', joinedOutline(tab, panel, side, tabRadius, radius));
        const clip = around(innerWidth, innerHeight, holePath(tab, side, tabRadius));
        if (clip !== this.#clip) this.#svg.style.clipPath = this.#clip = clip;
        this.#svg.dataset.ready = '';
    }

    /** Fades with the surface it belongs to. */
    leave(): void {
        delete this.#svg.dataset.ready;
        setTimeout(() => this.#svg.remove(), 180);
    }
}

/** Where every surface needs an edge of its own, menus and the panel stay separate. */
const plainEdges = () => matchMedia('(forced-colors: active), (prefers-contrast: more)').matches
    || !CSS.supports('clip-path', 'path(evenodd, "M0 0H1V1Z")');

function luminance(color: string): number | null {
    const parts = color.match(/[\d.]+/g)?.map(Number);
    if (!parts || parts.length < 3 || !color.startsWith('rgb')) return null;
    const [r, g, b] = parts.slice(0, 3).map((value) => {
        const c = value / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** White text on a filled button would vanish on the menu's surface: such a button keeps its own look. */
function readable(node: HTMLElement, surface: string): boolean {
    const a = luminance(getComputedStyle(node).color);
    const b = luminance(surface);
    return a === null || b === null || (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 3;
}

function tabRadiusOf(node: HTMLElement): number {
    const value = Number.parseFloat(getComputedStyle(node).borderTopLeftRadius) || 0;
    return Math.max(8, Math.min(FILLET, value, node.offsetHeight / 2));
}

let lastTrigger: { node: HTMLElement; time: number } | undefined;

/** The open control a menu hangs from: a date field counts as a whole, not only its small button. */
function controlOf(content: HTMLElement): HTMLElement | null {
    const open = content.id && document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(content.id)}"]`);
    const node = open || (lastTrigger?.node.isConnected && lastTrigger.node.getAttribute('aria-expanded') === 'true' ? lastTrigger.node : null)
        || [...document.querySelectorAll<HTMLElement>('[aria-haspopup][aria-expanded="true"]')].at(-1);
    if (!node || content.contains(node)) return null;
    return node.closest<HTMLElement>('.stor-field-control') ?? node;
}

function markControl(control: HTMLElement, side: Side, radius: number): void {
    control.dataset.storJoined = side;
    control.style.setProperty('--stor-joint-radius', `${radius}px`);
}

function releaseControl(control: HTMLElement): void {
    delete control.dataset.storJoined;
    control.style.removeProperty('--stor-joint-radius');
}

/** Re-measures while a surface settles, then whenever something around it moves. */
function follow(nodes: Element[], place: () => void): () => void {
    let frame = 0;
    const until = performance.now() + 420;
    const settle = () => {
        place();
        if (performance.now() < until) frame = requestAnimationFrame(settle);
    };
    frame = requestAnimationFrame(settle);
    // Marking a control can change its size, so a size change is answered in the next frame.
    let resized = 0;
    const sizes = new ResizeObserver(() => {
        cancelAnimationFrame(resized);
        resized = requestAnimationFrame(place);
    });
    for (const node of nodes) sizes.observe(node);
    document.addEventListener('scroll', place, { capture: true, passive: true });
    window.addEventListener('resize', place);
    return () => {
        cancelAnimationFrame(frame);
        cancelAnimationFrame(resized);
        sizes.disconnect();
        document.removeEventListener('scroll', place, { capture: true });
        window.removeEventListener('resize', place);
    };
}

/** Joins one floating menu to its control. The menu keeps its own place; the tab bridges the gap. */
function joinMenu(wrapper: HTMLElement, content: HTMLElement): (() => void) | undefined {
    const css = getComputedStyle(content);
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--stor-surface-overlay)';
    document.body.appendChild(probe);
    const surface = getComputedStyle(probe).color;
    probe.remove();
    if (css.backgroundColor !== surface) return;
    const control = controlOf(content);
    if (!control || !readable(control, surface)) return;
    const radius = Number.parseFloat(css.borderTopLeftRadius) || 16;
    const tabRadius = tabRadiusOf(control);
    let joint: Joint | undefined;
    const separate = () => {
        joint?.leave();
        joint = undefined;
        delete content.dataset.storJoined;
        releaseControl(control);
    };
    const place = () => {
        const side = content.dataset.side === 'top' ? 'below' : content.dataset.side === 'bottom' ? 'above' : null;
        const tab = boxOf(control);
        const panel = boxOf(content);
        const gap = side === 'above' ? panel.top - tab.bottom : tab.top - panel.bottom;
        const shared = Math.min(tab.right, panel.right) - Math.max(tab.left, panel.left);
        // Off screen while Bits still measures, pushed away by the window's edge, or scrolled out of reach.
        if (panel.bottom <= 0 || panel.right <= panel.left || !control.isConnected) return;
        if (!side || gap < -2 || gap > 24 || shared < 24) return separate();
        joint ??= new Joint(wrapper, content, 'menu', surface);
        content.dataset.storJoined = '';
        markControl(control, side, tabRadius);
        joint.draw(tab, panel, side, tabRadius, radius);
    };
    const stop = follow([content, control], place);
    const moved = new MutationObserver(() => {
        if (content.dataset.state === 'closed' || content.hasAttribute('data-ending-style')) {
            end();
        } else place();
    });
    let ended = false;
    function end() {
        if (ended) return;
        ended = true;
        moved.disconnect();
        stop();
        joint?.leave();
        releaseControl(control!);
    }
    moved.observe(wrapper, { attributes: true, attributeFilter: ['style'] });
    moved.observe(content, { attributes: true, attributeFilter: ['data-side', 'data-state', 'data-ending-style'] });
    return end;
}

let originRow: { node: HTMLElement; time: number } | undefined;
let originButton: { node: HTMLElement; time: number } | undefined;
const menuControls = new WeakMap<Element, HTMLElement>();
const ROW = '[data-panel-origin],[data-motion-source]';

/** Watches for menus and remembers which row or button the user acted on. Installed once, by the layout. */
export function trackJoints(): () => void {
    const joined = new Map<Element, () => void>();
    const remember = (event: Event) => {
        if (!(event.target instanceof Element)) return;
        // A choice in a menu belongs to the control the menu came from.
        const menu = event.target.closest('[data-bits-floating-content-wrapper]');
        const node = (menu && menuControls.get(menu)) || event.target.closest<HTMLElement>('button,a,[role="button"],[data-motion-trigger]');
        const time = performance.now();
        originButton = node ? { node, time } : undefined;
        const row = node?.closest<HTMLElement>(ROW);
        originRow = row ? { node: row, time } : undefined;
        if (!menu && node?.hasAttribute('aria-expanded')) lastTrigger = { node, time };
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') remember(event); else originRow = originButton = undefined; };
    const observer = new MutationObserver((records) => {
        for (const record of records) {
            for (const node of record.removedNodes) {
                joined.get(node as Element)?.();
                joined.delete(node as Element);
            }
            for (const node of record.addedNodes) {
                if (!(node instanceof HTMLElement) || !node.hasAttribute('data-bits-floating-content-wrapper') || plainEdges()) continue;
                const content = node.querySelector<HTMLElement>('[data-side]');
                if (!content || content.hasAttribute('data-stor-separate')) continue;
                const control = controlOf(content);
                if (control) menuControls.set(node, control);
                const end = joinMenu(node, content);
                if (end) joined.set(node, end);
            }
        }
    });
    document.addEventListener('pointerdown', remember, true);
    document.addEventListener('click', remember, true);
    document.addEventListener('keydown', onKey, true);
    observer.observe(document.body, { childList: true });
    return () => {
        observer.disconnect();
        document.removeEventListener('pointerdown', remember, true);
        document.removeEventListener('click', remember, true);
        document.removeEventListener('keydown', onKey, true);
        for (const end of joined.values()) end();
    };
}

/** What the user can see of a node inside its scrolling parents. */
function visibleBox(node: HTMLElement): Box {
    const box = boxOf(node);
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (getComputedStyle(parent).overflowY === 'visible') continue;
        const clip = boxOf(parent);
        box.top = Math.max(box.top, clip.top);
        box.bottom = Math.min(box.bottom, clip.bottom);
    }
    return box;
}

/**
 * Attach inside the side panel. When a row opened it, the row lifts out of the page and the panel grows from it.
 * Returns nothing when there is no such row, or on a phone, where the panel is a sheet from the bottom.
 */
export function joinPanelToRow(anchor: HTMLElement): (() => void) | undefined {
    const origin = originRow;
    if (!origin || performance.now() - origin.time > 1500 || !matchMedia(DESKTOP).matches || plainEdges()) return;
    originRow = undefined;
    const panel = anchor.closest<HTMLElement>('.stor-drawer');
    if (!panel) return;
    const id = origin.node.dataset.panelOrigin || origin.node.dataset.motionSource;
    let row = origin.node;
    const fits = (): Box | null => {
        if (!row.isConnected) {
            const again = id && document.querySelector<HTMLElement>(`[data-motion-source="${CSS.escape(id)}"],[data-panel-origin="${CSS.escape(id)}"]`);
            if (!again) return null;
            row = again;
        }
        const whole = boxOf(row);
        const box = visibleBox(row);
        const target = panelBox();
        const height = whole.bottom - whole.top;
        if (height > 160 || box.bottom - box.top < height - 1 || box.left > target.left - 160 || box.right < target.left - 48) return null;
        if (box.top < target.top + 22 || box.bottom > target.bottom - 22) return null;
        return { ...box, right: target.left };
    };
    // The panel slides in; its resting place comes from layout, not from the moving box.
    const panelBox = (): Box => {
        const top = panel.offsetTop;
        const left = panel.offsetLeft;
        return { left, top, right: left + panel.offsetWidth, bottom: top + panel.offsetHeight };
    };
    if (!fits()) return;
    const overlay = [...document.querySelectorAll<HTMLElement>('.stor-drawer-overlay')].at(-1);
    const css = getComputedStyle(panel);
    const radius = Number.parseFloat(css.borderTopLeftRadius) || 22;
    const joint = new Joint(panel, panel, 'panel', css.backgroundColor);
    const duration = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : motion.expand;
    const opened = performance.now();
    let marked: HTMLElement | null = null;
    let stop = () => {};
    let ended = false;
    const release = () => {
        if (!marked) return;
        releaseControl(marked);
        marked.style.removeProperty('--stor-joint-cover');
        marked = null;
    };
    const end = () => {
        if (ended) return;
        ended = true;
        stop();
        state.disconnect();
        joint.leave();
        release();
        panel.style.clipPath = '';
        if (overlay) overlay.style.clipPath = '';
        if (panel.dataset.state !== 'closed') delete panel.dataset.storJoined;
    };
    const place = () => {
        if (ended || panel.dataset.state === 'closed') return;
        if (!fits()) return end();
        if (marked !== row) {
            release();
            marked = row;
            markControl(row, 'left', ROW_RADIUS);
        }
        const rest = panelBox();
        // The row's own content moves into the part the panel leaves free.
        row.style.setProperty('--stor-joint-cover', `${Math.max(0, round(boxOf(row).right - rest.left))}px`);
        const tab = fits();
        if (!tab) return end();
        // The panel starts as tall as the row and opens to its full height; its outline moves with it.
        const time = duration ? Math.min(1, (performance.now() - opened) / duration) : 1;
        const grown = 1 - (1 - time) ** 4;
        const box = { ...rest, top: tab.top + (rest.top - tab.top) * grown, bottom: tab.bottom + (rest.bottom - tab.bottom) * grown };
        panel.style.clipPath = time < 1 ? `inset(${box.top - rest.top}px 0 ${rest.bottom - box.bottom}px 0 round ${radius}px)` : '';
        joint.draw(tab, box, 'left', ROW_RADIUS, radius);
        if (overlay) overlay.style.clipPath = around(innerWidth, innerHeight, holePath(tab, 'left', ROW_RADIUS));
    };
    const state = new MutationObserver(() => {
        if (panel.hasAttribute('data-ending-style') || panel.dataset.state === 'closed') end();
    });
    state.observe(panel, { attributes: true, attributeFilter: ['data-state', 'data-ending-style'] });
    panel.dataset.storJoined = '';
    place();
    if (!ended) stop = follow([panel, row], place);
    return end;
}

/**
 * Attach inside a confirm dialog. Asked for from a panel's footer or a row's menu, the question opens joined to that
 * button instead of in the middle of the window. Anything else keeps the centred dialog.
 */
export function joinConfirm(anchor: HTMLElement): (() => void) | undefined {
    const origin = originButton;
    const dialog = anchor.closest<HTMLElement>('.stor-dialog');
    if (!dialog || !origin || performance.now() - origin.time > 1500 || !matchMedia('(min-width: 768px)').matches || plainEdges()) return;
    const control = origin.node;
    if (!control.isConnected || !(control.closest('.stor-drawer-footer') || control.matches('[aria-haspopup="menu"]'))) return;
    const surface = getComputedStyle(dialog).backgroundColor;
    if (!readable(control, surface)) return;
    const radius = 16;
    const tabRadius = tabRadiusOf(control);
    dialog.dataset.storJoined = '';
    const overlay = dialog.previousElementSibling?.classList.contains('stor-backdrop') ? dialog.previousElementSibling as HTMLElement : null;
    if (overlay) overlay.dataset.storJoined = '';
    const joint = new Joint(dialog, dialog, 'menu', surface);
    const place = () => {
        if (!control.isConnected || dialog.dataset.state === 'closed') return;
        const tab = boxOf(control);
        const width = dialog.offsetWidth;
        const height = dialog.offsetHeight;
        const above = tab.top - height > 12;
        // Line up with whichever edge of the button leaves room.
        const left = tab.left + width <= innerWidth - 12 ? tab.left : Math.max(12, tab.right - width);
        const top = above ? tab.top - height : Math.min(tab.bottom, innerHeight - height - 12);
        dialog.style.setProperty('--stor-joint-left', `${round(left)}px`);
        dialog.style.setProperty('--stor-joint-top', `${round(top)}px`);
        const side: Side = above ? 'below' : 'above';
        markControl(control, side, tabRadius);
        joint.draw(tab, { left, top, right: left + width, bottom: top + height }, side, tabRadius, radius);
    };
    place();
    const stop = follow([dialog, control], place);
    let ended = false;
    const end = () => {
        if (ended) return;
        ended = true;
        stop();
        state.disconnect();
        joint.leave();
        releaseControl(control);
    };
    const state = new MutationObserver(() => {
        if (dialog.hasAttribute('data-ending-style') || dialog.dataset.state === 'closed') end();
    });
    state.observe(dialog, { attributes: true, attributeFilter: ['data-state', 'data-ending-style'] });
    return end;
}
