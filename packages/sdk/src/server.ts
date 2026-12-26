export { DurableObject } from 'cloudflare:workers';

/**
 * Module API v0 for gateway Worker code: Access authorization, Ledger scope
 * verification, and request bodies. A module's server entry imports only this
 * (plus its own files); the host keeps the Ledger proxy, session, and admin.
 */
export {
    authorizeStorRequest,
    LedgerAdminAuthorizationError,
    LedgerAdminConfigurationError,
    type LedgerAdminIdentity,
    type StorAuthEnv,
} from '@hearthlog/cloudflare/access-auth.js';
export { isUuid, LedgerScopeError, verifyLogAppId, type LedgerScopeEnv } from '@hearthlog/cloudflare/ledger-scope.js';
export { readBodyCapped } from '@hearthlog/cloudflare/request-body.js';
export { readLedgerCheckpoint } from '@hearthlog/cloudflare/checkpoint-reader.js';
export {
    buildSafetySettings,
    DEFAULT_FLASH_MODEL,
    DEFAULT_LOCATION,
    DEFAULT_PRO_MODEL,
    geminiConfigFromEnv,
    geminiEndpoint,
    GeminiError,
    generateStructuredJson,
    resolveGeminiModel,
    type GeminiCallOptions,
    type GeminiConfig,
    type GeminiContentPart,
    type GeminiEnv,
    type GeminiErrorCode,
    type GeminiJsonOutput,
    type GeminiJsonRequest,
    type GeminiServiceAccount,
} from '@hearthlog/cloudflare/ai/gemini.js';
export {
    aiInput,
    AiOutputError,
    AiRequestError,
    GATEWAY_CRONS,
    MAX_INBOUND_EMAIL_BYTES,
} from '@hearthlog/contracts';
export type {
    AiCapabilityDefinition, AiDecisionOption, AiTaskDefinition, AiTaskPromptSpec,
    DevServerContext, DevServerModule, EmailHandler, EmailRequest, FileContributor, ForkFile, ForkHistoryEvent, InboundEmail, IntegrationHandler,
    IntegrationRequest, ServerIntegration, ServerJobContext, ServerModule, ServiceAppend, ServiceEvent,
} from '@hearthlog/contracts';
export { serverIntegrationsFor } from '@hearthlog/cloudflare/integrations/server.js';
export { deterministicUuid } from '@hearthlog/contracts/integrations/ids';
export { IntegrationRequestError } from '@hearthlog/contracts/integrations/service';

// Shared accepted-history semantics for module-owned private file references.
export { selectReplayEvents, type ReplayEvent } from "@hearthlog/contracts/history/replay-selection";
