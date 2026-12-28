#!/usr/bin/env node
// The `hearthlog` command: runs the TypeScript tools through tsx. `build`, `init`, `export`, `check-module`, `artifact`, and
// `gallery-public:build` start before a site has generated files (or write their own), so they run alone; `lock` writes
// the catalog of every installed module first, except with `--check`; the
// `apple:*` commands run the build and then the tools of `@hearthlog/native` (a dependency of the site, not of this
// package); `ensure`, `deploy`, and `deploy-ledger` run the build and then a deploy tool; `dev-ledger` runs the build
// and then the dev server with a local Ledger; every other command goes to the CLI.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const tsx = require.resolve('tsx/cli');
const source = (path) => fileURLToPath(new URL(`../src/${path}`, import.meta.url));
const run = (args) => spawnSync(process.execPath, [tsx, ...args], { stdio: 'inherit' }).status ?? 1;

const [command, ...rest] = process.argv.slice(2);

// The native shell: the tool is a file of @hearthlog/native, found from the site, and every one of them reads the
// site's generated files, so the build runs first (it does nothing when they are current).
const native = { 'apple:mac': 'mac.js', 'apple:ios': 'ios.js', 'apple:resign': 'resign.js', 'apple:test': 'swift-checks.js' }[command];
if (native) {
    let tool;
    try {
        tool = createRequire(join(process.cwd(), 'package.json')).resolve(`@hearthlog/native/${native}`);
    } catch {
        console.error(`${command} needs @hearthlog/native: add it to this site's dependencies.`);
        process.exit(1);
    }
    const built = run([source('generate/build-generated.ts'), '--quiet']);
    process.exit(built === 0 ? run([tool, ...rest]) : built);
}

// Local MCP server: resolved from the site's `@hearthlog/mcp` dependency. The build's messages go to stderr so
// `hearthlog mcp` (stdio JSON-RPC) never receives stray output on stdout.
if (command === 'mcp') {
    let cli;
    try {
        cli = createRequire(join(process.cwd(), 'package.json')).resolve('@hearthlog/mcp/cli.js');
    } catch {
        console.error('mcp needs @hearthlog/mcp: add it to this site\'s dependencies.');
        process.exit(1);
    }
    const siteFlag = rest.indexOf('--site');
    const site = siteFlag >= 0 ? rest[siteFlag + 1] : undefined;
    const env = { ...process.env, ...(site ? { VITE_STOR_TENANT: site } : {}) };
    const built = spawnSync(process.execPath, [tsx, source('generate/build-generated.ts'), '--quiet'], { stdio: ['inherit', 2, 'inherit'], env }).status ?? 1;
    if (built !== 0) process.exit(built);
    const status = spawnSync(process.execPath, [tsx, cli, ...rest], { stdio: 'inherit', env }).status ?? 1;
    process.exit(status);
}

// The deploy tools read the site's generated files, so each starts with the build (which does nothing when they are
// current). They work from a tenant repository because they run from this package, not from the host's scripts.
const deployTools = { ensure: 'deploy/ensure-tenant.ts', deploy: 'deploy/deploy-tenant.ts', 'deploy-ledger': 'deploy/deploy-ledger.ts' };
if (deployTools[command]) {
    const site = rest[rest.indexOf('--site') + 1];
    const env = { ...process.env, ...(rest.includes('--site') && site ? { VITE_STOR_TENANT: site } : {}) };
    const built = spawnSync(process.execPath, [tsx, source('generate/build-generated.ts'), '--quiet'], { stdio: 'inherit', env }).status ?? 1;
    process.exit(built === 0 ? (spawnSync(process.execPath, [tsx, source(deployTools[command]), ...rest], { stdio: 'inherit', env }).status ?? 1) : built);
}

// The dev server with a local Ledger starts that Ledger from the generated configuration: build it first.
if (command === 'dev-ledger') {
    const built = run([source('generate/build-generated.ts'), '--quiet']);
    process.exit(built === 0 ? run([source('dev/dev-ledger.ts'), ...rest]) : built);
}

// The plan reads the site's generated files too: build them first (a no-op when they are current). `apply` does not,
// because `apply --skip-build` deploys the release already in place and must not rewrite it.
if (command === 'plan') {
    const site = rest[rest.indexOf('--site') + 1];
    const env = { ...process.env, ...(rest.includes('--site') && site ? { VITE_STOR_TENANT: site } : {}) };
    // The build's messages go to stderr: `plan --json` writes only the plan to stdout.
    const built = spawnSync(process.execPath, [tsx, source('generate/build-generated.ts'), '--quiet'], { stdio: ['inherit', 2, 'inherit'], env }).status ?? 1;
    if (built !== 0) process.exit(built);
}

// A module that was just added is in no catalog until the lock names it, and reading the site's features needs the
// catalog: write the one of every installed module first (the next command rebuilds the site's own). `--check` only
// compares, because the deploy workflow runs it on generated files it has already sealed.
if (command === 'lock' && !rest.includes('--check')) {
    const built = run([source('generate/build-generated.ts'), '--all-modules', '--quiet']);
    if (built !== 0) process.exit(built);
}

const entry = {
    build: 'generate/build-generated.ts',
    init: 'init/init.ts',
    export: 'init/export-tenant.ts',
    'check-module': 'init/check-module.ts',
    lock: 'tenants/module-lock.ts',
    'gallery-public:build': 'public-workers/build-gallery-public.ts',
    artifact: 'deploy/artifact.ts',
}[command];
process.exit(run(entry ? [source(entry), ...rest] : [source('cli/hearthlog.ts'), ...(command === undefined ? [] : [command]), ...rest]));
