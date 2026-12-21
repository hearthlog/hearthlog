import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { onPageVisibilityChange, pageVisible } from './visibility.js';

/** The unit tests run in Node: a hidden document and a window are enough for this module. */
const page = globalThis as unknown as { window?: EventTarget; document?: EventTarget & { visibilityState: string } };

beforeAll(() => {
    page.window = new EventTarget();
    page.document = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
});

afterAll(() => {
    delete page.window;
    delete page.document;
});

describe('page visibility', () => {
    it('follows the document', () => {
        expect(pageVisible()).toBe(false);
        page.document!.visibilityState = 'visible';
        expect(pageVisible()).toBe(true);
        page.document!.visibilityState = 'hidden';
    });

    it('tells listeners when the document changes, until they stop', () => {
        let changes = 0;
        const stop = onPageVisibilityChange(() => changes++);
        page.document!.dispatchEvent(new Event('visibilitychange'));
        stop();
        page.document!.dispatchEvent(new Event('visibilitychange'));
        expect(changes).toBe(1);
    });
});
