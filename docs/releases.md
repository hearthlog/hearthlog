# Workspace release coordinator

The coordinator joins the existing core Release, module tag releases, and site
deploy workflows. It is optional and lives in `scripts/release/`; it introduces no
runtime dependencies or service. Node.js 24+, Git, pnpm, and authenticated `gh` are
required. Individual repositories retain ownership of their publishing and
deployment credentials and approvals.

Create an inventory **outside the platform repository**, alongside your checkouts:

```json
{
  "core": { "path": "platform", "repo": "your-org/platform", "branch": "main" },
  "modules": {
    "photos": { "path": "module-photos", "repo": "your-org/module-photos" }
  },
  "tenants": {
    "personal": { "path": "site-personal", "repo": "your-org/site-personal", "site": "personal" }
  }
}
```

`path` is relative to the inventory file. `repo` is `owner/repository` on GitHub.
`branch` defaults to `main`; `site` defaults to the tenant alias. Module aliases
are command arguments; package names come from their manifests. All installed
first-party modules must be configured, including private ones. Keep private
inventory outside the public repository. The coordinator clones through `gh`,
does not copy local credentials into its checkouts, and uses your existing package
registry configuration. Configure Git author identity before executing.

Each public npm package must authorize its own release workflow in npm's
[trusted publisher settings](https://docs.npmjs.com/trusted-publishers/): match
the GitHub owner, repository, `release.yml` filename, and `npm` environment used
by that repository, and allow direct `npm publish`. Approving GitHub's environment
does not configure npm's publishing authorization. For private GitHub Packages,
grant the tenant repository Actions read access to the module package.
New npm connections remain pending until their first successful publish; npm's
settings show the validation deadline. If a pending connection expires, renew it
with the same repository, workflow, environment, and permissions before retrying.

A module entry can use `sourceRef` to validate changes from a prepared source
branch while keeping `branch` as the PR target (normally `main`). This supports
module fixes that depend on the unpublished core: push the source branch first;
the coordinator tests it, publishes core, then opens the combined module release
PR. Remove the temporary `sourceRef` after the completed release merges it.
Use `--module alias@version` when a source change needs a release but its dependency
ranges already support the selected core, so the core upgrade alone would keep it.

A tenant entry can declare `devDependencies`, such as `@types/node` and `kysely`,
when its TypeScript configuration or generated schema needs them directly. They
are included in candidate validation and the tenant's package/lock PR.

```sh
node platform/scripts/release/release.mjs --config release.config.json \
  core 0.2.0 --tenant personal

node platform/scripts/release/release.mjs --config release.config.json \
  module photos 1.1.0 --tenant personal --execute

node platform/scripts/release/release.mjs --config release.config.json \
  tenant personal --core 0.2.0 --module photos@1.1.0 --execute --merge
```

Omit `--execute` for a local preview. `core <version>` publishes core and releases
modules whose platform dependency ranges must change. Repeat `--module alias@version`
to choose release versions instead of automatic patches. `module <alias> <version>`
publishes that module and updates the tenant. Optional `--core <version>` selects an
already published core for module releases. `tenant <id>` only adopts already
published versions and requires `--core` and/or `--module`. Stable `x.y.z` versions
are required. Unspecified modules keep the tenant's locked versions. Core packages
are aligned and pinned together; the generated package's local link is preserved.

The existing release workflows must be named `release.yml` and the site workflow
`deploy.yml`. Sites need the standard `hearthlog`, Vite, module-lock, artifact, and
deployment-receipt contracts. A `check` script runs if present. Gallery's public
Worker is built when that module is enabled. Existing top-level pnpm `overrides`
in validation checkouts require explicit reconciliation; they are never silently
replaced. No new module or feature is enabled by the coordinator.

For a known configuration change, a tenant entry can declare `migrations`:

```json
{
  "whenCore": ">=0.2.0",
  "file": "tenants/personal/deployment.json",
  "from": ["legacyStorageEndpoint"],
  "to": ["moduleSettings", "org.example.photos", "endpoint"]
}
```

These explicit JSON key moves preserve the existing value, run in candidate and
published-package validation, and are included in the tenant PR. They are
idempotent and refuse conflicting destination values. Only tenant/deployment JSON
and `tenants.json` inside the checkout can be edited. Nothing infers configuration
renames or reads secrets. `whenCore` limits a migration to the intended core range.

## Parallelism and timing

The coordinator runs up to six independent tasks at a time. Use `--jobs N`
(1–32) to change that limit, including on resume. For local builds and packing
it caps concurrency at four workers or one fewer than the number of available
CPUs, whichever is smaller, with a minimum of one worker. If the five-minute
load average at startup exceeds twice the available CPU count, the coordinator
caps local builds at two and runs one Vitest worker and one Rayon thread
per build. Otherwise it divides the available CPUs among builds. Explicit
`VITEST_MAX_WORKERS` and `RAYON_NUM_THREADS` values take precedence. Network
concurrency is unchanged.

Use `--jobs 1` to serialize coordinator tasks and start with local candidate
validation. Use `--local` for local checks with normal coordinator parallelism.
Neither option changes release identity. A candidate already dispatched to
Actions stays bound to its original run. The separate npm job publishes up
to six core packages at once.

Each execution reports wall-clock durations in the terminal. The
`attempts` array in `state.json` records the limits, start time in Unix
milliseconds and a map of stages with start offsets, durations in milliseconds
and outcomes. Use `stages.total.durationMs` for the whole attempt. Individual
stages can overlap or include other stages. A resume appends a new attempt
and keeps prior checkpoints, including those from older coordinator versions.

## Distributed core validation

A new coordinated core release automatically uses `.github/workflows/candidate.yml`
when the remote core main snapshot contains both the Candidate workflow and
promotion support in Release. Older checkouts, other core branches, module-only
releases and local mode keep the existing validation path. Preview stays offline.

The read-only Candidate workflow packs the proposed version while four independent
jobs run script checks, types, unit tests and Ledger tests. As soon as the inspected
bundle is available, up to six Actions runners compose and test public modules
against it. At the same time the coordinator downloads those exact tarballs and
checks the other modules and complete candidate site locally.

Only public `hearthlog-module-*` repositories under the core owner with public npm
publishing and confirmed public GitHub visibility qualify. The public matrix
contains the repository, commit, proposed module version when changed, and a
digest of its planned package and contract. Private packages, custom registries
and `sourceRef` overrides stay local. Keep the coordinator running until the
receipt arrives. The hosted jobs use the repository token and need no new
cross-repository secret. Runner availability and environment approval times
can affect elapsed time.

After both sides pass, Release checks the successful workflow run, source SHA,
version, coordinator ID, matrix fingerprint, artifact ID and package digest before
tagging. It promotes the inspected tarballs through the protected npm job. The
standalone Release workflow still builds and checks its own bundle. Candidate
has no publishing rights. A failed or uncertain run stops the release. Resume
the original request to rediscover the run, or use `--retry-failed` for failed
jobs. If the artifact expired, reconcile release state before starting over.

## Sequence and validation

1. Snapshot remote branches in parallel in isolated clones. Save the request and immutable
   source SHAs in `.releases/<request-hash>/state.json` beside the inventory.
2. For a core release, run core checks and pack all core packages with the proposed
   version. For a module release, pack the proposed module. Test module sources
   in isolated composed sites against the exact candidate core (or chosen published
   core), including their unit tests. Test every installed module for core changes.
3. Alongside the isolated module checks, build the complete tenant using
   candidate core/module overrides and the existing published versions for
   unchanged modules. Generate locks, run its type check,
   build public Workers/frontend, read the deploy plan, and seal/verify artifacts.
4. Dispatch the core Release workflow with `version`, `release_id`,
   `expected_sha` and the candidate reference when available. It refuses a
   source commit different from the validated one.
   Wait for the exact correlated run and all published core packages. Check
   registry metadata in parallel and probe public npm tarballs for availability.
   Private registries use authenticated pnpm metadata checks and the subsequent
   tenant install to retrieve their packages.
5. Release changed modules in parallel, committing package/manifest/lock changes
   on their release branches. In manual mode, open all necessary PRs and report
   them together. `--merge` waits for checks and merges using
   `--match-head-commit`; branch rules and merge queues are respected. Tag only
   the exact validated merged tree. Wait for tag-triggered publishing and registry
   availability. Public npm and private GitHub Packages remain separate.
6. After all modules succeed, refresh tenant dependencies and locks from
   published packages, check versions, locks and types, and open one tenant PR.
   For a distributed release with `--merge` and the standard artifact workflow,
   the tenant PR performs the final registry build and plan. The coordinator
   requires the successful deploy workflow and its sealed artifact for that PR
   head and run attempt before merging. Other releases also build locally.
   After merge, wait for that exact commit's deploy run and download its
   `receipt` artifact. An unchanged tenant requires no deployment.

Compatible modules need no version bump. For an incompatible platform dependency
range, the coordinator sets one caret range for the target compatibility line,
such as `^0.14.0`.
It updates all declared platform dependencies, peers, and development dependencies,
not only SDK. The implementation supports stable exact versions, numeric
comparators, caret, tilde, `*`, and `||`; unsupported range syntax fails explicitly.
It does not infer source fixes or change manifest module API/projection versions.

Installed core versions and each module's core dependency/peer ranges are checked
explicitly before site validation. Third-party peer warnings remain warnings, as
in the existing workflows; builds, type checks, and unit tests still have to pass.
For the standard site check, unused-symbol diagnostics (TS6133) in installed
`node_modules` sources are reported as dependency warnings. Type errors in those
dependencies, unused symbols in application/generated code, and failures from
custom site check scripts still block the release.

The core source tests use candidate source; unchanged module source tests use the
configured remote module branch. The complete candidate tenant additionally tests
the unchanged modules' **actual locked published packages**, so unpublished module
branch changes cannot silently enter the tenant. Existing core integration CI
still runs separately.

## Reusing validated builds

During local validation the coordinator keeps checked core tarballs and successful
module and candidate site results under `.releases/.validation-v2/`. If one check
fails, a retry can reuse the other results. The keys include the source tree,
candidate changes, lockfile, coordinator code and Node and pnpm versions. The
module checker also resolves the throwaway site's own dependencies and compares
its lock and the actual override tarball hashes before skipping the build and
unit tests. Older tooling runs the full check. The final site install and validation
from the registry remain separate because local overrides change the lockfile.
You can remove this cache between runs without deleting release state. A completed
stage recorded in `state.json` still resumes normally.

The core Release workflow checks its own tarballs once. Its protected job checks
the tag commit, exact file set and digest before sending those files to npm.
A retry skips an existing version only when registry integrity matches. Rerun
failed jobs while the checked bundle is available (30 days). If it has expired,
stop and reconcile the tagged release and registry before publishing.

The module and site workflow templates include `.github/release-artifact.mjs`.
For existing repositories, update the helper and workflows together. Module CI
tests the packed module in a site. The main and tag jobs can download that archive
by artifact ID. The site workflow can restore its PR build on main, verify the
lock, plan and file manifest, and pass the result to the protected deploy job.
The deploy job verifies the manifest again before using credentials.

Reuse requires one merged, same-repository `release/coordinated-…` PR into main
for the exact commit, identical source trees (including the lockfile), matching
Node, pnpm, OS and architecture, and one successful PR run of the expected
workflow with an unexpired artifact for its latest attempt. Missing or ambiguous
evidence triggers fresh checks. Download or verification failures stop the job.
Manual dispatches build afresh. Registry permissions, environment approvals,
secret scanning and deployment receipt checks still apply.

## Resuming

Repeat the same request and inventory with `--execute`. You can add `--merge` to
continue automatically. Completed stages, source snapshots, PR URLs and Actions
run IDs are retained. The coordinator never force-pushes, replaces tags, or silently
retries failed Actions jobs. Use GitHub's rerun control or explicitly add
`--retry-failed`. Missing packages are polled for up to ten minutes; registry/auth
errors stop. Workflow discovery is bounded to five minutes and waiting to two
hours. Environment approval remains in GitHub.

If npm rejects the publish request with `E404` even though the package exists,
inspect the failed job and its npm trusted publisher configuration before
retrying. A missing or mismatched publisher can produce that response. Correct
the registry authorization, then repeat the same command with `--retry-failed`
to rerun failed jobs; the existing release commit, tag, and PR are reused.

A hard error stops new tasks in that batch. Already active tasks finish and
may merge, tag or publish their modules even if another module failed. The
coordinator waits for them before returning. Tenant preparation stays blocked
until all required module releases and package checks pass.

State writes are atomic. A workspace lock prevents overlapping commands and can
recover from a dead process on the same host. Do not share a running state directory
between hosts. A dispatch intent is saved before the network operation: if its
response is lost, resume looks for that same correlated run and never redispatches.
If no run exists, inspect Actions before archiving the abandoned state and starting
again. This deliberate stop prevents duplicate core publication.

To take fresh snapshots after a source fix, archive the stopped run's printed state
directory and start again. Check remote PRs/tags/runs first. Choose new versions if
any package was already published. Do not remove state while a release is running.
Keep `.releases/` out of Git; it contains scratch installs, plans, commits, and receipts,
and no token should be entered in the inventory. Exit `2` means waiting for a PR or
workflow; `1` means failure; `0` means complete or preview.

## Development

```sh
pnpm test:release
```

Tests use temporary fixtures and injected process runners. They do not publish,
push, dispatch workflows, or deploy. The site workflow remains responsible for
production verification; a local coordinator test cannot establish production
acceptance. GitHub CLI contracts used here are documented under
[workflow run](https://cli.github.com/manual/gh_workflow_run),
[run list](https://cli.github.com/manual/gh_run_list), and
[PR merge](https://cli.github.com/manual/gh_pr_merge).
