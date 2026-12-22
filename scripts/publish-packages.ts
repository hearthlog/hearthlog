/**
 * `pnpm publish:packages [--dry-run]`
 *
 * Publishes the exact tarballs from check:packages after verifying the whole bundle.
 * `npm publish` is used for the upload
 * because its login is what npm's trusted publishing (OIDC from a GitHub Actions job, no stored token) attaches to.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { settleWithConcurrency } from '../packages/tooling/src/deploy/async-utils.ts';
import { packageFile, verifyBundle } from './release/bundle.mjs';
import { publishedPackages } from './release-version.ts';

const root = resolve(fileURLToPath(import.meta.url), '../..');
const dryRun = process.argv.includes('--dry-run');
const run = promisify(execFile);
const packages = publishedPackages(root);
const out = process.env.HEARTHLOG_PACK_DIR;
if (!out) throw new Error('Missing checked package directory');
verifyBundle(out, packages.map((file) => file.manifest), process.env.HEARTHLOG_PACK_DIGEST);
// Drain the pool before reporting failures
// so a retry can skip versions that made it to the registry.
const results = await settleWithConcurrency(packages, 6, async (file) => {
    const { name, version } = file.manifest;
    const directory = dirname(file.path);
    const spec = `${name}@${version}`;
    const tarball = join(out, packageFile(file.manifest));
    try {
        const { stdout } = await run('npm', ['view', spec, 'dist.integrity']);
        const integrity = 'sha512-' + createHash('sha512').update(readFileSync(tarball)).digest('base64');
        if (stdout.trim() !== integrity) throw new Error(`Registry bytes differ for ${spec}`);
        console.log(`${spec} is already on the registry.`);
        return;
    } catch (error) {
        if (!/\bE404\b/.test((error as { stderr?: string }).stderr ?? '')) throw error;
    }
    const start = Date.now();
    const args = ['publish', tarball, '--ignore-scripts', '--access', 'public', '--provenance', ...(dryRun ? ['--dry-run'] : [])];
    const { stdout } = await run('npm', args, { cwd: directory, maxBuffer: 16 * 1024 * 1024 });
    console.log(`${stdout.trim()} (${Date.now() - start}ms)`);
});
for (const [i, result] of results.entries()) {
    if (result.status === 'rejected') {
        console.error(`${packages[i].manifest.name}: ${result.reason.message}`);
        process.exitCode = 1;
    }
}
