import { describe, expect, it, vi } from 'vitest';
import { AiOutputError, AiRequestError, type ServerModule } from '@hearthlog/contracts';
import { LedgerAdminAuthorizationError, LedgerAdminConfigurationError } from './access-auth';
import { handleAiTasksRequest, isAiTaskOrStatusPath, type AiTasksEnv } from './ai-tasks';
import { DEFAULT_FLASH_MODEL } from './ai/gemini';

const LOG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const APP_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function makeLedger(opts: { logFound?: boolean; sessionOk?: boolean } = {}) {
    const { logFound = true, sessionOk = true } = opts;
    return {
        fetch: vi.fn(async (req: Request) => {
            const path = new URL(req.url).pathname;
            if (path === '/session') {
                return sessionOk
                    ? Response.json({ appId: APP_ID })
                    : new Response('err', { status: 500 });
            }
            if (path === `/logs/${LOG_ID}`) {
                return logFound
                    ? Response.json({ id: LOG_ID })
                    : new Response('not found', { status: 404 });
            }
            return new Response('not found', { status: 404 });
        }),
    };
}

function makeEnv(overrides: Partial<AiTasksEnv> = {}): AiTasksEnv {
    return {
        CF_ACCESS_APP_AUD: 'aud',
        CF_ACCESS_TEAM_DOMAIN: 'https://team.example',
        STOR_AUTHORIZED_EMAILS: 'user@example.com',
        LEDGER: makeLedger() as unknown as Fetcher,
        LEDGER_AUTH_TOKEN: 'ledger-token',
        AI_CAPABILITIES: 'test-task',
        GEMINI_API_KEY: 'vk-secret',
        ...overrides,
    };
}

const authorizeOk = async () => ({ email: 'user@example.com', subject: 'sub-1' });

const testModule: ServerModule<Env> = {
    id: 'test-ai',
    routes: [],
    aiTasks: {
        'test-task': {
            model: 'flash',
            safety: 'relaxed',
            maxBodyBytes: 4096,
            parseInput(raw) {
                if (!raw || typeof raw !== 'object' || typeof (raw as { text?: unknown }).text !== 'string') {
                    throw new AiRequestError('Expected text');
                }
                return { text: (raw as { text: string }).text };
            },
            buildPrompt(input) {
                return {
                    systemInstruction: 'Extract label',
                    prompt: input.text,
                    responseSchema: {
                        type: 'object',
                        properties: { label: { type: 'string' } },
                        required: ['label'],
                    },
                };
            },
            parseOutput(raw) {
                if (!raw || typeof raw !== 'object' || typeof (raw as { label?: unknown }).label !== 'string') {
                    throw new AiOutputError('Missing label');
                }
                const label = (raw as { label: string }).label;
                if (label === 'BAD') throw new AiOutputError('Rejected');
                return { label };
            },
        },
    },
};

function taskRequest(body: unknown, headers: Record<string, string> = {}): Request {
    return new Request(`https://app.example/api/ai/v1/logs/${LOG_ID}/tasks/test-task`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Origin: 'https://app.example',
            ...headers,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
    });
}

describe('handleAiTasksRequest', () => {
    it('matches task and status paths cleanly', () => {
        expect(isAiTaskOrStatusPath(`/api/ai/v1/logs/${LOG_ID}/tasks/sample-summary-task`)).toBe(true);
        expect(isAiTaskOrStatusPath(`/api/ai/v1/logs/${LOG_ID}/status`)).toBe(true);
        expect(isAiTaskOrStatusPath(`/api/ai/v1/logs/${LOG_ID}/decide`)).toBe(false);
        expect(isAiTaskOrStatusPath('/api/ai/v1/logs/not-a-uuid/status')).toBe(false);
    });

    it('serves GET /status with provider readiness and enabled capabilities', async () => {
        const res = await handleAiTasksRequest(
            new Request(`https://app.example/api/ai/v1/logs/${LOG_ID}/status`, { method: 'GET' }),
            makeEnv({ AI: {} }),
            [testModule],
            { authorize: authorizeOk },
        );
        expect(res.status).toBe(200);
        expect(res.headers.get('Cache-Control')).toBe('no-store');
        expect(await res.json()).toEqual({
            decisions: true,
            gemini: true,
            enabled: ['test-task'],
        });

        const unconfigured = await handleAiTasksRequest(
            new Request(`https://app.example/api/ai/v1/logs/${LOG_ID}/status`, { method: 'GET' }),
            makeEnv({ GEMINI_API_KEY: undefined, AI_CAPABILITIES: '' }),
            [testModule],
            { authorize: authorizeOk },
        );
        expect(await unconfigured.json()).toEqual({
            decisions: false,
            gemini: false,
            enabled: [],
        });
    });

    it('executes an enabled AI task and returns validated JSON with model and usage', async () => {
        let forwardedBody: Record<string, unknown> | null = null;
        const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
            forwardedBody = JSON.parse(String(init?.body));
            return Response.json({
                candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"label":"Action"}' }] } }],
                usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 },
            });
        }) as unknown as typeof fetch;

        const res = await handleAiTasksRequest(
            taskRequest({ text: 'Hello world' }),
            makeEnv(),
            [testModule],
            { authorize: authorizeOk, fetch: mockFetch },
        );
        expect(res.status).toBe(200);
        expect(res.headers.get('Cache-Control')).toBe('no-store');
        expect(await res.json()).toEqual({
            model: DEFAULT_FLASH_MODEL,
            result: { label: 'Action' },
            usage: { promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 0, totalTokenCount: 14 },
        });
        expect((forwardedBody as Record<string, unknown> | null)?.safetySettings).toHaveLength(4);
    });

    it('rejects cross-origin requests, auth failures, and out-of-scope logs', async () => {
        const crossOrigin = await handleAiTasksRequest(
            taskRequest({ text: 'x' }, { Origin: 'https://evil.example' }),
            makeEnv(),
            [testModule],
            { authorize: authorizeOk },
        );
        expect(crossOrigin.status).toBe(403);
        expect(await crossOrigin.json()).toMatchObject({ code: 'origin_not_allowed' });

        const forbidden = await handleAiTasksRequest(
            taskRequest({ text: 'x' }),
            makeEnv(),
            [testModule],
            { authorize: async () => { throw new LedgerAdminAuthorizationError(); } },
        );
        expect(forbidden.status).toBe(403);
        expect(await forbidden.json()).toMatchObject({ code: 'ai_forbidden' });

        const unconfiguredAuth = await handleAiTasksRequest(
            taskRequest({ text: 'x' }),
            makeEnv(),
            [testModule],
            { authorize: async () => { throw new LedgerAdminConfigurationError('missing'); } },
        );
        expect(unconfiguredAuth.status).toBe(503);

        const missingLog = await handleAiTasksRequest(
            taskRequest({ text: 'x' }),
            makeEnv({ LEDGER: makeLedger({ logFound: false }) as unknown as Fetcher }),
            [testModule],
            { authorize: authorizeOk },
        );
        expect(missingLog.status).toBe(404);
        expect(await missingLog.json()).toMatchObject({ code: 'log_not_found' });
    });

    it('gates disabled capabilities, missing credentials, unknown tasks, bad content type, oversized body, and invalid input', async () => {
        const disabled = await handleAiTasksRequest(
            taskRequest({ text: 'x' }),
            makeEnv({ AI_CAPABILITIES: '' }),
            [testModule],
            { authorize: authorizeOk },
        );
        expect(disabled.status).toBe(503);
        expect(await disabled.json()).toMatchObject({ code: 'ai_unconfigured' });

        const noCreds = await handleAiTasksRequest(
            taskRequest({ text: 'x' }),
            makeEnv({ GEMINI_API_KEY: undefined }),
            [testModule],
            { authorize: authorizeOk },
        );
        expect(noCreds.status).toBe(503);

        const unknown = await handleAiTasksRequest(
            new Request(`https://app.example/api/ai/v1/logs/${LOG_ID}/tasks/no-such-task`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: '{}',
            }),
            makeEnv(),
            [testModule],
            { authorize: authorizeOk },
        );
        expect(unknown.status).toBe(404);

        const wrongType = await handleAiTasksRequest(
            taskRequest('{}', { 'Content-Type': 'text/plain' }),
            makeEnv(),
            [testModule],
            { authorize: authorizeOk },
        );
        expect(wrongType.status).toBe(415);

        const tooBig = await handleAiTasksRequest(
            taskRequest({ text: 'a'.repeat(5000) }),
            makeEnv(),
            [testModule],
            { authorize: authorizeOk },
        );
        expect(tooBig.status).toBe(413);

        const badInput = await handleAiTasksRequest(
            taskRequest({ wrong: 123 }),
            makeEnv(),
            [testModule],
            { authorize: authorizeOk },
        );
        expect(badInput.status).toBe(400);
        expect(await badInput.json()).toMatchObject({ code: 'invalid_request', error: 'Expected text' });
    });

    it('maps output validation failures and provider errors to fixed HTTP statuses', async () => {
        const invalidOut = await handleAiTasksRequest(
            taskRequest({ text: 'x' }),
            makeEnv(),
            [testModule],
            {
                authorize: authorizeOk,
                fetch: (async () => Response.json({
                    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"label":"BAD"}' }] } }],
                })) as unknown as typeof fetch,
            },
        );
        expect(invalidOut.status).toBe(502);
        expect(await invalidOut.json()).toMatchObject({ code: 'ai_invalid_output' });

        const safetyBlocked = await handleAiTasksRequest(
            taskRequest({ text: 'x' }),
            makeEnv(),
            [testModule],
            {
                authorize: authorizeOk,
                fetch: (async () => Response.json({
                    candidates: [{ finishReason: 'SAFETY' }],
                })) as unknown as typeof fetch,
            },
        );
        expect(safetyBlocked.status).toBe(422);
        expect(await safetyBlocked.json()).toMatchObject({ code: 'ai_safety_blocked' });

        const rateLimited = await handleAiTasksRequest(
            taskRequest({ text: 'x' }),
            makeEnv(),
            [testModule],
            {
                authorize: authorizeOk,
                fetch: (async () => new Response('{}', { status: 429 })) as unknown as typeof fetch,
            },
        );
        expect(rateLimited.status).toBe(429);
        expect(await rateLimited.json()).toMatchObject({ code: 'ai_rate_limited' });

        const timedOut = await handleAiTasksRequest(
            taskRequest({ text: 'x' }),
            makeEnv(),
            [testModule],
            {
                authorize: authorizeOk,
                fetch: (async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); }) as unknown as typeof fetch,
            },
        );
        expect(timedOut.status).toBe(504);
        expect(await timedOut.json()).toMatchObject({ code: 'ai_timeout' });
    });
});
