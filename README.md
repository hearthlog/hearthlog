# Hearthlog

Hearthlog is an offline-first platform for personal and household data. The app runs in the
browser and keeps working without a network. It synchronizes through an event store that you
deploy to your own Cloudflare account.

This repository is the core: the shell, the offline runtime, the Ledger event store, the gateway
Worker, the SDK that modules build on, and the tooling that composes and deploys a site. Features
such as finance, invoices, and photos are modules, published as their own packages.

## What it does

- **Desktop navigation.** Press `[` to switch between the compact rail and the expanded sidebar. The
  expanded view shows live figures, a collapsible Recent list and a shared row for the log and account.

- **Offline first.** The browser keeps cached event history and read models in SQLite
  (WebAssembly, in the browser's private file system). With persistent storage available, changes wait
  in a durable outbox until the network returns. If storage falls back to memory, the app allows browsing
  and disables local saves. Offline edits record the Ledger entity versions they were based on so sync
  can surface conflicting edits after reconnecting.
- **Event sourced.** Commands validate and append immutable events, and projections turn them into
  queryable tables. Nothing is edited in place, so history, authorship, and forks of a log are
  always available.
- **Modular.** A module adds pages, entities, repositories, and optional gateway code, and
  declares them in a manifest (`hearthlog.module.json`). The core knows nothing about invoices or
  photos.
- **Yours.** A site is one deployment with its own Ledger, buckets, and Cloudflare Access rules.
  Credentials stay on the server side and are never shipped to the browser.

## How it fits together

```text
Browser (SvelteKit)
  ├─ OPFS SQLite: raw events, outbox, projections
  └─ /api/ledger
       └─ Gateway Worker (@hearthlog/cloudflare): Access sessions, same-origin proxy
            └─ LEDGER service binding
                 └─ Ledger Worker (@hearthlog/ledger)
                      ├─ AppRegistry Durable Object
                      └─ LedgerApp Durable Objects
```

HTTP is authoritative for append, replay, and recovery. WebSockets only deliver ordered live
batches and replay from the local cursor. On a warm launch the browser can show local data
while it waits for replay. Sync completes when the device has applied the head announced by
Ledger or finished HTTP catch-up. A socket that stays silent for ten seconds triggers recovery.
A tab waiting for another tab’s realtime lock checks over HTTP after one second.

The Ledger protocol is specified in
[`packages/ledger/docs/`](packages/ledger/docs/), and [`packages/ledger/README.md`](packages/ledger/README.md)
covers its event policy and backups.

## Repositories

| Repository | Holds |
| --- | --- |
| [`hearthlog`](https://github.com/hearthlog/hearthlog) (this one) | The platform packages `@hearthlog/*` |
| [`hearthlog-module-calc`](https://github.com/hearthlog/hearthlog-module-calc) | Small calculators |
| [`hearthlog-module-finance`](https://github.com/hearthlog/hearthlog-module-finance) | Assets, a month-by-month transaction timeline, budgets, and plans |
| [`hearthlog-module-invoices`](https://github.com/hearthlog/hearthlog-module-invoices) | Issued and received invoices, PDF generation, and AI-assisted extraction |
| [`hearthlog-module-gallery`](https://github.com/hearthlog/hearthlog-module-gallery) | A private photo library with albums and an explicit public export |
| [`hearthlog-module-health`](https://github.com/hearthlog/hearthlog-module-health) | Nutrition, activity, body measurements, and a day view across them |
| One private repository per site | A site's configuration, lockfile, and deploy workflow |

The calendar is part of the core. It shows every date that the enabled modules declare and
publishes ICS feeds.

## Packages

| Package | What it is |
| --- | --- |
| `@hearthlog/contracts` | The shared kernel: the module manifest, tenant configuration, feature registry, and entity definitions |
| `@hearthlog/runtime` | The offline runtime: the local database, events and projections, commands, the outbox and sync, the Ledger client, and history |
| `@hearthlog/ui` | The design system: primitives, overlays, and the data table |
| `@hearthlog/shell` | Layout and navigation, the log panel, the calendar, sync status, and the core pages |
| `@hearthlog/sdk` | The only API a module may import |
| `@hearthlog/cloudflare` | The gateway Worker and the calendar feed Workers |
| `@hearthlog/ledger` | The Ledger Worker: an Elysia app on SQLite Durable Objects, with its backup scripts |
| `@hearthlog/tooling` | The `hearthlog` CLI: build, init, module locks, checks, and deployment |
| `@hearthlog/native` | Optional Mac and iOS shells that open a deployed site (`hearthlog apple:mac`, `apple:ios`) |
| `@hearthlog/mcp` | Optional local MCP server (`hearthlog mcp`) sharing the SQLite materialization engine on `node:sqlite`, syncing via `cloudflared` Cloudflare Access / Google OAuth, and exposing scoped read-only SQL, history, and module MCP tools over `stdio` |
| `@hearthlog/czech` | Czech public holidays, working-time rules, and the flat-rate tax estimate |

## Starting a site

A site is a small folder: it names the modules it ships, and `hearthlog build` writes everything
else into a gitignored `.generated/` directory.

```bash
pnpm dlx @hearthlog/tooling init my-site --id my-site --modules none
cd my-site
pnpm install
pnpm dev
```

To add a module, add its package (for example `pnpm add @hearthlog/module-finance`), list its
features in `tenants/<id>/tenant.json`, and run `pnpm exec hearthlog lock` to update
`tenants/<id>/modules.lock.json`. A site's own pages go in `src/routes/`, and a route that
collides with a core or module route is an error. [`examples/empty`](examples/empty) shows
what `init` writes.

`pnpm dev` runs the app on the browser's own storage. `pnpm dev:ledger` (`hearthlog dev-ledger`)
also runs the site's Ledger on this machine: it starts the Ledger Worker with `wrangler dev` on
127.0.0.1:8787, gives the dev server a credential for it, and starts Vite; Ctrl+C stops both. Its
secrets, data, and credential live in the gitignored `.wrangler/development/`; delete that folder
to start from an empty Ledger.

A module can be private: publish it to GitHub Packages under its organization's scope, and give
the site an `.npmrc` that sends only that scope there (`@my-org:registry=https://npm.pkg.github.com`).
On a machine, a pnpm `tokenHelper` in `~/.npmrc` supplies the token
(`//npm.pkg.github.com/:tokenHelper=<absolute path of a script that prints "Bearer $(gh auth token)">`);
in the deploy workflow, `setup-node` with `registry-url` and `scope` writes it from the job's own
token, given `packages: read` and the package's Actions access for the site's repository.

## Deploying

`hearthlog` provisions one site from `tenants/<id>/`: `tenant.json` for what it enables,
`deployment.json` for the Cloudflare stack it owns, and `modules.lock.json` for the modules it
ships.

```bash
pnpm exec hearthlog plan --site <id>          # read-only: resources, steps, problems
pnpm exec hearthlog apply --site <id> --yes   # creates resources and deploys; resumable
```

`plan` needs no credentials, and it refuses names that would let one site reach another site's
data. `apply` creates the buckets, the Access application, the Ledger and its application, then
deploys the gateway and checks that the site asks visitors to sign in. Finished steps are recorded
in `.wrangler/tenants/<id>/receipt.json`, so running it again resumes where it stopped. It never
deletes a bucket, a Ledger, or an Access application. Account values (the workers.dev domain, the
Access team, the administrator email) are operator input in `deployment.json`, and secrets come
from the environment.

A site on its own stack can serve its Workers on custom domains in a Cloudflare zone of its account:

```json
"domains": {
  "site": "app.example.com",
  "calendarPublic": "cal.example.com",
  "galleryPublic": "gallery.example.com",
  "ledger": "ledger.example.com",
  "workersDev": false
}
```

Each named Worker is deployed as a Workers Custom Domain; Cloudflare creates the DNS record and
certificate, so the deploy token also needs Zone: Read, Workers Routes: Edit, DNS: Edit, and SSL and
Certificates: Edit on the zone. `domains.site` becomes the site's origin (and must agree with a
`hostname` in `tenant.json`), and `ensure` moves the site's Access applications from its workers.dev
address to it, keeping their audiences. `workersDev` (true when omitted) keeps the workers.dev
addresses answering beside the domains; false switches them off, and then the site, the calendar
feed, the Ledger and, with Gallery, the public Gallery each need a domain. Browser storage belongs
to an origin, so devices sync from scratch on the new address.

The site's repository deploys itself through `.github/workflows/deploy.yml`, which `init` writes.
The workflow has a build job without secrets and a deploy job in a protected environment.

## Writing a module

```bash
pnpm -C dev module:new -- notes --feature notes                       # a working module in dev/modules/notes/
pnpm -C dev module:export -- notes --out ../../hearthlog-module-notes  # lay it out as its own repository
```

A module imports only `@hearthlog/sdk/*`, `svelte`, `$app/*`, `~icons/*`, its declared
dependencies, and its own files. It never imports another module or the app's internals, and
`pnpm check:modules` enforces this. The `ModuleManifest` type in
[`packages/contracts/src/index.ts`](packages/contracts/src/index.ts) documents what a manifest may
declare: features and routes, layouts, entities and repositories, a projection version, startup
code, attention badges and navigation figures, styles, gateway routes and bindings, and a public Worker. An exported
module tests itself with `hearthlog check-module`, which builds a throwaway site that enables it.

Large files that rarely change can live in a package of their own that the module depends on, so a module release does not
store them again. Mark that package with `"hearthlog": { "source": true }` in its `package.json`: the site then compiles it
like a module, so its `import.meta.glob` and TypeScript work.

A server module may declare write-only `server.secrets: [{ "name": "MEDIA_KEY" }]` alongside its bindings and variables. The manifest lists names only. During the existing secrets phase, the operator supplies `MEDIA_KEY_<SITE>` (uppercase site id, hyphens replaced by underscores), or `MEDIA_KEY` for a selected site. Missing declared values fail the secrets refresh; values are sent through Wrangler stdin and never written to generated configuration. Reserved gateway bindings and collisions with other module bindings/variables are rejected.

A server variable either copies a core infrastructure key (`{ "name": "PUBLIC_ORIGIN", "resource": "galleryPublicOrigin" }`) or one of the module's own settings (`{ "name": "STORAGE_ENDPOINT", "setting": "storageEndpoint", "format": "https-origin" }`). Formats are `text` (the default), `https-origin`, `s3-bucket`, `s3-region`, `worker-name` and `worker-entrypoint`; `values` limits a setting to a list. Operators put settings under `moduleSettings`, keyed by module id, on a site, its `deployment.json`, or the shared `infrastructure`; a site's override its deployment's, which override the shared ones, key by key. Generation and `pnpm check:tenants` reject a missing required setting, a malformed one, and a key the module does not declare, so the core never names a module's configuration.

A module can reach another Worker in the site's account through a service binding whose name is one of its settings: `{ "binding": "CATALOG", "type": "service", "setting": "catalogWorker", "optional": true }`. The operator sets `catalogWorker` (a Worker name) under the module's `moduleSettings`; the site's config then binds it, and the module's server routes call it with `env.CATALOG.fetch(...)`. An optional service is left unbound when no name is set, so the module must answer without it. The bound Worker can drop its public hostname: the module's route, behind the site's Access login, becomes the only way in.

A Worker that gives each client its own named entrypoint is bound with a second setting: `{ "binding": "VAULT", "type": "service", "setting": "vaultWorker", "entrypointSetting": "vaultEntrypoint" }`. Generation rejects a Worker without its entrypoint, so the module never ends up on the default one.

A module can own a SQLite Durable Object by declaring a server binding such as `{ "binding": "NOTE_INDEX", "type": "durable-object", "className": "NoteIndex" }`. Export that class from the module's server entry and extend `DurableObject` from `@hearthlog/sdk/server`. The composer exports it from the gateway and generates its binding and declarative SQLite class configuration; no operator resource name or secret is needed. Class names and binding names are persistent identities: keep them stable across releases, and explicitly plan any class deletion or transfer rather than renaming them. Classes cannot collide with another module or a core Worker export.

A server module may also declare `server.dev`, a second file in `src/server/` whose default export is a `DevServerModule`. The Vite dev server passes it the requests under the module's `routes` when the active site enables the module, together with the local Ledger and a stand-in identity; the module supplies its own local configuration (for example a loopback storage endpoint). The dev entry is never bundled into a gateway. Module server code can use `selectReplayEvents` from `@hearthlog/sdk/server` to honor accepted history when checking references.

## Developing the platform

Prerequisites: Node.js 24 and pnpm 10.32.1 (pinned in `package.json`).

| Folder | What it is |
| --- | --- |
| `packages/` | The platform: the `@hearthlog/*` packages |
| `dev/` | The development site: a site like one `hearthlog init` writes, built from the packages in this workspace. The packages' generated code (`@hearthlog/generated`) comes from its build, so type checks, unit tests, and the local app run here |
| `tests/` | Everything only tests use: the browser journeys and their Playwright configs, the Ledger Worker suite, the fixture site of the tooling tests (`tests/fixture-host/`), and the integration variant of the development site |
| `examples/empty` | What `hearthlog init` writes for a site without modules |
| `scripts/` | Releasing, the package and tarball checks, and the integration run |

```bash
pnpm install
pnpm -C dev ledger:dev   # terminal 1: the local Ledger Worker on port 8787
pnpm -C dev dev          # terminal 2: the SvelteKit dev server for the development site
```

```bash
pnpm check:all    # everything; AGENTS.md lists the narrower check for each area
pnpm test         # browser journeys against the development site, hermetic (no Ledger needed)
pnpm test:worker  # the Ledger Worker protocol under wrangler dev
```

This repository installs no module, and the development site enables none. The tests that need
modules run with `pnpm test:integration`. It installs the published `@hearthlog/module-*`
packages into a throwaway project outside the repository and links them in for the run. It then
switches the development site to
[`tests/integration/st.tenant.json`](tests/integration/st.tenant.json), runs the unit and tooling
tests, type checks, and Ledger tests, and removes the links. No `package.json` or lockfile in the
repository ever names a module.

Read [`AGENTS.md`](AGENTS.md) before changing anything. It holds the conventions, the
architecture invariants, and the definition of done. [`CONTRIBUTING.md`](CONTRIBUTING.md) explains
how to contribute.

### Releasing

All packages share one version. To release, run the **Release** workflow from the Actions tab on
`main` and enter the version. It sets that version on every package, runs the release checks, and
commits and tags `v<version>`. After approval in the protected `npm` environment, it publishes
the exact checked tarballs through npm's trusted publishing with provenance and creates the GitHub release. Nothing runs
locally.

For a coordinated core → modules → site upgrade, use the optional
[workspace release coordinator](docs/releases.md). It validates the full site before core publication,
opens downstream dependency PRs, and resumes across publishing and deployment steps.
Core releases distribute checks across Actions runners and start private module and site
validation locally as soon as the inspected tarballs are ready. Release promotes the same
tarballs after both sides pass. Use `--local` to start with local candidate validation.
Coordinated module tags and site deployments can reuse the successful PR build when the
source tree and toolchain match. See the release guide for validation rules and timing data.
Use `--jobs 1` for serial coordination.

## Security

Report vulnerabilities as described in [`SECURITY.md`](SECURITY.md). Modules run with the same
privileges as application code, so install only modules you trust.

Snapshot baselines and archive-backed log compaction are available through Log history → Log maintenance.
They preserve the log identity and pending offline work. See [Ledger maintenance](packages/ledger/README.md#snapshot-baselines-and-compaction)
for private archive provisioning, resumable jobs, compatibility and complete backups. The design and delivery
scope are recorded in [the implementation plan](docs/snapshots-and-compaction-plan.md).

## License

[AGPL-3.0-only](LICENSE).
