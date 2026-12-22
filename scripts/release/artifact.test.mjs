import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { findCandidate } from '../../packages/tooling/templates/release-artifact.mjs';
import { bundleDigest, packageFile, verifyBundle } from './bundle.mjs';

test('publication binds every checked file to its name, version and bytes', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'bundle-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const packages = ['@example/sdk', '@example/tooling'].map((name) => ({ name, version: '1.0.0' }));
    const [sdk, tooling] = packages.map((manifest) => join(dir, packageFile(manifest)));
    writeFileSync(sdk, 'a');
    writeFileSync(tooling, 'b');
    const digest = bundleDigest(dir, packages);
    const verify = () => verifyBundle(dir, packages, digest);
    verifyBundle(dir, packages.toReversed(), digest);
    assert.throws(() => verifyBundle(dir, packages), /digest/);
    writeFileSync(sdk, 'b');
    assert.throws(verify, /digest/);
    writeFileSync(sdk, 'a');
    const extra = join(dir, 'extra.tgz');
    writeFileSync(extra, 'c');
    assert.throws(verify, /contents/);
    rmSync(extra);
    rmSync(sdk);
    assert.throws(verify, /contents/);
    symlinkSync(tooling, sdk);
    assert.throws(verify, /Invalid release file/);
});

function fixture() {
    const repo = 'example/site';
    const repository = { full_name: repo };
    const commit = 'a'.repeat(40), tree = 'b'.repeat(40), sha = 'c'.repeat(40);
    const head = { ref: 'release/coordinated-1234567890abcdef', repo: repository, sha };
    const pull = { merged_at: 'today', merge_commit_sha: commit, base: { ref: 'main', repo: repository }, head };
    const run = { id: 21, run_attempt: 2, head_sha: sha, head_branch: head.ref, head_repository: repository,
        repository, event: 'pull_request', path: '.github/workflows/deploy.yml', status: 'completed', conclusion: 'success' };
    const artifact = { id: 31, expired: false, name: 'verified-key-2', digest: 'sha256:' + 'd'.repeat(64), workflow_run: { id: 21, head_sha: sha } };
    const pulls = [pull], workflow_runs = [run], artifacts = [artifact];
    const responses = {
        [`commits/${commit}/pulls`]: pulls,
        [`git/commits/${sha}`]: { tree: { sha: tree } },
        [`actions/workflows/deploy.yml/runs?event=pull_request&head_sha=${sha}&per_page=100`]: { workflow_runs },
        'actions/runs/21/artifacts': { artifacts },
    };
    const inputs = { repo, commit, tree, workflow: 'deploy.yml', key: 'verified-key' };
    return { pull, pulls, run, workflow_runs, artifact, artifacts, inputs, lookup: () => findCandidate(inputs, (path) => responses[path]) };
}

test('reuse selects the exact artifact of a successful coordinated PR attempt', () => {
    assert.deepEqual(fixture().lookup(), { run: 21, artifact: 31 });
});

test('missing provenance, changed inputs or ambiguous matches force fresh validation', () => {
    for (const change of [
        (f) => f.pulls.push(f.pull), (f) => f.pull.merged_at = null, (f) => f.pull.merge_commit_sha = 'other',
        (f) => f.pull.head.repo = { full_name: 'fork/site' }, (f) => f.pull.head.ref = 'feature', (f) => f.pull.base.ref = 'dev',
        (f) => f.inputs.tree = 'different', (f) => f.inputs.key = 'other-toolchain',
        (f) => f.workflow_runs.push(f.run), (f) => f.run.status = 'queued', (f) => f.run.conclusion = 'failure',
        (f) => f.run.head_sha = 'other', (f) => f.run.path = '.github/workflows/other.yml', (f) => f.run.run_attempt++,
        (f) => f.artifacts.push(f.artifact), (f) => f.artifact.expired = true, (f) => f.artifact.digest = null,
        (f) => f.artifact.workflow_run.id++, (f) => f.artifact.workflow_run.head_sha = 'other',
    ]) {
        const f = fixture();
        change(f);
        assert.equal(f.lookup(), undefined, String(change));
    }
});
