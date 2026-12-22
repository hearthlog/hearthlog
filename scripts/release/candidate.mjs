import { join } from 'node:path';
import { packageFile, sha256, verifyBundle } from './bundle.mjs';
import { platformPackages, version } from './model.mjs';

const hash = /^[a-f0-9]{64}$/;
const sha = /^[a-f0-9]{40}$/;
const id = (value) => Number.isSafeInteger(value) && value > 0;
export const matrixDigest = (entries) => sha256(JSON.stringify(entries));
export const moduleDigest = ({ manifest, contract }) => matrixDigest([manifest, contract]);
export const title = (target, release) => `Candidate v${target} (${release})`;

export function validateMatrix(repo, entries) {
    if (!Array.isArray(entries) || entries.length > 32) throw new Error('Invalid candidate module matrix');
    for (const entry of entries) {
        if (!/^[\w.-]+\/hearthlog-module-[a-z][a-z0-9-]*$/.test(entry.repo)
            || entry.repo.split('/')[0] !== repo.split('/')[0] || !sha.test(entry.sha) || !hash.test(entry.digest)
            || Object.keys(entry).sort().join() !== 'digest,repo,sha,version') throw new Error('Unexpected public module inputs');
        if (entry.version !== null) version(entry.version);
    }
    return entries;
}

// A candidate is identified by the run, its immutable source and the *entire*
// public matrix. The artifact name binds the independently computed byte digest.
export function candidateArtifact(run, artifacts, expected, complete = true) {
    const { repo, source, release, target, matrix, runId } = expected;
    version(target);
    if (!sha.test(source) || !hash.test(matrix) || !/^[0-9a-f]{16}$/.test(release) || !id(runId)
        || run.id !== runId || run.repository?.full_name !== repo || run.head_repository?.full_name !== repo
        || run.path !== '.github/workflows/candidate.yml' || run.event !== 'workflow_dispatch'
        || run.head_branch !== 'main' || run.head_sha !== source || run.display_title !== title(target, release)
        || (complete && (run.status !== 'completed' || run.conclusion !== 'success'))) {
        throw new Error('Candidate workflow does not match the requested release or did not succeed');
    }
    if (!artifacts.length && !complete) return;
    const [artifact] = artifacts;
    const prefix = 'candidate-' + matrix + '-';
    const digest = artifact?.name?.slice(prefix.length);
    if (artifacts.length !== 1 || !id(artifact.id) || !artifact.name?.startsWith(prefix) || !hash.test(digest)
        || artifact.expired !== false || !/^sha256:[a-f0-9]{64}$/.test(artifact.digest)
        || artifact.workflow_run?.id !== runId || artifact.workflow_run.head_sha !== source) {
        throw new Error('Expected one unexpired candidate bundle for this source and module matrix');
    }
    return { runId, artifact: artifact.id, matrix, digest };
}

export function checkedOverrides(core, target, directory, digest) {
    const manifests = platformPackages(core).map(({ manifest }) => ({ ...manifest, version: target }));
    verifyBundle(directory, manifests, digest);
    return Object.fromEntries(manifests.map((m) => [m.name, 'file:' + join(directory, packageFile(m))]));
}

export function requireSameArtifact(actual, expected) {
    if (actual.runId !== expected.runId || actual.artifact !== expected.artifact
        || actual.digest !== expected.digest || actual.matrix !== expected.matrix) {
        throw new Error('Candidate changed since validation. Refusing promotion.');
    }
}
