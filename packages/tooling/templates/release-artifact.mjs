// Runs in the read-only verification job. Never pick an artifact by branch or name alone.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const output = (program, ...args) => execFileSync(program, args, { encoding: 'utf8' }).trim();
const sha = /^[a-f0-9]{40}$/;
const id = (value) => Number.isSafeInteger(value) && value > 0;

export function findCandidate({ repo, commit, tree, workflow, key }, api) {
    const pulls = api(`commits/${commit}/pulls`).filter((pr) =>
        pr.merged_at && pr.merge_commit_sha === commit && pr.base?.ref === 'main'
        && pr.base.repo?.full_name === repo && pr.head?.repo?.full_name === repo
        && /^release\/coordinated-[0-9a-f]{16}$/.test(pr.head.ref) && sha.test(pr.head.sha));
    if (pulls.length !== 1) return;
    const { head } = pulls[0];
    if (api(`git/commits/${head.sha}`).tree.sha !== tree) return;
    const { workflow_runs } = api(`actions/workflows/${workflow}/runs?event=pull_request&head_sha=${head.sha}&per_page=100`);
    const runs = workflow_runs.filter((run) => run.head_sha === head.sha && run.head_branch === head.ref
        && run.head_repository?.full_name === repo && run.repository?.full_name === repo
        && run.event === 'pull_request' && run.path === `.github/workflows/${workflow}`);
    if (runs.length !== 1) return;
    const [run] = runs;
    if (!id(run.id) || !id(run.run_attempt) || run.status !== 'completed' || run.conclusion !== 'success') return;
    const { artifacts } = api(`actions/runs/${run.id}/artifacts`);
    const matches = artifacts.filter((artifact) => !artifact.expired && id(artifact.id)
        && artifact.name === `${key}-${run.run_attempt}` && artifact.workflow_run?.id === run.id
        && artifact.workflow_run.head_sha === head.sha && /^sha256:[a-f0-9]{64}$/.test(artifact.digest));
    if (matches.length === 1) return { run: run.id, artifact: matches[0].id };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const { GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: file, GITHUB_REF: ref } = process.env;
    const workflow = process.argv[2];
    if (!['ci.yml', 'deploy.yml'].includes(workflow)) throw new Error('Unknown validation workflow');
    const tree = output('git', 'rev-parse', 'HEAD^{tree}');
    const commit = output('git', 'rev-parse', 'HEAD');
    const inputs = [repo, workflow, tree, process.version, output('pnpm', '--version'), process.platform, process.arch];
    const key = 'verified-' + createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
    appendFileSync(file, `key=${key}\n`);
    if (event === 'push' && existsSync('pnpm-lock.yaml') && (ref === 'refs/heads/main' || ref.startsWith('refs/tags/v'))) {
        let candidate;
        try {
            candidate = findCandidate({ repo, commit, tree, workflow, key },
                (path) => JSON.parse(output('gh', 'api', `repos/${repo}/${path}`)));
        } catch {
            console.log('Could not establish a matching PR build. Running fresh checks.');
        }
        if (candidate) {
            console.log(`Matched PR validation run ${candidate.run} for tree ${tree}`);
            appendFileSync(file, `run=${candidate.run}\nartifact=${candidate.artifact}\n`);
        }
    }
}
