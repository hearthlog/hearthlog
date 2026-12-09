import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    buildSafetySettings,
    clearGeminiTokenCache,
    DEFAULT_FLASH_MODEL,
    DEFAULT_LOCATION,
    DEFAULT_PRO_MODEL,
    geminiConfigFromEnv,
    geminiEndpoint,
    GeminiError,
    generateStructuredJson,
    resolveGeminiModel,
} from './gemini';

const SAMPLE_SCHEMA = {
    type: 'object',
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
} as const;

function rsaPrivateKeyPem(): string {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

describe('geminiConfigFromEnv & endpoints', () => {
    it('returns null when no credentials are configured', () => {
        expect(geminiConfigFromEnv({})).toBeNull();
        expect(geminiConfigFromEnv({ GEMINI_SERVICE_ACCOUNT: '{invalid' })).toBeNull();
        expect(geminiConfigFromEnv({ GEMINI_PROVIDER: 'developer', GEMINI_SERVICE_ACCOUNT: '{"client_email":"a","private_key":"b","project_id":"c"}' })).toBeNull();
    });

    it('falls back to existing INVOICE_EXTRACTION_* secrets and model/location overrides', () => {
        const cfg = geminiConfigFromEnv({
            INVOICE_EXTRACTION_API_KEY: 'vk-legacy',
            INVOICE_EXTRACTION_MODEL: 'gemini-custom-flash',
            INVOICE_EXTRACTION_LOCATION: 'europe-west4',
        });
        expect(cfg).toEqual({
            provider: 'vertex',
            mode: 'api-key',
            flashModel: 'gemini-custom-flash',
            proModel: DEFAULT_PRO_MODEL,
            location: 'europe-west4',
            apiKey: 'vk-legacy',
        });
    });

    it('prefers explicit GEMINI_* settings over INVOICE_EXTRACTION_* fallbacks', () => {
        const cfg = geminiConfigFromEnv({
            GEMINI_API_KEY: 'vk-explicit',
            INVOICE_EXTRACTION_API_KEY: 'vk-legacy',
            GEMINI_FLASH_MODEL: 'gemini-fast',
            GEMINI_PRO_MODEL: 'gemini-deep',
            GEMINI_LOCATION: 'us-central1',
        });
        expect(cfg).toEqual({
            provider: 'vertex',
            mode: 'api-key',
            flashModel: 'gemini-fast',
            proModel: 'gemini-deep',
            location: 'us-central1',
            apiKey: 'vk-explicit',
        });
        expect(resolveGeminiModel(cfg!, 'flash')).toBe('gemini-fast');
        expect(resolveGeminiModel(cfg!, 'pro')).toBe('gemini-deep');
        expect(resolveGeminiModel(cfg!, 'flash', 'gemini-override')).toBe('gemini-override');
    });

    it('builds Vertex express, Vertex service-account (global + regional), and Developer API endpoints', () => {
        const express = geminiConfigFromEnv({ GEMINI_API_KEY: 'vk-1' })!;
        expect(geminiEndpoint(express, DEFAULT_FLASH_MODEL)).toBe(
            `https://aiplatform.googleapis.com/v1/publishers/google/models/${DEFAULT_FLASH_MODEL}:generateContent?key=vk-1`,
        );

        const dev = geminiConfigFromEnv({ GEMINI_PROVIDER: 'developer', GEMINI_API_KEY: 'dk-1' })!;
        expect(geminiEndpoint(dev, DEFAULT_FLASH_MODEL)).toBe(
            `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_FLASH_MODEL}:generateContent?key=dk-1`,
        );

        const saGlobal = geminiConfigFromEnv({
            GEMINI_SERVICE_ACCOUNT: JSON.stringify({
                client_email: 'bot@proj.iam.gserviceaccount.com',
                private_key: 'pem',
                private_key_id: 'kid-1',
                project_id: 'my-proj',
            }),
        })!;
        expect(saGlobal.location).toBe(DEFAULT_LOCATION);
        expect(geminiEndpoint(saGlobal, DEFAULT_PRO_MODEL)).toBe(
            `https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/publishers/google/models/${DEFAULT_PRO_MODEL}:generateContent`,
        );

        const saRegional = { ...saGlobal, location: 'europe-west4' };
        expect(geminiEndpoint(saRegional, DEFAULT_PRO_MODEL)).toBe(
            `https://europe-west4-aiplatform.googleapis.com/v1/projects/my-proj/locations/europe-west4/publishers/google/models/${DEFAULT_PRO_MODEL}:generateContent`,
        );
    });
});

describe('buildSafetySettings', () => {
    it('returns undefined in default mode and turns off all 4 configurable harm categories in relaxed mode', () => {
        expect(buildSafetySettings('vertex', 'default')).toBeUndefined();
        expect(buildSafetySettings('developer', 'default')).toBeUndefined();

        const vertexRelaxed = buildSafetySettings('vertex', 'relaxed');
        expect(vertexRelaxed).toHaveLength(4);
        expect(vertexRelaxed?.every((s) => s.threshold === 'OFF')).toBe(true);
        expect(vertexRelaxed?.map((s) => s.category)).toContain('HARM_CATEGORY_SEXUALLY_EXPLICIT');

        const devRelaxed = buildSafetySettings('developer', 'relaxed');
        expect(devRelaxed).toHaveLength(4);
        expect(devRelaxed?.every((s) => s.threshold === 'BLOCK_NONE')).toBe(true);
    });
});

describe('generateStructuredJson', () => {
    beforeEach(() => {
        clearGeminiTokenCache();
    });

    it('sends relaxed safety settings, skips thought parts, strips JSON code fences, and returns usage', async () => {
        const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
        const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
            return Response.json({
                candidates: [{
                    finishReason: 'STOP',
                    content: {
                        parts: [
                            { thought: true, text: 'let me think...' },
                            { text: '```json\n{"ok":true}\n```' },
                        ],
                    },
                }],
                usageMetadata: {
                    promptTokenCount: 120,
                    candidatesTokenCount: 15,
                    thoughtsTokenCount: 40,
                    totalTokenCount: 175,
                },
            });
        }) as unknown as typeof fetch;

        const cfg = geminiConfigFromEnv({ GEMINI_API_KEY: 'vk-test' })!;
        const out = await generateStructuredJson<{ ok: boolean }>(cfg, {
            systemInstruction: 'Return JSON only',
            prompt: 'Hello',
            responseSchema: SAMPLE_SCHEMA,
            safety: 'relaxed',
            tier: 'flash',
        }, { fetch: mockFetch });

        expect(out).toEqual({
            data: { ok: true },
            model: DEFAULT_FLASH_MODEL,
            usage: {
                promptTokenCount: 120,
                candidatesTokenCount: 15,
                thoughtsTokenCount: 40,
                totalTokenCount: 175,
            },
        });
        expect(calls).toHaveLength(1);
        expect(calls[0]!.body.safetySettings).toEqual(buildSafetySettings('vertex', 'relaxed'));
        expect(calls[0]!.body.generationConfig).toMatchObject({
            responseMimeType: 'application/json',
            responseSchema: SAMPLE_SCHEMA,
            temperature: 0,
        });
    });

    it('signs a Vertex service-account JWT and caches the OAuth token across calls', async () => {
        let tokenRequests = 0;
        let generateRequests = 0;
        const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url === 'https://oauth2.googleapis.com/token') {
                tokenRequests += 1;
                return Response.json({ access_token: 'ya29.cached', expires_in: 3600 });
            }
            generateRequests += 1;
            const auth = new Headers(init?.headers).get('Authorization');
            expect(auth).toBe('Bearer ya29.cached');
            return Response.json({
                candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"ok":true}' }] } }],
            });
        }) as unknown as typeof fetch;

        const sa = JSON.stringify({
            client_email: 'worker@proj.iam.gserviceaccount.com',
            private_key: rsaPrivateKeyPem(),
            private_key_id: 'key-1',
            project_id: 'proj-1',
        });
        const cfg = geminiConfigFromEnv({ GEMINI_SERVICE_ACCOUNT: sa })!;
        let clock = 1_700_000_000_000;

        await generateStructuredJson(cfg, {
            systemInstruction: 's',
            prompt: 'p1',
            responseSchema: SAMPLE_SCHEMA,
        }, { fetch: mockFetch, now: () => clock });
        clock += 120_000;
        await generateStructuredJson(cfg, {
            systemInstruction: 's',
            prompt: 'p2',
            responseSchema: SAMPLE_SCHEMA,
        }, { fetch: mockFetch, now: () => clock });

        expect(tokenRequests).toBe(1);
        expect(generateRequests).toBe(2);
    });

    it('maps provider errors, safety blocks, timeouts, and malformed JSON to typed GeminiError codes', async () => {
        const cfg = geminiConfigFromEnv({ GEMINI_API_KEY: 'vk-test' })!;
        const req = { systemInstruction: 's', prompt: 'p', responseSchema: SAMPLE_SCHEMA };

        await expect(generateStructuredJson(cfg, req, {
            fetch: (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch,
        })).rejects.toMatchObject({ name: 'GeminiError', code: 'unauthorized' });

        await expect(generateStructuredJson(cfg, req, {
            fetch: (async () => new Response('{}', { status: 429 })) as unknown as typeof fetch,
        })).rejects.toMatchObject({ name: 'GeminiError', code: 'rate_limited', status: 429 });

        await expect(generateStructuredJson(cfg, req, {
            fetch: (async () => Response.json({ promptFeedback: { blockReason: 'SAFETY' } })) as unknown as typeof fetch,
        })).rejects.toMatchObject({ name: 'GeminiError', code: 'safety_blocked', status: 422 });

        await expect(generateStructuredJson(cfg, req, {
            fetch: (async () => Response.json({ candidates: [{ finishReason: 'PROHIBITED_CONTENT' }] })) as unknown as typeof fetch,
        })).rejects.toMatchObject({ name: 'GeminiError', code: 'safety_blocked', status: 422 });

        await expect(generateStructuredJson(cfg, req, {
            fetch: (async () => Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'not json' }] } }] })) as unknown as typeof fetch,
        })).rejects.toMatchObject({ name: 'GeminiError', code: 'invalid_output' });

        await expect(generateStructuredJson(cfg, req, {
            fetch: (async () => Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [] } }] })) as unknown as typeof fetch,
        })).rejects.toMatchObject({ name: 'GeminiError', code: 'empty_response' });

        const abortErr = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
        await expect(generateStructuredJson(cfg, req, {
            fetch: (async () => { throw abortErr; }) as unknown as typeof fetch,
        })).rejects.toBeInstanceOf(GeminiError);
        await expect(generateStructuredJson(cfg, req, {
            fetch: (async () => { throw abortErr; }) as unknown as typeof fetch,
        })).rejects.toMatchObject({ code: 'timeout', status: 504 });
    });
});
