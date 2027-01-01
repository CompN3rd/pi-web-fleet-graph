import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const expected = [
  "LICENSE", "README.md", "package.json",
  "docs/identity.md", "docs/knowledge.md",
  "dist/browser/fleet.js", "dist/browser/index.js",
  "extension/distill.js", "extension/findings.js", "extension/index.js", "extension/project.js",
  "server/accounts.mjs", "server/catalog.mjs", "server/config.mjs", "server/graph-identities.mjs", "server/index.mjs", "server/knowledge.mjs",
  "server/peer.mjs", "server/provider-labels.mjs", "server/replies.mjs", "server/source.mjs", "server/spawns.mjs", "server/sync.mjs", "server/wiki.mjs",
];

function verify(file) {
  const tar = (...args) => execFileSync("tar", args, { cwd: dirname(file), maxBuffer: 2 ** 22 });
  const files = tar("-tzf", basename(file)).toString().trim().split(/\r?\n/);
  assert.deepEqual(files.sort(), expected.map(name => "package/" + name).sort());
  const read = name => tar("-xOf", basename(file), "package/" + name);
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.name, "@compn3rd/pi-web-fleet-graph");
  assert.equal(pkg.version, JSON.parse(readFileSync("package-lock.json")).version);
  assert.equal(pkg.license, "MIT");
  assert.equal(pkg.publishConfig.access, "public");
  assert.ok(!pkg.private);
  assert.deepEqual(pkg.pi.extensions, ["./extension/index.js"]);
  assert.deepEqual(pkg.piWeb.plugins.map(p => p.serverModule ?? p.module),
    ["dist/browser/index.js", "server/index.mjs"]);
  for (const name of expected.filter(name => /\.m?js$/.test(name))) {
    assert.ok(read(name).equals(readFileSync(name)), "Unexpected build in " + name);
  }
  // Pi's package directory does not necessarily contain the PI WEB host.
  const cwd = mkdtempSync(join(tmpdir(), "fleet-extension-"));
  try {
    execFileSync("tar", ["-xzf", "-"], { cwd, input: readFileSync(file) });
    mkdirSync(join(cwd, "node_modules"));
    symlinkSync(resolve("node_modules/typebox"), join(cwd, "node_modules/typebox"), "junction");
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import extension from "./package/extension/index.js";
      const tools = new Map();
      extension({ on() {}, registerTool(tool) { tools.set(tool.name, tool); } });
      if (!tools.has("fleet_peers")) throw new Error("Fleet tools not registered");
    `], { cwd });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  console.log("Verified", basename(file), "with", files.length, "files");
}

if (process.argv[2]) {
  verify(resolve(process.argv[2]));
} else {
  const dir = mkdtempSync(join(tmpdir(), "fleet-pack-"));
  try {
    const output = execFileSync(process.execPath, [process.env.npm_execpath,
      "pack", "--ignore-scripts", "--json", "--pack-destination", dir]);
    verify(join(dir, JSON.parse(output)[0].filename));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
