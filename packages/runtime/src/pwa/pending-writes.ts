/**
 * Counts requests that write and would be cut off by a reload. `fetchAccessProtected` reports its own; file uploads
 * that need progress use XMLHttpRequest instead, so those are counted where every one of them passes.
 */
let inFlight = 0;
let lastEndedAt = 0;

export const pendingWrites = {
    get count() { return inFlight; },
    get lastEndedAt() { return lastEndedAt; },
};

export function beginWrite(): () => void {
    let open = true;
    inFlight += 1;
    return () => {
        if (!open) return;
        open = false;
        inFlight -= 1;
        lastEndedAt = Date.now();
    };
}

export function isWrite(method: string | undefined): boolean {
    return !['GET', 'HEAD', 'OPTIONS'].includes((method ?? 'GET').toUpperCase());
}

/** Counts uploads sent through XMLHttpRequest until the returned function is called. */
export function trackUploads(): () => void {
    const send = XMLHttpRequest.prototype.send;
    const tracked = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null): void {
        if (body == null) return send.call(this, body);
        const end = beginWrite();
        this.addEventListener('loadend', end, { once: true });
        try {
            send.call(this, body);
        } catch (error) {
            end();
            throw error;
        }
    };
    XMLHttpRequest.prototype.send = tracked;
    return () => { if (XMLHttpRequest.prototype.send === tracked) XMLHttpRequest.prototype.send = send; };
}
