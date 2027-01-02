import { motion } from './motion.js';

/**
 * Joined surfaces: a menu is one piece with the control that opened it, and the side panel is one piece with the row it
 * edits. One SVG behind the surface draws the outline of both and its shadow, with a hole where the real control or row
 * shows through. Any Bits popover on the overlay surface joins by itself; a row takes part with `data-motion-source` or
 * `data-panel-origin`, and a button elsewhere names the row it acts on with `data-panel-row`. A new item has a row too:
 * the page draws it where the item will land and marks it `data-panel-draft`, and the panel stays with it as it moves.
 */
type Box = { left: number; top: number; right: number; bottom: number };
type Point = [number, number];

const FILLET = 14;
/** The hole stops this short of the seam, so the drawn surface overlaps the control and no hairline shows. */
const OVERLAP = 1;
/** Rows sit flush in their list, so their tab gets a corner of its own. */
const ROW_RADIUS = 16;
/** A row taller than this is a section of the page, not something a panel grows from. */
const ROW_HEIGHT = 240;
/** The panel's corner and the curve into the tab need this much of its edge above and below the row. */
const ROOM = 22;
/** A row at the very end of its list cannot scroll further; the curves then share the little edge there is. */
const TIGHT_ROOM = 8;
/** A joined dialog keeps this far from the window's edge. */
const EDGE = 12;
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

/** Which panel has the row now: one panel can follow another on the same row, and the first leaves later. */
const rowOwners = new WeakMap<HTMLElement, HTMLElement>();
/** The row an open panel grew from, for a panel that takes its place. */
const panelRows = new WeakMap<HTMLElement, HTMLElement>();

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

let originRow: { node: HTMLElement; time: number; replaces?: boolean } | undefined;
let originButton: { node: HTMLElement; time: number } | undefined;
const menuControls = new WeakMap<Element, HTMLElement>();
const ROW = '[data-panel-origin],[data-motion-source]';
const rowById = (id: string) => document.querySelector<HTMLElement>(`[data-motion-source="${CSS.escape(id)}"],[data-panel-origin="${CSS.escape(id)}"]`);

/** "Edit" in a panel, and leaving that form again, opens another panel in its place, on the same row. */
function rowOfPanel(target: Element, time: number): typeof originRow {
    const panel = target.closest<HTMLElement>('.stor-drawer');
    const node = panel && panelRows.get(panel);
    return node ? { node, time, replaces: true } : undefined;
}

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
        const named = node?.closest<HTMLElement>('[data-panel-row]')?.dataset.panelRow;
        const row = named ? rowById(named) : node?.closest<HTMLElement>(ROW);
        originRow = row ? { node: row, time } : rowOfPanel(event.target, time);
        if (!menu && node?.hasAttribute('aria-expanded')) lastTrigger = { node, time };
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') remember(event); else {
        originButton = undefined;
        originRow = event.target instanceof Element ? rowOfPanel(event.target, performance.now()) : undefined;
    } };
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
        // Scroll padding is where a header covers the top of the list.
        box.top = Math.max(box.top, clip.top + (Number.parseFloat(getComputedStyle(parent).scrollPaddingTop) || 0));
        box.bottom = Math.min(box.bottom, clip.bottom);
    }
    return box;
}

/** The row of the item being added. Its value names the place, so a change of day is noticed on the same element. */
const draftRow = () => [...document.querySelectorAll<HTMLElement>('[data-panel-draft]')].find((node) => node.offsetParent !== null);

/** A row cut by the edge of its list moves just far enough to show whole beside the panel. A draft may be further off. */
function bringIntoView(row: HTMLElement, panel: Box, anyDistance = false, asFarAsPossible = false): void {
    let list = row.parentElement;
    while (list && !(list.scrollHeight > list.clientHeight && /auto|scroll/.test(getComputedStyle(list).overflowY))) list = list.parentElement;
    if (!list) return;
    const box = boxOf(row);
    const clip = boxOf(list);
    const top = Math.max(clip.top + (Number.parseFloat(getComputedStyle(list).scrollPaddingTop) || 0), panel.top + ROOM);
    const bottom = Math.min(clip.bottom, panel.bottom - ROOM);
    const height = box.bottom - box.top;
    if (height > bottom - top && !asFarAsPossible) return;
    const by = box.top < top || height > bottom - top ? box.top - top : box.bottom > bottom ? Math.ceil(box.bottom - bottom) : 0;
    if (by && (anyDistance || Math.abs(by) <= height)) list.scrollBy({ top: by, behavior: 'instant' });
}

/**
 * Attach inside the side panel. When a row opened it, the row lifts out of the page and the panel grows from it.
 * A new item's row does the same without having been clicked, and may move to another day while the panel is open.
 * Returns nothing when there is no such row, or on a phone, where the panel is a sheet from the bottom.
 */
export function joinPanelToRow(anchor: HTMLElement): (() => void) | undefined {
    if (!matchMedia(DESKTOP).matches || plainEdges()) return;
    const recent = originRow && performance.now() - originRow.time <= 1500 ? originRow : undefined;
    const added = draftRow();
    const first = added ?? recent?.node;
    const panel = anchor.closest<HTMLElement>('.stor-drawer');
    if (!first || !panel) return;
    originRow = undefined;
    const draft = Boolean(added);
    const id = first.dataset.panelOrigin || first.dataset.motionSource;
    let row = first;
    const fits = (): Box | null => {
        if (!row.isConnected) return null;
        const whole = boxOf(row);
        const box = visibleBox(row);
        const target = panelBox();
        const height = whole.bottom - whole.top;
        if (height > ROW_HEIGHT || box.bottom - box.top < height - 1 || box.left > target.left - 160 || box.right < target.left - 48) return null;
        if (box.top < target.top + TIGHT_ROOM || box.bottom > target.bottom - TIGHT_ROOM) return null;
        return { ...box, right: target.left };
    };
    // The panel slides in; its resting place comes from layout, not from the moving box.
    const panelBox = (): Box => {
        const top = panel.offsetTop;
        const left = panel.offsetLeft;
        return { left, top, right: left + panel.offsetWidth, bottom: top + panel.offsetHeight };
    };
    bringIntoView(row, panelBox(), draft);
    if (!draft && !fits()) return;
    const overlay = [...document.querySelectorAll<HTMLElement>('.stor-drawer-overlay')].at(-1);
    const css = getComputedStyle(panel);
    const radius = Number.parseFloat(css.borderTopLeftRadius) || 22;
    const fill = css.backgroundColor;
    let joint: Joint | undefined;
    const still = recent?.replaces || matchMedia('(prefers-reduced-motion: reduce)').matches;
    const opened = performance.now();
    /** How long the panel grows; settled when it first joins, since one that has slid in stays as it is. */
    let duration: number | undefined;
    let marked: HTMLElement | null = null;
    let drawnAt: Box | undefined;
    /** Where the draft was last looked for, and until when it is still scrolled to. */
    let spot = draft ? row.dataset.panelDraft : undefined;
    let reach = opened + 600;
    let stop = () => {};
    let ended = false;
    const release = () => {
        if (marked && rowOwners.get(marked) === panel) {
            releaseControl(marked);
            marked.style.removeProperty('--stor-joint-cover');
            rowOwners.delete(marked);
        }
        marked = null;
    };
    /** The panel goes on without its row. */
    const separate = () => {
        joint?.leave();
        joint = undefined;
        drawnAt = undefined;
        release();
        panel.style.clipPath = '';
        if (overlay) overlay.style.clipPath = '';
        delete panel.dataset.storJoined;
    };
    const end = () => {
        if (ended) return;
        ended = true;
        stop();
        state.disconnect();
        drafts?.disconnect();
        cancelAnimationFrame(looking);
        // One that closes keeps the row undimmed while it fades.
        if (panel.dataset.state !== 'closed') return separate();
        joint?.leave();
        release();
        panel.style.clipPath = '';
    };
    /** Finds the row again after the list has drawn it anew, or in the draft's new place. */
    const find = (): boolean => {
        const next = draft ? draftRow() : row.isConnected ? row : id ? rowById(id) : undefined;
        if (!next) return false;
        const moved = next !== row || (draft && next.dataset.panelDraft !== spot);
        if (moved) {
            row = next;
            spot = next.dataset.panelDraft;
            reach = performance.now() + 600;
            stop();
            stop = follow([panel, row], place);
        }
        if (draft && performance.now() < reach) bringIntoView(row, panelBox(), true);
        return true;
    };
    function place(): void {
        if (ended || panel!.dataset.state === 'closed') return;
        if (!find() || !fits()) {
            // A draft can be out of sight for a moment, while its new day loads. Any other row is gone for good.
            if (draft) separate();
            else end();
            return;
        }
        panel!.dataset.storJoined = '';
        if (marked !== row) {
            release();
            marked = row;
            rowOwners.set(row, panel!);
            panelRows.set(panel!, row);
            markControl(row, 'left', ROW_RADIUS);
        }
        const rest = panelBox();
        // The row's own content moves into the part the panel leaves free.
        row.style.setProperty('--stor-joint-cover', `${Math.max(0, round(boxOf(row).right - rest.left))}px`);
        const tab = fits();
        if (!tab) return draft ? separate() : end();
        duration ??= still || performance.now() - opened > 80 ? 0 : motion.expand;
        // The panel starts as tall as the row and opens to its full height; its outline moves with it.
        const time = duration ? Math.min(1, (performance.now() - opened) / duration) : 1;
        const grown = 1 - (1 - time) ** 4;
        const box = { ...rest, top: tab.top + (rest.top - tab.top) * grown, bottom: tab.bottom + (rest.bottom - tab.bottom) * grown };
        panel!.style.clipPath = time < 1 ? `inset(${box.top - rest.top}px 0 ${rest.bottom - box.bottom}px 0 round ${radius}px)` : '';
        // A row that went to another day leaves its old tab to fade; the tab does not travel across the page.
        if (joint && drawnAt && Math.abs(drawnAt.top - tab.top) > (tab.bottom - tab.top) / 2) {
            joint.leave();
            joint = undefined;
        }
        joint ??= new Joint(panel!, panel!, 'panel', fill);
        joint.draw(tab, box, 'left', ROW_RADIUS, radius);
        drawnAt = tab;
        if (overlay) overlay.style.clipPath = around(innerWidth, innerHeight, holePath(tab, 'left', ROW_RADIUS));
    }
    const state = new MutationObserver(() => {
        if (panel.hasAttribute('data-ending-style') || panel.dataset.state === 'closed') end();
    });
    state.observe(panel, { attributes: true, attributeFilter: ['data-state', 'data-ending-style'] });
    let looking = 0;
    const drafts = draft ? new MutationObserver(() => {
        cancelAnimationFrame(looking);
        looking = requestAnimationFrame(place);
    }) : undefined;
    drafts?.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-panel-draft'] });
    stop = follow([panel, row], place);
    place();
    return end;
}

/** The control or place an open form belongs to. */
const formOrigin = () => [...document.querySelectorAll<HTMLElement>('[data-dialog-origin]')].find((node) => node.offsetParent !== null);

/**
 * Attach inside a dialog. A question asked from a panel's or form's footer or a row's menu opens joined to that button instead of
 * in the middle of the window. So does a form whose button, or whose place on the page (a calendar day), is marked
 * `data-dialog-origin` while it is open. When the mark moves to another place, the form goes there. Anything else keeps
 * the centred dialog.
 */
export function joinDialog(anchor: HTMLElement): (() => void) | undefined {
    const dialog = anchor.closest<HTMLElement>('.stor-dialog');
    if (!dialog || !matchMedia('(min-width: 768px)').matches || plainEdges()) return;
    const question = dialog.getAttribute('role') === 'alertdialog';
    const asked = originButton && performance.now() - originButton.time <= 1500 && originButton.node.isConnected ? originButton.node : undefined;
    const asker = asked && (asked.closest('.stor-drawer-footer, .stor-dialog > footer') || asked.matches('[aria-haspopup="menu"]')) ? asked : undefined;
    const surface = getComputedStyle(dialog).backgroundColor;
    // A form's button gives up its fill and takes the dialog's ink (recipes.css).
    if (question && (!asker || !readable(asker, surface))) return;
    // A shortcut opens a form without a click on its button.
    const find = () => question ? asker : asked?.isConnected && asked.hasAttribute('data-dialog-origin') ? asked : formOrigin();
    const overlay = dialog.previousElementSibling?.classList.contains('stor-backdrop') ? dialog.previousElementSibling as HTMLElement : null;
    const radius = question ? 16 : 20;
    let control: HTMLElement | undefined;
    let spot: string | null = null;
    let side: Side = 'above';
    let tabRadius = 0;
    let windowSize = '';
    let joint: Joint | undefined;
    let stop = () => {};
    let ended = false;

    /** Chooses the side of the control that has room, scrolling its list when neither has. */
    const settle = (node: HTMLElement) => {
        windowSize = `${innerWidth} ${innerHeight}`;
        dialog.style.removeProperty('--stor-joint-height');
        const height = dialog.offsetHeight;
        const floor = innerHeight - EDGE;
        if (!question) bringIntoView(node, { left: 0, right: innerWidth, top: EDGE - ROOM, bottom: floor + ROOM }, true);
        let tab = boxOf(node);
        const above = tab.top - height >= EDGE;
        const below = tab.bottom + height <= floor;
        side = above && (question || !below) ? 'below' : 'above';
        if (!question && !above && !below) {
            bringIntoView(node, { left: 0, right: innerWidth, top: EDGE - ROOM, bottom: floor - height + ROOM }, true, true);
            tab = boxOf(node);
        }
        const room = side === 'below' ? tab.top - EDGE : floor - tab.bottom;
        if (!question && height > room) dialog.style.setProperty('--stor-joint-height', `${Math.max(240, round(room))}px`);
    };
    const place = () => {
        if (ended || dialog.dataset.state === 'closed') return;
        const next = find();
        // Its new place can take a moment to load; the form waits where it is.
        if (!next?.isConnected) return;
        const value = next.getAttribute('data-dialog-origin');
        if (next !== control || value !== spot) {
            const moved = Boolean(control) && value !== spot;
            joint?.leave();
            if (control) releaseControl(control);
            control = next;
            spot = value;
            tabRadius = tabRadiusOf(control);
            dialog.dataset.storJoined = question ? '' : 'form';
            if (overlay) overlay.dataset.storJoined = '';
            settle(control);
            joint = new Joint(dialog, dialog, 'menu', surface);
            stop();
            stop = follow([dialog, control], place);
            // It appears in its new place; it does not travel across the page.
            if (moved && !matchMedia('(prefers-reduced-motion: reduce)').matches) dialog.animate({ opacity: [0, 1] }, { duration: motion.fade, easing: 'ease-out' });
        } else if (windowSize !== `${innerWidth} ${innerHeight}`) settle(control);
        let tab = boxOf(control);
        const width = dialog.offsetWidth;
        let height = dialog.offsetHeight;
        // A form that grew must not cover the place it hangs from.
        if (!question && (side === 'below' ? tab.top - height < EDGE - 1 : tab.bottom + height > innerHeight - EDGE + 1)) {
            settle(control);
            tab = boxOf(control);
            height = dialog.offsetHeight;
        }
        // Line up with whichever edge of the control leaves room.
        const left = tab.left + width <= innerWidth - EDGE ? tab.left : Math.max(EDGE, tab.right - width);
        const top = side === 'below' ? tab.top - height : Math.min(tab.bottom, innerHeight - height - EDGE);
        dialog.style.setProperty('--stor-joint-left', `${round(left)}px`);
        dialog.style.setProperty('--stor-joint-top', `${round(top)}px`);
        markControl(control, side, tabRadius);
        joint!.draw(tab, { left, top, right: left + width, bottom: top + height }, side, tabRadius, radius);
    };
    const end = () => {
        if (ended) return;
        ended = true;
        stop();
        state.disconnect();
        places?.disconnect();
        cancelAnimationFrame(looking);
        joint?.leave();
        if (control) releaseControl(control);
    };
    const state = new MutationObserver(() => {
        if (dialog.hasAttribute('data-ending-style') || dialog.dataset.state === 'closed') end();
    });
    state.observe(dialog, { attributes: true, attributeFilter: ['data-state', 'data-ending-style'] });
    let looking = 0;
    const places = question ? undefined : new MutationObserver(() => {
        cancelAnimationFrame(looking);
        looking = requestAnimationFrame(place);
    });
    places?.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-dialog-origin'] });
    place();
    return end;
}
