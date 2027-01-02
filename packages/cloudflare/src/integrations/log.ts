/**
 * An integration's own log: reading all of it, and adding events of its own module.
 *
 * For an app that does a module's work outside the browser and keeps its own copy of the log. Its kind has to ask for
 * this in the manifest (`log: true`). The log is the one the site's configuration names, so a caller can neither choose
 * another one nor see which others there are; it adds events and can do nothing else to the log.
 */

import type { ServiceAppend } from "@hearthlog/contracts";
import { integrationLogEvents } from "@hearthlog/contracts/integrations/log";
import type { ActiveIntegration } from "@hearthlog/contracts/integrations/kinds";
import { IntegrationRequestError } from "@hearthlog/contracts/integrations/service";
import { REPLAY_VERSION, type AppendEnv } from "./append";

/** The most one message of a kind with access to its log may hold. */
export const MAX_LOG_BODY_BYTES = 256 * 1024;
const MAX_EVENTS = 512;
/** What can be read, and the parameters that are passed on. */
const READS: Readonly<Record<string, readonly string[]>> = {
    "": [],
    events: ["afterVersion", "limit"],
    maintenance: [],
    checkpoint: ["page"],
};

/** `GET log/session` says which application this is and what its Ledger can do. */
export async function readLog(env: AppendEnv, integration: ActiveIntegration, part: string, query: URLSearchParams): Promise<Response> {
    if (part === "session") {
        const response = await ledger(env, "/session");
        if (!response.ok) return response;
        const { appId, capabilities } = await response.json() as { appId: string; capabilities?: string[] };
        return Response.json({ appId, capabilities });
    }
    const allowed = Object.hasOwn(READS, part) ? READS[part]! : undefined;
    if (!allowed) throw new IntegrationRequestError(404, "integration_not_found", "Integration not found");
    const passed = new URLSearchParams(allowed.flatMap((name) => query.has(name) ? [[name, query.get(name)!]] : []));
    return ledger(env, `/logs/${encodeURIComponent(integration.logId)}${part && `/${part}`}${passed.size ? `?${passed}` : ""}`);
}

/** `PUT log/events` adds events as `service:<integration id>`. The same request id twice adds them once. */
export async function appendToLog(env: AppendEnv, integration: ActiveIntegration, body: unknown): Promise<Response> {
    const append = parseAppend(body, integrationLogEvents(integration.kind) ?? new Map());
    return ledger(env, `/logs/${encodeURIComponent(integration.logId)}/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Ledger-Actor": `service:${integration.id}` },
        body: JSON.stringify(append),
    });
}

function parseAppend(body: unknown, allowed: ReadonlyMap<string, string>): ServiceAppend {
    const { requestId, events } = record(body) ?? {};
    if (typeof requestId !== "string" || !Array.isArray(events) || !events.length || events.length > MAX_EVENTS) {
        throw new IntegrationRequestError(400, "invalid_events", `Send a request id and 1 to ${MAX_EVENTS} events`);
    }
    for (const value of events) {
        const event = record(value), payload = record(event?.payload);
        const entity = typeof event?.type === "string" ? allowed.get(event.type) : undefined;
        if (!entity) throw new IntegrationRequestError(400, "event_not_allowed", "This integration cannot add events of that type");
        // Ledger counts versions by entity id alone, so an event must not name another module's record.
        if (typeof payload?.id !== "string" || event!.entityId !== `${entity}:${payload.id}`) {
            throw new IntegrationRequestError(400, "invalid_events", "An event must be about the record in its payload");
        }
    }
    return { requestId, events } as ServiceAppend;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function ledger(env: AppendEnv, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Response> {
    return env.LEDGER.fetch(
        new Request(`https://ledger.internal${path}`, {
            ...init,
            headers: { ...init.headers, Authorization: `Bearer ${env.LEDGER_AUTH_TOKEN}`, "X-Ledger-Replay-Version": REPLAY_VERSION },
        }),
    ).catch(() => {
        throw new IntegrationRequestError(503, "ledger_unavailable", "Ledger could not be reached");
    });
}
