/**
 * `pnpm publish:packages [--dry-run]`
 *
 * Publishes every package of `packages/` whose version is not on the registry yet: `pnpm pack` (which writes the
 * `workspace:*` ranges as versions), then `npm publish` of the tarball with provenance. `npm publish` is used for the upload
 * because its login is what npm's trusted publishing (OIDC from a GitHub Actions job, no stored token) attaches to.
 */

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { settleWithConcurrency } from '../packages/tooling/src/deploy/async-utils.js';
import { publishedPackages } from './release-version.js';

const root = resolve(fileURLToPath(import.meta.url), '../..');
const dryRun = process.argv.includes('--dry-run');
const run = promisify(execFile);
const packages = publishedPackages(root);
// Each upload has its own directory. Drain the pool before reporting failures
// so a retry can skip versions that made it to the registry.
const results = await settleWithConcurrency(packages, 3, async (file) => {
    const { name, version } = file.manifest;
    const directory = dirname(file.path);
    const spec = `${name}@${version}`;
    try {
        const { stdout } = await run('npm', ['view', spec, 'version']);
        if (stdout.trim() !== version) throw new Error(`Unexpected registry version for ${spec}`);
        console.log(`${spec} is already on the registry.`);
        return;
    } catch (error) {
        if (!/\bE404\b/.test((error as { stderr?: string }).stderr ?? '')) throw error;
    }
    const out = mkdtempSync(join(tmpdir(), 'hearthlog-publish-'));
    const start = Date.now();
    try {
        console.log(`Packing ${spec}`);
        await run('pnpm', ['pack', '--pack-destination', out], { cwd: directory, maxBuffer: 16 * 1024 * 1024 });
        const tarball = join(out, `${name.replace('@', '').replace('/', '-')}-${version}.tgz`);
        const args = ['publish', tarball, '--access', 'public', '--provenance', ...(dryRun ? ['--dry-run'] : [])];
        const { stdout } = await run('npm', args, { cwd: directory, maxBuffer: 16 * 1024 * 1024 });
        console.log(`${stdout.trim()} (${Date.now() - start}ms)`);
    } finally {
        rmSync(out, { recursive: true, force: true });
    }
});
for (const [i, result] of results.entries()) {
    if (result.status === 'rejected') {
        console.error(`${packages[i].manifest.name}: ${result.reason.message}`);
        process.exitCode = 1;
    }
}
