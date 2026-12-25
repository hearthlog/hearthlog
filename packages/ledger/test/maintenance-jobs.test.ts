import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { buildCheckpointEvents, type CheckpointEvent } from "@hearthlog/contracts/history/checkpoint";
import { verifyAccess } from "../src/auth";
import { MAX_ATTEMPTS, type LogMaintenanceStore } from "../src/log-maintenance";
import type { RpcResult, RpcSuccess } from "../src/rpc";

async function provision(label: string, autoSnapshots = false) {
    const result = await env.APP_REGISTRY.getByName("registry-v1").createApplication({
        name: `${label}-${crypto.randomUUID()}`, policy: { contracts: null, dynamicEvents: true, validation: null, autoSnapshots },
    });
    expectSuccess(result);
    return { appId: result.body.app.id, claims: await verifyAccess(env, result.body.token) };
}

function expectSuccess<T>(result: RpcResult<T>): asserts result is RpcSuccess<T> {
    if (!result.ok) throw new Error(`expected RPC success, received ${result.status}: ${JSON.stringify(result.body)}`);
}

/** A log with `entities` records edited `edits` times each, one append per edit round. */
async function seedLog(label: string, entities: number, edits: number, autoSnapshots = false) {
    const app = await provision(label, autoSnapshots);
    const stub = env.LEDGER_APP.getByName(app.appId);
    const created = await stub.createLog(app.claims, { name: label });
    expectSuccess(created);
    const logId = created.body.id;
    const ids = Array.from({ length: entities }, () => crypto.randomUUID());
    const versions = new Map<string, number>();
    const editAll = async (round: number) => {
        const events = ids.map(id => {
            const version = versions.get(id) ?? 0;
            versions.set(id, version + 1);
            return { id: crypto.randomUUID(), entityId: `calendar_event:${id}`, type: version ? "CALENDAR_EVENT_UPDATED" : "CALENDAR_EVENT_ADDED",
                ...(version ? { baseEntityVersion: version } : {}), payload: { id, title: `Round ${round}`, eventDate: "2026-10-22" } };
        });
        expectSuccess(await stub.appendEvents(app.claims, logId, { requestId: crypto.randomUUID(), events }, 2));
    };
    for (let round = 0; round < edits; round++) await editAll(round);
    return { app, stub, logId, editAll };
}

/** The published snapshot beside what a full replay of the whole history keeps. */
async function compareSnapshot(access: Awaited<ReturnType<typeof provision>>["claims"], stub: ReturnType<typeof env.LEDGER_APP.getByName>, logId: string) {
    const state = await stub.logMaintenance(access, logId);
    expectSuccess(state);
    const manifest = state.body.checkpoint!;
    const versions: number[] = [];
    const claims = new Map<string, unknown>();
    for (let index = 0; index < manifest.pages.length; index++) {
        const chunk = await stub.checkpointChunk(access, logId, index);
        expectSuccess(chunk);
        versions.push(...chunk.body.events.map(event => event.version));
        for (const { entityId, ...claim } of chunk.body.claims) {
            expect(claims.has(entityId)).toBe(false);
            claims.set(entityId, claim);
        }
    }
    const history: CheckpointEvent[] = [];
    while (history.length < manifest.throughVersion) {
        const page = await stub.listEvents(access, logId, history.length, 512, 2);
        expectSuccess(page);
        history.push(...(page.body.events as unknown as CheckpointEvent[]));
    }
    const expected = { versions: buildCheckpointEvents(history, manifest.throughVersion).map(event => event.version),
        claims: new Map(history.map(event => [event.entityId, { currentVersion: event.entityVersion, logVersion: event.version }])) };
    return { versions, claims, expected };
}

async function alarmsUntilDone(stub: ReturnType<typeof env.LEDGER_APP.getByName>, state: () => Promise<{ status?: string } | null | undefined>, limit = 200) {
    for (let index = 0; index < limit; index++) {
        const status = (await state())?.status;
        if (status === "complete" || status === "failed" || status === "paused") return status;
        // A scheduled alarm may finish the job between the status read and the manual trigger.
        if (!await runDurableObjectAlarm(stub)) {
            const current = (await state())?.status;
            expect(current).toBe("complete");
            return current;
        }
    }
    throw new Error("maintenance did not finish");
}

describe("server-driven log maintenance", () => {
    it("finishes a snapshot and a compaction through alarms alone, with cheap writes", async () => {
        const { app, stub, logId } = await seedLog("alarm-driven", 12, 60); // 720 events
        const status = async () => {
            const state = await stub.logMaintenance(app.claims, logId);
            expectSuccess(state);
            return state.body.job;
        };
        const started = await stub.startLogMaintenance(app.claims, logId, crypto.randomUUID(), "snapshot");
        expectSuccess(started);
        expect(await alarmsUntilDone(stub, status)).toBe("complete");
        const snapshot = await stub.logMaintenance(app.claims, logId);
        expectSuccess(snapshot);
        expect(snapshot.body.checkpoint).toMatchObject({ throughVersion: 720 });
        expect(snapshot.body.checkpoint!.eventCount).toBeLessThan(12 * 6);
        const writes = await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec<{ writes: number }>(
            "SELECT writes FROM log_maintenance_jobs WHERE kind = 'snapshot'").one().writes);
        expect(writes).toBeLessThan(720 / 2); // the R2 work-file builder spent ~2 writes per event
        await runInDurableObject(stub, async (_instance, state) => expect(await state.storage.getAlarm()).toBeNull());

        const preview = await stub.compactionPreview(app.claims, logId);
        expectSuccess(preview);
        expectSuccess(await stub.startLogMaintenance(app.claims, logId, crypto.randomUUID(), "compact", preview.body.checkpointId!, preview.body.storageGeneration));
        expect(await alarmsUntilDone(stub, status)).toBe("complete");
        const compacted = await stub.logMaintenance(app.claims, logId);
        expectSuccess(compacted);
        expect(compacted.body).toMatchObject({ compactedThroughVersion: 720 });
    });

    it("starts a snapshot by itself once the log grows past the threshold, only when the policy allows it", async () => {
        // The test deployment sets AUTO_SNAPSHOT_EVENTS to 500.
        const { app, stub, logId, editAll } = await seedLog("auto-snapshot", 12, 41, true); // 492 events
        const state = async () => {
            const result = await stub.logMaintenance(app.claims, logId);
            expectSuccess(result);
            return result.body;
        };
        expect((await state()).job).toBeNull();
        await editAll(41); // 504 events
        const started = (await state()).job;
        expect(started).toMatchObject({ kind: "snapshot", throughVersion: 504 });
        expect(await alarmsUntilDone(stub, async () => (await state()).job)).toBe("complete");
        expect((await state()).checkpoint).toMatchObject({ throughVersion: 504 });
        await editAll(42); // 12 past the snapshot: nothing new
        expect((await state()).job?.id).toBe(started!.id);

        const off = await seedLog("auto-snapshot-off", 12, 43); // 516 events, policy off
        const offState = await off.stub.logMaintenance(off.app.claims, off.logId);
        expectSuccess(offState);
        expect(offState.body.job).toBeNull();
    });

    it("keeps snapshot writes per step, not per entity, and archives with about one write per event", async () => {
        // Like an imported catalog: almost every event is its own record, so nearly every event is retained.
        const { app, stub, logId } = await seedLog("distinct-records", 500, 1);
        for (let round = 0; round < 5; round++) {
            const events = Array.from({ length: 500 }, () => {
                const id = crypto.randomUUID();
                return { id: crypto.randomUUID(), entityId: `calendar_event:${id}`, type: "CALENDAR_EVENT_ADDED", payload: { id, title: "Imported", eventDate: "2026-10-22" } };
            });
            expectSuccess(await stub.appendEvents(app.claims, logId, { requestId: crypto.randomUUID(), events }, 2));
        }
        const status = async () => {
            const state = await stub.logMaintenance(app.claims, logId);
            expectSuccess(state);
            return state.body.job;
        };
        const counters = (kind: string) => runInDurableObject(stub, (_instance, state) => state.storage.sql.exec<{ writes: number }>(
            "SELECT writes FROM log_maintenance_jobs WHERE kind = ? ORDER BY rowid DESC LIMIT 1", kind).one().writes);
        const run = async (kind: "snapshot" | "compact") => {
            const state = await stub.logMaintenance(app.claims, logId);
            expectSuccess(state);
            expectSuccess(await stub.startLogMaintenance(app.claims, logId, crypto.randomUUID(), kind,
                kind === "compact" ? state.body.checkpoint!.id : undefined, kind === "compact" ? state.body.storageGeneration : undefined));
            expect(await alarmsUntilDone(stub, status)).toBe("complete");
        };
        await run("snapshot");
        const snapshot = await stub.logMaintenance(app.claims, logId);
        expectSuccess(snapshot);
        expect(snapshot.body.checkpoint).toMatchObject({ throughVersion: 3000, eventCount: 3000 });
        expect(await counters("snapshot")).toBeLessThan(50);
        await run("compact");
        expect(await counters("compact")).toBeLessThan(3000 * 1.2);
        // A later snapshot seeded from the first one stays cheap too.
        await run("snapshot");
        expect(await counters("snapshot")).toBeLessThan(50);
    });

    it("keeps a failing step visible, retries with backoff, stops after repeated failures and resumes on an explicit retry", async () => {
        const { app, stub, logId } = await seedLog("failing", 4, 20);
        const job = async () => {
            const state = await stub.logMaintenance(app.claims, logId);
            expectSuccess(state);
            return state.body.job!;
        };
        await runInDurableObject(stub, (instance) => {
            const app = instance as unknown as { env: any };
            const real = app.env.LEDGER_ARCHIVE;
            app.env = { ...app.env, LEDGER_ARCHIVE: { get: (...args: unknown[]) => real.get(...args), delete: (...args: unknown[]) => real.delete(...args), list: (...args: unknown[]) => real.list(...args),
                put: (...args: unknown[]) => (globalThis as any).failArchive ? Promise.reject(new Error("injected archive outage")) : real.put(...args) } };
        });
        (globalThis as any).failArchive = true;
        expectSuccess(await stub.startLogMaintenance(app.claims, logId, crypto.randomUUID(), "snapshot"));
        for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
            let current = await job();
            for (let guard = 0; guard < 20 && current.attempts !== attempt; guard++) {
                await runDurableObjectAlarm(stub);
                current = await job();
            }
            expect(current).toMatchObject({ attempts: attempt, error: "injected archive outage" });
            expect(current.status).not.toBe("failed");
            expect(Date.parse(current.retryAt!)).toBeGreaterThan(Date.now());
            // Skip the backoff wait.
            await runInDurableObject(stub, (_instance, state) => { state.storage.sql.exec("UPDATE log_maintenance_jobs SET retry_at = ?", new Date(Date.now() - 1).toISOString()); });
        }
        for (let guard = 0; guard < 20 && (await job()).status !== "failed"; guard++) {
            await runDurableObjectAlarm(stub);
            await runInDurableObject(stub, (_instance, state) => { state.storage.sql.exec("UPDATE log_maintenance_jobs SET retry_at = ?", new Date(Date.now() - 1).toISOString()); });
        }
        expect(await job()).toMatchObject({ status: "failed", error: "injected archive outage", attempts: MAX_ATTEMPTS });
        await runInDurableObject(stub, async (_instance, state) => expect(await state.storage.getAlarm()).toBeNull());

        (globalThis as any).failArchive = false;
        const retried = await stub.stepLogMaintenance(app.claims, logId, (await job()).id);
        expectSuccess(retried);
        expect(retried.body.job).toMatchObject({ error: null, attempts: 0 });
        expect(await alarmsUntilDone(stub, async () => await job())).toBe("complete");
    });

    it("seeds a later snapshot from the previous one and matches a full replay of the whole history", async () => {
        const { app, stub, logId, editAll } = await seedLog("seeded", 6, 30);
        const status = async () => {
            const state = await stub.logMaintenance(app.claims, logId);
            expectSuccess(state);
            return state.body.job;
        };
        const run = async (kind: "snapshot" | "compact") => {
            const state = await stub.logMaintenance(app.claims, logId);
            expectSuccess(state);
            expectSuccess(await stub.startLogMaintenance(app.claims, logId, crypto.randomUUID(), kind,
                kind === "compact" ? state.body.checkpoint!.id : undefined, kind === "compact" ? state.body.storageGeneration : undefined));
            expect(await alarmsUntilDone(stub, status)).toBe("complete");
        };
        await run("snapshot");
        await run("compact");
        await editAll(99); await editAll(100);
        await run("snapshot");
        const phase = await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec<{ phase: string }>(
            "SELECT phase FROM log_maintenance_jobs WHERE kind = 'snapshot' ORDER BY rowid DESC LIMIT 1").one().phase);
        expect(phase).toBe("pages");

        const { versions, claims, expected } = await compareSnapshot(app.claims, stub, logId);
        expect(versions).toEqual(expected.versions);
        expect(claims).toEqual(expected.claims);
        expect(claims).toHaveLength(6);
    });

    it("builds a snapshot from several runs and buckets, and starts again when its work is lost or from an earlier builder", async () => {
        const { app, stub, logId, editAll } = await seedLog("runs", 40, 40); // 1,600 events: four reads
        // Stepped here rather than by alarms, holding as many records at a time as this log has: every read ends a run.
        const maintenance = <T>(run: (store: LogMaintenanceStore) => T) => runInDurableObject(stub, instance =>
            run(Object.assign((instance as unknown as { maintenance(): LogMaintenanceStore }).maintenance(), { workRecords: 40 })));
        const work = async () => (await env.LEDGER_ARCHIVE.list({ prefix: `v1/${app.appId}/${logId}/work/` })).objects.map(object => object.key);
        const row = () => runInDurableObject(stub, (_instance, state) => state.storage.sql.exec<{ status: string; phase: string | null; cursor: number; entity_cursor: string }>(
            "SELECT status, phase, cursor, entity_cursor FROM log_maintenance_jobs ORDER BY rowid DESC LIMIT 1").one());
        const steps: string[] = [];
        const until = async (done: (job: Awaited<ReturnType<typeof row>>) => boolean) => {
            for (let guard = 0; guard < 60; guard++) {
                const job = await row();
                if (done(job)) return;
                steps.push(`${job.phase} ${job.cursor}`);
                await maintenance(store => store.step(logId, id));
            }
            throw new Error("maintenance did not get there");
        };
        let id = "";
        const start = async () => { steps.length = 0; id = crypto.randomUUID(); await maintenance(store => { store.start(logId, id, "snapshot"); }); };
        const verify = async () => {
            await until(job => job.status === "complete");
            expect(await work()).toEqual([]);
            const { versions, claims, expected } = await compareSnapshot(app.claims, stub, logId);
            expect(versions).toEqual(expected.versions);
            expect(claims).toEqual(expected.claims);
        };

        await start();
        await until(job => job.phase === "claims");
        expect((await work()).filter(key => key.includes("/run-"))).toHaveLength(4);
        await verify();
        expect(steps.filter(step => step.startsWith("fold"))).toEqual(["fold 0", "fold 512", "fold 1024", "fold 1536"]);

        // Seeded from that snapshot, with a run missing by the time the runs are merged.
        await editAll(41);
        await start();
        await until(job => job.phase === "claims");
        await env.LEDGER_ARCHIVE.delete((await work()).filter(key => key.includes("/run-")));
        await verify();
        expect(steps).toContain("null 1640");

        // An earlier version kept all the work in one object, referenced as `key#sha256`.
        await editAll(42);
        await start();
        const key = `v1/${app.appId}/${logId}/work/earlier/fold-1640-0.json`;
        await env.LEDGER_ARCHIVE.put(key, "{}");
        await runInDurableObject(stub, (_instance, state) => { state.storage.sql.exec(
            "UPDATE log_maintenance_jobs SET phase = 'pages', cursor = 1680, entity_cursor = ? WHERE status = 'building'", `${key}#${"0".repeat(64)}`); });
        await until(job => job.phase === null);
        await env.LEDGER_ARCHIVE.delete(key);
        await verify();
    });
});
