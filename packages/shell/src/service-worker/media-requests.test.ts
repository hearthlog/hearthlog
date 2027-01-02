import { expect, test } from 'vitest';

import { bypassesWorker } from './media-requests.js';

const request = (destination: string, headers: Record<string, string> = {}) =>
    ({ destination, headers: new Headers(headers) }) as Pick<Request, 'destination' | 'headers'>;

test('video and audio element loads skip the worker', () => {
    expect(bypassesWorker(request('video'))).toBe(true);
    expect(bypassesWorker(request('audio'))).toBe(true);
});

test('any byte-range read skips the worker', () => {
    expect(bypassesWorker(request('', { Range: 'bytes=1000-' }))).toBe(true);
});

test('ordinary API and asset requests stay routed', () => {
    expect(bypassesWorker(request(''))).toBe(false);
    expect(bypassesWorker(request('image'))).toBe(false);
    expect(bypassesWorker(request('script'))).toBe(false);
});
