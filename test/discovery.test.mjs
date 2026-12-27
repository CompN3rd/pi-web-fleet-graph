import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import plugin from "../server/index.mjs";

async function fixture(t) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "fleet-discovery-"));
  const lifetime = new AbortController();
  t.after(async () => {
    lifetime.abort();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const timers = new Map();
  t.mock.method(AbortSignal, "timeout", ms => {
    const controller = new AbortController();
    timers.set(ms, controller);
    return controller.signal;
  });
  const id = randomUUID();
  const paths = [];
  const fetch = t.mock.method(globalThis, "fetch", async url => {
    const { pathname } = new URL(url);
    paths.push(pathname);
    if (pathname === "/api/machines") return Response.json({ machines: [{ kind: "remote", id: "p" }] });
    if (pathname.endsWith("/plugins")) return Response.json({ plugins: [
      { id: "fleet-node", server: { state: "active", activeRevision: "rev" } },
    ] });
    if (pathname.endsWith("/identity")) return Response.json({ id });
    if (pathname.endsWith("/projects")) return Response.json([]);
    throw new Error("Unexpected request");
  });
  const { peer } = await plugin.activate({ dataDirectory, settings: {}, logger: console, lifetimeSignal: lifetime.signal });
  const status = () => peer.request({ scope: { kind: "machine" }, operation: "status" });
  const catalog = () => peer.request({ scope: { kind: "machine" }, operation: "remote", input: { action: "projects", peer: id } });
  function stall(call) {
    const started = Promise.withResolvers();
    fetch.mock.mockImplementationOnce((url, { signal }) => new Promise((_, reject) => {
      started.resolve(new URL(url).pathname);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }), call);
    return started.promise;
  }
  return { status, catalog, timers, stall, paths, id };
}

test("a stalled registry releases the inventory queue for a fresh scan", async t => {
  const f = await fixture(t);
  const started = f.stall(0);
  const first = f.status();
  assert.equal(await started, "/api/machines");
  const next = f.status();
  f.timers.get(3000).abort();
  await assert.rejects(first, /machine registry.*3000ms/);
  assert.equal((await next).peers[0].peer, f.id);
});

test("a probe timeout explains last-known identity without authorizing catalog access", async t => {
  const f = await fixture(t);
  assert.equal((await f.status()).peers[0].peer, f.id);
  const started = f.stall(4);
  const read = f.catalog();
  assert.match(await started, /\/plugins$/);
  f.timers.get(1800).abort();
  await assert.rejects(read, /last-known only/);
  assert.ok(!f.paths.some(path => path.endsWith("/projects")));
});

for (const [call, phase] of [[0, "identity discovery"], [3, "catalog read"], [4, "route verification"]]) {
  test(`catalog budget cancels ${phase} and does not return unverified data`, async t => {
    const f = await fixture(t);
    const started = f.stall(call);
    const read = f.catalog();
    await started;
    f.timers.get(8500).abort();
    await assert.rejects(read, new RegExp(`8500ms total during ${phase}`));
    assert.deepEqual(await f.catalog(), []);
  });
}
