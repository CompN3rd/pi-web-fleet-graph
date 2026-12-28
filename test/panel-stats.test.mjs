import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { html, svg } from "lit";
import { binding, templates, text } from "./helpers/lit.mjs";
import { loadFleet } from "../dist/browser/fleet.js";
import plugin from "../dist/browser/index.js";

const now = 1_800_000_000_000;
const stats = { cards: 225, cardLimit: 250, bytes: 32768, byteLimit: 262144,
  version: 74, projects: 4, largest: [90, 85, 40] };
const pull = { attemptAt: now - 2015, successAt: now - 2000, durationMs: 15, bytes: 742,
  kind: "delta", staleAfterMs: 60_000 };

function gateway(t) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const local = { id: "local", name: "Home" }, gpu = { id: "gpu", name: "Lab" };
  const machines = [local, gpu, { id: "off", name: "Away" }];
  const home = randomUUID(), lab = randomUUID();
  const hint = { machineId: gpu.id, id: lab, name: gpu.name, identity: "confirmed", sync: "synced",
    cached: { ...stats, version: 72, cardLimit: 500, byteLimit: 524288, evictions: 998 }, pull };
  const offline = { machineId: "off", id: randomUUID(), name: "Away", identity: "last-known", sync: "off",
    cached: { cards: 0, cardLimit: 256, bytes: 71, byteLimit: 262144, version: 0, projects: 0, largest: [] },
    pull: { ...pull, kind: "failed", successAt: now - 60_000, bytes: undefined } };
  const reports = {
    local: { id: home, peers: [hint, offline], providers: [], knowledge: { ...stats,
      automatic: 200, curated: 25, autoLimit: 220, autoBytes: 24000, autoByteLimit: 250000,
      evictions: 8, failedWrites: 0, rejections: 2, entries: ["private note"] } },
    gpu: { id: lab, providers: [], knowledge: { ...stats, cards: 220, bytes: 262144 }, peers: [
      { ...hint, cached: { ...stats, version: 999 } },
      { ...hint, machineId: "other", id: randomUUID(), name: "Indirect" },
    ] },
  };
  const inventories = {};
  t.mock.method(globalThis, "fetch", async path => {
    if (path === "./api/machines") return Response.json({ machines });
    const slot = path.split("/")[3];
    if (path.endsWith("/health")) return Response.json(slot === "off" ? { status: "offline" } : { ok: true });
    if (path.endsWith("/plugins")) return Response.json({ plugins: inventories[slot] ?? [
      { id: "fleet-node", server: { state: "active", activeRevision: "rev" } },
    ] });
    if (path.includes("/resources/topology?")) return Response.json(reports[slot]);
    if (path.endsWith("/models")) return Response.json({ models: [] });
    throw new Error("Unexpected request");
  });
  const load = () => loadFleet({ machine: gpu }, new AbortController().signal);
  return { machines, gpu, reports, hint, offline, inventories, load };
}

// Exercise the real load/render path with a remote center and a local observer.
async function panel(t, machine) {
  globalThis.document = new EventTarget();
  globalThis.IntersectionObserver = class {
    constructor(callback) { this.observe = () => callback([{ isIntersecting: true }]); }
    disconnect() {}
  };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  const activation = plugin.activate({ html, svg });
  t.after(() => {
    activation.dispose();
    delete globalThis.document;
    delete globalThis.IntersectionObserver;
    delete globalThis.ResizeObserver;
  });
  const [view] = activation.contributions.applicationPanels;
  const loaded = Promise.withResolvers();
  const render = () => view.render({ machine, host: { requestRender() {
    if (templates(render()).some(t => t.strings[0].includes('class="knowledge"'))) loaded.resolve();
  } } });
  binding(render(), ".connect")({});
  await loaded.promise;
  return () => templates(render());
}

function indexItems(render) {
  return render().filter(t => t.strings[0].includes('<details class="index-item"'));
}

function detailsFor(render, name) {
  const machine = render().find(t => t.strings[0].includes('class="machine"') && t.values.includes(name));
  binding(machine, "@click")();
  return text(render().find(t => t.strings[0].includes("Machine details")));
}

test("independent capacity states, author-only counters and directional pull health in the panel", async t => {
  const { gpu } = gateway(t);
  const render = await panel(t, gpu);
  const cards = indexItems(render);
  assert.equal(cards.length, 3);
  const [lab, home, away] = cards.map(text);
  assert.match(home, /Home Local Author index · Tighter limit: cards/);
  assert.match(home, /Cards 90% · Near full 225 \/ 250/);
  assert.match(home, /Bytes 12% 32 KiB \/ 256 KiB/);
  assert.match(home, /4 projects · Largest by card count: 90, 85, 40/);
  assert.match(home, /Curated: 25 cards Automatic cards 90% · Near full 200 \/ 220 Automatic bytes 9%/);
  assert.match(home, /Since startup: 8 evictions · 0 failed writes · 2 rejections/);
  assert.doesNotMatch(home, /Gateway pull|private note/);
  assert.match(lab, /Lab Remote · online Author index · Tighter limit: bytes/);
  assert.match(lab, /Cards 88% 220 \/ 250 Bytes 100% · Full/);
  assert.match(lab, /Gateway pull · delta · last success 2s ago · cache behind/);
  assert.match(lab, /Author index · v74.*Gateway copy · cache limits · v72 225 \/ 500 cards · 32768 \/ 524288 bytes/);
  assert.match(lab, /Attempt 2s ago · 15 ms Response JSON: 742 bytes · not network traffic/);
  assert.match(away, /Remote · offline Gateway cache only.*Cards 0% 0 \/ 256/);
  assert.match(away, /Gateway pull · off · last attempt: failed · Stale · last success 1m ago/);
  assert.doesNotMatch(away, /Response JSON|Author index/);
  assert.doesNotMatch(lab + away, /synced|v999|Since startup|evictions|Curated|private note/i);
  assert.match(away, /Bytes <1% 71 B \/ 256 KiB/);
  const details = detailsFor(render, gpu.name);
  assert.match(details, /Direct · writes via PI WEB online · confirmed.*Knowledge Author index.*Bytes 100% · Full/);
  assert.doesNotMatch(details, /Remote|online.*online/);
  assert.equal(details.match(/delta/g)?.length, 1);
  const local = detailsFor(render, "Home");
  assert.match(local, /Local online · confirmed.*Knowledge Author index/);
  assert.doesNotMatch(local, /Local.*Local/);
});

test("a live remote UUID keeps its labels but needs a matching gateway confirmation for writes", async t => {
  const { gpu, reports, hint, inventories } = gateway(t);
  reports.gpu.providers.push({ name: "Inventory", active: true });
  const render = await panel(t, gpu);
  const checkUnavailable = async () => {
    await binding(render()[0], "@click")();
    const details = detailsFor(render, gpu.name);
    assert.match(details, /Direct · writes unavailable online · confirmed/);
    assert.match(details, /Provider labels/);
  };
  for (const identity of ["last-known", "unknown", undefined]) {
    hint.identity = identity;
    await checkUnavailable();
  }
  hint.identity = "confirmed";
  delete hint.id;
  await checkUnavailable();
  hint.id = reports.gpu.id;
  reports.local.peers = [];
  await checkUnavailable();
  reports.local.peers = [hint];
  inventories.local = [];
  await checkUnavailable();
  delete inventories.local;
  hint.id = randomUUID();
  await binding(render()[0], "@click")();
  assert.match(detailsFor(render, gpu.name), /Direct · writes unavailable online · conflict/);
});

test("bare writes require the gateway route and an explicit inventory without Fleet Node", async t => {
  const { gpu, hint, inventories } = gateway(t);
  hint.identity = "bare";
  delete hint.id;
  const render = await panel(t, gpu);
  assert.match(detailsFor(render, gpu.name), /Direct · writes unavailable online · confirmed/);
  for (const plugins of [false, [{ id: "fleet-node", server: { state: "inactive" } }]]) {
    inventories.gpu = plugins;
    await binding(render()[0], "@click")();
    assert.match(detailsFor(render, gpu.name), /Direct · writes unavailable/);
  }
  inventories.gpu = [];
  await binding(render()[0], "@click")();
  assert.match(detailsFor(render, gpu.name), /Direct · writes via PI WEB online · bare/);
  hint.identity = "unknown";
  await binding(render()[0], "@click")();
  assert.match(detailsFor(render, gpu.name), /Direct · writes unavailable/);
});

test("a gateway capacity skip is separate from the last actual pull and never invents an attempt", async t => {
  const { gpu, hint, load } = gateway(t);
  hint.capacityBlocked = true;
  hint.sync = "unavailable";
  delete hint.cached;
  const [remote] = (await load()).nodes;
  assert.deepEqual(remote.pull, pull);
  const render = await panel(t, gpu);
  const lab = () => text(indexItems(render)[0]);
  for (const view of [lab(), detailsFor(render, gpu.name)]) {
    assert.match(view, /Gateway cache full · pull skipped/);
    assert.match(view, /last attempt: delta · last success 2s ago.*Attempt 2s ago · 15 ms/);
    assert.doesNotMatch(view, /failed/);
  }
  delete hint.pull;
  await binding(render()[0], "@click")();
  assert.match(lab(), /Gateway cache full · pull skipped/);
  assert.doesNotMatch(lab(), /attempt|last success|failed|response JSON/i);
  for (const flag of [false, "true"]) {
    hint.capacityBlocked = flag;
    await binding(render()[0], "@click")();
    assert.doesNotMatch(lab(), /pull skipped/);
  }
});

test("collapsed meters flag automatic pressure even with headroom in the full index", async t => {
  const { gpu, reports } = gateway(t);
  Object.assign(reports.local.knowledge, { cards: 1843, cardLimit: 2048, automatic: 1843,
    autoLimit: 1843, curated: 0, bytes: 860000, byteLimit: 1000000, autoBytes: 850000, autoByteLimit: 900000 });
  const render = await panel(t, gpu);
  const [, home] = indexItems(render);
  const summary = text(home.values.find(v => v?.strings));
  assert.match(summary, /Cards 89% 1843 \/ 2048 Bytes 86%/);
  assert.match(summary, /Automatic cards · Full Automatic bytes · Near full/);
});

test("gateway pull ages use the gateway clock at receipt and advance on the browser clock", async t => {
  const { gpu, hint, load } = gateway(t);
  for (const skew of [-3_600_000, 3_600_000]) {
    hint.pull = { ...pull, observedAt: now + skew,
      attemptAt: pull.attemptAt + skew, successAt: pull.successAt + skew };
    const [remote] = (await load()).nodes;
    assert.deepEqual(remote.pull, pull);
  }
  const render = await panel(t, gpu);
  const lab = () => text(indexItems(render)[0]);
  assert.match(lab(), /delta · last success 2s ago.*Attempt 2s ago/);
  t.mock.timers.tick(58_000);
  assert.match(lab(), /delta · Stale · last success 1m ago.*Attempt 1m ago/);
});

test("duplicate overview titles include the gateway slot and expansion follows the machine on refresh", async t => {
  const { machines, gpu } = gateway(t);
  machines[0].name = "Shared rack";
  machines[2].name = "Shared  rack";
  const render = await panel(t, gpu);
  const [lab, home, away] = indexItems(render);
  assert.match(text(lab), /^Lab Remote/);
  assert.match(text(home), /^Shared rack · local Local/);
  assert.match(text(away), /^Shared rack · off Remote/);
  const toggle = item => binding(item, "@click")({ preventDefault() {} });
  const expanded = () => indexItems(render).filter(item => binding(item, "?open")).map(text);
  toggle(home);
  assert.deepEqual(expanded(), [text(home)]);
  machines.reverse();
  await binding(render()[0], "@click")();
  assert.match(text(indexItems(render)[1]), /^Shared rack · off Remote/);
  assert.deepEqual(expanded(), [text(home)]);
  toggle(indexItems(render)[2]);
  assert.deepEqual(expanded(), []);
});

test("inconsistent author and cache aggregates do not discard machines, providers or valid pull data", async t => {
  const { reports, hint, load } = gateway(t);
  reports.gpu.providers.push({ name: "Inventory", active: true });
  for (const invalid of [{ version: 0 }, { cardLimit: stats.cards - 1 }, { byteLimit: stats.bytes - 1 }]) {
    reports.gpu.knowledge = hint.cached = { ...stats, ...invalid };
    const { nodes, warnings } = await load();
    const [remote] = nodes;
    assert.equal(nodes.length, 4);
    assert.deepEqual(warnings, []);
    assert.deepEqual(remote.providers, reports.gpu.providers);
    assert.equal(remote.knowledge, undefined);
    assert.equal(remote.cached, undefined);
    assert.deepEqual(remote.pull, pull);
  }
  for (const invalid of [{ automatic: 226 }, { curated: 226 }, { automatic: 200, curated: 24 },
    { automatic: 200, autoLimit: 199 }, { autoLimit: 251 }, { autoBytes: stats.bytes + 1 },
    { autoBytes: 24000, autoByteLimit: 23000 }, { autoByteLimit: stats.byteLimit + 1 },
    { automatic: 0, autoBytes: 15 }, { curated: stats.cards, autoBytes: 15 }, { automatic: -1 },
    { cards: 0, version: 0, projects: 0, largest: [], autoBytes: 15 }, { curated: "private" }]) {
    reports.gpu.knowledge = { ...stats, ...invalid };
    const [remote] = (await load()).nodes;
    assert.equal(remote.knowledge, undefined, JSON.stringify(invalid));
  }
});

test("missing telemetry stays unknown, and malformed data cannot escape aggregate fields", async t => {
  const { gpu, reports, hint, offline, load } = gateway(t);
  reports.gpu.knowledge = { ...stats, largest: ["private project"] };
  reports.local.knowledge = { ...stats, bytes: -1 };
  delete hint.cached;
  hint.pull = { ...pull, kind: "secret" };
  delete offline.pull;
  const data = await load();
  assert.equal(data.nodes.length, 4);
  assert.doesNotMatch(JSON.stringify(data), /secret|private|"version":999/);
  const render = await panel(t, gpu);
  const overview = text(render().find(t => t.strings[0].includes('class="knowledge"')));
  assert.match(overview, /Lab Remote · online Index unavailable Gateway pull · succeeded · freshness unknown/);
  assert.match(overview, /Home Local Index unavailable/);
  assert.match(overview, /Gateway pull · off · freshness unknown/);
  assert.doesNotMatch(overview, /synced|NaN|Infinity|0 failed writes/);
});

test("changed and conflicting identities never inherit gateway cache or pull telemetry", async t => {
  const { hint, load } = gateway(t);
  hint.capacityBlocked = true;
  for (const identity of ["changed", "conflict"]) {
    hint.identity = identity;
    const [remote] = (await load()).nodes;
    assert.equal(remote.identity, identity);
    assert.equal(remote.cached, undefined);
    assert.equal(remote.pull, undefined);
    assert.equal(remote.capacityBlocked, undefined);
  }
  hint.identity = "confirmed";
  hint.id = randomUUID();
  const [mismatch] = (await load()).nodes;
  assert.equal(mismatch.identity, "conflict");
  assert.equal(mismatch.cached, undefined);
});
