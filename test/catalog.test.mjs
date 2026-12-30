import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { RemoteMachineClient } from "../node_modules/@jmfederico/pi-web/dist/server/machines/machineClient.js";
import { registerMachineProxyRoutes } from "../node_modules/@jmfederico/pi-web/dist/server/machines/machineProxyRoutes.js";
import { registerSessionRoutes } from "../node_modules/@jmfederico/pi-web/dist/server/sessions/sessionRoutes.js";
import { peerGet, peerRequest } from "../server/peer.mjs";

const cwd = process.cwd();
const scope = { projectId: "p", workspaceId: "w" };
const workspace = { id: "w", projectId: "p", path: cwd };
const resolution = { projectId: "p", workspaces: [workspace] };
const catalog = { ...scope, action: "sessions" };
const target = { id: "target", cwd };
const send = { ...scope, action: "send", sessionId: target.id, prompt: "hello" };
const abort = { ...scope, action: "abort", sessionId: target.id };
const local = { id: "local", gateway: "http://127.0.0.1:8504" };

async function serve(t, app) {
  const url = await app.listen({ port: 0, host: "127.0.0.1" });
  t.after(() => app.close());
  return url;
}

test("unpaged PI WEB lists above 2 MiB support discovery, remote writes and local notification delivery", async t => {
  const gateway = Fastify(), remote = Fastify();
  const calls = [];
  const rows = Array.from({ length: 4000 }, (_, i) => ({ id: "s" + i, cwd, firstMessage: "x".repeat(512),
    modified: new Date(1700000000000 - i * 1000).toISOString(), archived: i >= 3000 }));
  rows.splice(3000, 0, target);
  rows.unshift({ id: "legacy", cwd: "." }, { id: "drive-relative", cwd: "C:repo" });
  const sessions = {
    list(path) { assert.equal(path, cwd); return rows; },
    prompt(ref, text) { calls.push(["prompt", ref, text]); },
    abort(ref) { calls.push(["abort", ref]); },
  };
  remote.get("/api/projects/p/workspaces", () => resolution);
  registerSessionRoutes(remote, sessions, {}, "/api");
  const baseUrl = await serve(t, remote);
  gateway.get("/api/machines/local/projects/p/workspaces", () => resolution);
  registerSessionRoutes(gateway, sessions, {}, "/api/machines/local");
  registerMachineProxyRoutes(gateway, {
    remoteClient(id) { if (id === "p") return new RemoteMachineClient({ baseUrl, token: "fixture" }); },
  });
  const peer = { gateway: await serve(t, gateway), id: "p", verify: async () => {} };
  const parent = { gateway: peer.gateway, id: "local" };
  const beforeSend = () => calls.push(["claim"]);
  await assert.rejects(peerGet(peer, "/api/sessions?cwd=" + encodeURIComponent(cwd)), /too large/);
  const expected = [{ id: target.id, name: null, archived: false, modified: null }];
  assert.deepEqual(await peerRequest(peer, { ...catalog, offset: 3000 }), expected);
  for (const sessionId of ["legacy", "drive-relative"]) {
    await assert.rejects(peerRequest(peer, { ...send, sessionId }), /outside workspace/);
  }
  assert.deepEqual(await peerRequest(peer, { ...catalog, sessionId: target.id }), expected);
  await peerRequest(peer, send);
  await peerRequest(peer, abort);
  await peerRequest(parent, send, undefined, { beforeSend });
  rows.unshift({ ...target, archived: true });
  await assert.rejects(peerRequest(peer, { ...catalog, sessionId: target.id }), /ambiguous/);
  await assert.rejects(peerRequest(peer, abort), /ambiguous/);
  await assert.rejects(peerRequest(parent, send, undefined, { beforeSend }), /ambiguous/);
  assert.deepEqual(calls, [["prompt", target, send.prompt], ["abort", target], ["claim"], ["prompt", target, send.prompt]]);
});

function mockList(t, respond) {
  return t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.method, undefined);
    if (url.endsWith("/projects/p/workspaces")) return Response.json(resolution);
    assert.ok(url.endsWith("/sessions?cwd=" + encodeURIComponent(cwd)));
    return respond();
  });
}

test("sessions page active rows in host order, opt into archives and recover exact IDs independently of offset", async t => {
  const rows = Array.from({ length: 52 }, (_, i) => ({ id: "s" + i, cwd, archived: i >= 50 }));
  mockList(t, () => Response.json(rows));
  const list = async options => (await peerRequest(local, { ...catalog, ...options })).map(row => row.id);
  assert.deepEqual(await list(), rows.slice(0, 20).map(row => row.id));
  assert.deepEqual(await list({ limit: 50, offset: 0 }), rows.slice(0, 50).map(row => row.id));
  assert.deepEqual(await list({ limit: 1, offset: 20 }), ["s20"]);
  assert.deepEqual(await list({ offset: 49 }), ["s49"]);
  assert.deepEqual(await list({ offset: 49, includeArchived: true }), ["s49", "s50", "s51"]);
  assert.deepEqual(await list({ offset: Number.MAX_SAFE_INTEGER }), []);
  assert.deepEqual(await list({ sessionId: "s5" }), ["s5"]);
  assert.deepEqual(await list({ sessionId: "S5" }), []);
  assert.deepEqual(await peerRequest(local, { ...catalog, sessionId: "s51", offset: 50, includeArchived: false }),
    [{ id: "s51", name: null, archived: true, modified: null }]);
});

test("session filters are strict before discovery", async t => {
  const fetch = mockList(t, () => Response.json([]));
  for (const patch of [{ limit: 0 }, { limit: 51 }, { limit: 1.5 }, { limit: "1" }, { offset: -1 }, { offset: null },
    { offset: Number.MAX_SAFE_INTEGER + 1 }, { offset: 0.1 }, { includeArchived: "false" }, { sessionId: "../id" },
    { sessionId: "" }, { sessionId: null }]) {
    await assert.rejects(peerRequest(local, { ...catalog, ...patch }), /Invalid/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("catalog labels stay bounded without splitting Unicode or exposing extra row fields", async t => {
  const prefix = "x".repeat(511), label = prefix + "🚀private";
  const responses = [[{ id: "p", name: label }], { ...resolution, workspaces: [{ ...workspace, label }] }, resolution,
    [{ ...target, name: label, modified: "x".repeat(64) + "private", firstMessage: "private" }]];
  t.mock.method(globalThis, "fetch", () => Response.json(responses.shift()));
  assert.deepEqual(await peerRequest(local, { action: "projects" }), [{ id: "p", name: prefix }]);
  assert.deepEqual(await peerRequest(local, { action: "workspaces", projectId: "p" }), [{ id: "w", label: prefix, isMain: false }]);
  assert.deepEqual(await peerRequest(local, catalog), [{ id: target.id, name: prefix, modified: "x".repeat(64), archived: false }]);
});

test("object framing handles nested metadata, escaped delimiters and UTF-8 across single-byte chunks", async t => {
  const name = 'π🚀\\"}, {][\\';
  const row = { ...target, name, metadata: { items: [{ text: name }, null, []] } };
  const bytes = Buffer.from("\n " + JSON.stringify([row, { id: "next", cwd }], null, 2) + "\r\n");
  mockList(t, () => new Response(new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } })));
  assert.deepEqual(await peerRequest(local, catalog), [
    { id: target.id, name, modified: null, archived: false }, { id: "next", name: null, modified: null, archived: false },
  ]);
});

test("a complete page or target never authorizes malformed, partial, off-workspace or archived writes", async t => {
  const row = JSON.stringify(target);
  const invalid = ["", "{}", "[", "[,", `[${row}`, `[${row},]`, `[${row}${row}]`, `[${row}] []`, `[${row}]\f`,
    `[${row},null]`, `[${row},[]]`, `[${row},{bad}]`, `[${row},{\"id\":\"private`, `[${row},{}]`,
    Buffer.concat([Buffer.from(`[${row.slice(0, -1)},"name":"`), Buffer.of(255), Buffer.from('"}]')]),
    ...[{ id: "bad/id", cwd }, { id: "other" }, { ...target, archived: 0 }, { ...target, cwd: "/wrong" },
      { id: "other", cwd, name: [] }, { id: "other", cwd, modified: 3 }]
      .map(value => JSON.stringify([target, value]))];
  let response;
  const fetch = mockList(t, () => response());
  let claims = 0;
  const notify = () => peerRequest(local, send, undefined, { beforeSend: () => claims++ });
  for (const body of invalid) {
    response = () => new Response(body);
    await assert.rejects(peerRequest(local, { ...catalog, limit: 1 }), /Invalid peer|Incomplete peer|outside workspace/);
    await assert.rejects(notify(), /Invalid peer|Incomplete peer|outside workspace/);
  }
  response = () => Response.json([target], { status: 206 });
  await assert.rejects(notify(), /Incomplete/);
  response = () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(`[${row}]`)); },
    pull(controller) { controller.error(new Error("private network error")); },
  }));
  await assert.rejects(notify(), { message: "Peer request failed" });
  for (const value of [{ ...target, archived: true }, { ...target, cwd: "/wrong" }, { id: target.id }]) {
    response = () => Response.json([value]);
    await assert.rejects(notify(), /Session/);
    await assert.rejects(peerRequest(local, abort), /Session/);
  }
  assert.equal(claims, 0);
  assert.ok(fetch.mock.calls.every(call => !call.arguments[1].method));
});

test("session scanning bounds individual rows, declared length and streamed total even beyond the page", async t => {
  const space = Buffer.alloc(1024 * 1024, 32);
  const bodies = [
    () => Response.json([target, { id: "big", cwd, private: "π".repeat(1024 * 1024) }]),
    () => Response.json([target], { headers: { "content-length": 64 * 1024 * 1024 + 1 } }),
    () => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(Buffer.from(JSON.stringify([target])));
      for (let i = 0; i < 64; i++) controller.enqueue(space);
      controller.close();
    } })),
  ];
  mockList(t, () => bodies.shift()());
  for (let i = 0; i < 3; i++) await assert.rejects(peerRequest(local, send), /too large/);
});
