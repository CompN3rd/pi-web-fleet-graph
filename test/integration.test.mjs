import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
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
import { graphIdentities } from "../server/graph-identities.mjs";
import plugin, { backgroundSync } from "../server/index.mjs";
import { createKnowledge } from "../server/knowledge.mjs";
import { loadFleet, saveProviderLabel } from "../dist/browser/fleet.js";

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

test("gateway follows PI WEB port precedence and a new UUID survives restart", async t => {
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
  const first = await readConfig({}, dir);
  assert.equal(first.gateway, "http://127.0.0.1:9013");
  assert.equal((await readConfig({ gatewayHost: "web" }, dir)).gateway, "http://web:9013");
  for (const gatewayHost of ["web.example", "web:8504", "web@other", "0.0.0.0", null, ["web"]])
    await assert.rejects(readConfig({ gatewayHost }, dir), /gatewayHost/);
  assert.match(first.id, /^[a-f0-9-]{36}$/);
  assert.equal((await readConfig({}, dir)).id, first.id);
  assert.notEqual((await readConfig({}, await setup(t))).id, first.id);
  await assert.rejects(readConfig({ syncOrigins: { gpu: [first.id] } }, dir), /syncOrigins/);
  await assert.rejects(readConfig({ forwardOrigins: [first.id] }, dir), /cannot relay/);
});

const scope = { kind: "machine" };
async function resource(peer, operation, input = {}) {
  const response = await peer.resource({ scope, operation, input });
  return JSON.parse(response.body);
}

test("installed PI WEB loads the package, companion tools, activity and shared knowledge", async t => {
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
  for (const tool of Object.values(tools)) assert.doesNotMatch(tool.description, /approval|user-approved/i);
  const status = await call("fleet_peers", {});
  assert.equal(status.peers[0].peer, null);
  assert.doesNotMatch(JSON.stringify(status), /gpu.invalid|FLEET_TEST_TOKEN/);
  await assert.rejects(call("fleet_send", { peer: "gpu", prompt: "hello" }), /Unknown direct/);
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
  assert.deepEqual((await resource(peer, "knowledge")).entries, []);
  const end = text => handlers.agent_end({ messages: [{ role: "assistant", content: text }] }, ctx);
  await end("Root cause was excessive batch size.");
  await end("Root cause was excessive batch size.");
  await end("Root cause was a password leak.");
  const hits = await call("fleet_search", { project: "ml", query: "root" });
  assert.equal(hits.length, 1);
  assert.equal((await resource(peer, "knowledge")).entries[0].id, hits[0].id);
  assert.equal(hits[0].sessionId, "uuid");
  assert.equal(await call("fleet_remove", { id: hits[0].id }), true);
  ctx.sessionManager.getBranch = () => [
    { type: "message", message: { role: "assistant", content: "Root cause was excessive batch size." } },
    { type: "message", message: { role: "user", content: "My test data is personal." } },
    { type: "message", message: { role: "assistant", content: "Test passed after switching drivers." } },
    { type: "message", message: { role: "assistant", content: "Tests passed for release.\u2028All checks succeeded." } },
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
async function fleet(t, { bare = false, loseAck = false, rejectPrompt = false, workerOptions = {} } = {}) {
  const parentDir = await setup(t), workerDir = await setup(t);
  const remote = Fastify(), gateway = Fastify();
  const controller = new AbortController();
  t.after(() => controller.abort());
  const lifetimeSignal = controller.signal;
  const cwd = process.cwd();
  const workspace = { id: "w", projectId: "p", path: cwd, label: "main" };
  let beforeWorkspace, afterModel, override;
  const workspaces = () => {
    beforeWorkspace?.();
    return { projectId: "p", workspaces: [workspace] };
  };
  const commands = [];
  let active = true;
  const session = { id: "child", cwd };
  const status = () => ({ sessionId: session.id, isStreaming: active, messageCount: active ? 1 : 2 });
  const sessions = {
    start(path) { assert.equal(path, cwd); return session; },
    list() { return [session]; },
    setSessionName(ref, name) { commands.push(["name", ref, name]); },
    setModel(ref, provider, id) {
      commands.push(["model", ref, provider, id]);
      afterModel?.();
      return { ...status(), model: { provider, id } };
    },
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
    settings: workerOptions });
  const child = companion(t, { ...worker.peer, resource(request) {
    if (override && request.operation === "identity") {
      const body = Buffer.from(JSON.stringify({ id: override }));
      return { body, contentType: "application/json", contentLength: body.length };
    }
    return worker.peer.resource(request);
  } }, session.id);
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
    registerPairedPluginBackendRoutes(api, { backends: child.backends, onWorkspacesMutated() {} });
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
  const origin = (await resource(worker.peer, "identity")).id;
  const settings = {};
  const config = await readConfig(settings, parentDir);
  const parent = await plugin.activate({ dataDirectory: parentDir, lifetimeSignal, logger: console, settings });
  const caller = companion(t, parent.peer, "parent");
  // These scenarios require a terminal receipt even on slow fixture storage.
  const invoke = caller.call;
  caller.call = async (name, args, signal) => {
    const result = await invoke(name, args, signal);
    if (name !== "fleet_spawn" || result.state !== "running") return result;
    await parent.dispose(); // drain the fixture's background jobs
    return invoke(name, args, signal); // read the same receipt, including terminal tool errors
  };
  assert.deepEqual((await caller.call("fleet_peers", {})).peers, []);
  registry.push({ id: "gpu", kind: "remote", name: "GPU", baseUrl });
  const peer = bare ? (await caller.call("fleet_peers", {})).peers[0].peer : origin;
  const args = { peer, projectId: "p", workspaceId: "w" };
  const target = { ...args, sessionId: session.id };
  const checkReplies = async () => {
    const reloaded = await createReplies(config, parentDir, lifetimeSignal, console);
    await reloaded.cycle();
  };
  const reopenParent = (settings = {}) => plugin.activate({ dataDirectory: parentDir, lifetimeSignal, logger: console, settings });
  return { url, caller, child, parent, worker, parentDir, config, lifetimeSignal, registry, registryCalls,
    args, target, returned, commands, checkReplies, reopenParent,
    setIdentity(value) { override = value; }, onWorkspace(fn) { beforeWorkspace = fn; },
    onModel(fn) { afterModel = fn; }, finish() { active = false; } };
}

test("real host callbacks return progress while seven fresh slow inventories outlast the 10s deadline", async t => {
  const dataDirectory = await setup(t);
  const lifetime = new AbortController();
  const node = await plugin.activate({ dataDirectory, lifetimeSignal: lifetime.signal, settings: {}, logger: console });
  const { call } = companion(t, node.peer, "parent");
  const peer = randomUUID(), cwd = process.cwd();
  let scans = 0;
  const posts = [];
  t.mock.method(globalThis, "fetch", async (url, { method, signal }) => {
    const path = new URL(url).pathname;
    if (path === "/api/machines") {
      scans++;
      return Response.json({ machines: ["target", "slow"].map(id => ({ id, kind: "remote", baseUrl: "https://" + id + ".invalid" })) });
    }
    if (path.endsWith("/slow/plugins")) {
      await sleep(1700, undefined, { signal });
      return Response.json({ plugins: [] });
    }
    if (path.endsWith("/plugins")) return Response.json({ plugins: [
      { id: "fleet-node", server: { state: "active", activeRevision: "rev" } },
    ] });
    if (path.endsWith("/identity")) return Response.json({ id: peer });
    if (path.endsWith("/workspaces")) return Response.json({ projectId: "p", workspaces: [{ id: "w", projectId: "p", path: cwd }] });
    assert.equal(method, "POST");
    const action = path.split("/").at(-1);
    posts.push(action);
    if (action === "sessions") return Response.json({ id: "child", cwd });
    if (action === "model") return Response.json({ sessionId: "child", model: { provider: "lab", id: "test" } });
    if (action === "thinking-level") return Response.json({ sessionId: "child", thinkingLevel: "high" });
    return Response.json(action === "bind" ? true : { accepted: true });
  });
  const input = { peer, projectId: "p", workspaceId: "w", name: "Example", prompt: "Check", model: "lab/test", thinkingLevel: "high" };
  const start = Date.now();
  const receipt = await call("fleet_spawn", input);
  assert.equal(receipt.state, "running");
  const { requestId } = receipt;
  const status = () => call("fleet_spawn_status", { requestId });
  assert.equal((await status()).state, "running");
  await node.dispose();
  assert.ok(Date.now() - start > 10000);
  assert.equal((await status()).notification, "mailbox");
  assert.equal((await call("fleet_spawn", input)).sessionId, "child");
  assert.equal(scans, 7);
  assert.deepEqual(posts, ["sessions", "name", "model", "thinking-level", "bind", "prompt"]);
  lifetime.abort();
});

test("gateway routes spawn, model, thinking, status, wait, result, abort and automatic notification", async t => {
  const f = await fleet(t);
  const { call } = f.caller;
  await assert.rejects(call("fleet_catalog", { peer: "gpu" }), /Unknown direct/);
  assert.deepEqual((await call("fleet_catalog", { peer: f.args.peer })), [{ id: "p", name: "Project" }]);
  assert.equal((await call("fleet_peers", {})).peers[0].peer, f.args.peer);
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
  const restarted = companion(t, (await f.reopenParent()).peer, "parent");
  const recovered = await restarted.call("fleet_spawn_status", { requestId: result.requestId });
  assert.equal(recovered.delivery, "delivered");
  assert.equal(recovered.sessionId, "child");
  await call("fleet_send", { ...f.target, prompt: "another" });
  assert.equal((await call("fleet_abort", f.target)).aborted, true);
  assert.deepEqual(f.commands.slice(-2).map(c => c[0]), ["prompt", "abort"]);
  assert.ok(f.registryCalls.every(id => id === "gpu"));
  f.registry.pop();
  await assert.rejects(call("fleet_status", f.target), /Unknown direct/);
});

test("pending notifications follow the writer across gateway replacement, respect route removal and refuse clones", async t => {
  const f = await fleet(t);
  const { call } = f.caller;
  const [before] = (await call("fleet_peers", {})).peers;
  assert.equal(before.peer, before.origin);
  const job = await call("fleet_spawn", { ...f.args, peer: before.peer, prompt: "run" });
  assert.equal(job.origin, before.origin);
  await f.child.call("fleet_reply", { text: "original worker" });
  const entry = f.registry[1];
  entry.name = "renamed";
  entry.baseUrl = "http://changed.invalid";
  entry.id = "new-id";
  entry.offline = true;
  await f.checkReplies();
  assert.equal(f.returned.length, 0);
  entry.offline = false;
  const after = (await call("fleet_peers", {})).peers[0];
  assert.equal(after.peer, before.peer);
  assert.equal(after.machineId, "new-id");
  assert.equal((await call("fleet_status", f.target)).state, "running");
  await assert.rejects(call("fleet_status", { ...f.target, peer: entry.id }), /Unknown direct/);
  const clone = { ...entry, id: "clone", baseUrl: "http://clone.invalid" };
  f.registry.push(clone);
  assert.ok((await call("fleet_peers", {})).peers.every(p =>
    !p.peer && p.sync === "off" && p.identity === "conflict"));
  await assert.rejects(call("fleet_abort", { ...f.target, peer: before.peer }), /Unknown direct|ambiguous/);
  clone.offline = true;
  await f.checkReplies();
  assert.deepEqual(f.returned, []);
  f.registry.pop();
  f.registry.pop();
  await f.checkReplies();
  assert.deepEqual(f.returned, []);
  f.registry.push(entry);
  await f.checkReplies();
  await f.checkReplies();
  assert.equal(f.returned.length, 1);
  assert.match(f.returned[0].text, /original worker/);
  assert.ok(f.returned[0].text.includes(before.peer));
  assert.deepEqual(f.commands.map(c => c[0]), ["prompt"]);
});

test("a replacement on the same address never receives an old job or implicit writes", async t => {
  const f = await fleet(t);
  const { call } = f.caller;
  const job = await call("fleet_spawn", { ...f.args, prompt: "run" });
  await f.child.call("fleet_reply", { text: "held" });
  f.setIdentity(randomUUID());
  const [other] = (await call("fleet_peers", {})).peers;
  assert.equal(other.identity, "changed");
  assert.equal(other.peer, null);
  assert.equal(other.sync, "off");
  await assert.rejects(call("fleet_send", { ...f.target, prompt: "wrong" }), /Unknown direct/);
  await assert.rejects(call("fleet_abort", { ...f.target, peer: job.peer }), /Unknown direct/);
  await f.checkReplies();
  assert.deepEqual(f.returned, []);
  f.registry[1].id = "replacement";
  const restarted = await f.reopenParent();
  const client = companion(t, restarted.peer, "parent");
  const [replacement] = (await client.call("fleet_peers", {})).peers;
  assert.equal(replacement.peer, null);
  assert.equal(replacement.sync, "off");
  assert.deepEqual(f.commands.map(c => c[0]), ["prompt"]);
  f.setIdentity(undefined);
  await f.checkReplies();
  assert.equal(f.returned.length, 1);
});

test("a route changing during workspace lookup cannot receive a prompt", async t => {
  const f = await fleet(t);
  f.onWorkspace(() => f.setIdentity(randomUUID()));
  await assert.rejects(f.caller.call("fleet_send", { ...f.target, prompt: "private" }), /unconfirmed/);
  assert.deepEqual(f.commands, []);
});

test("replacement after model selection blocks thinking, binding and prompt with a recoverable session ID", async t => {
  const f = await fleet(t);
  f.onModel(() => f.setIdentity(randomUUID()));
  await assert.rejects(f.caller.call("fleet_spawn", { ...f.args, model: "lab/example", thinkingLevel: "high",
    prompt: "private" }), /thinking level unconfirmed.*child/);
  const [receipt] = await f.caller.call("fleet_spawn_status", {});
  assert.equal(receipt.sessionId, "child");
  assert.equal(receipt.stage, "thinking");
  assert.equal(receipt.state, "failed");
  assert.equal(receipt.notification, "not-armed");
  assert.deepEqual(f.commands.map(c => c[0]), ["model"]);
});

test("a duplicate local origin is never a direct target", async t => {
  const f = await fleet(t);
  f.setIdentity(f.config.id);
  const [peer] = (await f.caller.call("fleet_peers", {})).peers;
  assert.equal(peer.identity, "conflict");
  assert.equal(peer.peer, null);
  assert.equal(peer.origin, f.config.id);
  assert.equal(peer.sync, "off");
  await assert.rejects(f.caller.call("fleet_spawn", { ...f.args, peer: f.config.id, prompt: "private" }), /ambiguous/);
  assert.deepEqual(f.commands, []);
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

test("escaped reply text stays within the prompt byte limit and carries a truncation marker", async t => {
  const f = await fleet(t);
  const job = await f.caller.call("fleet_spawn", { ...f.args, prompt: "run" });
  const text = "\x1b".repeat(15998) + "ok";
  await f.child.call("fleet_reply", { text });
  await f.checkReplies();
  assert.equal(f.returned.length, 1);
  const message = f.returned[0].text;
  assert.ok(Buffer.byteLength(message) <= 65536);
  const result = JSON.parse(message.split("\n")[1]);
  assert.equal(result.requestId, job.requestId);
  assert.equal(result.truncated, true);
  assert.ok(result.text.length && text.startsWith(result.text));
});

test("mailboxes require this worker's exact origin for registration and lookup", async t => {
  const f = await fleet(t);
  const slot = { sessionId: "child", ticket: randomUUID() };
  const bind = input => f.worker.peer.request({ scope, operation: "bind", input });
  await assert.rejects(bind(slot), /Wrong assignment origin/);
  await assert.rejects(bind({ ...slot, origin: randomUUID() }), /Wrong assignment origin/);
  const expected = { ...slot, origin: f.args.peer };
  assert.equal(await bind(expected), true);
  await assert.rejects(resource(f.worker.peer, "reply", slot), /Wrong assignment origin/);
  assert.equal((await resource(f.worker.peer, "reply", expected)).state, "pending");
});

test("a UUID-shaped registry slot never acts as a writer", async t => {
  const f = await fleet(t);
  const slot = randomUUID();
  f.registry[1].id = slot;
  const node = await f.reopenParent();
  const { call } = companion(t, node.peer, "parent");
  const [current] = (await call("fleet_peers", {})).peers;
  assert.equal(current.machineId, slot);
  assert.equal(current.peer, f.args.peer);
  assert.equal(current.sync, "pending");
  await assert.rejects(call("fleet_catalog", { peer: slot }), /Unknown direct/);
  assert.equal((await call("fleet_status", f.target)).state, "running");
  assert.deepEqual(f.commands, []);
});

test("a changed identity cannot replace the original writer after restart", async t => {
  const f = await fleet(t);
  const slot = f.registry[1];
  const previous = (await f.caller.call("fleet_peers", {})).peers[0].origin;
  const forwarded = randomUUID();
  const restart = async settings => {
    const node = await f.reopenParent(settings);
    return (await node.peer.request({ scope, operation: "status" })).peers[0];
  };
  slot.offline = true;
  const settings = { syncOrigins: { [previous]: [forwarded] } };
  const last = await restart(settings);
  assert.equal(last.lastKnown, previous);
  assert.equal(last.peer, null);
  slot.offline = false;
  f.setIdentity(randomUUID());
  const changed = await restart(settings);
  assert.equal(changed.identity, "changed");
  assert.equal(changed.peer, null);
  assert.equal(changed.sync, "off");
  f.setIdentity(undefined);
  const restored = await restart({});
  assert.equal(restored.peer, previous);
  assert.equal(restored.sync, "pending");
  const data = await readFile(join(f.parentDir, "fleet-identities.json"), "utf8");
  assert.ok(!data.includes(slot.baseUrl) && !data.includes(slot.name));
});

test("the address fingerprint blocks a new ID with a different origin", async t => {
  const f = await fleet(t);
  const old = (await f.caller.call("fleet_peers", {})).peers[0];
  f.registry[1].id = "foreign-slot";
  f.setIdentity(randomUUID());
  const node = await f.reopenParent();
  const { call } = companion(t, node.peer, "reopened");
  const [replacement] = (await call("fleet_peers", {})).peers;
  assert.equal(replacement.identity, "changed");
  assert.equal(replacement.peer, null);
  assert.equal(replacement.sync, "off");
  await assert.rejects(call("fleet_abort", { ...f.target, peer: old.peer }), /Unknown direct/);
  await assert.rejects(call("fleet_abort", { ...f.target, peer: replacement.origin }), /changed/);
  assert.deepEqual(f.commands, []);
});

test("identity history from a different owner fails closed", async t => {
  const f = await fleet(t);
  await f.caller.call("fleet_peers", {});
  const path = join(f.parentDir, "fleet-identities.json");
  const broken = JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), owner: "foreign" });
  await writeFile(path, broken);
  await assert.rejects(f.reopenParent(), /origin mismatch/);
  assert.equal(await readFile(path, "utf8"), broken);
});

test("ambiguous bare registrations cannot bypass conflict handling", async t => {
  const f = await fleet(t, { bare: true });
  f.registry.push({ ...f.registry[1], id: "another" });
  assert.ok((await f.caller.call("fleet_peers", {})).peers.every(p => p.identity === "conflict" && !p.peer));
  await assert.rejects(f.caller.call("fleet_abort", f.target), /ambiguous/);
  assert.deepEqual(f.commands, []);
});

test("bare jobs stay on the original gateway slot and address", async t => {
  const f = await fleet(t, { bare: true });
  await f.caller.call("fleet_spawn", { ...f.args, prompt: "run" });
  f.finish();
  f.registry[1].baseUrl = "http://replacement.invalid";
  await f.checkReplies();
  assert.deepEqual(f.returned, []);
  await assert.rejects(f.caller.call("fleet_abort", f.target), /Unknown direct/);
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
  const restarted = companion(t, (await f.reopenParent()).peer, "parent");
  const [job] = await restarted.call("fleet_spawn_status", {});
  assert.equal(job.delivery, "unconfirmed");
  assert.equal(job.accepted, true);
});

test("cancel after durable notification claim but before dispatch restores pending despite legacy cleanup failure", async t => {
  const f = await fleet(t, { bare: true });
  const receipt = await f.caller.call("fleet_spawn", { ...f.args, prompt: "train" });
  f.finish();
  await writeFile(join(f.parentDir, "replies.json"), JSON.stringify([{ kind: "out", expires: 1 }]));
  await mkdir(join(f.parentDir, "replies.json.tmp"));
  const lifetime = new AbortController();
  const replies = await createReplies(f.config, f.parentDir, lifetime.signal, console);
  const claim = replies.spawns.delivery;
  t.mock.method(replies.spawns, "delivery", async (...args) => {
    await claim(...args);
    if (args[1] === "unconfirmed") lifetime.abort();
  });
  await replies.cycle();
  assert.deepEqual(f.returned, []);
  assert.equal((await replies.spawns.lookup({ parent: "parent", requestId: receipt.requestId })).delivery, "pending");
  await f.checkReplies();
  await f.checkReplies();
  assert.equal(f.returned.length, 1);
});

test("an unconfirmed spawn cannot return a later unrelated answer to its caller", async t => {
  const f = await fleet(t, { rejectPrompt: true });
  await assert.rejects(f.caller.call("fleet_spawn", { ...f.args, prompt: "train" }), /prompt unconfirmed.*child/);
  const [job] = await f.caller.call("fleet_spawn_status", {});
  assert.equal(job.state, "prompt-unknown");
  assert.equal(job.notification, "not-armed");
  f.finish();
  await f.child.handlers.agent_end({ messages: [{ role: "assistant", content: "Unrelated answer." }] }, f.child.ctx);
  await f.checkReplies();
  assert.deepEqual(f.returned, []);
  assert.equal(f.commands.length, 1);
});

test("notify false suppresses callbacks independently of automatic indexing", async t => {
  const f = await fleet(t);
  await f.caller.call("fleet_spawn", { ...f.args, prompt: "train", notify: false });
  await f.child.handlers.agent_end({ messages: [{ role: "assistant", content: "Test failed due to missing GPU." }] }, f.child.ctx);
  f.finish();
  await f.checkReplies();
  assert.deepEqual(f.returned, []);
  assert.equal((await f.child.call("fleet_search", { query: "failed" }))[0].sessionId, "child");
  await assert.rejects(f.child.call("fleet_reply", { text: "not bound" }), /No Fleet assignment/);
});

test("automatic findings sync directly, relay and withdraw without approval", async t => {
  const f = await fleet(t);
  const origin = (await resource(f.worker.peer, "identity")).id;
  const topology = await resource(f.parent.peer, "topology");
  assert.deepEqual(topology.peers, [{ id: origin, machineId: "gpu", name: "GPU", identity: "confirmed", sync: "pending" }]);
  await f.child.handlers.agent_end({ messages: [{ role: "assistant", content: "The test failed because CUDA was missing." }] }, f.child.ctx);
  await f.child.handlers.agent_end({ messages: [{ role: "assistant", content: 'RESULT {"test":"passed"}' }] }, f.child.ctx);
  const { entries } = await resource(f.worker.peer, "knowledge");
  assert.equal(entries.length, 1);
  const [note] = entries;
  assert.equal(note.sessionId, "child");
  const authored = (await resource(f.worker.peer, "topology")).knowledge;
  assert.deepEqual([authored.cards, authored.automatic, authored.curated, authored.largest], [1, 1, 0, [1]]);
  for (const privateValue of [note.sessionId, note.project, note.summary, note.id])
    assert.ok(!JSON.stringify(authored).includes(privateValue));
  const search = { project: note.project, query: "CUDA" };
  const directory = await setup(t);
  const config = await readConfig({}, directory);
  const opts = { origin: config.id, directory };
  const sync = async () => {
    const controller = new AbortController();
    try {
      const job = backgroundSync(config, createKnowledge(opts), controller.signal, console, await graphIdentities(directory, config));
      await job.start();
      assert.equal(job.status.get(origin), "synced");
    } finally { controller.abort(); }
  };
  await sync();
  assert.equal((await createKnowledge(opts).search(search))[0].id, note.id);
  await sync();
  assert.equal((await createKnowledge(opts).cached(origin)).version, 1);
  const relay = await plugin.activate({ dataDirectory: await setup(t), lifetimeSignal: f.lifetimeSignal,
    logger: console, settings: { forwardOrigins: [origin] } });
  relay.start();
  for (let i = 0; i < 100; i++) {
    const result = await relay.peer.request({ scope, operation: "status", input: {} });
    if (result.peers[0].sync === "synced") break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const observed = (await resource(relay.peer, "topology")).peers[0];
  assert.equal(observed.pull.kind, "full");
  assert.ok(observed.pull.observedAt >= observed.pull.successAt);
  assert.ok(observed.pull.bytes > 0);
  assert.equal(observed.cached.cards, 1);
  assert.equal(observed.cached.automatic, undefined);
  assert.ok(observed.cached.bytes < authored.bytes);
  assert.equal((await resource(relay.peer, "knowledge", { origin })).entries[0].id, note.id);
  await assert.rejects(resource(relay.peer, "knowledge", { origin: "unknown" }), /unavailable/);
  await f.child.call("fleet_remove", { id: note.id });
  await sync();
  assert.deepEqual(await createKnowledge(opts).search(search), []);
});

test("one changing sync cycle scans the registry twice for the entire fleet", async t => {
  const directory = await setup(t);
  const config = await readConfig({}, directory);
  const knowledge = createKnowledge({ directory, origin: config.id });
  const origins = Array.from({ length: 7 }, () => randomUUID());
  let scans = 0, probes = 0, pulls = 0;
  t.mock.method(globalThis, "fetch", async url => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/api/machines") {
      scans++;
      return Response.json({ machines: origins.map((_, i) => ({
        kind: "remote", id: String(i), baseUrl: "https://host" + i + ".invalid",
      })) });
    }
    const origin = origins[Number(pathname.split("/")[3])];
    if (pathname.endsWith("/plugins")) {
      probes++;
      return Response.json({ plugins: [{ id: "fleet-node", server: { state: "active", activeRevision: "r" } }] });
    }
    if (pathname.endsWith("/identity")) return Response.json({ id: origin });
    assert.ok(pathname.endsWith("/knowledge"));
    pulls++;
    assert.equal(JSON.parse(searchParams.get("input")).origin, origin);
    return Response.json({ origin, version: 1, entries: [] });
  });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const job = backgroundSync(config, knowledge, controller.signal, console, await graphIdentities(directory, config));
  await job.start();
  assert.deepEqual([scans, probes, pulls], [2, origins.length * 2, origins.length]);
  for (const id of origins) assert.equal((await knowledge.cached(id)).version, 1);
});

test("graph keeps a last-known origin across restart and offline URL changes", async t => {
  const f = await fleet(t);
  const known = (await resource(f.parent.peer, "topology")).peers[0];
  const coldStart = async () => {
    const node = await f.reopenParent();
    return (await resource(node.peer, "topology")).peers[0];
  };
  const entry = f.registry[1];
  // Simulate an unreachable peer while preserving its registry entry.
  f.registryCalls.length = 0;
  entry.offline = true;
  const offline = { ...known, identity: "last-known", sync: "off" };
  assert.deepEqual(await coldStart(), offline);
  assert.ok(f.registryCalls.length);
  entry.baseUrl = "http://different.invalid";
  assert.deepEqual(await coldStart(), offline);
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
  const reader = await f.reopenParent();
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
  assert.deepEqual(location, { ...ref, peer: origin, machineId: "gpu", projectId: "p", workspaceId: "w", state: "located" });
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
        { title: "Memory", summary: "Reserve space for checkpoints.", kind: "constraint" },
      ] }) };
    },
  };
  ctx.sessionManager.getBranch = () => [
    { type: "message", message: { role: "user", content: "private input" } },
    { type: "message", message: { role: "assistant", content: "password is sensitive" } },
    { type: "message", message: { role: "assistant", content: "Verify CUDA version." } },
  ];
  const [card, second] = await call("fleet_distill", {});
  assert.equal(second.sessionId, "child");
  assert.equal(card.origin, f.args.peer);
  assert.equal(card.sessionId, "child");
  assert.match(prompts[0], /Verify CUDA/);
  assert.doesNotMatch(prompts[0], /sensitive|private input/);
  await handlers.agent_end({ messages: [{ role: "assistant", content: "Verify CUDA version." }] }, ctx);
  assert.equal(prompts.length, 2);
  assert.equal((await call("fleet_search", { query: "CUDA" })).length, 1);
  assert.deepEqual((await resource(f.worker.peer, "knowledge")).entries.map(row => row.id), [card.id, second.id]);
  const recall = await handlers.before_agent_start({ prompt: "CUDA driver" }, ctx);
  assert.match(recall.message.content, /Validate the driver/);
  assert.match(recall.message.content, /child/);
  assert.equal(await handlers.before_agent_start({ prompt: "unrelated" }, ctx), undefined);
  ctx.modelRegistry.complete = async () => ({ role: "assistant", content: "invalid" });
  await handlers.agent_end({ messages: [{ role: "assistant", content: "Tests passed with batch size 16." }] }, ctx);
  assert.equal((await call("fleet_search", { query: "passed" }))[0].origin, card.origin);
});

test("lost distillation acknowledgement does not publish a second heuristic finding", async t => {
  const f = await fleet(t, { workerOptions: { autoDistill: true } });
  const { ctx, handlers } = companion(t, {
    async request(request) {
      const result = await f.worker.peer.request(request);
      if (request.operation === "extract") throw new Error("Lost acknowledgement");
      return result;
    },
  }, "distiller");
  const summary = "Keep validation batches small.";
  ctx.modelRegistry = { complete: async () => ({ role: "assistant", content: JSON.stringify({
    cards: [{ title: "Validation", summary, kind: "procedure" }],
  }) }) };
  await handlers.agent_end({ messages: [{ role: "assistant", content: "Tests passed with batch size 16." }] }, ctx);
  assert.deepEqual((await resource(f.worker.peer, "knowledge")).entries.map(row => row.summary), [summary]);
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
  const reader = await f.reopenParent();
  const client = companion(t, reader.peer, "reopened");
  const cache = join(f.parentDir, "knowledge.json");
  const original = await readFile(cache);
  await writeFile(cache, "[");
  await assert.rejects(client.call("fleet_wiki", query));
  await writeFile(cache, original);
  assert.equal((await client.call("fleet_wiki", query)).summary, page.summary);
  await client.call("fleet_remove", { id: a.id });
  const stale = await client.call("fleet_wiki", query);
  assert.equal(stale.state, "stale");
  assert.equal(stale.summary, undefined);
});

test("automatic sync and exact source follow a re-registered writer", async t => {
  const f = await fleet(t);
  const card = await f.child.call("fleet_publish", { title: "Test", project: "fleet", summary: "Portable snapshot" });
  const first = (await f.caller.call("fleet_peers", {})).peers[0];
  Object.assign(f.registry[1], { id: "new-slot", name: "Changed", baseUrl: "http://different.invalid" });
  const node = await f.reopenParent();
  const { call } = companion(t, node.peer, "reopened");
  node.start();
  let current;
  for (let i = 0; i < 80; i++) {
    [current] = (await call("fleet_peers", {})).peers;
    if (current.sync === "synced") break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(current.sync, "synced");
  assert.equal(current.peer, first.peer);
  assert.ok((await call("fleet_send", { ...f.target, peer: first.peer, prompt: "resume" })).accepted);
  const ref = { origin: card.origin, sessionId: card.sessionId, id: card.id };
  const location = await call("fleet_source", ref);
  assert.equal(location.machineId, "new-slot");
  assert.equal(location.peer, first.peer);
  f.setIdentity(randomUUID());
  assert.equal((await call("fleet_source", ref)).state, "unavailable");
  const [hit] = await call("fleet_search", { project: "fleet", query: "portable" });
  assert.equal(hit.origin, card.origin);
  assert.equal(hit.id, card.id);
});

test("browser edits a direct peer through PI WEB and its nickname survives on the gateway replica", async t => {
  const f = await fleet(t, { workerOptions: { providers: [{ name: "other", account: "Configured" }] } });
  const node = { slot: "gpu", origin: f.args.peer, labelRevision: "rev" };
  const signal = f.lifetimeSignal;
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, init) => fetch(new URL(url, f.url), init));
  const edit = (name, value, subject = node.origin, origin = node.origin, seen = 0) =>
    saveProviderLabel({ ...node, origin }, name, subject, value, seen, signal);
  await assert.rejects(edit("openai", "Wrong owner", node.origin, randomUUID()));
  await assert.rejects(edit("other", "Override"));
  await assert.rejects(edit("openai-codex", "Wrong workspace", "a".repeat(32)));
  const first = await edit("openai", "Team");
  assert.deepEqual((await resource(f.worker.peer, "topology")).providerLabels, [first]);
  const cleared = await edit("openai", "", node.origin, node.origin, first[3]);
  assert.equal(cleared[2], null);
  const saved = await edit("openai", "Shared");
  assert.ok(saved[3] > cleared[3]);
  f.parent.start();
  let replica;
  for (let i = 0; i < 80; i++) {
    replica = (await resource(f.parent.peer, "provider-labels")).rows;
    if (replica.length) break;
    await sleep(20);
  }
  assert.deepEqual(replica, [saved]);
  f.registry[1].offline = true;
  const reopened = await f.reopenParent();
  assert.deepEqual((await resource(reopened.peer, "topology")).providerLabels, [saved]);
});

test("browser keeps clones separate, warns and restores a single stable node after removal", async t => {
  const here = randomUUID(), same = randomUUID();
  const machines = [{ id: "local", name: "Here" }, { id: "x", name: "One" }, { id: "y", name: "Two" }];
  t.mock.method(globalThis, "fetch", async path => {
    if (path === "./api/machines") return Response.json({ machines });
    if (path.endsWith("/health")) return Response.json({ ok: true });
    if (path.endsWith("/plugins")) return Response.json({ plugins: [
      { id: "fleet-node", server: { state: "active", activeRevision: "rev" } },
    ] });
    if (path.endsWith("/models")) return Response.json({ models: [] });
    if (path.includes("/resources/topology?")) return Response.json({
      id: path.includes("/local/") ? here : same, peers: [], providers: [],
    });
    throw new Error("Unexpected request");
  });
  const load = () => loadFleet({ machine: machines[0] }, new AbortController().signal);
  const conflict = await load();
  assert.equal(conflict.nodes.filter(n => n.identity === "conflict").length, 2);
  assert.equal(new Set(conflict.nodes.map(n => n.id)).size, 3);
  assert.match(conflict.warnings.join(" "), /Conflicting fleet ID/);
  machines.pop();
  machines[1].id = "elsewhere";
  const recovered = await load();
  assert.deepEqual(recovered.edges, [{ from: here, to: same }]);
  assert.deepEqual(recovered.warnings, []);
});

test("browser merges directed topology, active accounts and offline peers without crawling them", async t => {
  const studio = randomUUID(), gpu = randomUUID(), batch = randomUUID(), edge = randomUUID();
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
    if (path.endsWith("/models")) return Response.json({ models: [{ provider: "a" }, { provider: "a" },
      ...(local ? [{ provider: "openai-codex" }] : [])] });
    if (path.includes("/resources/topology?")) return Response.json({
      id: local ? studio : gpu, codexRef: "a".repeat(32),
      providerLabels: [["openai-codex", "a".repeat(32), local ? "Stale" : null, local ? 1 : 2, gpu]],
      peers: local ? [{ id: batch, machineId: "off", name: "Batch", identity: "last-known" },
        { id: gpu, machineId: "x", name: "Remote", identity: "confirmed" }] : [
        { id: studio, name: "Studio" }, { id: edge, name: "Edge" }, { id: batch, name: "Batch" },
        { id: "off", name: "Invalid origin" },
      ],
      providers: local ? [] : [{ name: "a", account: "API", active: true }],
    });
    throw new Error("Unexpected request");
  });
  const load = () => loadFleet({ machine: machines[1] }, new AbortController().signal);
  const fleet = await load();
  assert.equal(fleet.center, gpu);
  assert.deepEqual([...fleet.providerLabels.values()], [["openai-codex", "a".repeat(32), null, 2, gpu]]);
  assert.equal(fleet.nodes.find(n => n.id === gpu).labelRevision, "abc");
  assert.deepEqual(fleet.nodes.find(n => n.id === studio).providers, [
    { name: "a", active: false }, { name: "openai-codex", active: false, ref: "a".repeat(32) },
  ]);
  assert.deepEqual(fleet.nodes.find(n => n.id === gpu).providers, [{ name: "a", account: "API", active: true }]);
  assert.equal(fleet.nodes.find(n => n.id === batch).status, "offline");
  assert.equal(fleet.nodes.find(n => n.id === edge).status, "unknown");
  assert.deepEqual(fleet.edges.map(e => e.from + ">" + e.to).sort(),
    [gpu + ">" + batch, gpu + ">" + edge, gpu + ">" + studio, studio + ">" + batch, studio + ">" + gpu].sort());
  await load();
  assert.equal(paths.filter(p => p.endsWith("/models")).length, 2);
  assert.ok(paths.every(p => p.startsWith("./api/machines") && !p.includes(edge)));
});
