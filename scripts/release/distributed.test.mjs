import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Coordinator, writeJson } from './coordinator.mjs';
import { bundleDigest, packageFile } from './bundle.mjs';
import { candidateArtifact, matrixDigest, requireSameArtifact, title, validateMatrix } from './candidate.mjs';
import { distributedEnabled, publicModule } from './distributed.mjs';
import { parseArgs } from './model.mjs';

const repo = 'example/core', target = '1.0.1', source = 'a'.repeat(40), runId = 51;
const release = 'a'.repeat(16);
const manifests = [{ name: '@example/sdk', version: target }];

function fixture() {
    const expected = { repo, target, source, release, matrix: matrixDigest([]), runId };
    const run = { id: runId, head_sha: source, head_branch: 'main', head_repository: { full_name: repo },
        repository: { full_name: repo }, path: '.github/workflows/candidate.yml', event: 'workflow_dispatch',
        status: 'completed', conclusion: 'success', display_title: title(target, release) };
    const archive = { id: 33, expired: false, digest: 'sha256:' + 'b'.repeat(64), workflow_run: { id: runId, head_sha: source },
        name: 'candidate-' + expected.matrix + '-' + 'c'.repeat(64) };
    return { run, expected, archive };
}

test('only a successful main candidate for this release, source and matrix can be promoted', () => {
    const { run, expected, archive } = fixture();
    const proof = candidateArtifact(run, [archive], expected);
    assert.deepEqual(proof, { runId, artifact: 33, matrix: expected.matrix, digest: 'c'.repeat(64) });
    assert.equal(candidateArtifact({ ...run, status: 'in_progress' }, [], expected, false), undefined);
    for (const change of [{ id: 3 }, { path: 'other' }, { event: 'push' }, { head_branch: 'test' }, { head_sha: 'other' },
        { repository: {} }, { head_repository: {} }, { display_title: 'other' }, { status: 'in_progress' }, { conclusion: 'failure' }]) {
        assert.throws(() => candidateArtifact({ ...run, ...change }, [archive], expected), /workflow/);
    }
    for (const artifacts of [[], [archive, archive], [{ ...archive, expired: true }], [{ ...archive, workflow_run: {} }],
        [{ ...archive, name: 'wrong' }], [{ ...archive, digest: undefined }]]) {
        assert.throws(() => candidateArtifact(run, artifacts, expected), /bundle/);
    }
    for (const change of [{ runId: 1 }, { matrix: 'x' }, { artifact: 2 }, { digest: 'x' }]) {
        assert.throws(() => requireSameArtifact(proof, { ...proof, ...change }), /changed/);
    }
});

test('public matrix contains only verified public repository inputs and a digest of the proposed module edits', async () => {
    const item = { alias: 'photos', repo: 'example/hearthlog-module-photos', manifest: { publishConfig: { access: 'public' } },
        changed: true, version: '2.0.0', contract: { privateField: 'do not upload' }, directory: '/private/path' };
    const c = { config: { core: { repo } }, state: { repositories: { 'module-photos': { sha: source } } },
        gh: async () => ({ full_name: item.repo, visibility: 'public' }) };
    const entry = await publicModule(c, item);
    assert.deepEqual(validateMatrix(repo, [entry]), [entry]);
    assert.deepEqual(Object.keys(entry).sort(), ['digest', 'repo', 'sha', 'version']);
    assert.throws(() => validateMatrix(repo, [{ ...entry, path: 'private' }]));
    assert.throws(() => validateMatrix(repo, [{ ...entry, repo: 'other/hearthlog-module-photos' }]));
    assert.throws(() => validateMatrix(repo, [{ ...entry, sha: 'main' }]));
    c.gh = async () => ({ full_name: item.repo, visibility: 'private' });
    assert.equal(await publicModule(c, item), undefined);
    c.gh = async () => assert.fail('private and custom sources stay local');
    for (const change of [{ sourceRef: 'fix' }, { manifest: { private: true } }, { repo: 'private/module' },
        { manifest: { publishConfig: { registry: 'private' } } }]) assert.equal(await publicModule(c, { ...item, ...change }), undefined);
});

function coordinator(t) {
    const directory = mkdtempSync(join(tmpdir(), 'candidate-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const options = parseArgs(['core', target, '--tenant', 'home', '--execute', '--merge']);
    const c = new Coordinator({ core: { repo } }, options, directory, { run: async () => assert.fail('unexpected external command'), log: () => {} });
    c.id = release;
    c.state.repositories.core = { sha: source };
    const core = join(directory, 'core');
    writeJson(join(core, 'packages/sdk/package.json'), manifests[0]);
    for (const file of ['candidate.yml', 'release.yml']) {
        const path = '.github/workflows/' + file;
        cpSync(new URL('../../' + path, import.meta.url), join(core, path));
    }
    return { c, core, directory };
}

test('older core, local mode and serial mode retain local validation, but cannot bypass a saved dispatch', (t) => {
    const { c, core, directory } = coordinator(t);
    assert.equal(distributedEnabled(c, core), true);
    assert.equal(distributedEnabled(c, directory), false);
    c.jobs = 1;
    assert.equal(distributedEnabled(c, core), false);
    c.jobs = 6;
    c.options = parseArgs(['core', target, '--tenant', 'home', '--local']);
    assert.equal(distributedEnabled(c, core), false);
    c.state.actions['core:candidate'] = { intent: true };
    assert.equal(distributedEnabled(c, core), true);
});

test('an uncertain dispatch resumes once, validates locally during the matrix and passes only the verified artifact to Release', async (t) => {
    const { c, core, directory } = coordinator(t);
    const { archive, run } = fixture();
    const plan = { publishCore: true, core: target, modules: [] };
    const out = join(directory, 'out');
    mkdirSync(out);
    writeFileSync(join(out, packageFile(manifests[0])), 'checked');
    const digest = bundleDigest(out, manifests);
    archive.name = 'candidate-' + matrixDigest([]) + '-' + digest;
    run.status = 'in_progress';
    const calls = [];
    c.shell = async (program, args) => {
        if (program === 'git') return { stdout: '' };
        calls.push(args);
        if (args[2] === 'candidate.yml') throw new Error('lost response');
        if (args[1] === 'download') cpSync(out, args.at(-1), { recursive: true });
    };
    c.findRun = async () => ({ databaseId: runId });
    c.gh = async (args) => args[1].endsWith('/artifacts') ? { artifacts: [archive] } : run;
    const validate = () => c.step('validate:candidates', () => c.validateCandidates(plan, { core }));
    await assert.rejects(validate, /lost response/);
    let resolveLocal;
    const local = new Promise((resolve) => { resolveLocal = resolve; });
    c.validateSites = async (_, paths, overrides) => {
        assert.equal(run.status, 'in_progress');
        assert.equal(readFileSync(overrides['@example/sdk'].slice(5), 'utf8'), 'checked');
        resolveLocal();
    };
    c.waitRun = async () => { await local; run.status = 'completed'; };
    const { candidate } = await validate();
    assert.equal(candidate.digest, digest);
    await c.publishCore(plan, core);
    assert.equal(calls.filter((args) => args[2] === 'candidate.yml').length, 1);
    assert.equal(calls.at(-1)[2], 'release.yml');
    assert.equal(calls.at(-1).at(-1), 'candidate=' + JSON.stringify(candidate));
});

test('automatic tenant merge requires a sealed deploy build for the current PR head and attempt', async (t) => {
    const { c } = coordinator(t);
    const { run, archive } = fixture();
    Object.assign(run, { path: '.github/workflows/deploy.yml', event: 'pull_request', head_branch: c.branch, run_attempt: 1 });
    archive.name = 'verified-' + 'e'.repeat(64) + '-1';
    c.findRun = async () => ({ databaseId: runId });
    c.waitRun = async () => {};
    c.gh = async (args) => args[1].endsWith('/artifacts') ? { artifacts: [archive] } : run;
    await c.requireTenantBuild(repo, source);
    await assert.rejects(c.requireTenantBuild(repo, 'other'), /exact tenant/);
    run.run_attempt++;
    await assert.rejects(c.requireTenantBuild(repo, source), /exact tenant/);
});

test('failed Actions validation drains the local build and never records a promotable candidate', async (t) => {
    const { c, core, directory } = coordinator(t);
    const { run, archive } = fixture();
    run.status = 'in_progress';
    const out = join(directory, 'candidate-packages');
    mkdirSync(out);
    writeFileSync(join(out, packageFile(manifests[0])), 'candidate');
    archive.name = 'candidate-' + matrixDigest([]) + '-' + bundleDigest(out, manifests);
    c.state.actions['core:candidate'] = { intent: true, matrix: matrixDigest([]), run: { databaseId: runId } };
    c.gh = async (args) => args[1].endsWith('/artifacts') ? { artifacts: [archive] } : run;
    let done = false;
    c.waitRun = async () => { throw new Error('module build failed'); };
    c.validateSites = async () => {
        await new Promise((resolve) => setImmediate(resolve));
        done = true;
    };
    const plan = { publishCore: true, core: target, modules: [] };
    await assert.rejects(c.step('validate:candidates', () => c.validateCandidates(plan, { core })), /module build failed/);
    assert.equal(done, true);
    assert.equal(c.state.steps['validate:candidates'], undefined);
});

test('only distributed automatic releases with the artifact workflow defer the final tenant bundle', async (t) => {
    const { c, directory } = coordinator(t);
    const root = join(directory, 'site');
    for (const name of ['release-artifact.mjs', 'workflows/deploy.yml']) {
        cpSync(new URL('../../examples/empty/.github/' + name, import.meta.url), join(root, '.github', name));
    }
    const plan = { tenant: 'home', site: 'home', modules: [], platformNames: [] };
    c.shell = async () => ({ stdout: '' });
    c.commit = async () => ({ sha: source });
    writeJson(join(root, 'package.json'), {});
    const builds = [];
    c.validateSite = async (_, __, buildInPr) => builds.push(buildInPr);
    const prepare = () => c.prepareTenant(plan, root);
    await prepare();
    c.state.steps['validate:candidates'] = { candidate: { runId } };
    assert.equal((await prepare()).buildInPr, true);
    c.options.merge = false;
    await prepare();
    c.options.merge = true;
    rmSync(join(root, '.github/release-artifact.mjs'));
    await prepare();
    assert.deepEqual(builds, [false, true, false, false]);
});
