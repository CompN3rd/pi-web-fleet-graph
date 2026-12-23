import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { peerGet, peerRequest } from "../server/peer.mjs";

const cwd = "C:\\work\\A & B #1";
const workspace = { id: "ws", projectId: "proj", label: "Main", isMain: true, path: cwd };
const resolution = { projectId: "proj", workspaces: [workspace] };
const scope = { projectId: "proj", workspaceId: "ws" };
const spawn = { action: "spawn", ...scope, prompt: "hello\nworld" };
const send = { ...spawn, action: "send", sessionId: "existing" };
const session = { id: "existing", cwd, name: "One", modified: "2026-01-01", firstMessage: "private" };
const created = { id: "new", cwd };
const accepted = { accepted: true };
const catalogGet = ["GET", "/api/projects/proj/workspaces", undefined];
const sessionsGet = ["GET", "/api/sessions?cwd=C%3A%5Cwork%5CA%20%26%20B%20%231", undefined];

test("Compose gateway requests stay on the exact web service and port", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ machines: [] }));
  await peerGet({ gateway: "http://web:8504" }, "/api/machines");
  for (const gateway of ["http://web.example:8504", "http://web:8504@other", "http://web:0", "http://web:65536"])
    await assert.rejects(peerGet({ gateway }, "/api/machines"), /Invalid local gateway/);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "http://web:8504/api/machines");
  assert.equal(options.redirect, "manual");
});

async function mockPeer(t, ...responses) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    assert.ok(req.url.startsWith("/api/machines/p/"));
    calls.push([req.method, req.url.replace("/api/machines/p/", "/api/"), text ? JSON.parse(text) : undefined, req.headers]);
    const response = responses.shift();
    if (typeof response === "function") return response(res);
    res.writeHead(response === undefined ? 500 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(response));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const peer = { id: "p", gateway: "http://127.0.0.1:" + server.address().port, verify: async () => {} };
  return { peer, calls, requests: () => calls.map(call => call.slice(0, 3)) };
}

test("projects, workspaces and sessions return metadata without paths, config or first messages", async t => {
  const { peer, requests, calls } = await mockPeer(t,
    [{ id: "proj", name: "Project", path: cwd }], resolution, resolution, [session]);
  delete peer.verify;
  assert.deepEqual(await peerRequest(peer, { action: "projects" }), [{ id: "proj", name: "Project" }]);
  assert.deepEqual(await peerRequest(peer, { action: "workspaces", projectId: "proj" }),
    [{ id: "ws", label: "Main", isMain: true }]);
  assert.deepEqual(await peerRequest(peer, { action: "sessions", ...scope }),
    [{ id: "existing", name: "One", modified: "2026-01-01", archived: false }]);
  assert.deepEqual(requests(), [["GET", "/api/projects", undefined], catalogGet, catalogGet, sessionsGet]);
  assert.ok(calls.every(call => !call[3].authorization && !call[3].cookie));
});

test("spawn resolves cwd, creates, names and prompts exactly the returned session", async t => {
  const { peer, requests, calls } = await mockPeer(t, resolution, created, accepted, accepted);
  assert.deepEqual(await peerRequest(peer, { ...spawn, name: "Job", cwd: "/ignored" }),
    { sessionId: "new", accepted: true });
  assert.deepEqual(requests(), [
    catalogGet,
    ["POST", "/api/sessions", { cwd }],
    ["POST", "/api/sessions/new/name", { cwd, name: "Job" }],
    ["POST", "/api/sessions/new/prompt", { cwd, text: spawn.prompt }],
  ]);
  assert.ok(calls.slice(1).every(call => call[3]["content-type"] === "application/json"));
});

test("send checks the exact id in this workspace and posts just a prompt", async t => {
  const { peer, requests } = await mockPeer(t, resolution, [{ id: "existing-2", cwd }, session], accepted);
  assert.deepEqual(await peerRequest(peer, send), { sessionId: "existing", accepted: true });
  assert.deepEqual(requests(), [catalogGet, sessionsGet,
    ["POST", "/api/sessions/existing/prompt", { cwd, text: send.prompt }]]);
});

test("send reports a lost acknowledgement without retrying", async t => {
  const path = "/home/team/π";
  const { peer, requests } = await mockPeer(t,
    { ...resolution, workspaces: [{ ...workspace, path }] },
    [{ ...session, cwd: path }], res => res.destroy());
  await assert.rejects(peerRequest(peer, send), { message: "Peer prompt unconfirmed. Peer request failed" });
  assert.deepEqual(requests(), [catalogGet, ["GET", "/api/sessions?cwd=%2Fhome%2Fteam%2F%CF%80", undefined],
    ["POST", "/api/sessions/existing/prompt", { cwd: path, text: send.prompt }]]);
});

test("wrong project, ambiguous or missing workspace, and malformed paths stop before session access", async t => {
  const { peer, requests } = await mockPeer(t, { ...resolution, projectId: "other" },
    ...[[], [workspace, workspace], [{ ...workspace, projectId: "wrong" }], [{ ...workspace, path: "../foo" }]]
      .map(workspaces => ({ ...resolution, workspaces })));
  for (let i = 0; i < 5; i++) await assert.rejects(peerRequest(peer, spawn), /project mismatch|Workspace|workspace path/);
  assert.deepEqual(requests(), Array(5).fill(catalogGet));
});

test("send cannot fall back to another session, workspace or a new session", async t => {
  const lists = [[{ id: "existing-2", cwd }], [session, session],
    [{ ...session, cwd: "/other" }], [{ ...session, archived: true }]];
  const { peer, requests } = await mockPeer(t, ...lists.flatMap(list => [resolution, list]));
  for (const list of lists) await assert.rejects(peerRequest(peer, send), /Session/, JSON.stringify(list));
  assert.deepEqual(requests(), lists.flatMap(() => [catalogGet, sessionsGet]));
});

test("writes require a verified route and validated inputs before discovery", async t => {
  const { peer, calls } = await mockPeer(t);
  for (const verify of [undefined, false, "true"]) {
    for (const input of [send, spawn]) {
      await assert.rejects(peerRequest({ ...peer, verify }, input), /Unverified peer/);
    }
  }
  for (const patch of [{ action: "other" }, { projectId: ".." }, { workspaceId: undefined },
    { sessionId: undefined }, { sessionId: "a/b" }, { prompt: " " }, { prompt: "é".repeat(32769) }]) {
    await assert.rejects(peerRequest(peer, { ...send, ...patch }), /Unknown|Invalid/);
  }
  await assert.rejects(peerRequest(peer, { ...spawn, name: " " }), /name/);
  assert.equal(calls.length, 0);
});

test("peerGet rejects unsafe origins and paths before fetching", async t => {
  const { peer, calls } = await mockPeer(t);
  const base = peer.gateway;
  for (const url of [base + "/foo/..", base + "?", base + "#", base + "\\x", base.replace("http", "file"),
    base.replace("//", "//user:password@"), base.replace("//", "///")]) {
    await assert.rejects(peerGet({ ...peer, gateway: url }, "/api/projects"), /local gateway/);
  }
  for (const id of ["..", "a/b", "local?", "x%2fy", ""]) {
    await assert.rejects(peerGet({ ...peer, id }, "/api/projects"), /machine ID/);
  }
  for (const path of [base, "//host/api/foo", "/api", "/api/../x", "/api/%2e%2e/x", "/api/%252f",
    "/api//evil", "/api/foo\\bar", "/api/x#foo", "/api/x\n"]) {
    await assert.rejects(peerGet(peer, path), /API path/);
  }
  assert.equal(calls.length, 0);
});

test("credentials and remote URLs are exclusively owned by PI WEB", async t => {
  const { peer, calls } = await mockPeer(t, { ok: true }, res => res.writeHead(401).end("private"));
  const get = () => peerGet({ ...peer, url: "https://ignored.invalid" }, "/api/plugins");
  assert.deepEqual(await get(), { ok: true });
  await assert.rejects(get(), { message: "Peer HTTP 401" });
  assert.ok(calls.every(call => !call[3].authorization && !call[3].cookie));
});

test("model and thinking overrides are verified before the first prompt", async t => {
  const model = { provider: "local", id: "org/test" };
  const status = { sessionId: created.id, model, thinkingLevel: "high" };
  const { peer, requests } = await mockPeer(t,
    resolution, created, status, status, accepted, resolution, created, { ...status, model: {} });
  await peerRequest(peer, { ...spawn, model: "local/org/test", thinkingLevel: "high" });
  assert.deepEqual(requests().slice(2), [
    ["POST", "/api/sessions/new/model", { cwd, provider: "local", modelId: "org/test" }],
    ["POST", "/api/sessions/new/thinking-level", { cwd, level: "high" }],
    ["POST", "/api/sessions/new/prompt", { cwd, text: spawn.prompt }],
  ]);
  await assert.rejects(peerRequest(peer, { ...spawn, model: "local/org/test" }),
    { sessionId: created.id, message: /model unconfirmed/ });
  assert.equal(requests().length, 8);
});

test("results require exact identity and a finished turn without exposing tools or thinking", async t => {
  const idle = { sessionId: send.sessionId, isStreaming: false, messageCount: 2 };
  const previous = { role: "assistant", content: "old" };
  const page = last => ({ total: 3, messages: [previous, last] });
  const { peer } = await mockPeer(t,
    resolution, { ...idle, sessionId: "other" },
    resolution, { ...idle, isStreaming: true },
    resolution, { ...idle, interventionRequired: true },
    resolution, idle, page({ role: "user", content: "private" }), idle,
    resolution, idle, page({ role: "assistant", stopReason: "aborted" }), idle,
    resolution, idle, page({ role: "assistant", content: [
      { type: "thinking", thinking: "private" }, { type: "text", text: "done" },
    ] }), idle);
  const result = () => peerRequest(peer, { ...send, action: "result" });
  await assert.rejects(result(), /Invalid session status/);
  for (const state of ["running", "needs-input", "pending", "aborted"]) assert.equal((await result()).state, state);
  const completed = await result();
  assert.equal(completed.state, "completed");
  assert.equal(completed.text, "done");
  assert.doesNotMatch(JSON.stringify(completed), /private/);
});

test("a PI WEB denial stops a remote write without retry", async t => {
  const { peer, requests } = await mockPeer(t, resolution, res => res.writeHead(403).end("private denial"));
  await assert.rejects(peerRequest(peer, spawn), /HTTP 403$/);
  assert.deepEqual(requests(), [catalogGet, ["POST", "/api/sessions", { cwd }]]);
});

test("no redirects, no replay of 421 POSTs, and no prompt on failed creation", async t => {
  const { peer, requests } = await mockPeer(t, res => res.writeHead(307, { location: "/api/elsewhere" }).end(),
    resolution, res => res.writeHead(421).end(), resolution, { id: "..", cwd }, resolution, { id: "new", cwd: "/wrong" });
  await assert.rejects(peerGet(peer, "/api/projects"), /307/);
  await assert.rejects(peerRequest(peer, spawn), /421/);
  await assert.rejects(peerRequest(peer, spawn), /creation unconfirmed/);
  await assert.rejects(peerRequest(peer, spawn), /creation unconfirmed/);
  assert.deepEqual(requests(), [["GET", "/api/projects", undefined],
    ...Array(3).fill([catalogGet, ["POST", "/api/sessions", { cwd }]]).flat()]);
});

test("partial spawn failures preserve the created id and stop without retry", async t => {
  const { peer, requests } = await mockPeer(t, resolution, created, { accepted: false },
    resolution, created, res => res.writeHead(503).end("do not echo this"));
  await assert.rejects(peerRequest(peer, { ...spawn, name: "Job" }), { sessionId: "new", message: /name unconfirmed/ });
  await assert.rejects(peerRequest(peer, spawn), { sessionId: "new", message: /created.*HTTP 503$/ });
  assert.equal(requests().length, 6);
  assert.equal(requests()[2][1], "/api/sessions/new/name");
  assert.equal(requests()[5][1], "/api/sessions/new/prompt");
});

test("rejects malformed, declared oversized and streamed oversized responses", async t => {
  const { peer } = await mockPeer(t, res => res.end("private error"),
    res => res.writeHead(200, { "content-length": 3_000_000 }).flushHeaders(),
    res => { res.write(" ".repeat(2 ** 21)); res.end("{}"); });
  const get = () => peerGet(peer, "/api/projects");
  await assert.rejects(get(), { message: "Invalid peer JSON" });
  await assert.rejects(get(), /too large/);
  await assert.rejects(get(), /too large/);
});

test("cancellation and deadline cover the response body and hide abort reasons", async t => {
  const controller = new AbortController();
  const { peer, calls } = await mockPeer(t, res => {
    res.write("[");
    controller.abort(new Error("private reason"));
  }, res => res.write("["));
  await assert.rejects(peerRequest(peer, spawn, controller.signal), { message: "Peer request cancelled" });
  await assert.rejects(peerRequest(peer, spawn, controller.signal), /cancelled/);
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", () => timeout(100));
  await assert.rejects(peerRequest(peer, spawn), /timed out/);
  assert.equal(calls.length, 2);
});
