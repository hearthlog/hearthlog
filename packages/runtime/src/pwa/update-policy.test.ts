import { describe, expect, it } from 'vitest';
import { ARRIVAL_MS, blocksPageChange, HIDDEN_MS, justArrived, leftAlone, recentlyTried, RETRY_MS, SETTLE_MS, UNFOCUSED_MS, wasAway, type PageWork } from './update-policy.js';

const now = 1_000_000_000;
const quiet: PageWork = { now, writes: 0, lastWriteAt: 0, uploading: false, dialogOpen: false, mediaPlaying: false };

describe('app update policy', () => {
    it('lets a quiet page change load the new version', () => {
        expect(blocksPageChange(quiet)).toBe(false);
    });

    it.each([
        { writes: 1 },
        { lastWriteAt: now - SETTLE_MS + 1 },
        { uploading: true },
        { dialogOpen: true },
        { mediaPlaying: true },
    ])('waits while the page has work: %o', (work) => {
        expect(blocksPageChange({ ...quiet, ...work })).toBe(true);
    });

    it('treats a page as left alone sooner when hidden than when only behind another window', () => {
        const at = (ago: number, state: { hidden: boolean; focused: boolean }) => leftAlone({ now, lastActiveAt: now - ago, ...state });
        expect(at(HIDDEN_MS, { hidden: true, focused: false })).toBe(true);
        expect(at(HIDDEN_MS - 1, { hidden: true, focused: false })).toBe(false);
        expect(at(HIDDEN_MS, { hidden: false, focused: false })).toBe(false);
        expect(at(UNFOCUSED_MS, { hidden: false, focused: false })).toBe(true);
        expect(at(UNFOCUSED_MS * 10, { hidden: false, focused: true })).toBe(false);
    });

    it('replaces a page just opened until it is touched or has been read for a while', () => {
        expect(justArrived({ now, arrivedAt: now - ARRIVAL_MS + 1, touched: false })).toBe(true);
        expect(justArrived({ now, arrivedAt: now - ARRIVAL_MS, touched: false })).toBe(false);
        expect(justArrived({ now, arrivedAt: now, touched: true })).toBe(false);
    });

    it('counts coming back only after a real absence', () => {
        expect(wasAway(now - HIDDEN_MS, now)).toBe(true);
        expect(wasAway(now - HIDDEN_MS + 1, now)).toBe(false);
        expect(wasAway(null, now)).toBe(false);
    });

    it('does not reload in a circle when the same version comes back', () => {
        expect(recentlyTried({ version: 'a', at: now - 1 }, 'a', now)).toBe(true);
        expect(recentlyTried({ version: 'a', at: now - RETRY_MS }, 'a', now)).toBe(false);
        expect(recentlyTried({ version: 'a', at: now - 1 }, 'b', now)).toBe(false);
        expect(recentlyTried(null, 'a', now)).toBe(false);
    });
});
