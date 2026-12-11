import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { FeatureId } from '../../../contracts/src/features/registry.js';
import { loadModules } from '../compose/compose-modules.js';
import { buildCalendarPublicConfig } from '../public-workers/calendar-public-config.js';
import { buildLedgerConfig } from './ledger-config.js';
import {
    infrastructureFor,
    loadTenantConfig,
    parseSiteDeployment,
    resolveSite,
    sharedSites,
    siteById,
    TenantConfigError,
    validateDeploymentIsolation,
} from './tenant-config.js';
import { buildTenantWranglerConfig } from './wrangler-config.js';

const resolveForTest = (defaults: Parameters<typeof resolveSite>[0], site: Parameters<typeof resolveSite>[1]) =>
    resolveSite(defaults, site, 'example.workers.dev');
/** Module features are unknown to a catalog without modules; these tests run in `pnpm test:integration`. */
const needsModules = { skip: loadModules().length === 0 && 'needs the modules: pnpm test:integration' };
const ids = (...values: string[]) => values as FeatureId[];

test('a site on its own stack binds only its own Ledger and buckets', async () => {
    const { infrastructure, sites } = await loadTenantConfig();
    const solo = siteById(sites, 'solo');
    assert.ok(solo.deployment);
    const own = infrastructureFor(solo, infrastructure);
    const config = buildTenantWranglerConfig(solo, own) as {
        services: Array<{ service: string }>;
        r2_buckets: Array<{ bucket_name: string }>;
    };
    assert.deepEqual(config.services.map((service) => service.service), ['solo-prod-ledger']);
    assert.ok(config.r2_buckets.every((bucket) => bucket.bucket_name.startsWith('solo-prod-')));
    const sharedNames = new Set(Object.values(infrastructure));
    assert.ok(config.r2_buckets.every((bucket) => !sharedNames.has(bucket.bucket_name)));
    assert.equal(buildLedgerConfig(own).name, 'solo-prod-ledger');
});

test('shared public Workers leave a site on its own stack out, and its feed Worker binds only it', async () => {
    const { infrastructure, sites } = await loadTenantConfig();
    const shared = buildCalendarPublicConfig(infrastructure, sharedSites(sites).map((site) => site.id));
    assert.ok(!shared.services.some((service) => service.service === 'solo'));
    const own = buildCalendarPublicConfig(infrastructureFor(siteById(sites, 'solo'), infrastructure), ['solo']);
    assert.deepEqual(own.services.map((service) => service.service), ['solo']);
    assert.deepEqual(own.r2_buckets, [{ binding: 'CALENDAR_FEEDS', bucket_name: 'solo-prod-calendar-feeds' }]);
});

test('a deployment file must name resources after its site', () => {
    const site = { id: 'solo' };
    assert.deepEqual(parseSiteDeployment(site, { schemaVersion: 1, resourcePrefix: 'solo-prod', ledger: 'dedicated' }), {
        schemaVersion: 1, resourcePrefix: 'solo-prod', ledger: 'dedicated',
    });
    assert.throws(() => parseSiteDeployment(site, { schemaVersion: 1, resourcePrefix: 'alpha-prod', ledger: 'dedicated' }), TenantConfigError);
    assert.throws(() => parseSiteDeployment(site, { schemaVersion: 1, resourcePrefix: 'solo-prod', ledger: 'shared' }), TenantConfigError);
    assert.throws(() => parseSiteDeployment(site, { schemaVersion: 1, resourcePrefix: 'solo-prod', ledger: 'dedicated', bucket: 'x' }), TenantConfigError);
});

test('a stack whose names collide with the shared stack is rejected', async () => {
    const { infrastructure, sites } = await loadTenantConfig();
    const solo = siteById(sites, 'solo');
    assert.doesNotThrow(() => validateDeploymentIsolation(sites, infrastructure));
    const colliding = { ...infrastructure, calendarFeedsBucket: 'solo-prod-calendar-feeds' };
    assert.throws(() => validateDeploymentIsolation([solo], colliding), TenantConfigError);
});

test('Calendar is on for every site, listed or not', () => {
    const base = { id: 'plain', authorizedEmails: ['owner@example.com'] };
    assert.deepEqual(resolveForTest(undefined, { ...base, features: [] }).features, ['calendar']);
    assert.deepEqual(resolveForTest(undefined, { ...base, features: ['calendar'] }).features, ['calendar']);
    assert.throws(() => resolveForTest(undefined, base), TenantConfigError);
});

test('Calendar comes after the features a site lists', needsModules, () => {
    const base = { id: 'plain', authorizedEmails: ['owner@example.com'] };
    assert.deepEqual(resolveForTest(undefined, { ...base, features: ids('calories') }).features, ['calories', 'calendar']);
    assert.deepEqual(resolveForTest(undefined, { ...base, features: ids('calendar', 'calories') }).features, ['calories', 'calendar']);
});

test('module settings are shape-checked and layered key by key, site over deployment over shared', async () => {
    const { parseModuleSettings } = await import('./tenant-config.js');
    assert.deepEqual(parseModuleSettings({ 'org.example.media': { endpoint: 'https://s3.example.com' } }, 'site'), { 'org.example.media': { endpoint: 'https://s3.example.com' } });
    for (const invalid of [[], { Media: {} }, { 'org.example.media': 'x' }, { 'org.example.media': { 'bad-key': 'x' } }, { 'org.example.media': { endpoint: '' } }, { 'org.example.media': { endpoint: 1 } }]) {
        assert.throws(() => parseModuleSettings(invalid, 'site'), TenantConfigError);
    }
    const { sites, infrastructure } = await loadTenantConfig();
    const solo = siteById(sites, 'solo');
    const shared = { ...infrastructure, moduleSettings: { 'org.example.media': { endpoint: 'https://shared.example.com', bucket: 'shared-media' } } };
    const deployment = { ...solo.deployment!, moduleSettings: { 'org.example.media': { bucket: 'deployment-media' } } };
    expectBucket(infrastructureFor({ ...solo, deployment }, shared), 'deployment-media');
    expectBucket(infrastructureFor({ ...solo, deployment, moduleSettings: { 'org.example.media': { bucket: 'site-media' } } }, shared), 'site-media');
    expectBucket(infrastructureFor({ deployment: null, moduleSettings: { 'org.example.media': { bucket: 'shared-site-media' } } }, shared), 'shared-site-media');
    assert.equal(infrastructureFor({ deployment: null }, infrastructure).moduleSettings, undefined);
    function expectBucket(value: typeof infrastructure, bucket: string) {
        assert.equal(value.moduleSettings?.['org.example.media']?.bucket, bucket);
        assert.equal(value.moduleSettings?.['org.example.media']?.endpoint, 'https://shared.example.com');
    }
});

test('custom domains route a stack\'s Workers to its own hostnames and can switch workers.dev off', async () => {
    const { infrastructure, sites } = await loadTenantConfig();
    const solo = siteById(sites, 'solo');
    const domains = { site: 'app.example.com', calendarPublic: 'cal.example.com', galleryPublic: 'gallery.example.com', ledger: 'ledger.example.com', workersDev: false };
    const deployment = parseSiteDeployment(solo, { schemaVersion: 1, resourcePrefix: 'solo-prod', ledger: 'dedicated', domains });
    assert.deepEqual(deployment.domains, domains);
    const own = infrastructureFor({ ...solo, deployment }, infrastructure);
    assert.equal(own.calendarPublicOrigin, 'https://cal.example.com');
    assert.equal(own.galleryPublicOrigin, 'https://gallery.example.com');
    const route = (host: string) => [{ pattern: host, custom_domain: true }];
    const frontend = buildTenantWranglerConfig({ ...solo, deployment, hostname: 'https://app.example.com' }, own);
    assert.equal(frontend.workers_dev, false);
    assert.deepEqual(frontend.routes, route('app.example.com'));
    assert.equal((frontend.vars as Record<string, string>).CALENDAR_FEED_ORIGIN, 'https://cal.example.com');
    assert.deepEqual(buildLedgerConfig(own).routes, route('ledger.example.com'));
    assert.equal(buildLedgerConfig(own).workers_dev, false);
    const feeds = buildCalendarPublicConfig(own, ['solo']);
    assert.deepEqual([feeds.workers_dev, feeds.routes, feeds.vars.PUBLIC_ORIGIN], [false, route('cal.example.com'), 'https://cal.example.com']);
    // Without domains nothing changes: workers.dev stays on and no route is written.
    const plain = buildTenantWranglerConfig(solo, infrastructureFor(solo, infrastructure));
    assert.equal(plain.workers_dev, true);
    assert.equal(plain.routes, undefined);
    assert.equal(buildLedgerConfig(infrastructureFor(solo, infrastructure)).routes, undefined);

    const bad = (value: Record<string, unknown>) => parseSiteDeployment(solo, { schemaVersion: 1, resourcePrefix: 'solo-prod', ledger: 'dedicated', domains: value });
    assert.throws(() => bad({ site: 'https://app.example.com' }), TenantConfigError);
    assert.throws(() => bad({ site: 'App.example.com' }), TenantConfigError);
    assert.throws(() => bad({ site: 'solo.example.workers.dev' }), TenantConfigError);
    assert.throws(() => bad({ site: 'app.example.com', ledger: 'app.example.com' }), TenantConfigError);
    assert.throws(() => bad({ workersDev: 'no' }), TenantConfigError);
    assert.throws(() => bad({ api: 'api.example.com' }), TenantConfigError);
});
