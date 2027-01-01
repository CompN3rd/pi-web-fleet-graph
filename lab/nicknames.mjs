import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";

const phase = process.argv[2];
const created = "Lab Lantern", renamed = "Lab Kestrel";
const stateFile = "/tmp/nickname-lab.json";
const endpoint = host => `http://${host}:8504`;
const plugin = "paired-plugin-backends/fleet-node";
const mark = message => console.log(`PASS ${message}`);

async function get(host, route) {
  const response = await fetch(endpoint(host) + "/api/" + route, { signal: AbortSignal.timeout(8000), redirect: "error" });
  assert.ok(response.ok, `${host} ${route}: HTTP ${response.status}`);
  return response.json();
}
async function snapshot(host) {
  const { plugins } = await get(host, "machines/local/plugins");
  const server = plugins.find(p => p.id === "fleet-node")?.server;
  assert.equal(server?.state, "active");
  const query = new URLSearchParams({ revision: server.activeRevision, input: "{}" });
  const result = await get(host, `machines/local/${plugin}/resources/provider-labels?${query}`);
  assert.match(result.id, /^[0-9a-f-]{36}$/);
  assert.ok(Array.isArray(result.rows));
  return result;
}
async function assertReplica(host, expected) {
  let actual;
  const until = Date.now() + 85_000;
  do {
    const { id, rows } = await snapshot(host);
    if (host === "boreal") assert.equal(id, expected[1]);
    else assert.notEqual(id, expected[1]);
    actual = rows.find(row => row[0] === expected[0] && row[1] === expected[1]);
    if (JSON.stringify(actual) === JSON.stringify(expected)) return;
    await sleep(1000);
  } while (Date.now() < until);
  assert.deepEqual(actual, expected, `${host} stored replica`);
}

const dir = "/opt/browsers";
const shell = (await readdir(dir)).find(name => name.startsWith("chromium_headless_shell"));
assert.ok(shell);
const browser = await chromium.launch({ executablePath: `${dir}/${shell}/chrome-headless-shell-linux64/chrome-headless-shell`, chromiumSandbox: false });
async function fresh(host, fn) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(endpoint(host));
    const graph = page.locator("pi-fleet-graph");
    await page.getByRole("button", { name: "Fleet Graph", exact: true }).click();
    await graph.getByRole("button", { name: /^boreal, online/ }).click({ timeout: 25_000 });
    await graph.getByText("Provider labels", { exact: true }).click();
    const input = graph.getByRole("textbox", { name: "lab", exact: true });
    await input.waitFor({ timeout: 15_000 });
    return await fn({ page, graph, input });
  } finally { await context.close(); }
}
async function assertBrowser(host, value) {
  await fresh(host, async ({ page, graph, input }) => {
    assert.equal(await page.evaluate(() => Object.keys(localStorage).some(k => k.startsWith("fleet-graph:label:v1:"))), false);
    assert.equal(await input.inputValue(), value ?? "", `${host} fresh profile`);
    const visible = graph.locator(".provider-node .caption");
    if (value) await visible.filter({ hasText: new RegExp(`^${value}$`) }).waitFor();
    else for (const old of [created, renamed]) assert.equal(await visible.filter({ hasText: new RegExp(`^${old}$`) }).count(), 0);
  });
}
async function mutate(before, after, origin) {
  return fresh("atlas", async ({ page, graph, input }) => {
    assert.equal(await input.inputValue(), before);
    const posted = page.waitForResponse(r => r.url().endsWith(`/${plugin}/provider-label`) && r.request().method() === "POST");
    await input.fill(after);
    await input.press("Tab");
    const response = await posted;
    const body = await response.text();
    assert.ok(response.ok(), `Fleet Graph POST HTTP ${response.status()}: ${body.slice(0, 500)}`);
    assert.notEqual(new URL(response.url()).pathname.split("/")[3], "local", "must use the Atlas gateway's remote slot");
    const row = JSON.parse(body);
    assert.deepEqual([row[0], row[1], row[2], row[4]], ["lab", origin, after || null, origin]);
    await graph.getByText("Saving shared nickname…", { exact: true }).waitFor({ state: "hidden" });
    assert.equal(await graph.getByRole("alert").filter({ hasText: "shared nickname" }).count(), 0);
    assert.equal(await input.inputValue(), after);
    return row;
  });
}

try {
  if (phase === "write") {
    const { id: origin, rows } = await snapshot("boreal");
    assert.deepEqual(rows, []);
    const first = await mutate("", created, origin);
    await assertReplica("boreal", first);
    await assertBrowser("boreal", created);
    mark("Atlas wrote a nickname to Boreal; fresh Boreal Chromium showed it in details and on the graph");
    const latest = await mutate(created, renamed, origin);
    assert.ok(latest[3] > first[3]);
    await Promise.all([assertReplica("atlas", latest), assertReplica("cedar", latest)]);
    await assertBrowser("cedar", renamed);
    mark("Atlas renamed the nickname; Cedar stored the exact newer row and a fresh Cedar Chromium showed it");
    await writeFile(stateFile, JSON.stringify({ latest }));
  } else {
    const { latest, cleared } = JSON.parse(await readFile(stateFile, "utf8"));
    if (phase === "persisted") {
      await assertReplica("boreal", latest);
      await assertBrowser("boreal", renamed);
      mark("Boreal kept the rename after recreation with both peers stopped");
    } else if (phase === "clear") {
      const tombstone = await mutate(renamed, "", latest[1]);
      assert.ok(tombstone[3] > latest[3]);
      await assertReplica("boreal", tombstone);
      await assertBrowser("boreal", null);
      mark("Atlas cleared the nickname through Fleet Graph while Cedar was offline; Boreal showed no nickname");
      await writeFile(stateFile, JSON.stringify({ latest, cleared: tombstone }));
    } else if (phase === "cleared") {
      await assertReplica("boreal", cleared);
      await assertBrowser("boreal", null);
      mark("Boreal kept the tombstone after recreation with both peers stopped");
    } else if (phase === "reconnected") {
      await Promise.all(["atlas", "boreal", "cedar"].map(host => assertReplica(host, cleared)));
      await assertBrowser("cedar", null);
      mark("Cedar reconnected with a stale nickname, stored the exact tombstone, and a fresh Cedar Chromium showed no nickname");
    } else throw Error(`Unknown nickname phase: ${phase}`);
  }
} finally { await browser.close(); }
