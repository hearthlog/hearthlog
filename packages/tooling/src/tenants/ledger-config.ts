/**
 * The Ledger Worker's config. The Ledger is the same code for every stack; only its Worker name (and, for a site in
 * its own account, the account) differs. The Durable Object classes and their SQLite storage are tied to deployed data
 * and are never renamed.
 */

import { workersDevEnabled, type InfrastructureDefinition } from "./tenant-config.js";
import { WRANGLER_BASE, workerRouting } from "./wrangler-base.js";

export const LEDGER_BASE = {
    main: "./index.ts",
    compatibility_flags: ["nodejs_compat"],
    preview_urls: false,
    durable_objects: {
        bindings: [
            { name: "LEDGER_APP", class_name: "LedgerApp" },
            { name: "APP_REGISTRY", class_name: "AppRegistry" },
        ],
    },
    exports: {
        LedgerApp: { type: "durable-object", storage: "sqlite" },
        AppRegistry: { type: "durable-object", storage: "sqlite" },
    },
    vars: {
        TOKEN_SIGNING_KEY_ID: "v1",
        TOKEN_SIGNING_PREVIOUS_KEY_ID: "",
        ALLOWED_ORIGINS: "",
        // "report" logs payloads that "enforce" would reject with 422; flip to "enforce" once the logs show only
        // intended rejections.
        EVENT_VALIDATION: "report",
        MAINTENANCE_DAILY_WRITES: "10000",
        MAINTENANCE_DAILY_READS: "1000000",
        // Applications whose policy turns on automatic snapshots get one once the log grows this far past the last.
        AUTO_SNAPSHOT_EVENTS: "5000",
    },
    observability: {
        enabled: true,
        logs: { enabled: true, head_sampling_rate: 1 },
        traces: { enabled: true, head_sampling_rate: 0.05 },
    },
} as const;

/**
 * The Ledger Worker of a stack: its name from the infrastructure, the account when the site pins one, and its custom
 * domain when the stack has one (without one it keeps Wrangler's default workers.dev address).
 */
export function buildLedgerConfig(
    infrastructure: Pick<InfrastructureDefinition, "ledgerWorker" | "domains">,
    accountId?: string,
): Record<string, unknown> {
    return {
        name: infrastructure.ledgerWorker,
        main: LEDGER_BASE.main,
        compatibility_date: WRANGLER_BASE.compatibility_date,
        compatibility_flags: LEDGER_BASE.compatibility_flags,
        ...(infrastructure.domains ? workerRouting(infrastructure.domains.ledger, workersDevEnabled(infrastructure)) : {}),
        preview_urls: LEDGER_BASE.preview_urls,
        durable_objects: LEDGER_BASE.durable_objects,
        exports: LEDGER_BASE.exports,
        r2_buckets: [{ binding: 'LEDGER_ARCHIVE', bucket_name: `${infrastructure.ledgerWorker}-archive` }],
        vars: LEDGER_BASE.vars,
        observability: LEDGER_BASE.observability,
        // Pinning the account makes Wrangler refuse to deploy into any other one.
        ...(accountId ? { account_id: accountId } : {}),
    };
}
