import { describe, expect, it } from 'vitest';
import { isLaunch, launchPage } from './launch-page.js';

const page = (body: string, init: ResponseInit = {}) =>
    new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' }, ...init });
const saved = async () => page('saved');
const open = async (fetchPage: () => Promise<Response>, waitMs = 1_000) => (await launchPage(fetchPage, saved, waitMs)).text();

describe('launch page', () => {
    it('opens the deployed page when it arrives in time', async () => {
        expect(await open(async () => page('deployed'))).toBe('deployed');
    });

    it('opens the saved page when the connection is slow or missing', async () => {
        expect(await open(() => new Promise(() => {}), 5)).toBe('saved');
        expect(await open(async () => { throw new TypeError('offline'); })).toBe('saved');
    });

    it('opens the saved page instead of an error, a login redirect or something that is not a page', async () => {
        expect(await open(async () => page('broken', { status: 503 }))).toBe('saved');
        expect(await open(async () => Response.error())).toBe('saved');
        expect(await open(async () => Response.json({}))).toBe('saved');
    });

    it('covers only the plain start page', () => {
        const at = (path: string, mode: RequestMode = 'navigate') => isLaunch({ mode }, new URL(path, 'https://site.test'));
        expect(at('/')).toBe(true);
        expect(at('/', 'cors')).toBe(false);
        expect(at('/?renew=1')).toBe(false);
        expect(at('/finance')).toBe(false);
    });
});
