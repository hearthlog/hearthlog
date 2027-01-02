import { animate, motion, motionAllowed } from './motion.js';

const sheet = '.stor-drawer,.stor-dialog,.stor-bottom-sheet,.stor-menu';
type Origin = {
    node: HTMLElement;
    bounds: DOMRect;
    id?: string;
    add?: DOMRect;
    mobile?: string;
    color: string;
    radius: string;
    background: string;
    picker: boolean;
    time: number;
};
let pending: Origin | undefined;
const flights = new Map<string | Element, { outline: HTMLElement; animations: Animation[] }>();

function visible(node: HTMLElement, coveredAction = false): boolean {
    const box = node.getBoundingClientRect();
    if (!node.isConnected || !box.width || !box.height || box.right <= 0 || box.left >= innerWidth
        || box.bottom <= 0 || box.top >= innerHeight || (!coveredAction && getComputedStyle(node).visibility === 'hidden')) return false;
    // The drawer temporarily hides this fixed action until its own unmount.
    if (coveredAction) return true;
    for (let p = node.parentElement; p; p = p.parentElement) {
        if (getComputedStyle(p).overflowY === 'visible') continue;
        const clip = p.getBoundingClientRect();
        if (box.bottom <= clip.top || box.top >= clip.bottom) return false;
    }
    return true;
}

/** Capture before a phone action unmounts. Keyboard shortcuts and synthetic clicks have no origin. */
export function trackOrigins() {
    const clear = () => { pending = undefined; };
    const reset = () => {
        clear();
        for (const flight of flights.values()) for (const a of flight.animations) a.cancel();
    };
    const capture = (event: MouseEvent) => {
        clear();
        if (!event.detail || !motionAllowed() || !(event.target instanceof Element)) return;
        const trigger = event.target.closest<HTMLElement>('button,[data-motion-trigger]');
        if (!trigger || trigger.matches(':disabled,[aria-disabled="true"]')) return;
        const row = trigger.closest<HTMLElement>('[data-motion-source]');
        if (row && !trigger.hasAttribute('data-motion-trigger')) return;
        const parent = trigger.closest<HTMLElement>('.stor-drawer,.stor-dialog');
        const picker = trigger.hasAttribute('data-motion-picker');
        const node = (!picker && innerWidth < 768 && parent) || row || trigger;
        if (!visible(node)) return;
        const css = getComputedStyle(node);
        pending = {
            node, picker, bounds: node.getBoundingClientRect(), id: row?.dataset.motionSource,
            color: css.color, background: css.backgroundColor, radius: css.borderRadius || '12px',
            mobile: trigger.closest('.stor-mobile-action') ? trigger.textContent?.trim() : undefined,
            add: trigger.matches('[data-motion-add]') || (trigger.matches('[data-stor-new],.stor-mobile-action > button:has(.stor-action-label)')
                && !/upload|scan/i.test(trigger.getAttribute('aria-label') || trigger.textContent || ''))
                ? trigger.querySelector('svg')?.getBoundingClientRect() : undefined,
            time: performance.now(),
        };
    };
    document.addEventListener('click', capture, true);
    document.addEventListener('keydown', clear, true);
    window.addEventListener('resize', reset);
    window.visualViewport?.addEventListener('resize', reset);
    return () => {
        reset();
        document.removeEventListener('click', capture, true);
        document.removeEventListener('keydown', clear, true);
        window.removeEventListener('resize', reset);
        window.visualViewport?.removeEventListener('resize', reset);
    };
}

function layer() {
    const el = document.createElement('div');
    el.inert = true;
    el.setAttribute('aria-hidden', 'true');
    el.className = 'stor-motion-layer';
    document.body.appendChild(el);
    return el;
}

function position(rect: DOMRect): Keyframe {
    return { translate: rect.x + 'px ' + rect.y + 'px', width: rect.width + 'px', height: rect.height + 'px' };
}

/** Only an empty outline and decorative marks fly. Bits owns the real form, focus, stack and backdrop. */
export function surfaceMotion(anchor: HTMLElement) {
    const origin = pending;
    if (!origin || !motionAllowed() || performance.now() - origin.time > 700
        || origin.picker !== anchor.hasAttribute('data-month-picker')) return;
    pending = undefined;
    const panel = anchor.closest<HTMLElement>(sheet);
    // A panel joined to its row grows from it already (joined-surfaces.ts).
    if (!panel || panel.hasAttribute('data-stor-joined')) return;
    const destination = panel.querySelector<HTMLElement>('[data-motion-destination]');
    if (origin.id && destination?.dataset.motionDestination !== origin.id) return;
    const key = origin.id || origin.mobile || origin.node;
    panel.dataset.storMorph = 'pending';
    let bounds: DOMRect | undefined;
    const css = getComputedStyle(panel);
    const background = css.backgroundColor;
    const radius = css.borderRadius;
    const marks: { source?: HTMLElement; from: DOMRect; to: DOMRect; draw: (el: HTMLElement) => void; plus?: boolean }[] = [];
    function measure() {
        if (!panel || !origin || !visible(panel)) return;
        bounds = panel.getBoundingClientRect();
        marks.length = 0;
        if (origin.add?.width) {
            const close = panel.querySelector('button[aria-label^="Close"] svg');
            if (close) marks.push({ from: origin.add, to: close.getBoundingClientRect(), plus: true,
                draw: el => { el.classList.add('stor-motion-plus'); } });
        }
        for (const selector of ['[data-motion-mark]', '[data-motion-label]']) {
            const start = origin.node.querySelector<HTMLElement>(selector);
            const end = destination?.querySelector<HTMLElement>(selector);
            if (!start || !end || !start.offsetWidth) continue;
            const style = getComputedStyle(start);
            const { backgroundColor, color, borderRadius, font } = style;
            marks.push({ source: start, from: start.getBoundingClientRect(), to: end.getBoundingClientRect(), draw: el => {
                Object.assign(el.style, { backgroundColor, color, borderRadius, font, whiteSpace: 'nowrap', overflow: 'hidden' });
                const icon = start.querySelector('svg');
                if (icon) { el.style.display = 'grid'; el.style.placeItems = 'center'; el.appendChild(icon.cloneNode(true)); }
                else el.textContent = start.textContent;
            } });
        }
    }

    function play(open: boolean) {
        if (!panel || !origin || !bounds || !motionAllowed()) return;
        const old = flights.get(key);
        const current = old?.outline.getBoundingClientRect();
        const movingMarks = old?.animations.flatMap(animation => {
            const target = (animation.effect as KeyframeEffect | null)?.target;
            return target && target !== old.outline && target.classList.contains('stor-motion-layer')
                ? [target.getBoundingClientRect()] : [];
        });
        const previous = old?.outline && getComputedStyle(old.outline).borderRadius;
        for (const a of old?.animations ?? []) a.cancel();
        if (!open && origin.mobile && !origin.node.isConnected) {
            const restored = [...document.querySelectorAll<HTMLElement>('.stor-mobile-action > button')]
                .find(button => button.textContent?.trim() === origin.mobile && visible(button, true));
            if (restored) {
                origin.node = restored;
                const icon = restored.querySelector('svg');
                if (icon && marks[0]?.plus) marks[0].from = icon.getBoundingClientRect();
            }
        }
        if (!open && (!visible(origin.node, !!origin.mobile) || origin.node.dataset.motionSource !== origin.id)) {
            animate(panel, [{ opacity: 1 }, { opacity: 0 }], motion.fade);
            return;
        }
        const duration = origin.picker ? (open ? motion.picker : motion.dismiss) : (open ? motion.expand : motion.return);
        const start = open ? origin.bounds : origin.node.getBoundingClientRect();

        const small = { ...position(start), borderRadius: origin.radius, backgroundColor: origin.background };
        const large = { ...position(bounds), borderRadius: radius, backgroundColor: background };
        const outline = layer();
        outline.style.zIndex = 'var(--stor-layer-sheet-content)';
        const animations: Animation[] = [];
        if (open && destination) animations.push(animate(destination, [
            { opacity: 0 }, { opacity: 0, offset: .86 }, { opacity: 1 },
        ], duration));
        const first = open ? small : large;
        animations.push(animate(outline, [
            { ...first, ...(current && position(current)), borderRadius: previous || first.borderRadius, opacity: 1 },
            { ...(open ? large : small), opacity: open ? .55 : 1, offset: .76 },
            { ...(open ? large : small), opacity: 0 },
        ], duration, () => {
            outline.remove();
            if (flights.get(key)?.outline === outline) flights.delete(key);
        }));
        if (open) animations.push(animate(panel, [
            { opacity: 0 }, { opacity: 0, offset: .45 }, { opacity: 1 },
        ], duration));
        for (const [index, mark] of marks.entries()) {
            const el = layer();
            mark.draw(el);
            const a = { ...position(!open && mark.source ? mark.source.getBoundingClientRect() : mark.from), ...(mark.plus && { rotate: '0deg', color: origin.color }) };
            const b = { ...position(mark.to), ...(mark.plus && { rotate: '45deg', color: 'var(--stor-muted-text)' }) };
            animations.push(animate(el, [
                { ...(open ? a : b), ...(movingMarks?.[index] && position(movingMarks[index])), opacity: 1 }, { ...(open ? b : a), opacity: 1, offset: .9 },
                { ...(open ? b : a), opacity: 0 },
            ], duration, () => el.remove()));
        }
        flights.set(key, { outline, animations });
    }

    const frame = requestAnimationFrame(() => {
        panel.dataset.storMorph = 'open';
        measure();
        play(true);
    });
    const resize = new ResizeObserver(measure);
    resize.observe(panel);
    let closing = false;
    const close = () => {
        cancelAnimationFrame(frame);
        if (closing) return;
        closing = true;
        panel.dataset.storMorph = 'closing';
        play(false);
    };
    const state = new MutationObserver(() => {
        if (panel.hasAttribute('data-ending-style') || panel.dataset.state === 'closed') close();
        else if (closing) {
            closing = false;
            panel.dataset.storMorph = 'open';
            measure();
            play(true);
        }
    });
    state.observe(panel, { attributes: true, attributeFilter: ['data-state', 'data-ending-style'] });
    return () => { state.disconnect(); resize.disconnect(); close(); };
}
