import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { html, svg } from "lit";

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
const [entry] = manifest.piWeb.plugins;
const { default: plugin } = await import(new URL(entry.module, root));

test("exposes a portable browser panel through the package manifest", async () => {
  assert.equal(entry.id, "fleet-graph");
  assert.equal(entry.machineSpecific, false);
  assert.equal(entry.serverModule, undefined);
  assert.ok(entry.module.startsWith(entry.browserRoot + "/"));
  assert.equal(plugin.apiVersion, 5);
  const { contributions } = await plugin.activate({ html, svg });
  assert.equal(contributions.applicationPanels[0].title, "Fleet Graph");
});

test("follows machine selection without a workspace or stale names", async () => {
  const { contributions } = await plugin.activate({ html, svg });
  const [panel] = contributions.applicationPanels;
  const local = { id: "local", name: "Desktop", kind: "local" };
  const remote = { id: "build-1", name: "<Build server>", kind: "remote" };

  for (const machine of [local, remote, local]) {
    const view = panel.render({ machine });
    // Machine data must remain Lit values, never part of static markup.
    assert.deepEqual(view.values, [machine.name, machine.kind, machine.id]);
  }
});
