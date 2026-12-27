import { describe, expect, it } from 'vitest';
import { joinedOutline } from './joined-surfaces.js';

const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });
const sweeps = (path: string) => [...path.matchAll(/A[\d.]+ [\d.]+ 0 0 (\d)/g)].map((match) => match[1]).join('');

describe('joinedOutline', () => {
    it('rounds the two shoulders inward where a narrow control meets a wide menu', () => {
        const path = joinedOutline(box(100, 0, 160, 36), box(40, 42, 240, 300), 'above', 12, 16);
        expect(sweeps(path)).toBe('11011110');
        expect(path).toContain('M100 12');
    });

    it('is a plain rounded shape when both are equally wide', () => {
        expect(sweeps(joinedOutline(box(0, 0, 200, 36), box(0, 40, 200, 300), 'above', 12, 16))).toBe('1111');
    });

    it('drops the shoulder on an aligned edge', () => {
        expect(sweeps(joinedOutline(box(140, 0, 240, 36), box(40, 42, 240, 300), 'above', 12, 16))).toBe('111110');
    });

    it('mirrors below and turns to the left of a panel', () => {
        const below = joinedOutline(box(100, 300, 160, 336), box(40, 0, 240, 296), 'below', 12, 16);
        expect(sweeps(below)).toBe('00100001');
        const left = joinedOutline(box(0, 200, 500, 248), box(500, 12, 948, 788), 'left', 16, 22);
        expect(sweeps(left)).toBe('00100001');
        expect(left).toMatch(/948/);
    });
});
