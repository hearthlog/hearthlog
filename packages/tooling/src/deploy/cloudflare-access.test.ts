import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CloudflareAccessClient } from './cloudflare-access.js';

interface RecordedCall {
    url: string;
    method: string;
    body: unknown;
}

/** A fetch stub that records requests and answers with the given payload. */
function recordingFetch(
    answer: (call: RecordedCall) => { status?: number; body: unknown },
): { fetchRequest: typeof fetch; calls: RecordedCall[] } {
    const calls: RecordedCall[] = [];
    const fetchRequest = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const call: RecordedCall = {
            url: String(input),
            method: init?.method ?? 'GET',
            body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        };
        calls.push(call);
        const { status = 200, body } = answer(call);
        return new Response(JSON.stringify(body), {
            status,
            headers: { 'Content-Type': 'application/json' },
        });
    }) as typeof fetch;
    return { fetchRequest, calls };
}

const accessBase = 'https://api.cloudflare.com/client/v4/accounts/account-1/access';

function client(fetchRequest: typeof fetch): CloudflareAccessClient {
    return new CloudflareAccessClient('token', 'account-1', fetchRequest);
}

test('listPolicies resolves reusability from the account-level registry', async () => {
    const { fetchRequest, calls } = recordingFetch((call) =>
        call.url === `${accessBase}/apps/app-1/policies`
            ? {
                body: [
                    { id: 'promoted', name: 'Site access (allow)', decision: 'allow', include: [] },
                    { id: 'inline', name: 'Site access (allow)', decision: 'allow', include: [] },
                ],
            }
            : {
                body: [{ id: 'promoted', name: 'shared', decision: 'allow', include: [], reusable: true }],
            },
    );

    const policies = await client(fetchRequest).listPolicies('app-1');

    assert.equal(policies[0]?.reusable, true);
    assert.equal(policies[1]?.reusable, false);
    assert.deepEqual(
        calls.map((call) => call.url),
        [
            `${accessBase}/apps/app-1/policies`,
            `${accessBase}/policies?per_page=100&page=1`,
        ],
    );
});

test('an app-scoped reusable flag is honored even without the registry', async () => {
    const { fetchRequest } = recordingFetch((call) =>
        call.url === `${accessBase}/apps/app-1/policies`
            ? { body: [{ id: 'flagged', name: 'shared', decision: 'allow', include: [], reusable: true }] }
            : { body: [] },
    );

    const policies = await client(fetchRequest).listPolicies('app-1');

    assert.equal(policies[0]?.reusable, true);
});

test('updating a reusable policy uses the account-scoped endpoint', async () => {
    const { fetchRequest, calls } = recordingFetch(() => ({ body: { success: true, result: {} } }));

    await client(fetchRequest).updateAllowPolicy(
        'app-1',
        'policy-1',
        'Site access (allow)',
        ['a@example.com'],
        true,
    );

    assert.equal(calls[0]?.url, `${accessBase}/policies/policy-1`);
    assert.equal(calls[0]?.method, 'PUT');
});

test('updating an app-scoped policy keeps the app-scoped endpoint', async () => {
    const { fetchRequest, calls } = recordingFetch(() => ({ body: { success: true, result: {} } }));

    await client(fetchRequest).updateAllowPolicy(
        'app-1',
        'policy-1',
        'Site access (allow)',
        ['a@example.com'],
    );

    assert.equal(calls[0]?.url, `${accessBase}/apps/app-1/policies/policy-1`);
});

test('deleting a reusable policy uses the account-scoped endpoint', async () => {
    const { fetchRequest, calls } = recordingFetch(() => ({ body: { success: true, result: {} } }));

    await client(fetchRequest).deletePolicy('app-1', 'policy-1', true);

    assert.equal(calls[0]?.url, `${accessBase}/policies/policy-1`);
    assert.equal(calls[0]?.method, 'DELETE');
});

test('a reusable policy session update stays at the account scope and drops response-only fields', async () => {
    const { fetchRequest, calls } = recordingFetch((call) =>
        call.method === 'GET'
            ? {
                body: {
                    success: true,
                    result: {
                        id: 'policy-1',
                        name: 'Site access (allow)',
                        decision: 'allow',
                        include: [{ email: { email: 'a@example.com' } }],
                        reusable: true,
                        account_id: 'account-1',
                        app_count: 2,
                    },
                },
            }
            : { body: { success: true, result: {} } },
    );

    await client(fetchRequest).reconcileSessionDuration('policies/policy-1', '168h', false);

    assert.equal(calls[0]?.url, `${accessBase}/policies/policy-1`);
    assert.equal(calls[1]?.url, `${accessBase}/policies/policy-1`);
    assert.equal(calls[1]?.method, 'PUT');
    assert.deepEqual(calls[1]?.body, {
        name: 'Site access (allow)',
        decision: 'allow',
        include: [{ email: { email: 'a@example.com' } }],
        session_duration: '168h',
    });
});

test('an application found only on the previous hostname is moved, keeping its audience', async () => {
    const { planAccessApps, planIntegrationsApp } = await import('./cloudflare-access.js');
    const site = {
        id: 'solo', title: 'Solo', hostname: 'https://app.example.com', authorizedEmails: ['a@example.com'],
        integrations: ['vicon'], previousHostnames: ['https://solo.example.workers.dev'],
    };
    const apps = [
        { id: 'app-1', name: 'Solo', domain: 'solo.example.workers.dev', aud: 'aud-1' },
        { id: 'app-2', name: 'Solo integrations', domain: 'solo.example.workers.dev/api/integrations/*', aud: 'aud-2' },
    ];
    const actions = planAccessApps([site], apps, new Map());
    assert.deepEqual(actions.map((action) => action.kind), ['move-app', 'reconcile-policy', 'adopt-app']);
    assert.deepEqual(actions[0], { kind: 'move-app', siteId: 'solo', appId: 'app-1', name: 'Solo', from: 'solo.example.workers.dev', to: 'app.example.com' });
    const adopted = actions.find((action) => action.kind === 'adopt-app');
    assert.equal(adopted?.kind === 'adopt-app' ? adopted.aud : undefined, 'aud-1');
    assert.deepEqual(planIntegrationsApp(site, apps), {
        kind: 'move-integrations-app', siteId: 'solo', appId: 'app-2', aud: 'aud-2', name: 'Solo integrations',
        from: 'solo.example.workers.dev', to: 'app.example.com',
    });
    // An application already on the new hostname wins; nothing moves, and without one anywhere a new one is created.
    const moved = [{ ...apps[0], domain: 'app.example.com' }, apps[1]];
    assert.ok(!planAccessApps([site], moved, new Map()).some((action) => action.kind === 'move-app'));
    assert.equal(planAccessApps([{ ...site, previousHostnames: [] }], apps, new Map())[0].kind, 'create-app');
});

test('moving an application rewrites only its host and references its policies by id', async () => {
    const current = {
        id: 'app-1', aud: 'aud-1', created_at: 'x', updated_at: 'y', name: 'Solo', type: 'self_hosted',
        domain: 'solo.example.workers.dev/api/integrations/*', session_duration: '24h', service_auth_401_redirect: true,
        self_hosted_domains: ['solo.example.workers.dev/api/integrations/*'],
        destinations: [
            { type: 'public', uri: 'solo.example.workers.dev/api/integrations/*' },
            { type: 'public', uri: 'other.example.com' },
        ],
        policies: [{ id: 'policy-1', precedence: 1, name: 'Service integrations', decision: 'non_identity', include: [] }],
    };
    const { fetchRequest, calls } = recordingFetch((call) => ({
        body: { success: true, result: call.method === 'GET' ? current : { ...(call.body as object), id: 'app-1', aud: 'aud-1' } },
    }));
    const moved = await client(fetchRequest).moveApp('app-1', 'solo.example.workers.dev', 'app.example.com');
    assert.deepEqual(moved, { id: 'app-1', name: 'Solo', domain: 'app.example.com/api/integrations/*', aud: 'aud-1' });
    assert.deepEqual(calls.map((call) => `${call.method} ${call.url}`), [`GET ${accessBase}/apps/app-1`, `PUT ${accessBase}/apps/app-1`]);
    assert.deepEqual(calls[1].body, {
        name: 'Solo', type: 'self_hosted', domain: 'app.example.com/api/integrations/*', session_duration: '24h',
        service_auth_401_redirect: true, self_hosted_domains: ['app.example.com/api/integrations/*'],
        destinations: [{ type: 'public', uri: 'app.example.com/api/integrations/*' }, { type: 'public', uri: 'other.example.com' }],
        policies: [{ id: 'policy-1', precedence: 1 }],
    });
});
