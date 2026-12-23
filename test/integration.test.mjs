import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { gatewayOrigin, readConfig } from "../server/config.mjs";
import { createReplies } from "../server/replies.mjs";
import { registerMachineProxyRoutes } from "../node_modules/@jmfederico/pi-web/dist/server/machines/machineProxyRoutes.js";
import { RemoteMachineClient } from "../node_modules/@jmfederico/pi-web/dist/server/machines/machineClient.js";
import { registerPairedPluginBackendRoutes } from "../node_modules/@jmfederico/pi-web/dist/server/sessiond/pluginBackendRoutes.js";
import { registerPluginBackendResourceRoutes } from "../node_modules/@jmfederico/pi-web/dist/server/sessiond/pluginBackendResourceRoutes.js";
import Fastify from "fastify";
import { registerSessionRoutes } from "../node_modules/@jmfederico/pi-web/dist/server/sessions/sessionRoutes.js";
import extension from "../extension/index.js";
import { distill } from "../extension/distill.js";
import { repositoryKey } from "../extension/project.js";
import { registerSessionLocationRoutes } from "../node_modules/@jmfederico/pi-web/dist/server/sessiond/sessionLocationRoutes.js";
import plugin, { pull } from "../server/index.mjs";
import { createKnowledge } from "../server/knowledge.mjs";
import { loadFleet } from "../dist/browser/fleet.js";

// Exercise the pinned host's actual discovery, activation and local event bridge
// without running a user daemon, starting any Pi session or reading agent state.
import { PiWebPluginCatalog } from "../node_modules/@jmfederico/pi-web/dist/server/piWebPluginCatalog.js";
import { ServerPluginRuntime } from "../node_modules/@jmfederico/pi-web/dist/server/plugins/serverPluginRuntime.js";
import { PluginBackendRegistry } from "../node_modules/@jmfederico/pi-web/dist/server/plugins/pluginBackendRegistry.js";
import { bindCompanionBackend } from "../node_modules/@jmfederico/pi-web/dist/server/sessions/companionBackend.js";

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "fleet-test-"));
  const old = process.env.PI_WEB_PORT;
  t.after(async () => {
    if (old === undefined) delete process.env.PI_WEB_PORT;
    else process.env.PI_WEB_PORT = old;
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function serve(t, app) {
  const url = await app.listen({ port: 0, host: "127.0.0.1" });
  t.after(() => app.close());
  return url;
}

function companion(t, peer, sessionId) {
  const contributions = [{ pluginId: "fleet-node", moduleRevision: "rev", apiVersion: 5, backend: peer }];
  const backends = new PluginBackendRegistry({ contributions });
  const events = new EventEmitter();
  t.after(bindCompanionBackend({
    on(name, fn) { events.on(name, fn); return () => events.off(name, fn); },
  }, { contributions, backends }));
  const handlers = {}, tools = {};
  extension({ events, on(name, fn) { handlers[name] = fn; }, registerTool(tool) { tools[tool.name] = tool; } });
  const ctx = { cwd: join(tmpdir(), "frontend"), sessionManager: { getSessionId: () => sessionId }, model: { provider: "openai" } };
  const call = async (name, args, signal) => (await tools[name].execute("id", args, signal, null, ctx)).details;
  return { handlers, tools, call, ctx, backends };
}

test("gateway follows PI WEB port precedence and stable identities survive upgrades", async t => {
  const dir = await setup(t);
  const path = join(dir, "config.json");
  const defaults = join(dir, "defaults.json");
  const env = { PI_WEB_CONFIG: path, PI_WEB_DEFAULTS_CONFIG: defaults };
  assert.equal(await gatewayOrigin(env), "http://127.0.0.1:8504");
  await writeFile(defaults, '{"port":9010}');
  assert.match(await gatewayOrigin(env), /:9010$/);
  await writeFile(path, '{"port":9011}');
  assert.match(await gatewayOrigin(env), /:9011$/);
  assert.match(await gatewayOrigin({ ...env, PORT: "9012", PI_WEB_PORT: "9013" }), /:9013$/);
  await assert.rejects(gatewayOrigin({ PI_WEB_PORT: "9000@elsewhere" }), /port/);
  process.env.PI_WEB_PORT = "9013";
  await writeFile(join(dir, "knowledge.json"), '[{"origin":"old-node","version":0,"entries":[]}]');
  assert.equal((await readConfig({}, dir)).id, "old-node");
  assert.equal((await readConfig({}, dir)).id, "old-node");
  await assert.rejects(readConfig({ allowWrite: "true" }, dir), /allowWrite/);
});

const scope = { kind: "machine" };
async function resource(peer, operation, input = {}) {
  const response = await peer.resource({ scope, operation, input });
  return JSON.parse(response.body);
}

test("installed PI WEB loads the package, companion tools, activity and gated knowledge", async t => {
  const dataDir = await setup(t);
  const app = Fastify();
  app.get("/api/machines", () => ({ machines: [
    { id: "local", kind: "local" }, { id: "gpu", kind: "remote", name: "GPU", baseUrl: "https://gpu.invalid" },
  ] }));
  process.env.PI_WEB_PORT = new URL(await serve(t, app)).port;
  const settings = { providers: [{ name: "openai", account: "Team" }, { name: "openai", account: "API" }],
    projects: { frontend: "ml" } };
  const catalog = new PiWebPluginCatalog({
    roots: [], configProvider: () => ({ plugins: { "fleet-node": { settings } } }), packageProvider: {
      listPackages: () => [{ source: process.cwd(), installedPath: process.cwd(), scope: "user" }],
    },
  });
  const snapshot = await catalog.snapshot();
  assert.deepEqual(snapshot.diagnostics, []);
  assert.deepEqual(snapshot.plugins.map(p => p.id).sort(), ["fleet-graph", "fleet-node"]);
  const runtime = await ServerPluginRuntime.activate(snapshot, {
    dataDir, safeStart: "off", logger: console, enforceRequiredTerminal: false,
  });
  t.after(() => runtime.stop());
  const contributions = runtime.pairedBackendContributions();
  assert.equal(contributions.length, 1, JSON.stringify(runtime.healthRecords()));
  const peer = contributions[0].backend;
  const { call, ctx, tools, handlers } = companion(t, peer, "uuid");
  assert.equal(Object.keys(tools).length, 17);
  const status = await call("fleet_peers", {});
  assert.equal(status.peers[0].allowWrite, false);
  assert.doesNotMatch(JSON.stringify(status), /gpu.invalid|FLEET_TEST_TOKEN/);
  await assert.rejects(call("fleet_send", { peer: "gpu", prompt: "hello" }), /disabled/);
  await assert.rejects(call("fleet_catalog", { peer: "elsewhere" }), /Unknown direct/);
  handlers.before_provider_request({ payload: "private" }, ctx);
  await setImmediate();
  const report = await resource(peer, "topology");
  assert.doesNotMatch(JSON.stringify(report), /private|gpu.invalid|FLEET_TEST_TOKEN/);
  assert.deepEqual(report.providers.filter(p => p.active), [{ name: "openai", active: true }]);
  handlers.message_end({ message: { role: "assistant" } });
  await setImmediate();
  assert.equal((await resource(peer, "topology")).providers.some(p => p.active), false);
  const note = await call("fleet_publish", { project: "ml", title: "Test", summary: "Tensor sizes" });
  assert.equal(note.sessionId, "uuid");
  assert.equal((await call("fleet_search", { project: "ml", query: "tensor" }))[0].id, note.id);
  assert.equal(await call("fleet_remove", { id: note.id }), true);
  await assert.rejects(resource(peer, "knowledge"), /unavailable/);
  const end = text => handlers.agent_end({ messages: [{ role: "assistant", content: text }] }, ctx);
  await end("Root cause was excessive batch size.");
  await end("Root cause was excessive batch size.");
  await end("Root cause was a password leak.");
  const hits = await call("fleet_search", { project: "ml", query: "root" });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].localOnly, true);
  assert.equal(hits[0].sessionId, "uuid");
  assert.equal(await call("fleet_remove", { id: hits[0].id }), true);
  ctx.sessionManager.getBranch = () => [
    { type: "message", message: { role: "assistant", content: "Root cause was excessive batch size." } },
    { type: "message", message: { role: "user", content: "My test data is personal." } },
    { type: "message", message: { role: "assistant", content: "Test passed after switching drivers." } },
    { type: "message", message: { role: "assistant", content: "Test password must stay secret." } },
  ];
  await handlers.session_start({ reason: "resume" }, ctx);
  assert.deepEqual(await call("fleet_search", { project: "ml", query: "root" }), []);
  const resumed = await call("fleet_search", { project: "ml", query: "test" });
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].summary, "Test passed after switching drivers.");
});


// Real PI WEB federation, session and paired-backend routes. Stub only the
// agent runtime and the two operators' registries. No live daemon is involved.
async function fleet(t, { bare = false, loseAck = false, rejectPrompt = false, autoExtract = true, workerOptions = {} } = {}) {
  const parentDir = await setup(t), workerDir = await setup(t);
  const remote = Fastify(), gateway = Fastify();
  const controller = new AbortController();
  t.after(() => controller.abort());
  const lifetimeSignal = controller.signal;
  const cwd = process.cwd();
  const workspace = { id: "w", projectId: "p", path: cwd, label: "main" };
  const workspaces = () => ({ projectId: "p", workspaces: [workspace] });
  const commands = [];
  let active = true;
  const session = { id: "child", cwd };
  const status = () => ({ sessionId: session.id, isStreaming: active, messageCount: active ? 1 : 2 });
  const sessions = {
    start(path) { assert.equal(path, cwd); return session; },
    list() { return [session]; },
    setSessionName(ref, name) { commands.push(["name", ref, name]); },
    setModel(ref, provider, id) { commands.push(["model", ref, provider, id]); return { ...status(), model: { provider, id } }; },
    setThinkingLevel(ref, level) { commands.push(["thinking", ref, level]); return { ...status(), thinkingLevel: level }; },
    prompt(ref, text) {
      commands.push(["prompt", ref, text]);
      if (rejectPrompt) throw new Error("Prompt rejected");
    },
    abort(ref) { commands.push(["abort", ref]); },
    status,
    messages() { return { total: 2, start: 0, messages: [
      { role: "user", content: "private question" }, { role: "assistant", content: [{ type: "text", text: "done" }] },
    ] }; },
  };
  process.env.PI_WEB_PORT = "1"; // worker has no route to the parent
  const worker = await plugin.activate({ dataDirectory: workerDir, lifetimeSignal, logger: console,
    settings: { shareKnowledge: true, autoExtract, ...workerOptions } });
  const child = companion(t, worker.peer, session.id);
  const registry = [{ id: "local", kind: "local", name: "Laptop" }];
  const registryCalls = [];
  remote.addHook("onRequest", async request => {
    assert.equal(request.headers.authorization, "Bearer fixture");
    assert.equal(request.headers["x-fixture"], "injected");
  });
  remote.get("/api/plugins", () => ({ plugins: bare ? [] : [{ id: "fleet-node", server: { state: "active", activeRevision: "rev" } }] }));
  remote.get("/api/projects", () => [{ id: "p", name: "Project" }]);
  remote.get("/api/projects/p/workspaces", workspaces);
  registerSessionRoutes(remote, sessions, {}, "/api");
  remote.register(async api => {
    registerSessionLocationRoutes(api, {
      workspaces: { knownWorkspaces: () => [{ path: cwd, projectId: "p", workspaceId: "w" }] },
      sessions: { findSession: id => id === session.id ? session : undefined },
    });
    registerPairedPluginBackendRoutes(api, { backends: child.backends });
    registerPluginBackendResourceRoutes(api, { backends: child.backends });
  }, { prefix: "/api" });
  const baseUrl = await serve(t, remote);
  gateway.get("/api/machines", () => ({ machines: registry }));
  const returned = [];
  gateway.get("/api/machines/local/sessions/parent/location", () => ({ projectId: "p", workspaceId: "w", sessionId: "parent" }));
  gateway.get("/api/machines/local/projects/p/workspaces", workspaces);
  registerSessionRoutes(gateway, {
    list() { return [{ id: "parent", cwd }]; },
    prompt(ref, text) { returned.push({ ref, text }); if (loseAck) throw new Error("Lost acknowledgement"); },
  }, {}, "/api/machines/local");
  registerMachineProxyRoutes(gateway, {
    remoteClient(id) {
      registryCalls.push(id);
      if (registry.some(m => m.id === id && !m.offline)) return new RemoteMachineClient({
        baseUrl, token: "fixture", headers: { "x-fixture": "injected" },
      });
    },
  });
  const url = await serve(t, gateway);
  process.env.PI_WEB_PORT = new URL(url).port;
  const settings = { allowWrite: ["gpu"], sync: true };
  const config = await readConfig(settings, parentDir);
  const parent = await plugin.activate({ dataDirectory: parentDir, lifetimeSignal, logger: console, settings });
  const caller = companion(t, parent.peer, "parent");
  const args = { peer: "gpu", projectId: "p", workspaceId: "w" };
  const target = { ...args, sessionId: session.id };
  assert.deepEqual((await caller.call("fleet_peers", {})).peers, []);
  registry.push({ id: "gpu", kind: "remote", name: "GPU", baseUrl });
  const gatewayPeer = { gateway: url, id: "gpu" };
  const checkReplies = async () => {
    const reloaded = await createReplies(config, parentDir, lifetimeSignal, console);
    await reloaded.cycle();
  };
  return { caller, child, parent, worker, parentDir, config, lifetimeSignal, gatewayPeer, registry, registryCalls,
    args, target, returned, commands, checkReplies, finish() { active = false; } };
}

test("gateway routes spawn, model, thinking, status, wait, result, abort and automatic notification", async t => {
  const f = await fleet(t);
  const { call } = f.caller;
  assert.deepEqual((await call("fleet_catalog", { peer: "gpu" })), [{ id: "p", name: "Project" }]);
  assert.equal((await call("fleet_peers", {})).peers[0].allowWrite, true);
  const result = await call("fleet_spawn", { ...f.args, name: "Smoke", model: "openai/gpt",
    thinkingLevel: "high", prompt: "train" });
  assert.equal(result.sessionId, "child");
  assert.equal(result.notification, "mailbox");
  assert.deepEqual(await call("fleet_catalog", f.args), [{ id: "child", name: null, modified: null, archived: false }]);
  assert.deepEqual(f.commands.map(c => c[0]), ["name", "model", "thinking", "prompt"]);
  assert.equal((await call("fleet_status", f.target)).state, "running");
  await f.checkReplies();
  assert.equal(f.returned.length, 0);
  assert.equal((await call("fleet_wait", { ...f.target, timeoutSeconds: 1 })).state, "timeout");
  const stop = new AbortController();
  stop.abort(new Error("cancelled"));
  await assert.rejects(call("fleet_wait", f.target, stop.signal), /cancelled/);
  f.finish();
  assert.equal((await call("fleet_wait", f.target)).text, "done");
  assert.equal((await call("fleet_result", f.target)).text, "done");
  await f.child.handlers.agent_end({ messages: [{ role: "assistant", content: "Tests passed with batch size 16." }] }, f.child.ctx);
  await f.checkReplies();
  await f.checkReplies();
  assert.equal(f.returned.length, 1);
  assert.equal(f.returned[0].ref.id, "parent");
  assert.match(f.returned[0].text, /Tests passed/);
  await call("fleet_send", { ...f.target, prompt: "another" });
  assert.equal((await call("fleet_abort", f.target)).aborted, true);
  assert.deepEqual(f.commands.slice(-2).map(c => c[0]), ["prompt", "abort"]);
  assert.ok(f.registryCalls.every(id => id === "gpu"));
  f.registry.pop();
  await assert.rejects(call("fleet_status", f.target), /Unknown direct/);
});

test("explicit replies win once and only the originator can receive them", async t => {
  const f = await fleet(t);
  await assert.rejects(f.child.call("fleet_reply", { text: "unexpected" }), /No Fleet assignment/);
  await f.caller.call("fleet_spawn", { ...f.args, prompt: "run" });
  await f.child.call("fleet_reply", { text: "manual reply" });
  await assert.rejects(f.child.call("fleet_reply", { text: "repeat" }), /already submitted/);
  await f.child.handlers.agent_end({ messages: [{ role: "assistant", content: "ignored" }] }, f.child.ctx);
  await f.checkReplies();
  assert.equal(f.returned.length, 1);
  assert.match(f.returned[0].text, /manual reply/);
});

test("without the companion the parent polls through its gateway and never replays an uncertain POST", async t => {
  const f = await fleet(t, { bare: true, loseAck: true });
  const result = await f.caller.call("fleet_spawn", { ...f.args, prompt: "train" });
  assert.equal(result.notification, "poll");
  f.finish();
  await f.checkReplies();
  await f.checkReplies();
  assert.equal(f.returned.length, 1);
  assert.match(f.returned[0].text, /done/);
  assert.doesNotMatch(f.returned[0].text, /private question/);
});

test("an unconfirmed spawn cannot return a later unrelated answer to its caller", async t => {
  const f = await fleet(t, { rejectPrompt: true });
  await assert.rejects(f.caller.call("fleet_spawn", { ...f.args, prompt: "train" }), /prompt unconfirmed.*child/);
  f.finish();
  await f.child.handlers.agent_end({ messages: [{ role: "assistant", content: "Unrelated answer." }] }, f.child.ctx);
  await f.checkReplies();
  assert.deepEqual(f.returned, []);
  assert.equal(f.commands.length, 1);
});

test("notify false and autoExtract false suppress callbacks and local indexing", async t => {
  const f = await fleet(t, { autoExtract: false });
  await f.caller.call("fleet_spawn", { ...f.args, prompt: "train", notify: false });
  await f.child.handlers.agent_end({ messages: [{ role: "assistant", content: "Test failed due to missing GPU." }] }, f.child.ctx);
  f.finish();
  await f.checkReplies();
  assert.deepEqual(f.returned, []);
  assert.deepEqual(await f.child.call("fleet_search", { project: "frontend", query: "failed" }), []);
  await assert.rejects(f.child.call("fleet_reply", { text: "not bound" }), /No Fleet assignment/);
});

test("automatic findings stay private, registry-based snapshots sync, relay and withdraw", async t => {
  const f = await fleet(t);
  const origin = (await resource(f.worker.peer, "identity")).id;
  const topology = await resource(f.parent.peer, "topology");
  assert.deepEqual(topology.peers, [{ id: origin, machineId: "gpu", name: "GPU" }]);
  await f.child.handlers.agent_end({ messages: [{ role: "assistant", content: "The test failed because CUDA was missing." }] }, f.child.ctx);
  assert.equal((await resource(f.worker.peer, "knowledge")).entries.length, 0);
  const note = await f.child.call("fleet_publish", { title: "GPU", project: "ml", summary: "Reduce batch size" });
  const search = { project: "ml", query: "batch" };
  const directory = await setup(t);
  const opts = { origin: "offline", directory };
  const version = await pull(f.gatewayPeer, createKnowledge(opts));
  assert.equal((await createKnowledge(opts).search(search))[0].id, note.id);
  assert.equal(await pull(f.gatewayPeer, createKnowledge(opts), version), version);
  const relay = await plugin.activate({ dataDirectory: await setup(t), lifetimeSignal: f.lifetimeSignal,
    logger: console, settings: { sync: true, forwardOrigins: [origin] } });
  relay.start();
  for (let i = 0; i < 100; i++) {
    const result = await relay.peer.request({ scope, operation: "status", input: {} });
    if (result.peers[0].sync === "synced") break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal((await resource(relay.peer, "knowledge", { origin })).entries[0].id, note.id);
  await assert.rejects(resource(relay.peer, "knowledge", { origin: "unknown" }), /unavailable/);
  await f.child.call("fleet_remove", { id: note.id });
  await pull(f.gatewayPeer, createKnowledge(opts), version);
  assert.deepEqual(await createKnowledge(opts).search(search), []);
});

test("graph restores offline identity after restart and rejects a retargeted registry entry", async t => {
  const f = await fleet(t);
  const known = (await resource(f.parent.peer, "topology")).peers[0];
  const coldStart = async () => {
    const node = await plugin.activate({ dataDirectory: f.parentDir, lifetimeSignal: f.lifetimeSignal,
      logger: console, settings: {} });
    return (await resource(node.peer, "topology")).peers[0];
  };
  const entry = f.registry[1];
  // Simulate an unreachable peer while preserving its registry entry.
  f.registryCalls.length = 0;
  entry.offline = true;
  assert.deepEqual(await coldStart(), known);
  assert.ok(f.registryCalls.length);
  entry.baseUrl = "http://different.invalid";
  assert.notEqual((await coldStart()).id, known.id);
});

test("repository identity ignores credentials, transport, local names and paths", () => {
  const key = repositoryKey("git@example.com:org/front.git");
  assert.match(key, /^repo-[a-f0-9]{32}$/);
  assert.equal(key, repositoryKey("ssh://git@example.com:22/org/front.git"));
  assert.equal(key, repositoryKey("https://user:fixture@EXAMPLE.com/org/front/?ref=private"));
  assert.notEqual(key, repositoryKey("https://example.com/org/back"));
  assert.notEqual(key, repositoryKey("https://elsewhere.org/org/front"));
  assert.equal(repositoryKey("file:///private/project"), undefined);
  assert.equal(repositoryKey("C:\\local\\repo"), undefined);
});

test("real Git metadata unifies renamed clones and unrelated same-name folders stay separate", async t => {
  const f = await fleet(t);
  const clients = [f.caller, f.child];
  const dirs = [await setup(t), await setup(t)];
  const remotes = ["https://server.example/org/vision.git", "git@server.example:org/vision.git"];
  const keys = [];
  for (const [i, client] of clients.entries()) {
    client.ctx.cwd = join(dirs[i], "checkout-" + i);
    const dir = join(client.ctx.cwd, ".git");
    await mkdir(join(dir, "objects"), { recursive: true });
    await mkdir(join(dir, "refs"));
    await writeFile(join(dir, "HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(dir, "config"), '[remote "origin"]\n  url = ' + remotes[i] + "\n");
    const result = await client.call("fleet_project", {});
    assert.equal(result.scope, "repository");
    assert.doesNotMatch(JSON.stringify(result), /server.example|checkout-/);
    keys.push(result.project);
  }
  assert.equal(keys[0], keys[1]);
  for (const [i, client] of clients.entries()) {
    client.ctx.cwd = join(dirs[i], "unrelated");
    await mkdir(client.ctx.cwd);
  }
  assert.notEqual((await f.caller.call("fleet_project", {})).project, (await f.child.call("fleet_project", {})).project);
});

test("independent local project names link to one offline index with exact source navigation", async t => {
  const f = await fleet(t);
  f.child.ctx.cwd = join(tmpdir(), "service");
  const frontend = await f.caller.call("fleet_project", { linkTo: "vision" });
  const gpu = await f.child.call("fleet_project", { linkTo: "vision" });
  assert.notEqual(gpu.key, frontend.key);
  assert.equal(gpu.project, frontend.project);
  const local = await f.caller.call("fleet_publish", { title: "UI", summary: "Show batch progress" });
  const card = await f.child.call("fleet_publish", { title: "GPU", summary: "Batch 8 succeeded" });
  assert.equal(card.origin, gpu.origin);
  assert.equal(card.sessionId, "child");
  await assert.rejects(f.child.call("fleet_publish", { title: "GPU", summary: "x".repeat(401) }), /Invalid knowledge/);
  const reader = await plugin.activate({ dataDirectory: f.parentDir, lifetimeSignal: f.lifetimeSignal,
    logger: console, settings: { sync: true } });
  reader.start();
  const client = companion(t, reader.peer, "reopened");
  for (let i = 0; i < 80; i++) {
    if ((await client.call("fleet_peers", {})).peers[0].sync === "synced") break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const hits = await client.call("fleet_search", { query: "batch" });
  assert.equal(hits.length, 2);
  assert.ok(hits.some(hit => hit.id === local.id));
  const { origin, sessionId, id } = hits.find(hit => hit.id === card.id);
  const ref = { origin, sessionId, id };
  assert.ok((await client.call("fleet_project", {})).knownProjects.includes("vision"));
  client.ctx.modelRegistry = { async complete(_model, context) {
    const prompt = JSON.stringify(context);
    assert.match(prompt, /Show batch progress/);
    assert.match(prompt, /Batch 8 succeeded/);
    assert.doesNotMatch(prompt, /private question/);
    return { role: "assistant", content: JSON.stringify({ summary: "Track GPU batches in the UI [1] [2]", conflicts: [] }) };
  } };
  const wiki = await client.call("fleet_wiki", { topic: "batch", refresh: true });
  assert.equal(new Set(wiki.refs.map(r => r.origin)).size, 2);
  assert.ok(wiki.refs.some(r => r.id === ref.id && r.sessionId === ref.sessionId));
  const location = await client.call("fleet_source", ref);
  assert.deepEqual(location, { ...ref, peer: "gpu", projectId: "p", workspaceId: "w", state: "located" });
  const page = await client.call("fleet_source", { ...ref, query: "DONE" });
  assert.deepEqual(page.excerpts, [{ index: 1, text: "done" }]);
  assert.doesNotMatch(JSON.stringify(page), /private question/);
  await assert.rejects(client.call("fleet_source", { ...ref, sessionId: "other" }), /missing or withdrawn/);
  f.registry.push({ id: "another", kind: "remote", name: "Second alias" });
  await assert.rejects(client.call("fleet_source", ref), /Ambiguous source/);
  f.registry.pop();
  f.registry.pop();
  assert.equal((await client.call("fleet_source", ref)).state, "unavailable");
  assert.equal((await client.call("fleet_search", { query: "batch" })).length, 2);
  await client.call("fleet_project", { unlink: true });
  assert.deepEqual(await client.call("fleet_search", { query: "batch" }), []);
});

test("compact model JSON arrays use the same bounds and sensitive text checks as wrapped cards", async () => {
  const card = { title: "Test", summary: "GPU batch size 8 passed", kind: "finding" };
  const decode = payload => distill({ model: {}, modelRegistry: {
    complete: async () => ({role:"assistant", content:"\x60\x60\x60json\n"+JSON.stringify(payload)+"\n\x60\x60\x60"}),
  } }, {}, [card.summary], AbortSignal.timeout(1000));
  assert.deepEqual(await decode([card]), await decode({cards:[card]}));
  for (const bad of [[null], [card,card,card,card], [{...card,summary:"password is private"}],
    [{...card,title:"x".repeat(97)}], [{...card,kind:"unknown"}]]) await assert.rejects(decode(bad));
});

test("Pi model extracts filtered local cards and recalls only relevant context on opt-in", async t => {
  const f = await fleet(t, { workerOptions: { knowledgeModel: "provider/small", autoDistill: true, autoRecall: true } });
  const { ctx, handlers, call } = f.child;
  const prompts = [];
  ctx.modelRegistry = {
    find(provider, id) { return { provider, id }; },
    async complete(model, context, opts) {
      assert.deepEqual(model, { provider: "provider", id: "small" });
      assert.ok(opts.signal);
      prompts.push(JSON.stringify(context));
      return { role: "assistant", content: JSON.stringify({ cards: [
        { title: "CUDA", summary: "Validate the driver before training.", kind: "procedure" },
      ] }) };
    },
  };
  ctx.sessionManager.getBranch = () => [
    { type: "message", message: { role: "user", content: "private input" } },
    { type: "message", message: { role: "assistant", content: "password is sensitive" } },
    { type: "message", message: { role: "assistant", content: "Verify CUDA version." } },
  ];
  const [card] = await call("fleet_distill", {});
  assert.equal(card.localOnly, true);
  assert.equal(card.sessionId, "child");
  assert.match(prompts[0], /Verify CUDA/);
  assert.doesNotMatch(prompts[0], /sensitive|private input/);
  await handlers.agent_end({ messages: [{ role: "assistant", content: "Verify CUDA version." }] }, ctx);
  assert.equal(prompts.length, 2);
  assert.equal((await call("fleet_search", { query: "CUDA" })).length, 1);
  assert.deepEqual((await resource(f.worker.peer, "knowledge")).entries, []);
  const other = companion(t, f.worker.peer, "reviewer");
  const approved = await other.call("fleet_promote", { id: card.id });
  assert.equal((await other.call("fleet_promote", { id: card.id })).id, approved.id);
  assert.deepEqual((await call("fleet_search", { query: "CUDA" })).map(row => row.id), [approved.id]);
  assert.equal(approved.sessionId, "child");
  assert.equal(approved.origin, card.origin);
  assert.equal(approved.summary, card.summary);
  assert.equal((await resource(f.worker.peer, "knowledge")).entries.length, 1);
  await assert.rejects(other.call("fleet_promote", { id: approved.id }), /unavailable/);
  const recall = await handlers.before_agent_start({ prompt: "CUDA driver" }, ctx);
  assert.match(recall.message.content, /Validate the driver/);
  assert.match(recall.message.content, /child/);
  assert.equal(await handlers.before_agent_start({ prompt: "unrelated" }, ctx), undefined);
  ctx.modelRegistry.complete = async () => ({ role: "assistant", content: "invalid" });
  await handlers.agent_end({ messages: [{ role: "assistant", content: "Tests passed with batch size 16." }] }, ctx);
  assert.equal((await call("fleet_search", { query: "passed" }))[0].localOnly, true);
});

test("wiki persists synthesis, rejects invalid citations and invalidates withdrawn evidence", async t => {
  const f = await fleet(t);
  const { ctx, call, handlers } = f.caller;
  const a = await call("fleet_publish", { title: "GPU", summary: "Batch 8 succeeded" });
  await call("fleet_publish", { title: "GPU", summary: "Batch 8 failed" });
  assert.equal(await handlers.before_agent_start({ prompt: "GPU" }, ctx), undefined);
  let citation = "[9]";
  ctx.modelRegistry = { async complete(_model, context) {
    const prompt = JSON.stringify(context);
    assert.match(prompt, /succeeded/);
    assert.match(prompt, /failed/);
    assert.doesNotMatch(prompt, /sessionId/);
    return { role: "assistant", content: JSON.stringify({
      summary: "GPU behavior varies " + citation, conflicts: ["Batch size depends on hardware [1] [2]"],
    }) };
  } };
  const query = { topic: "GPU" };
  assert.equal((await call("fleet_wiki", query)).state, "missing");
  await assert.rejects(call("fleet_wiki", { ...query, refresh: true }), /Invalid wiki citation/);
  citation = "[1] [2]";
  const page = await call("fleet_wiki", { ...query, refresh: true });
  assert.deepEqual((await call("fleet_wiki", {})).topics.map(t => t.topic), ["GPU"]);
  assert.equal(page.refs.length, 2);
  assert.equal(page.refs[0].sessionId, "parent");
  assert.equal(page.refs[0].origin, a.origin);
  assert.equal(page.conflicts.length, 1);
  const second = await call("fleet_wiki", { topic: "batch", refresh: true });
  assert.deepEqual(second.related, ["GPU"]);
  const reader = await plugin.activate({ dataDirectory: f.parentDir, lifetimeSignal: f.lifetimeSignal, logger: console, settings: {} });
  const client = companion(t, reader.peer, "reopened");
  assert.equal((await client.call("fleet_wiki", query)).summary, page.summary);
  await client.call("fleet_remove", { id: a.id });
  const stale = await client.call("fleet_wiki", query);
  assert.equal(stale.state, "stale");
  assert.equal(stale.summary, undefined);
});

test("browser merges directed topology, active accounts and offline peers without crawling them", async t => {
  const machines = [
    { id: "local", name: "Studio" }, { id: "x", name: "Remote" }, { id: "off", name: "Offline" },
  ];
  const paths = [];
  t.mock.method(globalThis, "fetch", async path => {
    paths.push(path);
    if (path === "./api/machines") return Response.json({ machines });
    const local = path.includes("/local/");
    if (path.endsWith("/health")) return Response.json(path.includes("/off/") ? { status: "offline" } : { ok: true });
    if (path.endsWith("/plugins")) return Response.json({ plugins: [
      { id: "fleet-node", server: { state: "active", activeRevision: "abc" } },
    ] });
    if (path.endsWith("/models")) return Response.json({ models: [{ provider: "a" }, { provider: "a" }] });
    if (path.includes("/resources/topology?")) return Response.json({
      id: local ? "studio" : "gpu",
      peers: local ? [{ id: "batch", machineId: "off", name: "Batch" }] : [
        { id: "studio", name: "Studio" }, { id: "edge", name: "Edge" }, { id: "batch", name: "Batch" },
      ],
      providers: local ? [] : [{ name: "a", account: "API", active: true }],
    });
    throw new Error("Unexpected request");
  });
  const load = () => loadFleet({ machine: machines[1] }, new AbortController().signal);
  const fleet = await load();
  assert.equal(fleet.center, "x");
  assert.deepEqual(fleet.nodes.find(n => n.id === "x").providers, [{ name: "a", account: "API", active: true }]);
  assert.equal(fleet.nodes.find(n => n.id === "off").status, "offline");
  assert.equal(fleet.nodes.find(n => n.id === "peer:edge").status, "unknown");
  assert.deepEqual(fleet.edges.map(e => e.from + ">" + e.to).sort(),
    ["local>off", "local>x", "x>local", "x>off", "x>peer:edge"]);
  await load();
  assert.equal(paths.filter(p => p.endsWith("/models")).length, 2);
  assert.ok(paths.every(p => p.startsWith("./api/machines") && !p.includes("edge")));
});
