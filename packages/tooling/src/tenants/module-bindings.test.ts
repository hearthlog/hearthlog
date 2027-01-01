import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ModuleBinding, ModuleManifest } from '@hearthlog/contracts';

import { TenantConfigError, type InfrastructureDefinition } from './tenant-config.js';
import { manifestBindings } from './wrangler-config.js';

const ID = 'org.example.media';
const VAULT: ModuleBinding = { binding: 'VAULT', type: 'service', setting: 'vaultWorker', entrypointSetting: 'vaultEntrypoint', optional: true };

function bind(bindings: ModuleBinding[], settings: Record<string, string>) {
    const manifest = { id: ID, server: { entry: './src/server/index.ts', bindings } } as unknown as ModuleManifest;
    return manifestBindings([manifest], { moduleSettings: { [ID]: settings } } as unknown as InfrastructureDefinition);
}

test('a service is bound with its entrypoint, or without one when it names none', () => {
    assert.deepEqual(bind([VAULT], { vaultWorker: 'example-vault', vaultEntrypoint: 'Vault_media' }).services, [{ binding: 'VAULT', service: 'example-vault', entrypoint: 'Vault_media' }]);
    assert.deepEqual(bind([{ binding: 'OTHER', type: 'service', setting: 'otherWorker' }], { otherWorker: 'example-other' }).services, [{ binding: 'OTHER', service: 'example-other' }]);
});

test('an optional service is left out when nothing is set', () => {
    assert.deepEqual(bind([VAULT], {}).services, []);
});

test('a Worker without its entrypoint is refused, so the default one is never bound instead', () => {
    assert.throws(() => bind([VAULT], { vaultWorker: 'example-vault' }), (error) => error instanceof TenantConfigError && /vaultEntrypoint is required/.test(error.message));
    assert.throws(() => bind([VAULT], { vaultEntrypoint: 'Vault_media' }), /vaultWorker is required with vaultEntrypoint/);
});

test('required, malformed and unknown settings are refused by name', () => {
    assert.throws(() => bind([{ ...VAULT, optional: false }], {}), /vaultWorker is required/);
    assert.throws(() => bind([VAULT], { vaultWorker: 'example-vault', vaultEntrypoint: 'Vault media' }), /vaultEntrypoint must be the name of a Worker entrypoint/);
    assert.throws(() => bind([VAULT], { vaultWorkr: 'example-vault' }), /unknown key "vaultWorkr"/);
});
