import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, readdirSync, cpSync, openSync, closeSync, realpathSync } from 'node:fs';
import { availableParallelism, hostname, loadavg } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultConcurrency, mapWithConcurrency } from '../../packages/tooling/src/deploy/async-utils.ts';
import { bundleDigest, packageFile, sha256, verifyBundle } from './bundle.mjs';
import { moduleDigest } from './candidate.mjs';
import { distributedEnabled, publicModule, validateDistributed } from './distributed.mjs';
import { digest, makePlan, moveSetting, platformPackages, printPlan, readJson, satisfies } from './model.mjs';

export function writeJson(path, value) {
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
}

export async function command(program, args, cwd, { capture = false, allowFailure = false, env = {} } = {}) {
    return new Promise((resolveCommand, reject) => {
        const child = spawn(program, args, { cwd, env: { ...process.env, ...env, CI: 'true', GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
            stdio: ['ignore', capture ? 'pipe' : 'inherit', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout?.on('data', (data) => { stdout += data; });
        child.stderr.on('data', (data) => { stderr = (stderr + data).slice(-16000); if (!capture) process.stderr.write(data); });
        child.on('error', reject);
        child.on('close', (code) => {
            const result = { code, stdout: stdout.trim(), stderr: stderr.trim() };
            if (code !== 0 && !allowFailure) reject(new Error(`${program} ${args.join(' ')} failed (${code})${capture ? `\n${stderr}` : ''}`));
            else resolveCommand(result);
        });
    });
}

export function acquireLock(path) {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
        const owner = readJson(path);
        let alive = true;
        if (owner.host === hostname()) {
            try { process.kill(owner.pid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; }
        }
        if (alive) throw new Error(`Another release owns ${path} (PID ${owner.pid} on ${owner.host})`);
        rmSync(path);
    }
    const descriptor = openSync(path, 'wx', 0o600);
    writeFileSync(descriptor, JSON.stringify({ pid: process.pid, host: hostname() }));
    closeSync(descriptor);
    return () => rmSync(path, { force: true });
}

/**
 * The manifest of an installed platform package. A site installs `@hearthlog/core` and gets the rest through it, so a
 * package that is not at the site's top level is looked up beside the core package's real location.
 */
function installedManifest(site, name) {
    const direct = join(site, 'node_modules', name, 'package.json');
    if (existsSync(direct)) return direct;
    const core = join(site, 'node_modules', '@hearthlog', 'core');
    if (!existsSync(core)) return undefined;
    const beside = join(dirname(realpathSync(core)), '..', name, 'package.json');
    return existsSync(beside) ? beside : undefined;
}

export class Pending extends Error {}

// A rejection must not release the workspace lock while other tasks are still
// writing state or pushing tags. Let in-flight tasks settle. Pending PRs should
// not prevent the remaining independent PRs from opening in manual mode.
async function batch(items, jobs, task) {
    const pending = [], errors = [];
    const results = await mapWithConcurrency(items, jobs, async (item) => {
        if (errors.length) return;
        try { return await task(item); }
        catch (error) { (error instanceof Pending ? pending : errors).push(error); }
    });
    const failures = [...errors, ...pending];
    if (failures.length === 1) throw failures[0];
    if (failures.length) {
        const Failure = errors.length ? Error : Pending;
        throw new Failure(failures.map((error) => error.message).join('\n'));
    }
    return results;
}

export class Coordinator {
    constructor(config, options, directory, dependencies = {}) {
        this.config = config;
        this.options = options;
        this.directory = directory;
        this.jobs = options.jobs;
        // The five-minute average avoids reacting to a short burst during checkout.
        const cpus = availableParallelism();
        const busy = (dependencies.load ?? loadavg()[1]) > 2 * cpus;
        this.localJobs = Math.min(this.jobs, defaultConcurrency(), busy ? 2 : Infinity);
        // Each Vite/Vitest invocation otherwise sizes its own pool for the entire machine.
        const threads = busy ? '1' : String(Math.max(1, Math.floor(cpus / this.localJobs)));
        this.buildEnv = { VITEST_MAX_WORKERS: process.env.VITEST_MAX_WORKERS ?? threads,
            RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS ?? threads };
        this.fetch = dependencies.fetch ?? fetch;
        this.run = dependencies.run ?? command;
        this.sleep = dependencies.sleep ?? delay;
        this.log = dependencies.log ?? console.log;
        this.now = dependencies.now ?? (() => Date.now());
        this.cache = join(dirname(directory), '.validation-v2');
        this.file = join(directory, 'state.json');
        this.state = existsSync(this.file) ? readJson(this.file) : { schema: 1, id: randomUUID().replaceAll('-', '').slice(0, 16), request: this.request(), steps: {}, repositories: {}, actions: {} };
        if (this.state.schema !== 1) throw new Error('Unsupported release state schema');
        if (JSON.stringify(this.state.request) !== JSON.stringify(this.request())) throw new Error('Saved release request/configuration differs; use a separate state directory');
        this.id = this.state.id ?? digest(this.state.request);
        this.branch = `release/coordinated-${this.id}`;
    }

    request() {
        const { kind, tenant, core, modules } = this.options;
        return { config: this.config, kind, tenant, core, modules: Object.fromEntries(Object.entries(modules).sort()) };
    }

    save() { writeJson(this.file, this.state); }
    async shell(program, args, cwd, options) {
        return this.run(program, args, cwd, program === 'pnpm' ? { env: this.buildEnv, ...options } : options);
    }
    async output(program, args, cwd) { return (await this.shell(program, args, cwd, { capture: true })).stdout; }
    async gh(args) { return JSON.parse(await this.output('gh', args, this.directory)); }
    async timed(key, action) {
        const start = this.now();
        let status = 'success';
        try { return await action(); }
        catch (error) {
            status = error instanceof Pending ? 'pending' : 'failed';
            throw error;
        } finally {
            const durationMs = this.now() - start;
            if (this.attempt) this.attempt.stages[key] = { startMs: start - this.attempt.startedAtMs, durationMs, status };
            this.log(`[${key}] ${status} in ${(durationMs / 1000).toFixed(1)}s`);
        }
    }

    async step(key, action) {
        if (Object.hasOwn(this.state.steps, key)) return this.state.steps[key];
        this.log(`\n${key}`);
        const result = await this.timed(key, action);
        this.state.steps[key] = result === undefined ? true : result;
        this.save();
        return result;
    }

    async clone(key, entry) {
        return this.step(`checkout:${key}`, async () => {
            const path = join(this.directory, 'repos', key);
            // An interrupted clone contains no operator work; recreate it before recording the immutable SHA.
            rmSync(path, { force: true, recursive: true });
            mkdirSync(dirname(path), { recursive: true });
            await this.shell('gh', ['repo', 'clone', entry.repo, path, '--', '--branch', entry.sourceRef ?? entry.branch ?? 'main', '--single-branch'], this.directory);
            const sha = await this.output('git', ['rev-parse', 'HEAD'], path);
            this.state.repositories[key] = { path, sha, repo: entry.repo };
            return path;
        });
    }

    async execute() {
        mkdirSync(this.directory, { recursive: true });
        this.attempt = { startedAtMs: this.now(), jobs: this.jobs, localJobs: this.localJobs, stages: {} };
        (this.state.attempts ??= []).push(this.attempt);
        this.save();
        this.log(`Parallelism: ${this.jobs} tasks, up to ${this.localJobs} local builds`);
        try { await this.timed('total', () => this.release()); }
        finally { this.save(); }
    }

    async release() {
        await this.shell('gh', ['auth', 'status'], this.directory, { capture: true });
        const entries = [['core', this.config.core], ['tenant', this.config.tenants[this.options.tenant]],
            ...Object.entries(this.config.modules).map(([alias, entry]) => [`module-${alias}`, entry])];
        const [core, tenantPath, ...modules] = await this.timed('checkout', () =>
            batch(entries, this.jobs, ([key, entry]) => this.clone(key, entry)));
        const paths = { core, tenant: tenantPath, modules: Object.fromEntries(Object.keys(this.config.modules).map((alias, i) => [alias, modules[i]])) };
        const plan = await this.step('plan', async () => makePlan(this.config, this.options, paths));
        printPlan(plan, this.log);
        const platform = plan.platformNames.map((name) => ({ name, version: plan.core }));
        if (this.options.kind !== 'tenant') {
            await this.step('validate:candidates', () => this.validateCandidates(plan, paths));
            if (plan.publishCore) await this.timed('core:publish', () => this.publishCore(plan, paths.core));
            await this.timed('registry:core', () => this.waitPackages(platform));
            const changed = plan.modules.filter((item) => item.changed);
            await this.timed('modules:publish', () => batch(changed, this.jobs, (item) =>
                this.timed(`module-${item.alias}:publish`, () => this.publishModule(item))));
        }
        await this.timed('registry:tenant', () => this.waitPackages([
            ...(this.options.kind === 'tenant' ? platform : []),
            ...plan.modules.map((item) => ({ name: item.name, version: item.version, registry: item.manifest.publishConfig?.registry })),
        ]));
        const tenant = await this.step('tenant:prepare', () => this.prepareTenant(plan, paths.tenant));
        if (!tenant) {
            this.log('Tenant already has these versions and contracts; no deployment needed.');
            return;
        }
        const merged = await this.timed('tenant:merge', () => this.pullRequest('tenant', this.config.tenants[plan.tenant], paths.tenant, tenant));
        const workflow = await this.findRun('tenant:deploy', this.config.tenants[plan.tenant].repo, {
            workflow: 'deploy.yml', event: 'push', sha: merged.sha,
        });
        await this.timed('tenant:deploy', () => this.waitRun('tenant:deploy', this.config.tenants[plan.tenant].repo, workflow));
        await this.step('tenant:receipt', async () => {
            const { repo } = this.config.tenants[plan.tenant];
            const destination = join(this.directory, 'receipt');
            rmSync(destination, { recursive: true, force: true });
            mkdirSync(destination, { recursive: true });
            const path = join(destination, 'receipt.json');
            // The deploy job prints its receipt as one base64 log line (Actions masks braces); older tenant workflows upload it as an artifact.
            const log = await this.output('gh', ['run', 'view', String(workflow.databaseId), '--repo', repo, '--log'], this.directory);
            const printed = [...log.matchAll(/HEARTHLOG_RECEIPT ([A-Za-z0-9+/]+=*)\s*$/gm)];
            if (printed.length > 1) throw new Error(`Expected one deployment receipt in the log of run ${workflow.databaseId}`);
            if (printed.length) writeJson(path, JSON.parse(Buffer.from(printed[0][1], 'base64').toString('utf8')));
            else await this.shell('gh', ['run', 'download', String(workflow.databaseId), '--repo', repo, '--name', 'receipt', '--dir', destination], this.directory);
            const files = readdirSync(destination, { recursive: true }).filter((name) => name.endsWith('receipt.json'));
            if (files.length !== 1) throw new Error(`Expected one deployment receipt in ${destination}`);
            const receipt = readJson(join(destination, files[0]));
            if (receipt.schemaVersion !== 1 || receipt.siteId !== plan.site || !receipt.steps?.frontend?.completedAt || !receipt.steps?.verify?.completedAt) {
                throw new Error(`Deployment receipt does not confirm frontend and verification for ${plan.site}`);
            }
            return { path: join(destination, files[0]), receipt };
        });
        this.log(`Release complete. Receipt: ${this.state.steps['tenant:receipt'].path}`);
    }

    async pack(directory, destination) {
        mkdirSync(destination, { recursive: true });
        const manifest = readJson(join(directory, 'package.json'));
        await this.shell('pnpm', ['pack', '--pack-destination', destination], directory);
        const path = join(destination, `${manifest.name.replace('@', '').replace('/', '-')}-${manifest.version}.tgz`);
        if (!existsSync(path)) throw new Error(`Package tarball missing: ${path}`);
        return [manifest.name, `file:${path}`];
    }

    copy(source, destination) {
        rmSync(destination, { recursive: true, force: true });
        cpSync(source, destination, { recursive: true, filter: (path) => {
            const relative = path.slice(source.length).split(/[\\/]/).filter(Boolean);
            return !relative.some((part) => ['.git', 'node_modules', '.wrangler', 'build', '.svelte-kit', '.apple-build'].includes(part) || part.startsWith('.env') || part.startsWith('.dev.vars'));
        } });
    }

    overrides(directory, values) {
        const path = join(directory, 'pnpm-workspace.yaml');
        const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
        if (/^overrides:/m.test(current)) throw new Error(`Existing pnpm overrides in ${path}; reconcile them explicitly before this release`);
        writeFileSync(path, `${current}\noverrides:\n${Object.entries(values).map(([name, value]) => `  ${JSON.stringify(name)}: ${JSON.stringify(value)}`).join('\n')}\n`);
    }

    setTenantVersions(path, plan, overrides = {}) {
        const manifest = readJson(join(path, 'package.json'));
        if (Object.keys(plan.devDependencies ?? {}).length) Object.assign(manifest.devDependencies ??= {}, plan.devDependencies);
        const desired = { ...Object.fromEntries(plan.platformNames.map((name) => [name, plan.core])), ...Object.fromEntries(plan.modules.map((item) => [item.name, item.version])), ...overrides };
        for (const section of ['dependencies', 'devDependencies']) {
            for (const name of Object.keys(manifest[section] ?? {})) if (desired[name]) manifest[section][name] = desired[name];
        }
        // Libraries supplied only as module peers (for example locale helpers) must join the same core version.
        for (const item of plan.modules) {
            for (const name of Object.keys(item.manifest.peerDependencies ?? {})) {
                if (plan.platformNames.includes(name)) (manifest.dependencies ??= {})[name] = desired[name];
            }
        }
        writeJson(join(path, 'package.json'), manifest);
        if (manifest.devDependencies?.sqlocal && manifest.devDependencies.sqlocal !== '^0.18.0') {
            const workspace = join(path, 'pnpm-workspace.yaml');
            if (existsSync(workspace)) {
                writeFileSync(workspace, readFileSync(workspace, 'utf8').replace(/\n*patchedDependencies:\n  sqlocal@0\.18\.0: patches\/sqlocal@0\.18\.0\.patch\n?/, '\n'));
            }
            rmSync(join(path, 'patches/sqlocal@0.18.0.patch'), { force: true });
        }
    }

    async validateSite(path, plan, buildInPr = false) {
        this.validateInstalled(path, plan);
        const hearthlog = async (...args) => this.shell('pnpm', ['exec', 'hearthlog', ...args], path);
        await hearthlog('build');
        await hearthlog('lock');
        await this.checkSiteTypes(path);
        if (buildInPr) {
            await hearthlog('lock', '--check');
            this.log('The final registry build and plan must pass on the tenant PR before merge.');
            return;
        }
        if (plan.modules.some((item) => item.contract.publicWorker?.name === 'gallery')) await hearthlog('gallery-public:build', '--site', plan.site);
        await this.shell('pnpm', ['exec', 'vite', 'build'], path);
        await hearthlog('lock', '--check');
        await hearthlog('plan', '--site', plan.site);
        await hearthlog('artifact', 'manifest', '--site', plan.site);
        await hearthlog('artifact', 'verify', '--site', plan.site);
    }

    async checkSiteTypes(path) {
        const result = await this.shell('pnpm', ['--if-present', 'run', 'check'], path, { capture: true, allowFailure: true });
        if (result.stdout) this.log(result.stdout);
        if (result.stderr) this.log(result.stderr);
        if (result.code === 0) return;
        const script = readJson(join(path, 'package.json')).scripts?.check;
        const standard = 'hearthlog build && svelte-kit sync && tsc --noEmit -p tsconfig.json --skipLibCheck';
        const output = `${result.stdout}\n${result.stderr}`.replace(/\x1b\[[0-9;]*m/g, '');
        const diagnostics = [...output.matchAll(/^(.+)\(\d+,\d+\): error TS(\d+): /gm)];
        // The strict site's unused-local lint also inspects shipped dependency TS sources. Keep it scoped to the site.
        // Real dependency type errors, generated/app unused locals, and nonstandard check failures remain fatal.
        if (result.code === 2 && script === standard && diagnostics.length
            && diagnostics.every((match) => match[2] === '6133' && /(?:^|\/)node_modules\//.test(match[1].replaceAll('\\', '/')))) {
            this.log(`Type check passed with ${diagnostics.length} dependency unused-symbol warnings (TS6133).`);
            return;
        }
        throw new Error(`Site check failed (${result.code}); see the diagnostics above`);
    }

    migrateTenant(path, plan) {
        const files = new Map();
        for (const migration of plan.migrations ?? []) {
            const file = resolve(path, migration.file);
            if (!file.startsWith(`${resolve(path)}${sep}`) || !/^tenants(?:\/[^/]+\/(?:tenant|deployment))?\.json$/.test(migration.file)) {
                throw new Error(`Migrations may edit only tenant JSON configuration inside the checkout: ${migration.file}`);
            }
            const current = files.get(file) ?? readJson(file);
            files.set(file, moveSetting(current, migration.from, migration.to));
        }
        // Resolve all moves before writing, so a conflict leaves every source file unchanged.
        for (const [file, value] of files) writeJson(file, value);
    }

    validateInstalled(path, plan) {
        for (const name of plan.platformNames) {
            const file = installedManifest(path, name);
            if (file && readJson(file).version !== plan.core) throw new Error(`${name} must resolve to core ${plan.core}`);
        }
        for (const item of plan.modules) {
            const manifest = readJson(join(path, 'node_modules', item.name, 'package.json'));
            if (manifest.version !== item.version) throw new Error(`${item.name} must resolve to ${item.version}`);
            for (const section of ['dependencies', 'peerDependencies']) {
                for (const [name, range] of Object.entries(manifest[section] ?? {})) {
                    if (plan.platformNames.includes(name) && !satisfies(plan.core, range)) {
                        throw new Error(`${item.name}: ${name} ${range} does not support core ${plan.core}`);
                    }
                }
            }
        }
    }

    // The coordinator owns these isolated snapshots. Include the immutable source tree,
    // the candidate edits and the resolved dependencies, never just a version number.
    async validationKey(repo, path, inputs) {
        const snapshot = this.state.repositories[repo];
        const lock = join(path, 'pnpm-lock.yaml');
        if (!snapshot || !existsSync(lock)) return;
        const tree = await this.output('git', ['rev-parse', snapshot.sha + '^{tree}'], snapshot.path);
        const pnpm = await this.output('pnpm', ['--version'], path);
        if (!/^[a-f0-9]{40}$/.test(tree) || !pnpm) return;
        const rules = ['coordinator.mjs', 'model.mjs', 'bundle.mjs'].map((file) => sha256(readFileSync(new URL(file, import.meta.url))));
        return sha256(JSON.stringify([snapshot.repo, tree, inputs, sha256(readFileSync(lock)),
            rules, process.version, process.platform, process.arch, pnpm]));
    }

    async validateCore(plan, core) {
        const packages = platformPackages(core);
        const manifests = packages.map(({ manifest }) => ({ ...manifest, version: plan.core }));
        const key = await this.validationKey('core', core, manifests);
        const root = key ? join(this.cache, 'core', key) : join(this.directory, 'candidate-core');
        const proof = join(root, 'proof.json');
        const out = join(root, 'packages');
        const overrides = Object.fromEntries(manifests.map((manifest) => [manifest.name, 'file:' + join(out, packageFile(manifest))]));
        if (key && existsSync(proof)) {
            try {
                const saved = readJson(proof);
                if (saved.key === key) {
                    verifyBundle(out, manifests, saved.digest);
                    this.log('Reusing checked core packages ' + saved.digest);
                    return overrides;
                }
            } catch {
                this.log('Incomplete or changed core bundle. Repeating validation.');
            }
        }
        rmSync(root, { recursive: true, force: true });
        await this.shell('pnpm', ['install', '--frozen-lockfile'], core);
        for (const [i, item] of packages.entries()) writeJson(join(item.directory, 'package.json'), manifests[i]);
        const checks = [['check:scripts'], ['test:scripts'], ['check:packages'], ['-C', 'dev', 'check:ts']];
        await batch(checks, this.localJobs, (args) => this.shell('pnpm', args, core,
            args[0] === 'check:packages' ? { env: { ...this.buildEnv, HEARTHLOG_PACK_DIR: out } } : undefined));
        // These share generated files with check:ts. Keep timing-sensitive tests clear of other builds.
        await this.shell('pnpm', ['-C', 'dev', 'test:unit', '--run'], core);
        await this.shell('pnpm', ['-C', 'dev', 'ledger:test'], core);
        // Older checkouts inspect packages without exporting their tarballs.
        if (!existsSync(out)) await batch(packages, this.localJobs, (item) => this.pack(item.directory, out));
        const digest = bundleDigest(out, manifests);
        if (key) writeJson(proof, { key, digest });
        return overrides;
    }

    async validateModule(item, coreOverrides) {
        const validation = join(this.directory, 'validation', `module-${item.alias}`);
        this.copy(item.directory, validation);
        this.overrides(validation, coreOverrides);
        await this.shell('pnpm', ['install', '--no-frozen-lockfile', '--strict-peer-dependencies=false'], validation);
        const overridesFile = join(this.directory, `overrides-${item.alias}.json`);
        writeJson(overridesFile, coreOverrides);
        const key = await this.validationKey('module-' + item.alias, validation,
            [item.manifest, item.contract, coreOverrides, sha256(readFileSync(join(validation, 'pnpm-workspace.yaml')))]);
        const env = key ? { ...this.buildEnv, HEARTHLOG_VALIDATION_CACHE: join(this.cache, 'modules'), HEARTHLOG_MODULE_KEY: key } : this.buildEnv;
        await this.shell('pnpm', ['exec', 'hearthlog', 'check-module', '.', '--overrides', overridesFile], validation, { env });
    }

    async validateCandidates(plan, paths) {
        if (plan.publishCore && distributedEnabled(this, paths.core)) {
            const entries = (await batch(plan.modules, this.jobs, (item) => publicModule(this, item))).filter(Boolean);
            this.log(`Actions will validate core and ${entries.length} public modules. The remaining modules and site run locally.`);
            return validateDistributed(this, plan, paths, entries);
        }
        const coreOverrides = plan.publishCore
            ? await this.timed('validate:core', () => this.validateCore(plan, paths.core))
            : Object.fromEntries(plan.platformNames.map((name) => [name, plan.core]));
        await this.validateSites(plan, paths, coreOverrides);
    }

    async validateSites(plan, paths, coreOverrides, remote = []) {
        const tarballs = join(this.directory, 'tarballs');
        const changed = plan.modules.filter((item) => item.changed);
        const packed = await this.timed('pack', () => batch(changed, this.localJobs, async (item) => {
            writeJson(join(item.directory, 'package.json'), item.manifest);
            writeJson(join(item.directory, 'hearthlog.module.json'), item.contract);
            return this.pack(item.directory, tarballs);
        }));
        const moduleOverrides = Object.fromEntries(packed);
        const modules = plan.publishCore ? plan.modules.filter((item) => !remote.some((entry) =>
            entry.repo === item.repo && entry.sha === this.state.repositories['module-' + item.alias].sha
            && entry.digest === moduleDigest(item))) : changed;
        const checks = modules.map((item) => () => this.timed(`validate:module-${item.alias}`, async () => {
            await this.validateModule(item, coreOverrides);
        }));
        checks.unshift(() => this.timed('validate:tenant', async () => {
            const site = join(this.directory, 'validation', 'tenant');
            this.copy(paths.tenant, site);
            this.migrateTenant(site, plan);
            this.setTenantVersions(site, plan, moduleOverrides);
            this.overrides(site, { ...coreOverrides, ...moduleOverrides });
            await this.shell('pnpm', ['install', '--no-frozen-lockfile', '--strict-peer-dependencies=false'], site);
            const packages = Object.entries({ ...coreOverrides, ...moduleOverrides }).map(([name, value]) =>
                [name, value.startsWith('file:') ? sha256(readFileSync(value.slice(5))) : value]);
            const key = await this.validationKey('tenant', site, [plan, packages]);
            const proof = key && join(this.cache, 'tenant', key);
            if (proof && existsSync(proof) && readFileSync(proof, 'utf8') === key) {
                this.log('Reusing the successful candidate site validation for ' + plan.tenant);
                return;
            }
            await this.validateSite(site, plan);
            if (proof) {
                mkdirSync(dirname(proof), { recursive: true });
                writeFileSync(proof, key, { mode: 0o600 });
            }
        }));
        await batch(checks, this.localJobs, (check) => check());
    }

    async packageReady(item) {
        const registry = item.registry ?? 'https://registry.npmjs.org';
        const spec = `${item.name}@${item.version}`;
        const result = await this.shell('pnpm', ['view', spec, 'version', 'dist.tarball', '--json', '--registry', registry],
            this.directory, { capture: true, allowFailure: true });
        if (result.code !== 0) {
            const failure = result.stdout + result.stderr;
            if (!/\b(?:401|403)\b|E401|E403|FETCH_401|FETCH_403|unauthorized|forbidden|authentication/i.test(failure)
                && /E404|ERR_PNPM_FETCH_404|No match found|No matching version|not found/i.test(failure)) return false;
            throw new Error(`Registry check failed for ${spec}: ${result.stderr || result.stdout}`);
        }
        const metadata = JSON.parse(result.stdout);
        if (metadata.version !== item.version) return false;
        // npm metadata can precede tarball propagation. Probe only public npm,
        // never forwarding credentials or following arbitrary registry URLs.
        if (new URL(registry).origin !== 'https://registry.npmjs.org') return true;
        const url = new URL(metadata['dist.tarball']);
        if (url.origin !== 'https://registry.npmjs.org') throw new Error(`Unexpected npm tarball host for ${spec}`);
        const response = await this.fetch(url, { headers: { Range: 'bytes=0-0' }, redirect: 'error', signal: AbortSignal.timeout(15000) });
        await response.body?.cancel();
        if (response.status === 404) return false;
        if (!response.ok) throw new Error(`Tarball check failed for ${spec}: HTTP ${response.status}`);
        return true;
    }

    async waitPackages(packages) {
        const deadline = this.now() + 10 * 60_000;
        let remaining = packages;
        while (remaining.length) {
            const ready = await batch(remaining, this.jobs, (item) => this.packageReady(item));
            remaining = remaining.filter((_, i) => !ready[i]);
            if (!remaining.length) return;
            const missing = remaining.map((item) => `${item.name}@${item.version}`).join(', ');
            if (this.now() >= deadline) throw new Error(`Package not available: ${missing}. Resume after publication succeeds.`);
            this.log(`Waiting for ${missing}`);
            await this.sleep(5_000);
        }
    }

    async findRun(key, repo, selector) {
        const existing = this.state.actions[key]?.run;
        if (existing) return existing;
        const deadline = this.now() + 5 * 60_000;
        while (true) {
            const runs = await this.gh(['run', 'list', '--repo', repo, '--workflow', selector.workflow, '--event', selector.event,
                ...(selector.sha ? ['--commit', selector.sha] : []), '--limit', '100', '--json', 'databaseId,headSha,headBranch,displayTitle,url,createdAt']);
            const matches = runs.filter((run) => (!selector.sha || run.headSha === selector.sha) && (!selector.title || run.displayTitle === selector.title)
                && (!selector.tag || run.headBranch === selector.tag));
            if (matches.length > 1) throw new Error(`Ambiguous workflow runs for ${key}; inspect ${repo} Actions before resuming`);
            if (matches.length === 1) {
                this.state.actions[key] = { ...this.state.actions[key], run: matches[0] };
                this.save();
                return matches[0];
            }
            if (this.now() > deadline) throw new Error(`No workflow run found for ${key}; inspect Actions. This command will not blindly redispatch.`);
            await this.sleep(5_000);
        }
    }

    async waitRun(key, repo, run) {
        // Recheck GitHub on every resume, including previously successful runs.
        const deadline = this.now() + 2 * 60 * 60_000;
        let previous;
        let retried = false;
        while (true) {
            const current = await this.gh(['run', 'view', String(run.databaseId), '--repo', repo, '--json', 'status,conclusion,url']);
            if (current.status === 'completed') {
                if (current.conclusion === 'success') return;
                if (this.options.retryFailed && !retried) {
                    await this.shell('gh', ['run', 'rerun', String(run.databaseId), '--repo', repo, '--failed'], this.directory);
                    retried = true;
                    await this.sleep(10_000);
                    continue;
                }
                throw new Error(`${key}: ${current.conclusion}. ${current.url}\nFix/rerun the failed job in Actions, or explicitly resume with --retry-failed.`);
            }
            if (current.status !== previous) this.log(`${key}: ${current.status} ${current.url} (approve protected environments in GitHub when requested)`);
            previous = current.status;
            if (this.now() > deadline) throw new Pending(`Still waiting for ${current.url}. Run the same command to resume.`);
            await this.sleep(5_000);
        }
    }

    async publishCore(plan, path) {
        const key = 'core:publish';
        const repo = this.config.core.repo;
        const tag = `v${plan.core}`;
        if (!this.state.actions[key]) {
            const existing = await this.shell('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`], path, { capture: true });
            if (existing.stdout) throw new Error(`${tag} already exists. To adopt a published core, use release tenant --core, rather than publishing it again.`);
            // Persist intent BEFORE dispatch; an uncertain network response must never create a second release.
            this.state.actions[key] = { intent: true };
            this.save();
            const proof = this.state.steps['validate:candidates']?.candidate;
            await this.shell('gh', ['workflow', 'run', 'release.yml', '--repo', repo, '--ref', this.config.core.branch ?? 'main',
                '-f', `version=${plan.core}`, '-f', `release_id=${this.id}`, '-f', `expected_sha=${this.state.repositories.core.sha}`,
                ...(proof ? ['-f', 'candidate=' + JSON.stringify(proof)] : [])], path);
        }
        const run = await this.findRun(key, repo, { workflow: 'release.yml', event: 'workflow_dispatch', title: `Release v${plan.core} (${this.id})` });
        await this.waitRun(key, repo, run);
    }

    async commit(path, title, files) {
        const changed = await this.shell('git', ['diff', '--quiet', '--', ...files], path, { capture: true, allowFailure: true });
        if (changed.code !== 0 && changed.code !== 1) throw new Error('Cannot inspect release diff');
        const untracked = await this.output('git', ['ls-files', '--others', '--exclude-standard', '--', ...files], path);
        if (changed.code === 0 && !untracked) {
            if (await this.output('git', ['log', '-1', '--format=%s'], path) !== title) return null;
            return { sha: await this.output('git', ['rev-parse', 'HEAD'], path), title };
        }
        await this.shell('git', ['checkout', '-B', this.branch], path);
        await this.shell('git', ['add', '--', ...files], path);
        await this.shell('git', ['diff', '--cached', '--check'], path);
        await this.shell('git', ['commit', '-m', title], path);
        return { sha: await this.output('git', ['rev-parse', 'HEAD'], path), title };
    }

    async pullRequest(key, entry, path, commit) {
        const branch = this.branch;
        await this.step(`${key}:push`, () => this.shell('git', ['push', 'origin', `${commit.sha}:refs/heads/${branch}`], path));
        const pr = await this.step(`${key}:pr`, async () => {
            const existing = await this.gh(['pr', 'list', '--repo', entry.repo, '--state', 'all', '--head', branch, '--json', 'number,url']);
            if (existing.length > 1) throw new Error(`Multiple release PRs in ${entry.repo}`);
            if (existing.length) return existing[0];
            const body = join(this.directory, `${key}-pr.md`);
            writeFileSync(body, `${commit.title}\n\nUpdates the selected dependencies and release contracts together.\n\nThe coordinator validated the candidate before opening this PR. The repository checks cover the final locked dependencies.\n\nCoordinator: ${this.id}. Source commit: ${commit.sha}.\n`);
            const url = await this.output('gh', ['pr', 'create', '--repo', entry.repo, '--base', entry.branch ?? 'main', '--head', branch,
                '--title', commit.title, '--body-file', body], path);
            return { url };
        });
        let current = await this.gh(['pr', 'view', pr.url, '--repo', entry.repo, '--json', 'state,headRefOid,mergeCommit,url']);
        if (current.headRefOid !== commit.sha) throw new Error(`Release PR changed since validation: ${pr.url}. Start a new release after reviewing it.`);
        if (current.state === 'CLOSED') throw new Error(`Release PR was closed: ${pr.url}`);
        if (commit.buildInPr && (this.options.merge || current.state === 'MERGED')) {
            await this.timed('tenant:pr-build', () => this.requireTenantBuild(entry.repo, commit.sha));
        }
        if (current.state !== 'MERGED' && this.options.merge) {
            // Checks must exist and pass; --match-head-commit prevents a concurrent edit from being merged.
            await this.waitChecks(pr.url, entry.repo, path);
            await this.shell('gh', ['pr', 'merge', pr.url, '--repo', entry.repo, '--squash', '--match-head-commit', commit.sha], path);
            current = await this.gh(['pr', 'view', pr.url, '--repo', entry.repo, '--json', 'state,headRefOid,mergeCommit,url']);
        }
        if (current.state !== 'MERGED') throw new Pending(`Merge ${pr.url}, then rerun the same command to continue. Use --merge to merge after checks pass.`);
        const sha = current.mergeCommit?.oid;
        if (!sha) throw new Pending(`Waiting for the merge commit of ${pr.url}; resume shortly.`);
        await this.shell('git', ['fetch', 'origin', sha], path);
        const diff = await this.shell('git', ['diff', '--quiet', commit.sha, sha], path, { capture: true, allowFailure: true });
        if (diff.code !== 0) throw new Error(`The merged tree differs from the validated release in ${pr.url}. Review/revalidate before publishing.`);
        return { sha, url: pr.url };
    }

    async waitChecks(url, repo, path) {
        const deadline = this.now() + 2 * 60 * 60_000;
        while (true) {
            const result = await this.shell('gh', ['pr', 'checks', url, '--repo', repo, '--json', 'bucket,name,link'], path, { capture: true, allowFailure: true });
            if (![0, 1, 8].includes(result.code) || (result.code === 1 && !result.stdout && !/no checks reported/i.test(result.stderr))) {
                throw new Error(`Cannot read PR checks: ${result.stderr || result.stdout}`);
            }
            const checks = result.stdout ? JSON.parse(result.stdout) : [];
            const failed = checks.filter((check) => ['fail', 'cancel'].includes(check.bucket));
            if (failed.length) throw new Error(`PR checks failed: ${failed.map((check) => `${check.name} ${check.link}`).join(', ')}`);
            if (checks.length && checks.every((check) => ['pass', 'skipping'].includes(check.bucket)) && checks.some((check) => check.bucket === 'pass')) return;
            if (this.now() > deadline) throw new Pending(`Waiting for passing checks on ${url}; rerun to resume.`);
            this.log(`Waiting for PR checks: ${url}`);
            await this.sleep(5_000);
        }
    }

    async publishModule(item) {
        const path = item.directory;
        const commit = await this.step(`module-${item.alias}:prepare`, async () => {
            writeJson(join(path, 'package.json'), item.manifest);
            writeJson(join(path, 'hearthlog.module.json'), item.contract);
            await this.shell('pnpm', ['install', '--no-frozen-lockfile'], path);
            const files = ['package.json', 'hearthlog.module.json', ...(existsSync(join(path, 'pnpm-lock.yaml')) ? ['pnpm-lock.yaml'] : [])];
            const result = await this.commit(path, `chore(release): release ${item.alias} ${item.version}`, files);
            if (!result) return { sha: this.state.repositories[`module-${item.alias}`].sha, title: `Release ${item.alias} ${item.version}`, existing: !item.sourceRef };
            return result;
        });
        const merged = commit.existing ? commit : await this.pullRequest(`module-${item.alias}`, item, path, commit);
        const tag = `v${item.version}`;
        await this.step(`module-${item.alias}:tag`, async () => {
            const remote = await this.output('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`], path);
            if (remote) {
                const lines = remote.split('\n');
                const peeled = lines.find((line) => line.endsWith('^{}')) ?? lines[0];
                if (peeled.split(/\s+/)[0] !== merged.sha) throw new Error(`${item.repo}: ${tag} already points to a different commit`);
                return;
            }
            // The push is repeatable after interruption: check the remote tag before ever writing it.
            const local = await this.shell('git', ['rev-parse', '--verify', `refs/tags/${tag}`], path, { capture: true, allowFailure: true });
            if (local.code !== 0) await this.shell('git', ['tag', '-a', tag, merged.sha, '-m', tag], path);
            const tagged = await this.output('git', ['rev-parse', `${tag}^{}`], path);
            if (tagged !== merged.sha) throw new Error(`Local ${tag} points to an unexpected commit`);
            await this.shell('git', ['push', 'origin', `refs/tags/${tag}`], path);
        });
        const run = await this.findRun(`module-${item.alias}:publish`, item.repo, { workflow: 'release.yml', event: 'push', sha: merged.sha, tag });
        await this.waitRun(`module-${item.alias}:publish`, item.repo, run);
    }

    async requireTenantBuild(repo, sha) {
        const key = 'tenant:pr-build';
        const run = await this.findRun(key, repo, { workflow: 'deploy.yml', event: 'pull_request', sha });
        await this.waitRun(key, repo, run);
        const url = `repos/${repo}/actions/runs/${run.databaseId}`;
        const details = await this.gh(['api', url]);
        const { artifacts } = await this.gh(['api', url + '/artifacts']);
        const builds = artifacts.filter((item) => item.expired === false && item.workflow_run?.id === run.databaseId
            && item.workflow_run.head_sha === sha && /^sha256:[a-f0-9]{64}$/.test(item.digest)
            && /^verified-[a-f0-9]{64}-[1-9]\d*$/.test(item.name) && item.name.endsWith('-' + details.run_attempt));
        if (details.id !== run.databaseId || details.event !== 'pull_request' || details.path !== '.github/workflows/deploy.yml'
            || details.repository?.full_name !== repo || details.head_repository?.full_name !== repo
            || details.head_sha !== sha || details.head_branch !== this.branch || details.status !== 'completed'
            || details.conclusion !== 'success' || builds.length !== 1) {
            throw new Error('The exact tenant PR build must succeed and produce a sealed site before merge');
        }
    }

    async prepareTenant(plan, path) {
        this.migrateTenant(path, plan);
        this.setTenantVersions(path, plan);
        await this.shell('pnpm', ['install', '--no-frozen-lockfile', '--strict-peer-dependencies=false'], path);
        const workflow = join(path, '.github/workflows/deploy.yml');
        const deploy = existsSync(workflow) ? readFileSync(workflow, 'utf8') : '';
        const buildInPr = Boolean(this.options.merge && this.state.steps['validate:candidates']?.candidate
            && existsSync(join(path, '.github/release-artifact.mjs'))
            && ['pull_request:', 'pnpm exec vite build', 'hearthlog lock --check', 'hearthlog plan --site',
                'hearthlog artifact verify', 'steps.candidate.outputs.key', 'actions/upload-artifact@']
                .every((check) => deploy.includes(check)));
        await this.validateSite(path, plan, buildInPr);
        const extra = (await this.output('git', ['status', '--porcelain', '--', 'pnpm-workspace.yaml', 'patches/sqlocal@0.18.0.patch'], path))
            ? ['pnpm-workspace.yaml', 'patches/sqlocal@0.18.0.patch']
            : [];
        const commit = await this.commit(path, `chore(release): update ${plan.tenant} dependencies`, [...new Set(['package.json', 'pnpm-lock.yaml', `tenants/${plan.site}/modules.lock.json`, ...extra, ...(plan.migrations ?? []).map((migration) => migration.file)])]);
        return commit && buildInPr ? { ...commit, buildInPr } : commit;
    }
}
