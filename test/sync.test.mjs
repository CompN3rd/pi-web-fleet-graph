import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createKnowledge } from "../server/knowledge.mjs";
import { backgroundSync } from "../server/sync.mjs";

async function pair(t) {
  const directory = await mkdtemp(join(tmpdir(), "fleet-sync-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const open = origin => createKnowledge({ origin, directory: join(directory, origin) });
  const writer = open("writer"), reader = open("reader");
  const peer = { gateway: "http://127.0.0.1:8000", revision: "test", id: "gpu", target: "writer",
    origin: "writer", syncOrigins: [] };
  const requests = [], responses = [];
  const fixture = {
    reader, writer, open, requests, responses,
    serve: input => writer.transfer(input.origin, input.version, input.delta),
    scan: async () => [peer],
    async run() {
      const controller = new AbortController();
      const job = backgroundSync({ intervalSeconds: 120 }, reader, controller.signal, { warn() {} }, fixture);
      fixture.job = job;
      try { await job.start(); } finally { controller.abort(); }
      return job.pulls.get("writer");
    },
  };
  t.mock.method(globalThis, "fetch", async url => {
    const input = JSON.parse(new URL(url).searchParams.get("input"));
    requests.push(input);
    const result = await fixture.serve(input);
    responses.push(result);
    return Response.json(result);
  });
  return fixture;
}
const note = i => ({ project: "hidden project", title: "private", summary: `${i}: ${"é".repeat(150)}`, sessionId: "secret" });

test("large initial sync, incremental deletion and addition, unchanged and lost history", async t => {
  const f = await pair(t);
  const notes = await Promise.all(Array.from({ length: 720 }, (_, i) => f.writer.publish(note(i))));
  const initial = await f.run();
  assert.equal(initial.kind, "full");
  assert.ok(initial.bytes > 256 * 1024);
  assert.equal(initial.bytes, Buffer.byteLength(JSON.stringify(f.responses[0])));
  assert.deepEqual(await f.writer.transfer("writer", 0, false), await f.writer.snapshot());
  await f.writer.remove(notes[0]);
  await f.writer.publish(note("new"), { automatic: true });
  const patch = await f.run();
  assert.equal(patch.kind, "delta");
  assert.ok(patch.bytes < initial.bytes / 100);
  assert.equal(patch.staleAfterMs, 252000);
  assert.ok(patch.successAt >= patch.attemptAt && patch.durationMs >= 0);
  assert.deepEqual(await f.open("reader").cached("writer"), await f.writer.snapshot());
  assert.equal((await f.run()).kind, "unchanged");
  await f.writer.publish(note("reboot"));
  const reboot = f.open("writer");
  f.serve = input => reboot.transfer(input.origin, input.version, input.delta);
  assert.equal((await f.run()).kind, "full");
  assert.deepEqual(await f.reader.cached("writer"), await reboot.snapshot());
});

test("a failed first read never reserves the last cache slot against a healthy peer", async t => {
  const f = await pair(t);
  await Promise.all(Array.from({ length: 31 }, (_, i) => {
    const origin = `old-${i}`;
    return f.reader.merge(origin, { origin, version: 1, entries: [] });
  }));
  const [healthy] = await f.scan();
  const bad = { ...healthy, origin: "offline", target: "offline", id: "bad" };
  f.scan = async () => [bad, healthy];
  const serve = f.serve;
  f.serve = input => {
    if (input.origin === "offline") throw new Error("offline");
    return serve(input);
  };
  assert.equal((await f.run()).kind, "full");
  assert.equal((await f.reader.origins()).length, 33);
  assert.equal(await f.reader.cached("offline"), undefined);
  assert.equal(f.job.pulls.get("offline").kind, "failed");
  assert.equal(f.job.capacityBlocked.has("offline"), false);
  assert.equal((await f.run()).kind, "unchanged");
  assert.equal(f.job.capacityBlocked.has("offline"), true);
  assert.equal(f.job.pulls.has("offline"), false);
  assert.deepEqual(f.requests.map(r => r.origin), ["offline", "writer", "writer"]);
});

test("a patch missing its base retries unconditionally once", async t => {
  const f = await pair(t);
  await f.writer.publish(note(1));
  await f.run();
  await f.writer.publish(note(2));
  const serve = f.serve;
  f.serve = async input => {
    const response = await serve(input);
    if (input.delta) delete response.base;
    return response;
  };
  assert.equal((await f.run()).kind, "full");
  assert.ok(Array.isArray(f.responses[1].added));
  assert.deepEqual(f.requests[2], { origin: "writer" });
  assert.deepEqual(await f.reader.cached("writer"), await f.writer.snapshot());
});

test("invalid delta resyncs once; invalid full fallback, older peer, route change and outage preserve cache", async t => {
  const f = await pair(t);
  await Promise.all([1, 2, 3].map(i => f.writer.publish(note(i))));
  f.serve = () => f.writer.snapshot(); // old reader-independent protocol ignores capability
  await f.run();
  await f.writer.publish(note(4));
  f.serve = async input => {
    const result = await f.writer.transfer(input.origin, input.version, input.delta);
    if (input.delta) result.added = [];
    return result;
  };
  const resync = await f.run();
  assert.equal(resync.kind, "full");
  assert.deepEqual(f.requests.at(-1), { origin: "writer" });
  assert.equal(resync.bytes, f.responses.slice(-2).reduce((sum, r) => sum + Buffer.byteLength(JSON.stringify(r)), 0));
  const good = await f.writer.snapshot();
  await f.writer.publish(note(5));
  f.serve = async input => ({ ...await f.writer.transfer(input.origin, input.version, input.delta), base: -1 });
  const before = f.requests.length;
  assert.equal((await f.run()).kind, "failed");
  assert.equal(f.requests.length, before + 2);
  f.serve = () => ({ origin: "writer", version: 1, entries: [] });
  assert.equal((await f.run()).kind, "failed");
  f.serve = () => { throw new Error("offline"); };
  const failed = await f.run();
  assert.equal(failed.kind, "failed");
  assert.equal(failed.bytes, undefined);
  assert.equal(failed.successAt, undefined);
  const scan = f.scan;
  let scans = 0;
  f.scan = async () => scans++ ? [] : scan();
  f.serve = () => f.writer.snapshot();
  assert.equal((await f.run()).kind, "failed");
  assert.deepEqual(await f.reader.cached("writer"), good);
});
