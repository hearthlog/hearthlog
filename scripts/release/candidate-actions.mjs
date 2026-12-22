// Entry points shared by the read-only candidate workflow and Release's promotion gate.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { candidateArtifact, checkedOverrides, matrixDigest, moduleDigest, requireSameArtifact, validateMatrix } from './candidate.mjs';
import { Coordinator, writeJson } from './coordinator.mjs';
import { platformPackages, readJson, updateModule, version } from './model.mjs';

const { GITHUB_REPOSITORY: repo, GITHUB_SHA: source, GITHUB_REF: ref, GITHUB_OUTPUT: output,
    EXPECTED_SHA, RELEASE_ID: release, VERSION: target, CANDIDATE, RUNNER_TEMP: temp } = process.env;
const core = process.cwd();
const packages = join(temp, 'packages');
version(target);
if (ref !== 'refs/heads/main' || !/^[0-9a-f]{16}$/.test(release) || source !== EXPECTED_SHA
    || execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== source) {
    throw new Error('Candidate requires the exact validated main commit and release ID');
}

switch (process.argv[2]) {
    case 'matrix': {
        const entries = validateMatrix(repo, JSON.parse(process.env.PUBLIC_MODULES));
        appendFileSync(output, `matrix=${JSON.stringify(entries)}\nfingerprint=${matrixDigest(entries)}\n`);
        break;
    }
    case 'module': {
        const [entry] = validateMatrix(repo, [JSON.parse(process.env.MODULE)]);
        const directory = join(core, 'module-source');
        const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: directory, encoding: 'utf8' }).trim();
        if (head !== entry.sha) throw new Error('Unexpected module checkout');
        const overrides = checkedOverrides(core, target, packages, process.env.PACK_DIGEST);
        const item = updateModule(readJson(join(directory, 'package.json')), readJson(join(directory, 'hearthlog.module.json')),
            target, Object.keys(overrides), entry.version ?? undefined);
        if (moduleDigest(item) !== entry.digest) throw new Error('Module manifest or contract differs from the coordinator plan');
        if (item.changed) {
            writeJson(join(directory, 'package.json'), item.manifest);
            writeJson(join(directory, 'hearthlog.module.json'), item.contract);
        }
        const coordinator = new Coordinator({}, { jobs: 1, modules: {} }, join(temp, 'module-check'));
        await coordinator.validateModule({ ...item, directory, alias: 'candidate' }, overrides);
        break;
    }
    case 'promote': {
        const expected = JSON.parse(CANDIDATE);
        const { runId, matrix } = expected;
        if (!Number.isSafeInteger(runId) || runId < 1) throw new Error('Invalid candidate run');
        const api = (suffix) => JSON.parse(execFileSync('gh', ['api', `repos/${repo}/actions/runs/${runId}${suffix}`], { encoding: 'utf8' }));
        const proof = candidateArtifact(api(''), api('/artifacts').artifacts, { repo, source, release, target, matrix, runId });
        requireSameArtifact(proof, expected);
        appendFileSync(output, `run=${runId}\nartifact=${proof.artifact}\ndigest=${proof.digest}\n`);
        break;
    }
    case 'verify': {
        if (platformPackages(core).some(({ manifest }) => manifest.version !== target)) throw new Error('Unexpected platform version');
        checkedOverrides(core, target, packages, JSON.parse(CANDIDATE).digest);
        break;
    }
    default: throw new Error('Unknown candidate action');
}
