import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createKnowledge, maxOrigins, parseSnapshot } from "../server/knowledge.mjs";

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

test("automatic dedup keeps original provenance without conflating case, code or separate projects", async t => {
  const open = await fixture(t);
  const index = open("writer");
  const auto = (summary, extra) => index.publish({ ...note, sessionId: "first", summary, ...extra }, { automatic: true });
  const first = await auto("Résumé  saved.");
  assert.deepEqual(await auto("Re\u0301sume\u0301 saved.", { title: "Changed title" }), first);
  assert.deepEqual(await auto(first.summary, { sessionId: "second" }), first);
  assert.equal((await index.snapshot()).version, 1);
  assert.notEqual((await auto(first.summary, { project: project.toUpperCase() })).id, first.id);
  for (const [left, right] of [["Run Test", "Run test"], ["Use `a  b`", "Use `a b`"],
    ["x = 'a  b'", "x = 'a b'"], ["a\n  b", "a\n b"], ["Build passed.", "Build passed?"]]) {
    assert.notEqual((await auto(left)).id, (await auto(right)).id);
  }
  const explicit = await index.publish({ ...note, summary: first.summary });
  assert.notEqual(explicit.id, first.id);
  await index.remove(first);
  assert.equal(await auto("Résumé saved."), false);
  assert.notEqual((await auto(first.summary, { sessionId: "second" })).id, explicit.id);
});

test("byte pressure targets the largest automatic byte share, not older small cards or curated notes", async t => {
  const open = await fixture(t);
  const index = open("writer");
  const explicit = await index.publish(note);
  const small = await Promise.all(Array.from({ length: 200 }, (_, i) =>
    index.publish({ ...note, project: "small", summary: `small ${i}` }, { automatic: true })));
  const large = await Promise.all(Array.from({ length: 180 }, (_, i) =>
    index.publish({ ...note, summary: "界".repeat(1990) + i, sessionId: String(i) }, { automatic: true })));
  const stats = await index.stats();
  assert.equal(stats.autoByteLimit, Math.floor(0.9 * 1024 * 1024));
  assert.ok(stats.autoBytes <= stats.autoByteLimit && stats.autoBytes > stats.autoByteLimit - 6500);
  assert.ok(stats.evictions > 0);
  const snapshot = await open("writer").snapshot();
  assert.deepEqual(Object.keys(snapshot).sort(), ["entries", "origin", "version"]);
  assert.deepEqual(snapshot.entries, [explicit, ...small, ...large.slice(stats.evictions)]);
  assert.equal(await open("reader").merge("writer", snapshot), true);
});

test("count pressure borrows idle space, rotates the largest project and reserves capacity for curated cards", async t => {
  const open = await fixture(t);
  const index = open("writer");
  const limit = Math.floor(0.9 * 2048);
  const quiet = await index.publish(note, { automatic: true });
  const busy = await Promise.all(Array.from({ length: limit }, (_, i) =>
    index.publish({ ...note, project: "busy", summary: `result ${i}` }, { automatic: true })));
  const stats = await index.stats();
  assert.equal(stats.autoLimit, limit);
  assert.equal(stats.automatic, limit);
  assert.equal(stats.evictions, 1);
  assert.deepEqual((await index.snapshot()).entries, [quiet, ...busy.slice(1)]);
  const explicit = await Promise.all(Array.from({ length: 2048 - limit + 1 }, () => index.publish(note)));
  assert.deepEqual((await open("writer").snapshot()).entries, [quiet, ...busy.slice(2), ...explicit]);
  assert.equal((await index.stats()).evictions, 2);
  assert.equal((await open("writer").stats()).evictions, 0);
});

async function writePaddedSnapshot(directory, targetBytes, { origin, version, allAutomatic = false, suppressed }) {
  const entries = Array.from({ length: 512 }, (_, i) => ({ id: String(i), ...note, summary: "x" }));
  const automatic = allAutomatic ? entries.map(e => e.id) : [];
  const snapshot = { origin, version, entries, automatic, suppressed };
  let room = targetBytes - Buffer.byteLength(JSON.stringify(snapshot));
  for (const entry of entries) {
    const padding = Math.min(room, 2000 - entry.summary.length);
    entry.summary += "x".repeat(padding);
    room -= padding;
  }
  assert.equal(room, 0);
  await writeFile(join(directory, "knowledge.json"), JSON.stringify([snapshot]));
  return entries;
}

test("extraction rolls back on a later overflow and only reports cards retained through restart", async t => {
  const directory = await mkdtemp(join(tmpdir(), "knowledge-extraction-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const origin = "writer";
  const entries = await writePaddedSnapshot(directory, 1024 * 1024 - 1300, { origin, version: 512 });
  const open = () => createKnowledge({ directory, origin });
  const index = open();
  const small = { ...note, sessionId: "run" };
  const medium = { ...small, summary: "m".repeat(1050) };
  const large = { ...small, summary: "L".repeat(1800) };
  await assert.rejects(index.extractBatch([small, { ...small, extra: true }]), /unexpected field/);
  await assert.rejects(index.extractBatch([small, large]), /index full/);
  assert.equal((await index.stats()).rejections, 1);
  assert.deepEqual(await index.snapshot(), { origin, version: 512, entries });
  assert.deepEqual(await open().snapshot(), await index.snapshot());

  // Either fits alone, but the small card displaces the medium one and its duplicate.
  const [displaced, duplicate, retained, repeated] = await index.extractBatch([medium, medium, small, small]);
  assert.deepEqual([displaced, duplicate], [false, false]);
  assert.deepEqual(retained, { ...small, id: retained.id });
  assert.deepEqual(repeated, retained);
  assert.equal((await index.stats()).evictions, 1);
  await assert.rejects(index.extractBatch([medium, large]), /index full/);
  assert.equal((await index.stats()).evictions, 1);
  const expected = { origin, version: 514, entries: [...entries, retained] };
  assert.deepEqual(await index.snapshot(), expected);
  const restarted = open();
  assert.deepEqual(await restarted.snapshot(), expected);
  assert.equal((await restarted.stats()).automatic, 1);
  await restarted.remove(retained);
  assert.deepEqual(await open().extractBatch([small]), [false]);
});

test("automatic retention reserves version growth before a curated removal from 999 to 1000", async t => {
  const directory = await mkdtemp(join(tmpdir(), "knowledge-version-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const origin = "writer";
  const open = () => createKnowledge({ directory, origin });
  const limit = Math.floor(0.9 * 1024 * 1024);
  const reserve = String(Number.MAX_SAFE_INTEGER).length - 3;
  for (const slack of [0, reserve - 1, reserve]) {
    const entries = await writePaddedSnapshot(directory, limit - slack, { origin, version: 998, allAutomatic: true });
    const index = open();
    const curated = await index.publish(note);
    const before = await index.stats();
    assert.equal(before.version, 999);
    assert.equal(before.evictions, slack < reserve ? 1 : 0);
    assert.ok(before.autoBytes <= limit - reserve);
    await index.remove(curated);
    const after = await index.stats();
    assert.equal(after.version, 1000);
    assert.equal(after.evictions, before.evictions);
    assert.equal(after.autoBytes, before.autoBytes + 1);
    assert.ok(after.autoBytes <= limit);
    const kept = entries.slice(before.evictions);
    assert.equal(after.autoBytes, Buffer.byteLength(JSON.stringify({ origin, version: 1000,
      entries: kept, automatic: kept.map(e => e.id) })));
    assert.deepEqual((await open().snapshot()).entries, kept);
  }
});

test("a curated index at exactly 1 MiB including legacy suppression keys rejects overflow without eviction", async t => {
  const directory = await mkdtemp(join(tmpdir(), "knowledge-full-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const origin = "writer";
  const withdrawn = { ...note, sessionId: "previous", summary: "Old   result" };
  const digest = createHash("sha256").update(JSON.stringify([withdrawn.sessionId, withdrawn.summary])).digest("hex");
  const entries = await writePaddedSnapshot(directory, 1024 * 1024, { origin, version: 514, suppressed: [digest] });
  const index = createKnowledge({ directory, origin });
  assert.equal((await index.stats()).bytes, 1024 * 1024);
  assert.equal(await index.publish(withdrawn, { automatic: true }), false);
  await assert.rejects(index.publish(note), /index full/);
  await assert.rejects(index.publish(note, { automatic: true }), /index full/);
  const stats = await index.stats();
  assert.equal(stats.rejections, 2);
  assert.equal(stats.evictions, 0);
  assert.deepEqual(await index.snapshot(), { origin, version: 514, entries });
  await index.remove(entries[0]);
  await index.publish(note);
  assert.ok((await index.stats()).bytes < stats.byteLimit);
});

test("an at-limit 1.1 cache opens without rewriting and grows with no inferred evictions", async t => {
  const directory = await mkdtemp(join(tmpdir(), "knowledge-upgrade-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const entries = Array.from({ length: 256 }, (_, i) => ({ id: String(i), ...note, summary: `old ${i}` }));
  const original = JSON.stringify([{ origin: "writer", version: 700, entries,
    automatic: entries.slice(1).map(e => e.id) }, { origin: "other", version: 5, entries: [] }]);
  const file = join(directory, "knowledge.json");
  await writeFile(file, original);
  const open = () => createKnowledge({ directory, origin: "writer" });
  const index = open();
  assert.equal((await index.stats()).evictions, 0);
  assert.equal(await readFile(file, "utf8"), original);
  const next = await index.publish(note, { automatic: true });
  const restarted = open();
  assert.deepEqual(await restarted.snapshot(), { origin: "writer", version: 701, entries: [...entries, next] });
  assert.equal((await restarted.stats()).curated, 1);
  assert.equal((await restarted.cached("other")).version, 5);
});

test("stats include exact stored bytes and anonymous top counts, never peer retention metadata", async t => {
  const directory = await mkdtemp(join(tmpdir(), "knowledge-stats-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "knowledge.json");
  const origin = "writer";
  const index = createKnowledge({ directory, origin });
  assert.equal(await index.stats("missing"), undefined);
  assert.deepEqual(await index.origins(), [origin]);
  assert.deepEqual((await index.stats()).largest, []);
  const cards = await Promise.all(["x", "y", "y", "z", "z", "z", "a", "a", "b"].map((project, i) =>
    index.publish({ ...note, project, summary: `測定 \"${i}\"`, sessionId: String(i) }, { automatic: i < 4 })));
  await index.remove(cards.at(-1));
  const peer = { origin: "peer", version: 3, entries: cards.slice(0, 3) };
  await index.merge("peer", peer);
  const [stored, cached] = JSON.parse(await readFile(file, "utf8"));
  const stats = await index.stats();
  assert.deepEqual(stats, {
    cards: 8, cardLimit: 2048, bytes: Buffer.byteLength(JSON.stringify(stored)), byteLimit: 1024 * 1024,
    version: 10, projects: 4, largest: [3, 2, 2], automatic: 4, curated: 4,
    autoLimit: 1843, autoByteLimit: Math.floor(0.9 * 1024 * 1024),
    autoBytes: Buffer.byteLength(JSON.stringify({ origin, version: 10, entries: cards.slice(0, 4), automatic: stored.automatic })),
    evictions: 0, failedWrites: 0, rejections: 0,
  });
  stats.largest.pop();
  assert.deepEqual((await index.stats(origin)).largest, [3, 2, 2]);
  assert.deepEqual(await index.stats("peer"), {
    cards: 3, cardLimit: 2048, bytes: Buffer.byteLength(JSON.stringify(cached)), byteLimit: 1024 * 1024,
    version: 3, projects: 2, largest: [2, 1],
  });
  const writers = await index.origins();
  writers.pop();
  assert.deepEqual(await index.origins(), [origin, "peer"]);
  await index.merge("peer", { ...peer, version: 4, entries: [] });
  assert.equal((await index.stats("peer")).cards, 0);
});

test("statsMany uses one read barrier for local and peer stats, even when loading fails", async t => {
  const directory = await mkdtemp(join(tmpdir(), "knowledge-many-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "knowledge.json");
  await writeFile(file, "[");
  const index = createKnowledge({ directory, origin: "writer" });
  const reads = t.mock.method(fs, "readFile");
  syncBuiltinESMExports();
  t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });
  const writers = ["peer", "missing", "writer", "peer"];
  await assert.rejects(index.statsMany(writers), SyntaxError);
  await assert.rejects(index.snapshot(), SyntaxError); // Drain any queued retries.
  assert.equal(reads.mock.callCount(), 2);

  await rm(file);
  const peer = { origin: "peer", version: 1, entries: [{ ...note, id: "one" }] };
  const merge = index.merge("peer", peer);
  const pending = index.statsMany(writers);
  const publish = index.publish(note);
  await merge;
  const stats = await pending;
  await publish;
  assert.ok(stats instanceof Map);
  assert.deepEqual([...stats.keys()], ["peer", "missing", "writer"]);
  assert.equal(stats.get("missing"), undefined);
  assert.deepEqual(stats.get("peer"), await index.stats("peer"));
  assert.equal(stats.get("writer").curated, 0);
  assert.equal((await index.stats()).curated, 1);
  stats.get("peer").largest.pop();
  assert.deepEqual(await index.statsMany(["peer"]), new Map([["peer", await index.stats("peer")]]));
  assert.deepEqual((await index.stats("peer")).largest, [1]);
});

test("transfer uses only recent committed local bases and sends a detached delta only when cheaper", async t => {
  const open = await fixture(t);
  const writer = open("writer");
  const reader = open("reader");
  const cards = await Promise.all(Array.from({ length: 5 }, (_, i) =>
    writer.publish({ ...note, summary: `test ${i}` }, { automatic: true })));
  const base = await writer.snapshot();
  assert.equal(await writer.transfer("missing", 0, true), undefined);
  assert.deepEqual(await writer.transfer("writer", 0, true), base);
  assert.deepEqual(await writer.transfer("writer", 5, true), { origin: "writer", version: 5, unchanged: true });
  await writer.remove(cards[1]);
  const added = await writer.publish(note);
  const full = await writer.snapshot();
  const patch = await writer.transfer("writer", base.version, true);
  assert.deepEqual(patch, {
    origin: "writer", base: 5, version: 7, removed: [cards[1].id], added: [added],
    digest: createHash("sha256").update(JSON.stringify(full)).digest("hex"),
  });
  assert.deepEqual(parseSnapshot({ origin: patch.origin, version: patch.version, entries: [
    ...base.entries.filter(e => !patch.removed.includes(e.id)), ...patch.added,
  ] }), full);
  patch.added[0].tags.pop();
  assert.deepEqual(await writer.transfer("writer", 5, false), full);
  assert.deepEqual(await open("writer").transfer("writer", 5, true), full);
  await reader.merge("writer", base);
  await reader.merge("writer", full);
  assert.deepEqual(await reader.transfer("writer", 5, true), full);
  assert.deepEqual(await reader.transfer("writer", 7, true), { origin: "writer", version: 7, unchanged: true });
  for (let i = 0; i < 3; i++) await writer.publish(note);
  assert.deepEqual(await writer.transfer("writer", 5, true), await writer.snapshot());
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

test("concurrent mutations coalesce across origins, settle after rename and respect read barriers", async t => {
  const open = await fixture(t);
  const index = open("writer");
  const old = await index.publish(note);
  const rename = fs.rename;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const writes = t.mock.method(fs, "rename", async (...args) => {
    started.resolve();
    await release.promise;
    await rename(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { writes.mock.restore(); syncBuiltinESMExports(); });
  const peer = { origin: "peer", version: 1, entries: [old] };
  let settled = 0;
  const batch = Promise.all([
    index.remove(old), index.publish(note), index.merge("peer", peer), index.merge("peer", peer),
    index.merge("other", { ...peer, origin: "other" }),
  ].map(p => p.finally(() => settled++)));
  const barrier = index.snapshot();
  const after = index.publish(note);
  await started.promise;
  assert.equal(settled, 0);
  assert.deepEqual(await open("writer").origins(), ["writer"]);
  release.resolve();
  const [removed, added, merged, stale, other] = await batch;
  assert.deepEqual([removed, merged, stale, other], [true, true, false, true]);
  assert.deepEqual(await barrier, { origin: "writer", version: 3, entries: [added] });
  const final = await after;
  assert.equal(writes.mock.callCount(), 2);
  const restarted = open("writer");
  assert.deepEqual(await restarted.origins(), ["writer", "peer", "other"]);
  assert.deepEqual((await restarted.snapshot()).entries, [added, final]);
});

test("rejects foreign, partial, excessive and malformed inputs without replacing cached data", async t => {
  const open = await fixture(t);
  const index = open("local");
  const entry = { ...note, id: "one" };
  const good = { origin: "peer", version: 1, entries: [entry] };
  await index.merge("peer", good);
  await assert.rejects(index.merge("local", { ...good, origin: "local" }), /origin/);
  await assert.rejects(index.merge("other", good), /origin/);
  const large = Array.from({ length: 180 }, (_, i) => ({ ...entry, id: String(i), summary: "界".repeat(2000) }));
  for (const patch of [
    { version: -1 }, { version: 1.5 }, { version: Number.MAX_SAFE_INTEGER + 1 },
    { version: 0 }, { entries: null }, { entries: [entry, entry] }, { entries: large },
    { entries: Array(2049) }, { entries: [entry, { ...entry, id: "two", title: "" }] },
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
  const attempts = await Promise.allSettled([
    index.publish(note), index.publish(note), index.merge("peer", { origin: "peer", version: 1, entries: [] }),
  ]);
  assert.ok(attempts.every(p => p.status === "rejected"));
  assert.equal((await index.stats()).failedWrites, 1);
  assert.deepEqual(await index.origins(), ["a"]);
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
  assert.equal(maxOrigins, 33);
  await Promise.all(Array.from({ length: maxOrigins - 1 }, (_, i) => {
    const origin = "peer-" + i;
    return index.merge(origin, { ...snapshot, origin });
  }));
  const update = { origin: "peer-0", version: 3, entries: [{ ...note, id: "one" }] };
  const extra = index.merge("extra", { ...snapshot, origin: "extra" });
  const updated = index.merge(update.origin, update);
  await assert.rejects(extra, /Too many/);
  assert.equal(await updated, true);
  assert.equal((await index.stats()).rejections, 1);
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

test("large projects keep lexical coverage without allocating an oversized vector cache", async t => {
  const calls = mockOllama(t, () => new Error("unexpected embedding request"));
  const index = (await fixture(t))("local", "embeddinggemma");
  const entries = Array.from({ length: 2048 }, (_, i) => ({ id: String(i), ...note }));
  await Promise.all(["a", "b", "c", "d"].map(origin => index.merge(origin, { origin, version: 1, entries })));
  await index.publish({ ...note, title: "Needle" });
  assert.equal((await index.search({ project, query: "needle" }))[0].origin, "local");
  assert.equal(calls.length, 0);
});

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
