import assert from 'node:assert/strict';
import test from 'node:test';

import { collectSecrets, isBucketAlreadyExistsError } from './ensure-tenant.js';

/**
 * The deploy matrix runs `ensure-tenant` once per site in parallel, so
 * concurrent processes race to create the shared R2 buckets. Losers must treat
 * Cloudflare's "already exists and you own it" answer as success.
 */
test('treats a raced R2 bucket create as already provisioned', () => {
	assert.equal(
		isBucketAlreadyExistsError(
			'The bucket you tried to create already exists, and you own it. [code: 10004]',
		),
		true,
	);
	assert.equal(
		isBucketAlreadyExistsError(
			'[code: 10004] The bucket you tried to create already exists, and you own it.',
		),
		true,
	);
});

test('does not swallow real R2 failures', () => {
	assert.equal(
		isBucketAlreadyExistsError(
			"The bucket you tried to create already exists, and you don't own it. [code: 10004]",
		),
		false,
	);
	assert.equal(
		isBucketAlreadyExistsError('already exists'),
		false,
		'a bare phrase without code and ownership stays a failure',
	);
	assert.equal(
		isBucketAlreadyExistsError('Authentication error [code: 10000]'),
		false,
	);
	assert.equal(isBucketAlreadyExistsError(''), false);
});

test('the administrator proxy gets the token of the Ledger the gateway is bound to, not the operator\'s shared one', async () => {
    const before = process.env.LEDGER_ADMIN_TOKEN;
    process.env.LEDGER_ADMIN_TOKEN = 'shared-ledger-token';
    try {
        const infrastructure = { accessTeamDomain: 'https://team.example.com' };
        const admin = { id: 'st', admin: true, integrations: [] };
        const own = await collectSecrets(admin, infrastructure, 'gateway-token', undefined, undefined, 'own-ledger-token');
        assert.equal(own.LEDGER_ADMIN_TOKEN, 'own-ledger-token');
        assert.equal(own.LEDGER_AUTH_TOKEN, 'gateway-token');
        // No Ledger contacted (--skip-ledger): the operator's variable is the fallback.
        assert.equal((await collectSecrets(admin, infrastructure, null, undefined, undefined)).LEDGER_ADMIN_TOKEN, 'shared-ledger-token');
        // A site without the proxy never receives an administrator token.
        assert.equal('LEDGER_ADMIN_TOKEN' in await collectSecrets({ ...admin, admin: false }, infrastructure, null, undefined, undefined, 'own-ledger-token'), false);
    } finally {
        if (before === undefined) delete process.env.LEDGER_ADMIN_TOKEN;
        else process.env.LEDGER_ADMIN_TOKEN = before;
    }
});

test('module secrets use the selected site, require declared credentials, and ignore undeclared environment values', async () => {
    const { moduleSecretsFromEnvironment } = await import('./ensure-tenant.js');
    const declarations = [{ secrets: [{ name: 'MEDIA_KEY' }] }];
    assert.deepEqual(moduleSecretsFromEnvironment('alpha', declarations, { MEDIA_KEY: 'generic', MEDIA_KEY_ALPHA: 'alpha-only', OTHER: 'ignored' }), { MEDIA_KEY: 'alpha-only' });
    assert.deepEqual(moduleSecretsFromEnvironment('beta', declarations, { MEDIA_KEY: 'generic' }), { MEDIA_KEY: 'generic' });
    assert.throws(() => moduleSecretsFromEnvironment('beta', declarations, {}), /supply MEDIA_KEY_BETA/);
    assert.deepEqual(moduleSecretsFromEnvironment('beta', [], { MEDIA_KEY: 'ignored' }), {});
});

test('an optional module secret is set when supplied and skipped when not', async () => {
    const { moduleSecretsFromEnvironment } = await import('./ensure-tenant.js');
    const declarations = [{ secrets: [{ name: 'BANK_KEY', optional: true }, { name: 'MEDIA_KEY' }] }];
    assert.deepEqual(moduleSecretsFromEnvironment('alpha', declarations, { MEDIA_KEY: 'm' }), { MEDIA_KEY: 'm' });
    assert.deepEqual(moduleSecretsFromEnvironment('alpha', declarations, { MEDIA_KEY: 'm', BANK_KEY_ALPHA: 'b' }), { BANK_KEY: 'b', MEDIA_KEY: 'm' });
    assert.throws(() => moduleSecretsFromEnvironment('alpha', declarations, { BANK_KEY: 'b' }), /supply MEDIA_KEY_ALPHA/);
});

test('Gemini platform secrets prefer site-scoped GEMINI_* values and fall back to VERTEX_* and INVOICE_EXTRACTION_*', async () => {
    const { geminiSecretsFromEnvironment } = await import('./ensure-tenant.js');
    assert.deepEqual(geminiSecretsFromEnvironment('alpha', {}), {});
    assert.deepEqual(
        geminiSecretsFromEnvironment('alpha', {
            GEMINI_API_KEY: 'shared',
            GEMINI_API_KEY_ALPHA: 'site-specific',
            VERTEX_API_KEY: 'vertex-key',
        }),
        { GEMINI_API_KEY: 'site-specific' },
    );
    assert.deepEqual(
        geminiSecretsFromEnvironment('alpha', {
            VERTEX_API_KEY: 'vertex-key',
            VERTEX_SERVICE_ACCOUNT: '{"project_id":"p"}',
        }),
        { GEMINI_API_KEY: 'vertex-key', GEMINI_SERVICE_ACCOUNT: '{"project_id":"p"}' },
    );
    assert.deepEqual(
        geminiSecretsFromEnvironment('alpha', {
            INVOICE_EXTRACTION_API_KEY: 'legacy-key',
            INVOICE_EXTRACTION_SERVICE_ACCOUNT: '{"project_id":"legacy"}',
        }),
        { GEMINI_API_KEY: 'legacy-key', GEMINI_SERVICE_ACCOUNT: '{"project_id":"legacy"}' },
    );
});
