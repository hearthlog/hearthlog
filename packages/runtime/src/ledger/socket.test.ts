import { afterEach, expect, it, vi } from 'vitest';
import { EventSocket, LEDGER_SOCKET_PROTOCOL } from './socket.js';

afterEach(() => vi.useRealTimers());

it('bounds silent handshakes, ignores a late ready and cancels the deadline after reconnect or shutdown', async () => {
    vi.useFakeTimers();
    const attempts: WebSocket[] = [];
    const ready = vi.fn();
    const failure = vi.fn();
    const socket = new EventSocket({
        urlProvider: () => 'ws://localhost/events/socket',
        random: () => 0.5,
        isVisible: () => true,
        webSocketFactory: () => {
            const transport = { protocol: LEDGER_SOCKET_PROTOCOL, close: vi.fn(), readyState: 1 } as unknown as WebSocket;
            attempts.push(transport);
            return transport;
        },
    }).on('ready', ready).on('error', failure);
    await socket.open();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(failure).toHaveBeenCalledOnce();
    expect(attempts[0]!.close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempts).toHaveLength(2);
    const frame = new MessageEvent('message', { data: JSON.stringify({ type: 'ready', headVersion: 0 }) });
    attempts[0]!.onmessage!(frame);
    expect(ready).not.toHaveBeenCalled();
    attempts[1]!.onopen!(new Event('open'));
    attempts[1]!.onmessage!(frame);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(ready).toHaveBeenCalledOnce();
    expect(socket.isReady()).toBe(true);
    socket.close();
    await socket.open();
    socket.close();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(failure).toHaveBeenCalledOnce();
    expect(attempts).toHaveLength(3);
});
