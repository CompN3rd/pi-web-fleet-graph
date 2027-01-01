import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import test from "node:test";
import { html, svg } from "lit";
import { binding, templates, text } from "./helpers/lit.mjs";

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
const entry = manifest.piWeb.plugins.find(plugin => plugin.id === "fleet-graph");
const browser = new URL(entry.module, root);
const { default: plugin } = await import(browser);

test("exposes a portable browser panel through the package manifest", async () => {
  assert.equal(entry.machineSpecific, false);
  assert.equal(entry.serverModule, undefined);
  assert.ok(entry.module.startsWith(entry.browserRoot + "/"));
  assert.equal(plugin.apiVersion, 5);
  const { contributions } = await plugin.activate({ html, svg });
  assert.equal(contributions.applicationPanels[0].title, "Fleet Graph");
  const source = await readFile(browser, "utf8");
  assert.doesNotMatch(source, /fetch\(|\/api\/|from ["'](?:lit|@jmfederico)/);
});

const local = { id: "local", name: "Desktop", kind: "local" };
const remote = { id: "build-1", name: "<Build server>", kind: "remote" };
const fleet = {
  center: local.id,
  nodes: [
    { ...remote, status: "offline", providers: [] },
    { ...local, status: "online", providers: [
      { name: "OpenAI", account: "team@example.com", active: true },
      { name: "Other", active: false },
    ] },
    { id: "peer:lab", name: "Lab", status: "unknown", providers: [] },
  ],
  edges: [
    { from: local.id, to: remote.id },
    { from: remote.id, to: local.id },
    { from: remote.id, to: "peer:lab" },
  ],
  warnings: ["Partial inventory"],
};

// Let the panel receive late results even after abort, without depending on
// the loader's transport, caches, or credentials.
const stub = "data:text/javascript," + encodeURIComponent(`
  export const requests = [];
  export const saves = [];
  export const labelId = (name, subject) => JSON.stringify([name, subject]);
  export function mergeLabel(labels, row) { labels.set(labelId(row[0], row[1]), row); }
  export async function saveProviderLabel(node, name, subject, value, seen) {
    saves.push({ node, name, subject, value, seen });
    return [name, subject, value || null, seen + 1, node.origin];
  }
  export function loadFleet(context, signal) {
    return new Promise((resolve, reject) => requests.push({ context, signal, resolve, reject }));
  }
`);
const { requests, saves } = await import(stub);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return specifier === "./fleet.js" && context.parentURL === browser.href + "?fixture"
      ? { shortCircuit: true, url: stub } : next(specifier, context);
  },
});
const { default: fixture } = await import(browser.href + "?fixture");
hooks.deregister();

function setup(t) {
  requests.length = 0;
  saves.length = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const doc = new EventTarget();
  let intersect;
  const disconnect = t.mock.fn();
  const globals = {
    document: doc,
    IntersectionObserver: class {
      constructor(callback) { intersect = isIntersecting => callback([{ isIntersecting }]); }
      observe() {}
      disconnect = disconnect;
    },
    ResizeObserver: class { observe() {} disconnect() {} },
  };
  Object.assign(globalThis, globals);
  const lifetime = new AbortController();
  const activation = fixture.activate({ html, svg, lifetimeSignal: lifetime.signal });
  t.after(() => {
    activation.dispose();
    for (const key of Object.keys(globals)) delete globalThis[key];
  });
  const [panel] = activation.contributions.applicationPanels;
  const host = { requestRender: t.mock.fn() };
  const render = (machine = local) => panel.render({ machine, host });
  const mount = binding(render(), ".connect");
  assert.equal(requests.length, 0);
  const release = mount({});
  assert.equal(requests.length, 0);
  return {
    render, release, disconnect, lifetime, host, dispose: activation.dispose,
    visible: intersect,
    hide(hidden) {
      doc.hidden = hidden;
      doc.dispatchEvent(new Event("visibilitychange"));
    },
  };
}

test("draws centered machines, distinct reciprocal arrows and active provider flows as Lit values", async t => {
  const ui = setup(t);
  ui.visible(true);
  requests[0].resolve(fleet);
  await Promise.resolve();
  const all = templates(ui.render());
  const machines = all.filter(t => t.strings[0].includes('class="machine"'));
  const position = node => binding(node, "transform");
  assert.equal(machines.length, 3);
  assert.equal(position(machines[0]), "translate(0 0)");
  const distance = node => Math.hypot(...position(node).match(/-?\d+/g).map(Number));
  assert.ok(distance(machines[2]) > distance(machines[1]));
  const paths = all.filter(t => t.strings.some(s => s.includes('marker-end="url(#fleet-graph-arrow)"')));
  assert.equal(paths.length, 3);
  assert.notEqual(binding(paths[0], "d").split(" Q")[1].split(" ")[0],
    binding(paths[1], "d").split(" Q")[1].split(" ")[0]);
  const values = all.flatMap(t => t.values);
  for (const value of ["link flowing", "link", "team@example.com", "Partial inventory", remote.name]) {
    assert.ok(values.includes(value), value);
  }
  assert.ok(all.every(t => !t.strings.join("").includes(remote.name)));
  const preventDefault = t.mock.fn();
  binding(machines[1], "@keydown")({ key: " ", preventDefault });
  assert.equal(preventDefault.mock.callCount(), 1);
  const selected = () => templates(ui.render()).find(node =>
    node.strings[0].includes('class="machine"') && binding(node, "aria-pressed"));
  assert.ok(selected().values.includes(remote.id));
  binding(machines[0], "@click")();
  assert.ok(selected().values.includes(local.id));
  const graph = all.find(node => node.strings[0].includes('class="viewport"'));
  assert.match(graph.strings.at(-1), /<\/svg>\s*<\/div>\s*$/);
  assert.doesNotMatch(all.flatMap(node => node.strings).join(""), /Machine details|Fit graph|row legend/);
});

test("identity conflicts are visible in the themed caption and accessible label", async t => {
  const ui = setup(t);
  ui.visible(true);
  requests[0].resolve({ ...fleet, nodes: fleet.nodes.map(n => n.id === remote.id ? { ...n, identity: "conflict" } : n) });
  await Promise.resolve();
  const machine = templates(ui.render()).find(n => n.strings[0].includes('class="machine"') && n.values.includes(remote.id));
  assert.match(binding(machine, "aria-label"), /conflict/);
  assert.ok(machine.values.includes("caption danger"));
  assert.ok(machine.values.includes("ID conflict"));
  binding(machine, "@click")();
  const section = templates(ui.render()).find(n => n.strings[0].includes("Machine details"));
  assert.ok(section.values.includes("Direct · writes unavailable"));
  binding(section, "@click")();
  assert.ok(!templates(ui.render()).some(n => n.strings[0].includes("Machine details")));
});

test("all providers are separate nodes below the machines, including large inventories", async t => {
  const ui = setup(t);
  ui.visible(true);
  const providers = Array.from({ length: 10 }, (_, i) =>
    ({ name: "Provider " + i, account: "account-" + i, active: i === 9 }));
  requests[0].resolve({ ...fleet, nodes: [{ ...fleet.nodes[1], providers }], edges: [] });
  await Promise.resolve();
  const all = templates(ui.render());
  const machine = all.find(t => t.strings[0].includes('class="machine"'));
  const cards = all.filter(t => t.strings[0].includes('class="provider-node"'));
  assert.equal(cards.length, 10);
  assert.equal(templates(machine).length, 1);
  assert.ok(cards.every(card => Number(binding(card, "transform").split(" ")[1].slice(0, -1)) > 46));
  assert.equal(all.filter(t => t.values.includes("link flowing")).length, 1);
  assert.equal(all.filter(t => t.values.includes("link")).length, 9);
  const accounts = cards.flatMap(card => card.values);
  assert.ok(providers.every(p => accounts.includes(p.account)));
});

test("shared provider accounts have one node and independent directed activity per machine", async t => {
  const ui = setup(t);
  ui.visible(true);
  const codex = { name: "openai-codex", account: "alice", active: false };
  requests[0].resolve({ ...fleet, nodes: [
    { ...fleet.nodes[1], providers: [codex, { ...codex, active: true }, { name: "other", active: false }] },
    { ...fleet.nodes[0], providers: [
      { ...codex, account: " alice " }, { ...codex, account: "bob" },
      { ...codex, name: "openai" }, { name: "other", active: false },
    ] },
  ] });
  await Promise.resolve();
  const all = templates(ui.render());
  const cards = all.filter(t => t.strings[0].includes('class="provider-node"'));
  assert.equal(cards.length, 4);
  const shared = cards.filter(c => c.values.includes("openai-codex") && c.values.includes("alice"));
  assert.equal(shared.length, 1);
  assert.ok(binding(shared[0], "aria-label").includes("Desktop (active)"));
  assert.ok(binding(shared[0], "aria-label").includes(remote.name));
  const unlabelled = cards.filter(c => c.values.includes("other"));
  assert.equal(unlabelled.length, 1);
  assert.ok(unlabelled[0].values.includes("2 machines"));
  assert.ok(binding(unlabelled[0], "aria-label").includes(local.name));
  assert.ok(binding(unlabelled[0], "aria-label").includes(remote.name));
  const links = all.filter(t => t.strings.some(s => s.endsWith("marker-end=")));
  assert.equal(links.length, 6);
  assert.ok(links.every(link => !/NaN|Infinity/.test(binding(link, "d"))));
  const active = links.filter(link => binding(link, "marker-end") === "url(#fleet-active-arrow)");
  assert.equal(active.length, 1);
  assert.ok(active[0].values.includes(local.name));
  const machines = all.filter(t => t.strings[0].includes('class="machine"'));
  for (const node of [...machines, ...cards]) {
    const markup = node.strings.join("");
    assert.match(markup, /<foreignObject/);
    assert.doesNotMatch(markup, /\br[xy]=/);
  }
});

test("tracing follows hover and keyboard focus without changing provider activity", async t => {
  const ui = setup(t);
  ui.visible(true);
  requests[0].resolve(fleet);
  await Promise.resolve();
  const items = selector => templates(ui.render()).filter(t => t.strings[0].includes(selector));
  const card = items('class="provider-node"')[0];
  const traces = selector => items(selector).map(t => binding(t, "data-trace"));
  binding(card, "@pointerenter")();
  assert.deepEqual(traces('class="machine"'), ["on", "dim", "dim"]);
  assert.deepEqual(traces('class="provider-node"'), ["on", "dim"]);
  binding(card, "@focus")();
  binding(card, "@pointerleave")();
  assert.deepEqual(traces('class="provider-node"'), ["on", "dim"]);
  binding(card, "@blur")();
  assert.deepEqual(traces('class="provider-node"'), ["", ""]);
});

test("shared nicknames can be ported from the browser, cleared, and never merge different detected IDs", async t => {
  const ui = setup(t);
  const legacyKey = `fleet-graph:label:v1:${JSON.stringify(["openai", local.id])}`;
  globalThis.window = { localStorage: { getItem: key => key === legacyKey ? "Team" : null } };
  t.after(() => delete globalThis.window);
  const data = { ...fleet, providerLabels: new Map(), nodes: [local, remote].map((machine, i) => ({
    ...machine, status: "online", origin: machine.id, identity: "confirmed", labelRevision: "rev",
    providers: [{ name: "openai", active: false },
      { name: "openai-codex", ref: String(i).repeat(32), active: false }],
  })) };
  ui.visible(true);
  requests[0].resolve(data);
  await Promise.resolve();
  const items = selector => templates(ui.render()).filter(t => t.strings[0].includes(selector));
  const cards = () => items('class="provider-node"');
  const edit = (index, value) => binding(items("<label>")[index], "@change")({ currentTarget: { value } });
  const choose = index => binding(items('class="machine"')[index], "@click")();
  assert.equal(cards().length, 3);
  assert.equal(saves.length, 0);
  choose(0);
  await binding(items("<button").find(template => text(template).includes("Share openai nickname")), "@click")();
  assert.equal(saves[0].value, "Team");
  assert.equal(saves[0].subject, local.id);
  assert.equal(data.providerLabels.get(JSON.stringify(["openai", local.id]))[2], "Team");
  assert.equal(cards().length, 4);
  await edit(1, "Same");
  choose(1);
  await edit(0, " Team ");
  await edit(1, "Same");
  assert.equal(cards().length, 3);
  assert.equal(cards().filter(c => c.values.includes("Same")).length, 2);
  choose(0);
  await edit(0, "");
  assert.equal(saves.at(-1).seen, 1);
  assert.equal(cards().length, 4);
  assert.equal(data.providerLabels.get(JSON.stringify(["openai", local.id]))[2], null);
  requests.at(-1).resolve(data);
  await Promise.resolve();
  assert.equal(cards().length, 4);
});

test("polls only when visible, pauses in hidden tabs and cancels on unmount", async t => {
  const ui = setup(t);
  ui.visible(true);
  ui.render();
  t.mock.timers.tick(30_000);
  assert.equal(requests.length, 1);
  requests[0].resolve(fleet);
  await Promise.resolve();
  t.mock.timers.tick(14_999);
  assert.equal(requests.length, 1);
  t.mock.timers.tick(1);
  assert.equal(requests.length, 2);
  ui.hide(true);
  assert.ok(requests[1].signal.aborted);
  t.mock.timers.tick(60_000);
  assert.equal(requests.length, 2);
  ui.hide(false);
  assert.equal(requests.length, 3);
  ui.visible(false);
  assert.ok(requests[2].signal.aborted);
  ui.visible(true);
  ui.release();
  assert.ok(requests[3].signal.aborted);
  assert.equal(ui.disconnect.mock.callCount(), 1);
  ui.visible(true); // A queued observer callback after disconnection.
  ui.hide(false);
  t.mock.timers.tick(60_000);
  assert.equal(requests.length, 4);
});

test("switching without a workspace discards late results and lifetime abort prevents rendering", async t => {
  const ui = setup(t);
  ui.visible(true);
  ui.render(remote);
  await Promise.resolve();
  assert.ok(requests[0].signal.aborted);
  assert.equal(requests[1].context.machine, remote);
  requests[1].resolve({ ...fleet, center: remote.id, warnings: [] });
  requests[0].resolve(fleet);
  await Promise.resolve();
  const all = templates(ui.render(remote));
  assert.ok(!all.flatMap(t => t.values).includes("Partial inventory"));
  const center = all.find(t => t.strings[0].includes('class="machine"'));
  assert.equal(binding(center, "transform"), "translate(0 0)");
  assert.ok(center.values.includes(remote.id));
  ui.render(local);
  await Promise.resolve();
  ui.lifetime.abort();
  assert.ok(requests[2].signal.aborted);
  const count = ui.host.requestRender.mock.callCount();
  requests[2].resolve(fleet);
  await Promise.resolve();
  t.mock.timers.tick(30_000);
  assert.equal(ui.host.requestRender.mock.callCount(), count);
  assert.equal(requests.length, 3);
});

test("manual refresh recovers from failure, retains the latest snapshot and handles empty data", async t => {
  const ui = setup(t);
  ui.visible(true);
  requests[0].reject(new Error("private diagnostic"));
  await Promise.resolve();
  assert.ok(ui.render().values.includes("Fleet unavailable"));
  binding(ui.render(), "@click")();
  requests[1].resolve({ ...fleet, nodes: fleet.nodes.map(n => n.id === remote.id
    ? { ...n, status: "online", connection: "direct", identity: "confirmed", writeRouteConfirmed: true } : n) });
  await Promise.resolve();
  const machine = templates(ui.render()).find(t => t.strings[0].includes('class="machine"') && t.values.includes(remote.id));
  binding(machine, "@click")();
  const details = () => text(templates(ui.render()).find(t => t.strings[0].includes("Machine details")));
  binding(ui.render(), "@click")();
  assert.equal(binding(ui.render(), "?disabled"), true);
  assert.match(details(), /<Build server> · Direct · writes via PI WEB/);
  requests[2].reject(new Error("private diagnostic"));
  await Promise.resolve();
  assert.equal(binding(ui.render(), "?disabled"), false);
  assert.match(details(), /<Build server> · Direct · writes unavailable.*Stale view/);
  const values = templates(ui.render()).flatMap(t => t.values);
  assert.ok(values.includes("Showing the last successful update."));
  assert.ok(values.includes(local.id));
  binding(ui.render(), "@click")();
  requests[3].resolve({ center: local.id, nodes: [], edges: [], warnings: [] });
  await Promise.resolve();
  assert.ok(templates(ui.render()).some(t => t.strings.join("").includes("No machines reported")));
  ui.dispose();
  t.mock.timers.tick(30_000);
  assert.equal(requests.length, 4);
});
