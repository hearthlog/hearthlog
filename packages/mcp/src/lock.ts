/**
 * Advisory inter-process file lock for coordinating WAL SQLite sync and schema
 * migrations across concurrent `stdio` MCP processes.
 */

import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface FileLockOptions {
    /** How long to wait for another process before failing (default 15s). */
    timeoutMs?: number;
    /** Polling interval while waiting (default 50ms). */
    pollMs?: number;
    /** Age after which an orphaned lockfile may be reclaimed (default 60s). */
    staleMs?: number;
}

interface LockPayload {
    pid: number;
    acquiredAt: number;
}

function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException)?.code;
        return code === 'EPERM';
    }
}

async function tryBreakStaleLock(lockPath: string, staleMs: number): Promise<boolean> {
    try {
        const raw = await readFile(lockPath, 'utf8');
        const payload = JSON.parse(raw) as Partial<LockPayload>;
        const expired = typeof payload.acquiredAt !== 'number' || Date.now() - payload.acquiredAt > staleMs;
        const dead = typeof payload.pid !== 'number' || !isProcessAlive(payload.pid);
        if (!expired && !dead) return false;
        await unlink(lockPath).catch(() => undefined);
        return true;
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return true;
        return false;
    }
}

export async function withFileLock<T>(
    lockPath: string,
    fn: () => Promise<T>,
    options: FileLockOptions = {},
): Promise<T> {
    const timeoutMs = options.timeoutMs ?? 15_000;
    const pollMs = options.pollMs ?? 50;
    const staleMs = options.staleMs ?? 60_000;
    const deadline = Date.now() + timeoutMs;

    await mkdir(dirname(lockPath), { recursive: true });

    let handle: Awaited<ReturnType<typeof open>> | null = null;
    while (!handle) {
        try {
            handle = await open(lockPath, 'wx', 0o600);
            const payload: LockPayload = { pid: process.pid, acquiredAt: Date.now() };
            await handle.writeFile(JSON.stringify(payload), 'utf8');
        } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
            const cleared = await tryBreakStaleLock(lockPath, staleMs);
            if (cleared) continue;
            if (Date.now() >= deadline) {
                throw new Error(`Timed out waiting for sync lock (${lockPath}) after ${timeoutMs}ms`);
            }
            await new Promise((resolve) => setTimeout(resolve, pollMs));
        }
    }

    try {
        return await fn();
    } finally {
        await handle.close().catch(() => undefined);
        await unlink(lockPath).catch(() => undefined);
    }
}
