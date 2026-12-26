import {
    AiOutputError,
    AiRequestError,
    type AiTaskDefinition,
    type ServerModule,
} from "@hearthlog/contracts";
import {
    DEFAULT_AI_TASK_BODY_BYTES,
    DEFAULT_AI_TASK_TIMEOUT_MS,
    isAiCapability,
    MAX_AI_TASK_BODY_BYTES,
    MAX_AI_TASK_TIMEOUT_MS,
    parseEnabledCapabilities,
    type AiStatusResponse,
    type AiTaskResponse,
} from "@hearthlog/contracts/ai/capabilities";
import {
    authorizeStorRequest,
    LedgerAdminAuthorizationError,
    LedgerAdminConfigurationError,
    type LedgerAdminIdentity,
} from "./access-auth";
import { LedgerScopeError, verifyLogAppId } from "./ledger-scope";
import { readBodyCapped } from "./request-body";
import {
    geminiConfigFromEnv,
    GeminiError,
    generateStructuredJson,
    type GeminiEnv,
} from "./ai/gemini";

/**
 * Same-origin gateway for structured generative AI tasks (Gemini) and AI status
 * checks. The browser sends domain data only — never prompt text or schemas.
 * The Worker verifies the Access session, Ledger log, and site opt-in list,
 * calls Gemini with its server-side credential, validates the structured output
 * through the owning module's `AiTaskDefinition`, and returns typed JSON.
 * Inputs and outputs are never logged and error messages are fixed strings.
 */

const PREFIX = "/api/ai/v1";
const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const TASK_ROUTE = new RegExp(`^${PREFIX}/logs/(${UUID})/tasks/([a-z0-9-]+)$`);
const STATUS_ROUTE = new RegExp(`^${PREFIX}/logs/(${UUID})/status$`);

export type AiTasksEnv = Pick<Env,
    "CF_ACCESS_APP_AUD" | "CF_ACCESS_TEAM_DOMAIN" | "LEDGER" | "LEDGER_AUTH_TOKEN" | "STOR_AUTHORIZED_EMAILS"
> & GeminiEnv & { AI?: unknown; AI_CAPABILITIES?: string };

type Authorizer = (request: Request, env: AiTasksEnv) => Promise<LedgerAdminIdentity>;

export interface AiTasksOptions {
    authorize?: Authorizer;
    fetch?: typeof fetch;
}

export function isAiTaskOrStatusPath(pathname: string): boolean {
    return TASK_ROUTE.test(pathname) || STATUS_ROUTE.test(pathname);
}

export async function handleAiTasksRequest(
    request: Request,
    env: AiTasksEnv,
    modules: ReadonlyArray<ServerModule<Env>>,
    options: AiTasksOptions = {},
): Promise<Response> {
    const authorize = options.authorize ?? authorizeStorRequest;
    const url = new URL(request.url);
    const statusMatch = url.pathname.match(STATUS_ROUTE);
    const taskMatch = statusMatch ? null : url.pathname.match(TASK_ROUTE);

    if (!statusMatch && !taskMatch) {
        return errorResponse(404, "ai_route_not_found", "AI route not found");
    }

    const origin = request.headers.get("Origin");
    if (origin !== null && origin !== url.origin) {
        return errorResponse(403, "origin_not_allowed", "Cross-origin AI requests are not allowed");
    }

    try {
        await authorize(request, env);
    } catch (error) {
        return errorResponse(
            error instanceof LedgerAdminConfigurationError ? 503 : 403,
            error instanceof LedgerAdminConfigurationError ? "ai_unconfigured" : "ai_forbidden",
            error instanceof LedgerAdminAuthorizationError ? "Hearthlog access is required" : "AI tasks are unavailable",
        );
    }

    const logId = (statusMatch ?? taskMatch)![1];
    try {
        await verifyLogAppId(logId, env);
    } catch (error) {
        return error instanceof LedgerScopeError
            ? errorResponse(error.status, error.code, error.message)
            : errorResponse(503, "ledger_verification_failed", "The selected log could not be verified");
    }

    if (statusMatch) {
        if (request.method !== "GET") {
            return errorResponse(405, "method_not_allowed", "Only GET is supported for AI status");
        }
        const status: AiStatusResponse = {
            decisions: Boolean(env.AI),
            gemini: Boolean(geminiConfigFromEnv(env)),
            enabled: [...enabledCapabilitiesFor(env.AI_CAPABILITIES, modules)] as AiStatusResponse["enabled"],
        };
        return secureResponse(JSON.stringify(status), {
            headers: { "Content-Type": "application/json; charset=utf-8" },
        });
    }

    const taskId = taskMatch![2];
    if (request.method !== "POST") {
        return errorResponse(405, "method_not_allowed", "Only POST is supported for AI tasks");
    }

    const taskDef = taskDefinitionFor(modules, taskId);
    if (!taskDef) {
        return errorResponse(404, "ai_route_not_found", "AI route not found");
    }
    if (!enabledCapabilitiesFor(env.AI_CAPABILITIES, modules).has(taskId)) {
        return errorResponse(503, "ai_unconfigured", "This AI task is not enabled for this site");
    }
    const config = geminiConfigFromEnv(env);
    if (!config) {
        return errorResponse(503, "ai_unconfigured", "Gemini AI is not configured for this site");
    }

    if (request.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
        return errorResponse(415, "unsupported_content_type", "Send JSON");
    }

    const maxBytes = clampInt(taskDef.maxBodyBytes ?? DEFAULT_AI_TASK_BODY_BYTES, 1024, MAX_AI_TASK_BODY_BYTES);
    const declaredLength = Number(request.headers.get("Content-Length"));
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) return tooLarge();
    const bytes = request.body ? await readBodyCapped(request.body, maxBytes) : new Uint8Array();
    if (bytes === null) return tooLarge();

    let parsedInput: unknown;
    try {
        const rawBody: unknown = JSON.parse(new TextDecoder().decode(bytes));
        parsedInput = taskDef.parseInput(rawBody);
    } catch (error) {
        return errorResponse(400, "invalid_request", error instanceof AiRequestError ? error.message : "Send valid JSON");
    }

    const promptSpec = taskDef.buildPrompt(parsedInput);
    const timeoutMs = clampInt(taskDef.timeoutMs ?? DEFAULT_AI_TASK_TIMEOUT_MS, 2_000, MAX_AI_TASK_TIMEOUT_MS);

    try {
        const rawOutput = await generateStructuredJson(
            config,
            {
                systemInstruction: promptSpec.systemInstruction,
                prompt: promptSpec.prompt,
                responseSchema: promptSpec.responseSchema,
                tier: taskDef.model ?? "flash",
                safety: taskDef.safety ?? "default",
                temperature: promptSpec.temperature,
                maxOutputTokens: promptSpec.maxOutputTokens,
                timeoutMs,
            },
            { fetch: options.fetch },
        );
        const result = taskDef.parseOutput(rawOutput.data, parsedInput);
        const response: AiTaskResponse = {
            model: rawOutput.model,
            result,
            usage: rawOutput.usage,
        };
        return secureResponse(JSON.stringify(response), {
            headers: { "Content-Type": "application/json; charset=utf-8" },
        });
    } catch (error) {
        if (error instanceof AiOutputError) {
            return errorResponse(502, "ai_invalid_output", "The AI model returned an unusable response");
        }
        if (error instanceof GeminiError) {
            switch (error.code) {
                case "timeout":
                    return errorResponse(504, "ai_timeout", "The AI model timed out");
                case "rate_limited":
                    return errorResponse(429, "ai_rate_limited", "The AI model is busy; try again shortly");
                case "safety_blocked":
                    return errorResponse(422, "ai_safety_blocked", "The AI model refused to process this content");
                case "unauthorized":
                    return errorResponse(502, "ai_credential_rejected", "The AI provider rejected the server credential");
                case "invalid_output":
                case "empty_response":
                    return errorResponse(502, "ai_invalid_output", "The AI model returned an unusable response");
                default:
                    return errorResponse(error.status === 413 ? 413 : 502, "ai_failed", "The AI model request failed");
            }
        }
        throw error;
    }
}

function taskDefinitionFor(modules: ReadonlyArray<ServerModule<Env>>, taskId: string): AiTaskDefinition | null {
    for (const module of modules) {
        const def = module.aiTasks?.[taskId];
        if (def) return def;
    }
    return null;
}

function enabledCapabilitiesFor(
    raw: string | null | undefined,
    modules: ReadonlyArray<ServerModule<Env>>,
): Set<string> {
    const enabled = new Set<string>(parseEnabledCapabilities(raw));
    const registered = new Set<string>();
    for (const module of modules) {
        for (const id of Object.keys(module.ai ?? {})) registered.add(id);
        for (const id of Object.keys(module.aiTasks ?? {})) registered.add(id);
    }
    for (const part of (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
        if (isAiCapability(part) || registered.has(part)) enabled.add(part);
    }
    return enabled;
}

function clampInt(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, Math.round(value)));
}

function tooLarge(): Response {
    return errorResponse(413, "body_too_large", "The request is too large");
}

function errorResponse(status: number, code: string, message: string): Response {
    return secureResponse(JSON.stringify({ code, error: message }), {
        status,
        headers: { "Content-Type": "application/json; charset=utf-8" },
    });
}

function secureResponse(body: BodyInit | null, init: ResponseInit = {}): Response {
    const headers = new Headers(init.headers);
    headers.set("Cache-Control", "no-store");
    headers.set("X-Content-Type-Options", "nosniff");
    return new Response(body, { ...init, headers });
}
