import { AccessSessionExpiredError, fetchAccessProtected } from '../access/session.js';
import { requireActiveContext } from '../db/index.js';
import { isAiCapabilityEnabled } from '@hearthlog/contracts/tenant/config';
import { withTimeout } from '../utils/async.js';
import type {
    AiCapability,
    AiStatusResponse,
    AiTaskResponse,
    AiTaskUsage,
} from '@hearthlog/contracts/ai/capabilities';

/**
 * Browser client for same-origin structured AI tasks (`/api/ai/v1/logs/:logId/tasks/:task`)
 * and the lightweight capability status probe (`/api/ai/v1/logs/:logId/status`).
 * Fail-soft like `requestDecisions`: callers never get unhandled rejections and always
 * receive a typed `answered` flag plus an optional fixed error code for explicit triggers.
 */

const DEFAULT_TIMEOUT_MS = 45_000;

export type AiTaskResult<TOutput = unknown> =
    | { answered: true; model: string; result: TOutput; usage: AiTaskUsage | null }
    | { answered: false; model: ''; result: null; usage: null; errorCode?: string; errorMessage?: string };

export interface RequestAiTaskOptions {
    timeoutMs?: number;
}

export async function requestAiTask<TOutput = unknown>(
    task: AiCapability,
    payload: Record<string, unknown>,
    options: RequestAiTaskOptions = {},
): Promise<AiTaskResult<TOutput>> {
    if (!isAiCapabilityEnabled(task)) {
        return { answered: false, model: '', result: null, usage: null, errorCode: 'ai_unconfigured' };
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { answered: false, model: '', result: null, usage: null, errorCode: 'offline' };
    }
    let logId: string;
    try {
        logId = (await requireActiveContext()).logId;
    } catch {
        return { answered: false, model: '', result: null, usage: null, errorCode: 'no_log' };
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    try {
        const response = await withTimeout(
            fetchAccessProtected(`/api/ai/v1/logs/${logId}/tasks/${task}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            }),
            timeoutMs,
            'AI task request timed out',
        );
        const body = await response.json().catch(() => null) as (Partial<AiTaskResponse<TOutput>> & { code?: string; error?: string }) | null;
        if (!response.ok) {
            return {
                answered: false,
                model: '',
                result: null,
                usage: null,
                errorCode: typeof body?.code === 'string' ? body.code : `http_${response.status}`,
                errorMessage: typeof body?.error === 'string' ? body.error : undefined,
            };
        }
        if (!body || !('result' in body)) {
            return { answered: false, model: '', result: null, usage: null, errorCode: 'ai_invalid_output' };
        }
        return {
            answered: true,
            model: typeof body.model === 'string' ? body.model : '',
            result: body.result as TOutput,
            usage: body.usage ?? null,
        };
    } catch (error) {
        if (error instanceof AccessSessionExpiredError) {
            return { answered: false, model: '', result: null, usage: null, errorCode: 'session_expired' };
        }
        const timedOut = error instanceof Error && /timed out/i.test(error.message);
        if (!timedOut) console.warn('[AI] Task request failed');
        return {
            answered: false,
            model: '',
            result: null,
            usage: null,
            errorCode: timedOut ? 'ai_timeout' : 'network_error',
        };
    }
}

const statusCache = new Map<string, AiStatusResponse>();

export function clearAiStatusCache(): void {
    statusCache.clear();
}

export async function fetchAiStatus(options?: { force?: boolean }): Promise<AiStatusResponse | null> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
    let logId: string;
    try {
        logId = (await requireActiveContext()).logId;
    } catch {
        return null;
    }
    if (!options?.force && statusCache.has(logId)) return statusCache.get(logId)!;
    try {
        const response = await withTimeout(
            fetchAccessProtected(`/api/ai/v1/logs/${logId}/status`, { method: 'GET' }),
            10_000,
            'AI status request timed out',
        );
        if (!response.ok) return null;
        const parsed = await response.json() as Partial<AiStatusResponse> | null;
        if (!parsed || typeof parsed.gemini !== 'boolean' || typeof parsed.decisions !== 'boolean' || !Array.isArray(parsed.enabled)) {
            return null;
        }
        const status: AiStatusResponse = {
            decisions: parsed.decisions,
            gemini: parsed.gemini,
            enabled: parsed.enabled,
        };
        statusCache.set(logId, status);
        return status;
    } catch {
        return null;
    }
}
