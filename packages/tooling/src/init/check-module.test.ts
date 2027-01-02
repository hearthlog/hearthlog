import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { platformRangeProblems, scopedRegistry, sectionTabWarnings, validationDigest } from "./check-module.js";

test("a list of platform versions is refused, a range is not", () => {
    assert.deepEqual(platformRangeProblems({ name: "m", peerDependencies: { "@hearthlog/sdk": "^0.10.0" }, devDependencies: { "@hearthlog/sdk": "^0.10.0", vitest: "^4.1.11" } }), []);
    const problems = platformRangeProblems({ name: "m", peerDependencies: { "@hearthlog/sdk": "0.10.0 || 0.10.1" }, devDependencies: { "@hearthlog/tooling": "0.10.0 || 0.10.1", vitest: "^3 || ^4" } });
    assert.equal(problems.length, 2);
    assert.match(problems[0]!, /peerDependencies\.@hearthlog\/sdk/);
});

test("a private module's own scope resolves from the registry it is published to", () => {
    const publishConfig = { registry: "https://npm.pkg.github.com" };
    assert.equal(scopedRegistry({ name: "@acme/module-notes", publishConfig }), "@acme:registry=https://npm.pkg.github.com");
    assert.equal(scopedRegistry({ name: "@acme/module-notes" }), undefined);
    assert.equal(scopedRegistry({ name: "@hearthlog/module-notes", publishConfig }), undefined);
});

test("a module that draws its own section tabs is warned about", () => {
    const directory = mkdtempSync(join(tmpdir(), "section-tabs-"));
    try {
        mkdirSync(join(directory, "src", "pages"), { recursive: true });
        writeFileSync(join(directory, "src", "pages", "list.svelte"), '<PageHeader title="List" sidebarTabs tabs={tabs}>\n</PageHeader>\n');
        writeFileSync(join(directory, "src", "pages", "ok.svelte"), '<PageHeader title="Ok">\n</PageHeader>\n');
        assert.deepEqual(sectionTabWarnings(directory), ["src/pages/list.svelte:1"]);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("module validation includes the throwaway site's resolved dependencies and exact candidate tarballs", () => {
    const work = mkdtempSync(join(tmpdir(), "module-validation-"));
    try {
        const tarball = join(work, "sdk.tgz");
        for (const file of ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", "tenants.json", "sdk.tgz"]) {
            writeFileSync(join(work, file), file);
        }
        const key = (module = "one") => validationDigest(module, work, { sdk: "file:" + tarball });
        const original = key();
        assert.equal(key(), original);
        assert.notEqual(key("two"), original);
        writeFileSync(tarball, "replacement");
        assert.notEqual(key(), original);
        writeFileSync(tarball, "sdk.tgz");
        writeFileSync(join(work, "pnpm-lock.yaml"), "updated");
        assert.notEqual(key(), original);
    } finally {
        rmSync(work, { recursive: true, force: true });
    }
});
