import { SignJWT, importPKCS8 } from 'jose';
import type { AiJsonSchema, AiModelTier, AiSafetyMode, AiTaskUsage } from '@hearthlog/contracts/ai/capabilities';

/**
 * Shared Gemini structured-JSON client for Hearthlog Workers.
 *
 * Production sites run on Vertex AI (`aiplatform.googleapis.com`) using either
 * an express-mode API key or an RS256 service account (reusing the same Google
 * Cloud credentials already provisioned for invoice extraction). Setting
 * `GEMINI_PROVIDER=developer` targets `generativelanguage.googleapis.com` for
 * local AI Studio keys.
 */

export const DEFAULT_FLASH_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_PRO_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_LOCATION = 'global';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const OAUTH_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;

const CONFIGURABLE_HARM_CATEGORIES = [
    'HARM_CATEGORY_HATE_SPEECH',
    'HARM_CATEGORY_DANGEROUS_CONTENT',
    'HARM_CATEGORY_HARASSMENT',
    'HARM_CATEGORY_SEXUALLY_EXPLICIT',
] as const;

const BLOCKED_FINISH_REASONS = new Set([
    'SAFETY',
    'PROHIBITED_CONTENT',
    'BLOCKLIST',
    'SPII',
    'RECITATION',
]);

export interface GeminiServiceAccount {
    clientEmail: string;
    privateKey: string;
    privateKeyId: string;
    projectId: string;
}

export interface GeminiConfig {
    provider: 'vertex' | 'developer';
    mode: 'api-key' | 'service-account';
    flashModel: string;
    proModel: string;
    location: string;
    apiKey?: string;
    serviceAccount?: GeminiServiceAccount;
}

export interface GeminiEnv {
    GEMINI_API_KEY?: string;
    GEMINI_SERVICE_ACCOUNT?: string;
    GEMINI_PROVIDER?: string;
    GEMINI_FLASH_MODEL?: string;
    GEMINI_PRO_MODEL?: string;
    GEMINI_LOCATION?: string;
    // Backward-compatible fallback to existing Vertex secrets provisioned for invoice extraction.
    INVOICE_EXTRACTION_API_KEY?: string;
    INVOICE_EXTRACTION_SERVICE_ACCOUNT?: string;
    INVOICE_EXTRACTION_MODEL?: string;
    INVOICE_EXTRACTION_LOCATION?: string;
}

export type GeminiContentPart =
    | { text: string }
    | { inlineData: { mimeType: string; data: string } };

export interface GeminiJsonRequest {
    systemInstruction: string;
    prompt?: string;
    parts?: readonly GeminiContentPart[];
    responseSchema: AiJsonSchema;
    tier?: AiModelTier;
    modelOverride?: string;
    safety?: AiSafetyMode;
    temperature?: number;
    maxOutputTokens?: number;
    timeoutMs?: number;
}

export interface GeminiJsonOutput<T = unknown> {
    data: T;
    model: string;
    usage: AiTaskUsage | null;
}

export type GeminiErrorCode =
    | 'unauthorized'
    | 'rate_limited'
    | 'timeout'
    | 'safety_blocked'
    | 'invalid_output'
    | 'empty_response'
    | 'provider_error';

export class GeminiError extends Error {
    constructor(
        readonly code: GeminiErrorCode,
        readonly status?: number,
    ) {
        // Fixed messages only: inputs and outputs are never logged or echoed.
        super(`Gemini provider ${code}`);
        this.name = 'GeminiError';
    }
}

/** Builds a Gemini config from Worker/dev environment variables, or null when unconfigured. */
export function geminiConfigFromEnv(env: GeminiEnv): GeminiConfig | null {
    const provider: 'vertex' | 'developer' = env.GEMINI_PROVIDER?.trim().toLowerCase() === 'developer' ? 'developer' : 'vertex';
    const flashModel = env.GEMINI_FLASH_MODEL?.trim() || env.INVOICE_EXTRACTION_MODEL?.trim() || DEFAULT_FLASH_MODEL;
    const proModel = env.GEMINI_PRO_MODEL?.trim() || DEFAULT_PRO_MODEL;
    const location = env.GEMINI_LOCATION?.trim() || env.INVOICE_EXTRACTION_LOCATION?.trim() || DEFAULT_LOCATION;

    const apiKey = env.GEMINI_API_KEY?.trim() || env.INVOICE_EXTRACTION_API_KEY?.trim();
    if (apiKey) {
        return { provider, mode: 'api-key', flashModel, proModel, location, apiKey };
    }
    if (provider === 'vertex') {
        const rawSa = env.GEMINI_SERVICE_ACCOUNT?.trim() || env.INVOICE_EXTRACTION_SERVICE_ACCOUNT?.trim();
        if (rawSa) {
            const serviceAccount = parseServiceAccount(rawSa);
            if (serviceAccount) {
                return { provider: 'vertex', mode: 'service-account', flashModel, proModel, location, serviceAccount };
            }
        }
    }
    return null;
}

export function resolveGeminiModel(config: GeminiConfig, tier: AiModelTier = 'flash', override?: string): string {
    if (override?.trim()) return override.trim();
    return tier === 'pro' ? config.proModel : config.flashModel;
}

/** Builds the `generateContent` endpoint URL; exported for tests. */
export function geminiEndpoint(config: GeminiConfig, model: string): string {
    if (config.provider === 'developer') {
        return `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.apiKey ?? '')}`;
    }
    if (config.mode === 'api-key') {
        return `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.apiKey ?? '')}`;
    }
    const host = config.location === 'global' ? 'aiplatform.googleapis.com' : `${config.location}-aiplatform.googleapis.com`;
    const project = config.serviceAccount?.projectId ?? '';
    return `https://${host}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(config.location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
}

/** Builds `safetySettings` for `relaxed` mode (Vertex AI `OFF`, Developer API `BLOCK_NONE`), or undefined for `default`. */
export function buildSafetySettings(
    provider: 'vertex' | 'developer',
    safety: AiSafetyMode = 'default',
): Array<{ category: string; threshold: string }> | undefined {
    if (safety !== 'relaxed') return undefined;
    const threshold = provider === 'vertex' ? 'OFF' : 'BLOCK_NONE';
    return CONFIGURABLE_HARM_CATEGORIES.map((category) => ({ category, threshold }));
}

interface RawResponsePart {
    text?: string;
    thought?: boolean;
}

interface RawGenerateContentResponse {
    candidates?: Array<{
        content?: { parts?: RawResponsePart[] };
        finishReason?: string;
    }>;
    promptFeedback?: {
        blockReason?: string;
    };
    usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
        totalTokenCount?: number;
    };
    error?: { code?: number; message?: string; status?: string };
}

export interface GeminiCallOptions {
    fetch?: typeof fetch;
    now?: () => number;
}

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

/** Clears cached OAuth access tokens (exported for unit tests). */
export function clearGeminiTokenCache(): void {
    tokenCache.clear();
}

export async function generateStructuredJson<T = unknown>(
    config: GeminiConfig,
    request: GeminiJsonRequest,
    options: GeminiCallOptions = {},
): Promise<GeminiJsonOutput<T>> {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const nowFn = options.now ?? Date.now;
    const model = resolveGeminiModel(config, request.tier ?? 'flash', request.modelOverride);
    const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.provider === 'vertex' && config.mode === 'service-account') {
        headers.Authorization = `Bearer ${await serviceAccountToken(config.serviceAccount!, fetchImpl, nowFn, timeoutMs)}`;
    }

    const parts: GeminiContentPart[] = request.parts?.length
        ? [...request.parts]
        : [{ text: request.prompt ?? '' }];

    const safetySettings = buildSafetySettings(config.provider, request.safety ?? 'default');
    const body: Record<string, unknown> = {
        systemInstruction: { parts: [{ text: request.systemInstruction }] },
        contents: [{ role: 'user', parts }],
        generationConfig: {
            temperature: request.temperature ?? 0,
            maxOutputTokens: request.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
            responseMimeType: 'application/json',
            responseSchema: request.responseSchema,
        },
        ...(safetySettings ? { safetySettings } : {}),
    };

    let response: Response;
    try {
        response = await fetchImpl(geminiEndpoint(config, model), {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (error) {
        if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
            throw new GeminiError('timeout', 504);
        }
        throw new GeminiError('provider_error', 502);
    }

    const payload = await readJson(response);
    if (!response.ok) {
        if (response.status === 401 || response.status === 403) throw new GeminiError('unauthorized', 502);
        if (response.status === 429) throw new GeminiError('rate_limited', 429);
        if (response.status === 413) throw new GeminiError('provider_error', 413);
        throw new GeminiError('provider_error', 502);
    }

    if (payload?.promptFeedback?.blockReason) {
        throw new GeminiError('safety_blocked', 422);
    }
    const candidate = payload?.candidates?.[0];
    if (candidate?.finishReason && BLOCKED_FINISH_REASONS.has(candidate.finishReason)) {
        throw new GeminiError('safety_blocked', 422);
    }

    const text = extractResponseText(payload);
    if (!text) throw new GeminiError('empty_response', 502);

    const data = parseJsonText<T>(text);
    return { data, model, usage: readUsage(payload) };
}

function parseServiceAccount(raw: string): GeminiServiceAccount | null {
    try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return null;
        const record = parsed as Record<string, unknown>;
        const clientEmail = typeof record.client_email === 'string' ? record.client_email : '';
        const privateKey = typeof record.private_key === 'string' ? record.private_key : '';
        const projectId = typeof record.project_id === 'string' ? record.project_id : '';
        const privateKeyId = typeof record.private_key_id === 'string' ? record.private_key_id : '';
        if (!clientEmail || !privateKey || !projectId) return null;
        return { clientEmail, privateKey, privateKeyId, projectId };
    } catch {
        return null;
    }
}

function extractResponseText(payload: RawGenerateContentResponse | null): string | null {
    const parts = payload?.candidates?.[0]?.content?.parts ?? [];
    const part = parts.find((candidate) => candidate.thought !== true && typeof candidate.text === 'string');
    return part?.text?.trim() ?? null;
}

function parseJsonText<T>(text: string): T {
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    try {
        return JSON.parse(cleaned) as T;
    } catch {
        throw new GeminiError('invalid_output', 502);
    }
}

function readUsage(payload: RawGenerateContentResponse | null): AiTaskUsage | null {
    const usage = payload?.usageMetadata;
    if (!usage) return null;
    return {
        promptTokenCount: usage.promptTokenCount ?? 0,
        candidatesTokenCount: usage.candidatesTokenCount ?? 0,
        thoughtsTokenCount: usage.thoughtsTokenCount ?? 0,
        totalTokenCount: usage.totalTokenCount ?? 0,
    };
}

async function readJson(response: Response): Promise<RawGenerateContentResponse | null> {
    try {
        return await response.json() as RawGenerateContentResponse;
    } catch {
        return null;
    }
}

async function serviceAccountToken(
    serviceAccount: GeminiServiceAccount,
    fetchImpl: typeof fetch,
    nowFn: () => number,
    timeoutMs: number,
): Promise<string> {
    const cached = tokenCache.get(serviceAccount.clientEmail);
    if (cached && cached.expiresAt > nowFn() + 60_000) return cached.token;

    const nowSec = Math.floor(nowFn() / 1000);
    const key = await importPKCS8(serviceAccount.privateKey, 'RS256');
    const assertion = await new SignJWT({ scope: OAUTH_SCOPE })
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT', ...(serviceAccount.privateKeyId ? { kid: serviceAccount.privateKeyId } : {}) })
        .setIssuer(serviceAccount.clientEmail)
        .setAudience(OAUTH_TOKEN_URL)
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + 3600)
        .sign(key);

    let response: Response;
    try {
        response = await fetchImpl(OAUTH_TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
                assertion,
            }),
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (error) {
        if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
            throw new GeminiError('timeout', 504);
        }
        throw new GeminiError('provider_error', 502);
    }
    if (!response.ok) throw new GeminiError('unauthorized', 502);
    const payload = await response.json().catch(() => null) as { access_token?: string; expires_in?: number } | null;
    if (!payload?.access_token) throw new GeminiError('unauthorized', 502);

    tokenCache.set(serviceAccount.clientEmail, {
        token: payload.access_token,
        expiresAt: nowFn() + (payload.expires_in ?? 3600) * 1000,
    });
    return payload.access_token;
}
