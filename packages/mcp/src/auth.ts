/**
 * Authentication providers for the local Hearthlog MCP server.
 *
 * - `cloudflared`: interactive Cloudflare Access + Google OAuth via `cloudflared
 *   access login` and `cloudflared access token`, hitting the existing
 *   `/api/ledger/*` gateway routes with zero backend changes.
 * - `local-dev`: reads `.wrangler/development/st-local-ledger.json` for local
 *   `hearthlog dev-ledger` development and testing.
 */

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { AuthenticationError } from '@hearthlog/runtime/engine/index.js';
import {
    localLedgerCredentialPath,
    readLocalLedgerCredential,
} from '@hearthlog/tooling/dev/local-development.js';

const execFileAsync = promisify(execFile);

export interface AuthStatus {
    readonly kind: 'cloudflared' | 'local-dev';
    readonly authenticated: boolean;
    readonly origin: string;
    readonly email?: string;
    readonly expiresAt?: string;
    readonly expiresInSeconds?: number;
    readonly loginHint?: string;
}

export interface AuthProvider {
    readonly kind: 'cloudflared' | 'local-dev';
    readonly origin: string;
    readonly ledgerBaseUrl: string;
    readonly loginHint: string;
    getHeaders(): Promise<Record<string, string>>;
    status(): Promise<AuthStatus>;
    login?(): Promise<void>;
    invalidate?(): void;
}

export interface DecodedAccessClaims {
    exp?: number;
    email?: string;
    type?: string;
    iss?: string;
}

/**
 * Decode JWT payload claims for local expiry/display hints only.
 * Cryptographic verification always happens at Cloudflare Access and the gateway Worker.
 */
export function decodeJwtPayload(token: string): DecodedAccessClaims | null {
    const parts = token.trim().split('.');
    if (parts.length !== 3 || !parts[1]) return null;
    try {
        const normalized = parts[1].replaceAll('-', '+').replaceAll('_', '/');
        const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
        const parsed = JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as Record<string, unknown>;
        return {
            exp: typeof parsed.exp === 'number' ? parsed.exp : undefined,
            email: typeof parsed.email === 'string' ? parsed.email : undefined,
            type: typeof parsed.type === 'string' ? parsed.type : undefined,
            iss: typeof parsed.iss === 'string' ? parsed.iss : undefined,
        };
    } catch {
        return null;
    }
}

/**
 * Wraps `fetch` so Cloudflare Access edge rejections (302 redirects to login or
 * non-JSON 401/403 HTML pages) surface cleanly as `AuthenticationError`.
 */
export function createAccessSafeFetch(
    baseFetch: typeof fetch = globalThis.fetch,
    onAuthFailure?: () => void,
): typeof fetch {
    return async (input, init) => {
        const response = await baseFetch(input, {
            ...init,
            redirect: 'manual',
        });
        if (response.status >= 300 && response.status < 400) {
            onAuthFailure?.();
            throw new AuthenticationError(
                'Cloudflare Access session expired (redirected to login)',
                401,
                'access_session_expired',
            );
        }
        if (response.status === 401 || response.status === 403) {
            const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
            if (!contentType.includes('application/json')) {
                onAuthFailure?.();
                throw new AuthenticationError(
                    'Cloudflare Access session expired or unauthorized',
                    response.status,
                    'access_session_expired',
                );
            }
        }
        return response;
    };
}

export interface CloudflaredAuthOptions {
    origin: string;
    siteId?: string;
    binary?: string;
    readToken?: (origin: string) => Promise<string>;
    runLogin?: (origin: string) => Promise<void>;
    now?: () => number;
}

async function defaultReadCloudflaredToken(binary: string, origin: string): Promise<string> {
    try {
        const { stdout } = await execFileAsync(binary, ['access', 'token', `-app=${origin}`], {
            timeout: 10_000,
        });
        const token = stdout.trim();
        if (!token || token.split('.').length !== 3) {
            throw new AuthenticationError(
                `No valid Cloudflare Access token cached for ${origin}`,
                401,
                'access_session_missing',
            );
        }
        return token;
    } catch (error: unknown) {
        if (error instanceof AuthenticationError) throw error;
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') {
            throw new AuthenticationError(
                `cloudflared CLI ("${binary}") is not installed; install cloudflared and run "hearthlog mcp login"`,
                401,
                'cloudflared_missing',
            );
        }
        throw new AuthenticationError(
            `No active Cloudflare Access session for ${origin}; run "hearthlog mcp login"`,
            401,
            'access_session_missing',
        );
    }
}

async function defaultRunCloudflaredLogin(binary: string, origin: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const child = spawn(binary, ['access', 'login', origin], { stdio: 'inherit' });
        child.on('error', (error) => {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
                reject(new Error(`cloudflared CLI ("${binary}") is not installed. Install it (e.g. brew install cloudflared) and retry.`));
            } else {
                reject(error);
            }
        });
        child.on('exit', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`cloudflared access login exited with code ${code ?? 'unknown'}`));
        });
    });
}

export function createCloudflaredAuthProvider(options: CloudflaredAuthOptions): AuthProvider {
    const normalizedOrigin = new URL(options.origin).origin;
    const binary = options.binary ?? 'cloudflared';
    const now = options.now ?? Date.now;
    const readToken = options.readToken ?? ((origin) => defaultReadCloudflaredToken(binary, origin));
    const runLogin = options.runLogin ?? ((origin) => defaultRunCloudflaredLogin(binary, origin));
    const loginHint = options.siteId
        ? `Run "hearthlog mcp login --site ${options.siteId}" to authenticate via Cloudflare Access / Google OAuth.`
        : 'Run "hearthlog mcp login" to authenticate via Cloudflare Access / Google OAuth.';

    let cached: { token: string; claims: DecodedAccessClaims | null; validUntilMs: number } | null = null;

    async function loadToken(): Promise<{ token: string; claims: DecodedAccessClaims | null }> {
        const currentMs = now();
        if (cached && currentMs < cached.validUntilMs) {
            return { token: cached.token, claims: cached.claims };
        }
        const token = await readToken(normalizedOrigin);
        const claims = decodeJwtPayload(token);
        if (claims?.exp !== undefined && claims.exp * 1000 <= currentMs + 10_000) {
            cached = null;
            throw new AuthenticationError(
                `Cloudflare Access session for ${normalizedOrigin} has expired. ${loginHint}`,
                401,
                'access_session_expired',
            );
        }
        const expMs = claims?.exp ? claims.exp * 1000 - 60_000 : currentMs + 60_000;
        cached = {
            token,
            claims,
            validUntilMs: Math.min(currentMs + 60_000, expMs),
        };
        return { token, claims };
    }

    return {
        kind: 'cloudflared',
        origin: normalizedOrigin,
        ledgerBaseUrl: `${normalizedOrigin}/api/ledger`,
        loginHint,
        async getHeaders() {
            const { token } = await loadToken();
            return {
                'cf-access-token': token,
                'X-Requested-With': 'XMLHttpRequest',
            };
        },
        async status(): Promise<AuthStatus> {
            try {
                const { claims } = await loadToken();
                const expiresAtMs = claims?.exp ? claims.exp * 1000 : undefined;
                const expiresInSeconds = expiresAtMs ? Math.max(0, Math.floor((expiresAtMs - now()) / 1000)) : undefined;
                return {
                    kind: 'cloudflared',
                    authenticated: true,
                    origin: normalizedOrigin,
                    email: claims?.email,
                    expiresAt: expiresAtMs ? new Date(expiresAtMs).toISOString() : undefined,
                    expiresInSeconds,
                };
            } catch {
                return {
                    kind: 'cloudflared',
                    authenticated: false,
                    origin: normalizedOrigin,
                    loginHint,
                };
            }
        },
        async login() {
            cached = null;
            await runLogin(normalizedOrigin);
            await loadToken();
        },
        invalidate() {
            cached = null;
        },
    };
}

export interface LocalDevAuthOptions {
    hostRoot: string;
    credentialPath?: string;
}

export function createLocalDevAuthProvider(options: LocalDevAuthOptions): AuthProvider {
    const credentialPath = options.credentialPath ?? localLedgerCredentialPath(options.hostRoot);
    const loginHint = 'Start a local Ledger first with "pnpm dev:ledger" (or "hearthlog dev-ledger").';

    async function loadCredential() {
        const credential = await readLocalLedgerCredential(credentialPath);
        if (!credential) {
            throw new AuthenticationError(
                `Local Ledger credential not found at ${credentialPath}. ${loginHint}`,
                401,
                'local_ledger_missing',
            );
        }
        return credential;
    }

    let resolvedBaseUrl = 'http://127.0.0.1:8787';

    return {
        kind: 'local-dev',
        get origin() {
            return resolvedBaseUrl;
        },
        get ledgerBaseUrl() {
            return resolvedBaseUrl;
        },
        loginHint,
        async getHeaders() {
            const credential = await loadCredential();
            resolvedBaseUrl = credential.baseUrl.replace(/\/$/, '');
            return {
                Authorization: `Bearer ${credential.token}`,
            };
        },
        async status(): Promise<AuthStatus> {
            const credential = await readLocalLedgerCredential(credentialPath);
            if (!credential) {
                return {
                    kind: 'local-dev',
                    authenticated: false,
                    origin: resolvedBaseUrl,
                    loginHint,
                };
            }
            resolvedBaseUrl = credential.baseUrl.replace(/\/$/, '');
            return {
                kind: 'local-dev',
                authenticated: true,
                origin: resolvedBaseUrl,
            };
        },
    };
}
