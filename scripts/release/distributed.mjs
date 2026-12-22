import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { candidateArtifact, checkedOverrides, matrixDigest, moduleDigest, requireSameArtifact, title, validateMatrix } from './candidate.mjs';

const key = 'core:candidate';
export function distributedEnabled(c, core) {
    // Once dispatched the release must finish against that run, including on resume.
    if (c.state.actions[key]) return true;
    const workflow = join(core, '.github/workflows/release.yml');
    return !c.options.local && c.jobs > 1 && (c.config.core.branch ?? 'main') === 'main'
        && existsSync(join(core, '.github/workflows/candidate.yml')) && existsSync(workflow)
        && readFileSync(workflow, 'utf8').includes('candidate-actions.mjs promote');
}

export async function publicModule(c, item) {
    const { repo } = item;
    const owner = c.config.core.repo.split('/')[0];
    if (item.sourceRef || item.manifest.private || item.manifest.publishConfig?.registry
        || !repo.startsWith(owner + '/hearthlog-module-') || item.manifest.publishConfig?.access !== 'public') return;
    // Never pass a private repository, a tenant, a branch name or its configuration to public Actions.
    const metadata = await c.gh(['api', 'repos/' + repo, '--jq', '{full_name,visibility}']);
    if (metadata.full_name !== repo || metadata.visibility !== 'public') return;
    return { repo, sha: c.state.repositories['module-' + item.alias].sha,
        version: item.changed ? item.version : null, digest: moduleDigest(item) };
}

async function start(c, plan, paths, entries) {
    const repo = c.config.core.repo;
    const source = c.state.repositories.core.sha;
    const target = plan.core, release = c.id;
    const matrix = matrixDigest(entries);
    const saved = c.state.actions[key];
    if (saved && saved.matrix !== matrix) throw new Error('Public module matrix changed after dispatch');
    if (!saved) {
        const tag = 'refs/tags/v' + target;
        if (await c.output('git', ['ls-remote', '--tags', 'origin', tag], paths.core)) throw new Error(tag + ' already exists');
        c.state.actions[key] = { intent: true, matrix };
        c.save();
        await c.shell('gh', ['workflow', 'run', 'candidate.yml', '--repo', repo, '--ref', 'main',
            '-f', 'version=' + target, '-f', 'release_id=' + release, '-f', 'expected_sha=' + source,
            '-f', 'public_modules=' + JSON.stringify(entries)], paths.core);
    }
    const run = await c.findRun(key, repo, { workflow: 'candidate.yml', event: 'workflow_dispatch', sha: source, title: title(target, release) });
    return { run, expected: { repo, source, target, release, matrix, runId: run.databaseId } };
}

async function inspect(c, expected, complete) {
    const url = `repos/${expected.repo}/actions/runs/${expected.runId}`;
    const run = await c.gh(['api', url]);
    const { artifacts } = await c.gh(['api', url + '/artifacts']);
    return { run, proof: candidateArtifact(run, artifacts, expected, complete) };
}

async function waitForPack(c, run, expected) {
    const deadline = c.now() + 2 * 60 * 60_000;
    while (true) {
        const current = await inspect(c, expected, false);
        if (current.run.status === 'completed') {
            if (current.run.conclusion !== 'success') {
                await c.waitRun(key, expected.repo, run);
                return (await inspect(c, expected, true)).proof;
            }
            if (!current.proof) throw new Error('Completed candidate has no checked packages');
        }
        if (current.proof) return current.proof;
        if (c.now() >= deadline) throw new Error('Timed out waiting for candidate packages. Resume the same release.');
        await c.sleep(5000);
    }
}

export async function validateDistributed(c, plan, paths, entries) {
    validateMatrix(c.config.core.repo, entries);
    const { run, expected } = await start(c, plan, paths, entries);
    const proof = await c.timed('candidate:pack', () => waitForPack(c, run, expected));
    const directory = join(c.directory, 'candidate-packages');
    const verify = () => checkedOverrides(paths.core, plan.core, directory, proof.digest);
    let overrides;
    try {
        overrides = verify();
    } catch {
        rmSync(directory, { recursive: true, force: true });
        await c.shell('gh', ['run', 'download', String(proof.runId), '--repo', expected.repo,
            '--name', `candidate-${proof.matrix}-${proof.digest}`, '--dir', directory], c.directory);
        overrides = verify();
    }
    // Drain both sides before leaving the workspace lock, even on failure.
    const results = await Promise.allSettled([
        c.timed('candidate:actions', () => c.waitRun(key, expected.repo, run)),
        c.validateSites(plan, paths, overrides, entries),
    ]);
    const errors = results.filter((result) => result.status === 'rejected');
    if (errors.length === 1) throw errors[0].reason;
    if (errors.length) throw new Error(errors.map(({ reason }) => reason.message).join('\n'));
    requireSameArtifact((await inspect(c, expected, true)).proof, proof);
    verify();
    return { candidate: proof };
}
