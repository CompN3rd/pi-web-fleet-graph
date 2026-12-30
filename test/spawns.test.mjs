import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSpawns } from "../server/spawns.mjs";

const stages = ["create", "name", "model", "thinking", "bind", "prompt"];
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "fleet-spawn-"));
  const lifetime = new AbortController();
  const config = { id: randomUUID() };
  const file = join(dir, "spawns.json");
  const input = { parent: "parent", requestId: "task-1", projectId: "p", workspaceId: "w", peer: randomUUID(),
    prompt: "sensitive prompt", name: "sensitive label", model: "lab/test", thinkingLevel: "high" };
  const posts = [];
  const controls = {};
  const peer = { id: "route", gateway: "http://127.0.0.1:8504", origin: input.peer, target: input.peer,
    revision: "rev", async verify(signal) {
      signal.throwIfAborted();
      if (controls.block && controls.block === stages[posts.length]) throw new Error("changed");
    } };
  const known = { async resolve(id) { assert.equal(id, input.peer); return peer; } };
  const open = () => createSpawns(config, dir, lifetime.signal, console, known);
  const store = await open();
  t.after(async () => {
    lifetime.abort();
    await store.drain();
    await rm(dir, { recursive: true, force: true });
  });
  t.mock.method(globalThis, "fetch", async (url, { method, signal }) => {
    if (!method) return Response.json({ projectId: "p", workspaces: [{ id: "w", projectId: "p", path: "/lab" }] });
    const part = new URL(url).pathname.split("/").at(-1);
    const stage = ({ sessions: "create", "thinking-level": "thinking" })[part] ?? part;
    posts.push(stage);
    await controls.post?.(stage, signal);
    return Response.json({ create: { id: "child", cwd: "/lab" }, name: { accepted: true },
      model: { sessionId: "child", model: { provider: "lab", id: "test" } },
      thinking: { sessionId: "child", thinkingLevel: "high" }, bind: true, prompt: { accepted: true } }[stage]);
  });
  return { store, input, open, controls, posts, file, lifetime, signal: new AbortController().signal };
}

for (const stage of stages) {
  test(`lost ${stage} response and interrupted journal recover without replay`, async t => {
    const f = await fixture(t);
    const { input, store, signal } = f;
    let intent;
    f.controls.post = async current => {
      if (current !== stage) return;
      intent = await readFile(f.file);
      throw new Error("private diagnostics");
    };
    await store.submit(input, signal);
    await store.drain();
    const outcome = await store.lookup(input);
    assert.equal(outcome.stage, stage);
    assert.equal(outcome.sessionId, stage === "create" ? undefined : "child");
    assert.equal(outcome.state, ({ create: "create-unknown", prompt: "prompt-unknown" })[stage] ?? "failed");
    assert.equal(outcome.notification, "not-armed");
    assert.doesNotMatch(await readFile(f.file, "utf8"), /sensitive|private diagnostics/);
    assert.deepEqual(await (await f.open()).submit(input, signal), outcome);
    // Simulate process loss with only the pre-POST intent on disk.
    await writeFile(f.file, intent);
    const restarted = await f.open();
    const receipt = await restarted.submit(input, signal);
    assert.equal(receipt.state, outcome.state);
    assert.equal(receipt.sessionId, outcome.sessionId);
    assert.deepEqual(restarted.jobs(), []);
    assert.deepEqual(f.posts, stages.slice(0, stages.indexOf(stage) + 1));
  });
}

test("one durable reservation survives concurrent retries, cancelled observers, lost admission response and restart", async t => {
  const f = await fixture(t);
  const { input, signal, store } = f;
  const release = Promise.withResolvers();
  const entered = Promise.withResolvers();
  f.controls.post = async stage => {
    if (stage === "model") { entered.resolve(); await release.promise; }
  };
  const observer = new AbortController();
  const first = store.submit(input, observer.signal);
  const others = Array.from({ length: 10 }, () => store.submit({ ...input, notify: true }, signal));
  await first;
  observer.abort();
  await entered.promise;
  try {
    assert.ok((await Promise.all(others)).every(row => row.state === "running"));
    const [active] = await store.lookup({ parent: input.parent });
    assert.equal(active.sessionId, "child");
    assert.equal(active.stage, "model");
    assert.deepEqual(await store.lookup({ parent: "different" }), []);
    await assert.rejects(store.lookup({ ...input, parent: "different" }), /Unknown/);
    for (const patch of [{ peer: randomUUID() }, { prompt: "other" }, { notify: false }, { name: "other" }, { model: "other/test" }])
      await assert.rejects(store.submit({ ...input, ...patch }, signal), /different arguments/);
  } finally { release.resolve(); }
  await store.drain();
  const reopened = await f.open();
  const result = await reopened.submit(input, signal);
  assert.equal(result.accepted, true);
  assert.equal(result.delivery, "pending");
  assert.equal(reopened.jobs().length, 1);
  assert.doesNotMatch(JSON.stringify(result), /digest|sensitive|ticket/);
  assert.deepEqual(f.posts, stages);
});

test("a delayed acknowledgement cannot change a reused request ID after expiry", async t => {
  const f = await fixture(t);
  const oldPrompt = Promise.withResolvers(), release = Promise.withResolvers();
  const newCreate = Promise.withResolvers(), resume = Promise.withResolvers();
  let replacement = false;
  f.controls.post = async stage => {
    if (!replacement && stage === "prompt") { oldPrompt.resolve(); await release.promise; }
    if (replacement && stage === "create") { newCreate.resolve(); await resume.promise; }
  };
  await f.store.submit(f.input, f.signal);
  await oldPrompt.promise;
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 8 * 86400000);
  replacement = true;
  const original = f.store.drain();
  try {
    await f.store.submit({ ...f.input, prompt: "new", notify: false }, f.signal);
    await newCreate.promise;
    release.resolve();
    await original;
    assert.equal((await f.store.lookup(f.input)).stage, "create");
    assert.deepEqual(f.store.jobs(), []);
  } finally { release.resolve(); resume.resolve(); }
  await f.store.drain();
  assert.equal((await f.store.lookup(f.input)).notification, "disabled");
});

test("an immediate status read waits for a reservation; stage deadlines do not accumulate", async t => {
  const f = await fixture(t);
  let now = 0;
  const timers = [];
  t.mock.method(AbortSignal, "timeout", ms => {
    const controller = new AbortController();
    timers.push({ controller, until: now + ms });
    return controller.signal;
  });
  f.controls.post = async () => {
    now += 8000;
    for (const { controller, until } of timers) if (now >= until) controller.abort();
  };
  const first = f.store.submit(f.input, f.signal);
  assert.equal((await f.store.lookup(f.input)).state, "running");
  await first;
  await f.store.drain();
  assert.equal(now, 48000);
  assert.equal((await f.store.lookup(f.input)).state, "accepted");
});

test("a route rejected at the final check does not imply a prompt was sent", async t => {
  const f = await fixture(t);
  f.controls.block = "prompt";
  await f.store.submit(f.input, f.signal);
  await f.store.drain();
  const status = await f.store.lookup(f.input);
  assert.equal(status.state, "failed");
  assert.equal(status.stage, "prompt");
  assert.equal(status.sessionId, "child");
  assert.deepEqual(f.posts, stages.slice(0, -1));
  assert.deepEqual(f.store.jobs(), []);
});

test("accepted prompt survives notification persistence failure in memory, durable intent remains uncertain", async t => {
  const f = await fixture(t);
  f.controls.post = async stage => {
    if (stage === "prompt") await mkdir(f.file + ".tmp");
  };
  await f.store.submit(f.input, f.signal);
  await f.store.drain();
  const result = await f.store.submit(f.input, f.signal);
  assert.equal(result.state, "accepted");
  assert.equal(result.notification, "unavailable");
  assert.match(result.error, /Journal update failed/);
  assert.equal((await (await f.open()).submit(f.input, f.signal)).state, "prompt-unknown");
  assert.deepEqual(f.posts, stages);
});

test("invalid requests, unavailable storage and foreign or damaged journals fail before discovery", async t => {
  const f = await fixture(t);
  for (const patch of [{ requestId: "../id" }, { notify: null }, { parent: null }, { prompt: "" }, { model: "invalid" }])
    await assert.rejects(f.store.submit({ ...f.input, ...patch }, f.signal));
  await mkdir(f.file + ".tmp");
  await assert.rejects(f.store.submit(f.input, f.signal));
  assert.deepEqual(await f.store.lookup({ parent: f.input.parent }), []);
  await writeFile(f.file, JSON.stringify({ version: 1, owner: randomUUID(), rows: [] }));
  await assert.rejects(f.open(), /owner/);
  await writeFile(f.file, "[");
  await assert.rejects(f.open());
  assert.deepEqual(f.posts, []);
});
