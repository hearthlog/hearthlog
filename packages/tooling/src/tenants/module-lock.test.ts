import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { scaffoldModule } from '../compose/module-scaffold.js';
import { init } from '../init/init.js';
import { PLATFORM_ROOT } from '../root.js';

/**
 * A site as `hearthlog init` and an install leave it, with nothing generated yet. The tooling and the contracts are
 * copies, because they read the generated catalog of the site they are installed in; everything else is linked.
 */
async function freshSite(id: string) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'stor-lock-')));
    await init({ directory: root, id, modules: [], available: [] });

    const packages = join(PLATFORM_ROOT, 'packages');
    const installed = join(root, 'node_modules');
    const scope = join(installed, '@hearthlog');
    mkdirSync(scope, { recursive: true });
    for (const name of readdirSync(packages)) {
        if (!['contracts', 'tooling'].includes(name)) symlinkSync(join(packages, name), join(scope, name), 'dir');
        else cpSync(join(packages, name), join(scope, name), { recursive: true, filter: (path) => path !== join(packages, name, 'node_modules') });
    }
    symlinkSync(join(root, '.generated'), join(scope, 'generated'), 'dir');
    const dependencies = join(packages, 'tooling', 'node_modules');
    for (const name of readdirSync(dependencies)) {
        if (name !== '@hearthlog' && !name.startsWith('.')) symlinkSync(realpathSync(join(dependencies, name)), join(installed, name), 'dir');
    }

    const { VITE_STOR_TENANT: _site, ...env } = process.env;
    const path = (file: string) => join(root, file);
    return {
        root,
        read: (file: string) => readFileSync(path(file), 'utf8'),
        edit: (file: string, change: (value: Record<string, any>) => void) => {
            const value = JSON.parse(readFileSync(path(file), 'utf8')) as Record<string, any>;
            change(value);
            writeFileSync(path(file), JSON.stringify(value));
        },
        hearthlog: (...args: string[]) => {
            const result = spawnSync(process.execPath, [join(scope, 'tooling', 'bin', 'hearthlog.mjs'), ...args], { cwd: root, env, encoding: 'utf8' });
            return { status: result.status, output: `${result.stdout}${result.stderr}` };
        },
        /** What `pnpm add` does. */
        add: (name: string) => {
            const directory = scaffoldModule(join(root, 'unpacked'), { name });
            cpSync(directory, join(scope, `module-${name}`), { recursive: true });
            rmSync(dirname(directory), { recursive: true });
        },
        cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
}

test('hearthlog lock takes a module that was just added to a site, whether or not the site was ever built', async () => {
    const catalog = '.generated/src/modules.generated.ts';
    const lockFile = 'tenants/home/modules.lock.json';
    for (const built of [false, true]) {
        const site = await freshSite('home');
        const run = (...args: string[]) => {
            const { status, output } = site.hearthlog(...args);
            assert.equal(status, 0, `hearthlog ${args.join(' ')} (built before: ${built}):\n${output}`);
        };
        try {
            if (built) run('build');
            // Two modules are installed and the site turns on one of them.
            for (const name of ['notes', 'unused']) {
                site.add(name);
                site.edit('package.json', ({ dependencies }) => { dependencies[`@hearthlog/module-${name}`] = '^0.1.0'; });
            }
            site.edit('tenants/home/tenant.json', (tenant) => { tenant.features = ['notes']; });

            run('lock');
            const lock = JSON.parse(site.read(lockFile)) as { modules: Array<{ package: string; features: string[] }> };
            assert.deepEqual(lock.modules.map((entry) => [entry.package, entry.features]), [['@hearthlog/module-notes', ['notes']]]);

            // The next build returns to the site's own catalog, and the check leaves what it wrote alone.
            run('build');
            const generated = site.read(catalog);
            assert.match(generated, /org\.example\.notes/);
            assert.doesNotMatch(generated, /org\.example\.unused/);
            run('lock', '--check');
            assert.equal(site.read(catalog), generated);
            run('build', '--check');

            site.edit(lockFile, (value) => { value.modules[0].manifestSha256 = '0'.repeat(64); });
            const stale = site.hearthlog('lock', '--check');
            assert.equal(stale.status, 1);
            assert.match(stale.output, /modules\.lock\.json is stale/);
        } finally {
            site.cleanup();
        }
    }
});
