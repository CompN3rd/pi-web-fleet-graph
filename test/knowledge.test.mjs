import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createKnowledge } from "../server/knowledge.mjs";

const project = "shared build tools";
const note = { project, title: "Build cache", summary: "Reuse compilation results.", tags: ["CI"] };
const query = { project, query: "cache" };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "knowledge-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return (origin, embeddingModel) => createKnowledge({ directory: join(root, origin), origin, embeddingModel });
}

test("automatic extraction synchronizes once and keeps withdrawal digests private", async t => {
  const directory = await mkdtemp(join(tmpdir(), "findings-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const open = () => createKnowledge({ directory, origin: "gpu" });
  const extracted = { ...note, sessionId: "private" };
  const publish = () => open().publish(extracted, { automatic: true });
  const first = await publish();
  assert.equal((await publish()).id, first.id);
  const local = open();
  assert.deepEqual((await local.snapshot()).entries, [first]);
  await local.remove(first);
  assert.doesNotMatch(await readFile(join(directory, "knowledge.json"), "utf8"), /private|Build cache|compilation/);
  assert.equal(await publish(), false);
  assert.deepEqual(await open().cached("gpu"), { origin: "gpu", entries: [], version: 2 });
  await open().publish({ ...note, sessionId: "other" }, { automatic: true });
  assert.equal((await open().search(query)).length, 1);
});

test("automatic rotation preserves explicit notes and exports only cards", async t => {
  const open = await fixture(t);
  const index = open("writer");
  const explicit = await index.publish(note);
  for (let i = 0; i < 50; i++) {
    await index.publish({ ...note, summary: "界".repeat(1990) + i, sessionId: String(i) }, { automatic: true });
  }
  const snapshot = await open("writer").snapshot();
  assert.deepEqual(Object.keys(snapshot).sort(), ["entries", "origin", "version"]);
  assert.deepEqual(snapshot.entries[0], explicit);
  assert.ok(snapshot.entries.length < 51);
  assert.equal(snapshot.entries.at(-1).sessionId, "49");
  assert.equal(await open("reader").merge("writer", snapshot), true);
});

test("direct snapshots replace one origin, persist deletions and never relay peers", async t => {
  const open = await fixture(t);
  const a = open("a");
  const b = open("b");
  const c = open("c");
  const first = await a.publish({ ...note, sessionId: "session-1" });
  const old = JSON.parse(JSON.stringify(await a.snapshot()));
  assert.deepEqual(old, { origin: "a", version: 1, entries: [first] });
  assert.equal(await b.merge("a", old), true);
  assert.equal(await b.merge("a", old), false);
  assert.equal(await b.remove(first), false);
  assert.deepEqual(await b.snapshot(), { origin: "b", version: 0, entries: [] });
  const second = await b.publish(note);
  await c.merge("b", await b.snapshot());
  assert.deepEqual((await c.search(query)).map(row => row.id), [second.id]);
  const offline = open("b");
  assert.deepEqual((await offline.search(query)).map(row => row.origin), ["a", "b"]);
  assert.equal((await offline.search(query))[0].sessionId, "session-1");

  assert.equal(await a.remove(first), true);
  assert.equal(await a.remove(first), false);
  const deleted = await open("a").snapshot();
  assert.deepEqual(deleted, { origin: "a", version: 2, entries: [] });
  assert.equal(await offline.merge("a", deleted), true);
  const restarted = open("b");
  assert.equal(await restarted.merge("a", old), false);
  assert.equal(await restarted.merge("a", { ...old, version: 2 }), false);
  assert.deepEqual((await restarted.search(query)).map(row => row.id), [second.id]);
  assert.equal((await open("a").publish(note)).title, note.title);
  assert.equal((await open("a").snapshot()).version, 3);
});

test("concurrent publishes survive restart and callers cannot mutate the index", async t => {
  const open = await fixture(t);
  const index = open("writer");
  const input = structuredClone(note);
  const pending = Promise.all(Array.from({ length: 12 }, () => index.publish(input)));
  input.tags[0] = "changed";
  const entries = await pending;
  const snapshot = await index.snapshot();
  assert.equal(snapshot.version, 12);
  assert.deepEqual(snapshot.entries, entries);
  assert.equal(new Set(entries.map(row => row.id)).size, 12);
  entries[0].tags.push("changed");
  snapshot.entries.pop();
  const peer = open("reader");
  const sent = await index.snapshot();
  const merging = peer.merge("writer", sent);
  sent.entries[0].tags.push("changed");
  await merging;
  const hits = await peer.search(query);
  assert.equal(hits.length, 10);
  hits[0].tags.push("changed");
  for (const source of [index, open("writer"), peer]) {
    const all = await source.search({ ...query, limit: 50 });
    assert.equal(all.length, 12);
    assert.ok(all.every(row => row.tags.join() === "CI"));
  }
});

test("rejects foreign, partial, excessive and malformed inputs without replacing cached data", async t => {
  const open = await fixture(t);
  const index = open("local");
  const entry = { ...note, id: "one" };
  const good = { origin: "peer", version: 1, entries: [entry] };
  await index.merge("peer", good);
  await assert.rejects(index.merge("local", { ...good, origin: "local" }), /origin/);
  await assert.rejects(index.merge("other", good), /origin/);
  const large = Array.from({ length: 150 }, (_, i) => ({ ...entry, id: String(i), summary: "x".repeat(2000) }));
  for (const patch of [
    { version: -1 }, { version: 1.5 }, { version: Number.MAX_SAFE_INTEGER + 1 },
    { version: 0 }, { entries: null }, { entries: [entry, entry] }, { entries: large },
    { entries: Array(257) }, { entries: [entry, { ...entry, id: "two", title: "" }] },
    { peers: [] }, { entries: [{ ...entry, origin: "third" }] },
  ]) {
    await assert.rejects(index.merge("peer", { ...good, version: 2, ...patch }), TypeError);
  }
  const extra = { ...note };
  Object.defineProperty(extra, "transcript", { enumerable: true, get() { assert.fail("read transcript"); } });
  await assert.rejects(index.publish(extra), /unexpected field/);
  for (const patch of [
    { project: " " }, { title: "a\0b" }, { tags: "ci" }, { tags: [null] }, { tags: Array(17).fill("a") },
    { summary: "a".repeat(2001) }, { sessionId: {} }, { messages: ["private"] },
  ]) {
    await assert.rejects(index.publish({ ...note, ...patch }), TypeError);
    await assert.rejects(index.merge("peer", { ...good, version: 2, entries: [{ ...entry, ...patch }] }), TypeError);
  }
  for (const patch of [{ limit: 0 }, { limit: 51 }, { limit: 1.5 }, { query: "" }, { query: "a".repeat(513) }]) {
    await assert.rejects(index.search({ ...query, ...patch }), TypeError);
  }
  assert.equal((await index.snapshot()).version, 0);
  assert.equal((await open("local").search(query))[0].id, "one");
  assert.equal(await index.merge("peer", { ...good, version: 2, entries: [] }), true);
});

test("failed persistence leaves state unchanged and corrupt or misassigned caches fail closed", async t => {
  const directory = await mkdtemp(join(tmpdir(), "knowledge-cache-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "knowledge.json");
  const open = origin => createKnowledge({ directory, origin });
  const index = open("a");
  await index.snapshot();
  await mkdir(file);
  await assert.rejects(index.publish(note));
  assert.deepEqual(await index.snapshot(), { origin: "a", version: 0, entries: [] });
  await rm(file, { recursive: true });
  await index.publish(note);
  await assert.rejects(open("b").snapshot(), /wrong origin/);
  await writeFile(file, "[");
  await assert.rejects(open("a").publish(note), SyntaxError);
  assert.equal(await readFile(file, "utf8"), "[");
});

test("origin capacity retains empty versions and still permits updates to known peers", async t => {
  const open = await fixture(t);
  const index = open("local");
  const snapshot = { version: 2, entries: [] };
  for (let i = 0; i < 32; i++) {
    const origin = "peer-" + i;
    await index.merge(origin, { ...snapshot, origin });
  }
  await assert.rejects(index.merge("extra", { ...snapshot, origin: "extra" }), /Too many/);
  const update = { origin: "peer-0", version: 3, entries: [{ ...note, id: "one" }] };
  assert.equal(await index.merge(update.origin, update), true);
  assert.equal((await open("local").search(query))[0].id, "one");
});

test("lexical search respects the logical project, Unicode, field weights and limit without HTTP", async t => {
  const request = t.mock.method(http, "request", () => assert.fail("unexpected request"));
  const open = await fixture(t);
  const index = open("local");
  const summary = await index.publish({ ...note, summary: "Résumé résumé résumé" });
  const title = await index.publish({ ...note, title: "Résumé" });
  const tag = await index.publish({ ...note, tags: ["résumé"] });
  await index.publish({ ...note, project: "other", title: "Résumé" });
  await index.publish({ ...note, sessionId: "résumé" });
  const search = { project, query: "RE\u0301SUME\u0301" };
  assert.deepEqual((await index.search(search)).map(row => row.id), [title.id, tag.id, summary.id]);
  assert.deepEqual((await index.search({ ...search, limit: 1 })).map(row => row.id), [title.id]);
  assert.deepEqual(await index.search({ project, query: "absent" }), []);
  assert.equal(request.mock.callCount(), 0);
});

function mockOllama(t, respond) {
  const calls = [];
  t.mock.method(http, "request", (url, options, callback) => {
    const req = new EventEmitter();
    req.end = body => {
      const { model, input } = JSON.parse(body);
      calls.push({ url, options, model, input });
      const reply = respond(input);
      if (reply instanceof Error) return req.emit("error", reply);
      const response = Readable.from([Buffer.from(JSON.stringify(reply))]);
      response.statusCode = reply.status ?? 200;
      callback(response);
    };
    return req;
  });
  return calls;
}

test("opt-in loopback embeddings find related text with zero keyword overlap and cache document vectors", async t => {
  const calls = mockOllama(t, input => ({
    embeddings: input.map(text => text.includes("cache") ? [0, 3] : [2, 0]),
  }));
  const open = await fixture(t);
  for (const model of ["example:cloud", "https://example.org/", ""]) {
    assert.throws(() => open("local", model), TypeError);
  }
  const index = open("local", "embeddinggemma");
  const peer = open("peer");
  await index.publish(note);
  await index.publish({ ...note, project: "other", title: "excluded" });
  const related = await peer.publish({ project, title: "Car", summary: "Repair engine", sessionId: "private-id" });
  await index.merge("peer", await peer.snapshot());
  assert.equal(calls.length, 0);
  const search = { project, query: "automobile" };
  assert.deepEqual((await index.search(search)).map(row => row.id), [related.id]);
  assert.equal(calls[0].url, "http://127.0.0.1:11434/api/embed");
  assert.equal(calls[0].options.agent, false);
  assert.equal(calls[0].options.method, "POST");
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  assert.equal(calls[0].model, "embeddinggemma");
  assert.deepEqual(calls[0].input, ["automobile", "Build cache\nCI\nReuse compilation results.", "Car\nRepair engine"]);
  assert.equal((await index.search(search))[0].id, related.id);
  assert.deepEqual(calls[1].input, ["automobile"]);
  await peer.remove(related);
  await index.merge("peer", await peer.snapshot());
  assert.deepEqual(await index.search(search), []);
});

test("unavailable, redirected or malformed embedding responses fall back to lexical ranking", async t => {
  const failures = [
    new Error("offline"), { status: 302 }, { embeddings: [] },
    { embeddings: [[1], [1, 0]] }, { embeddings: [[1], [0]] }, { embeddings: [[1], ["x"]] },
    { embeddings: [[1], [1]], padding: "x".repeat(2 * 1024 * 1024) },
  ];
  const calls = mockOllama(t, () => failures[calls.length - 1]);
  const open = await fixture(t);
  const index = open("local", "embeddinggemma");
  await index.publish(note);
  const expected = await open("local").search(query);
  for (let i = 0; i < failures.length; i++) assert.deepEqual(await index.search(query), expected);
  assert.equal(calls.length, failures.length);
});

test("a failed second embedding batch falls back for the whole project", async t => {
  const calls = mockOllama(t, input => input.length === 1
    ? new Error("offline")
    : { embeddings: input.map(() => [1, 0]) });
  const open = await fixture(t);
  const index = open("local", "embeddinggemma");
  const entries = Array.from({ length: 33 }, (_, i) => ({ ...note, id: String(i) }));
  await index.merge("peer", { origin: "peer", version: 1, entries });
  assert.deepEqual(await index.search({ project, query: "unrelated" }), []);
  assert.deepEqual(calls.map(call => call.input.length), [33, 1]);
});
