import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codexMatcher } from "../server/accounts.mjs";
import { readConfig } from "../server/config.mjs";

test("Codex matching is opt-in, pseudonymous, refreshable and subordinate to explicit labels", async t => {
  const dir = await mkdtemp(join(tmpdir(), "fleet-account-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const auth = join(dir, "auth.json");
  const save = (accountId, type = "oauth") => writeFile(auth, JSON.stringify({
    "openai-codex": { type, accountId, access: randomUUID(), refresh: randomUUID() },
  }));
  const id = randomUUID();
  await save(id);
  assert.equal(await codexMatcher(await readConfig({}, dir), dir)(), undefined);
  await assert.rejects(readConfig({ matchCodexAccounts: "true" }, dir), /matchCodexAccounts/);
  const config = await readConfig({ matchCodexAccounts: true }, dir);
  const match = codexMatcher(config, dir);
  const first = await match();
  assert.match(first, /^[0-9a-f]{32}$/);
  assert.notEqual(first, id.replaceAll("-", ""));
  await save(id.toUpperCase());
  assert.equal(await codexMatcher(config, dir)(), first);
  const providers = [{ name: "openai-codex", account: "private" }];
  assert.equal(await codexMatcher({ ...config, providers }, dir)(), undefined);
  await save(randomUUID());
  t.mock.timers.tick(60001);
  assert.notEqual(await match(), first);
  await save("not-an-id@example.com");
  assert.equal(await codexMatcher(config, dir)(), undefined);
  await save(id, "api_key");
  assert.equal(await codexMatcher(config, dir)(), undefined);
  await writeFile(auth, "invalid");
  assert.equal(await codexMatcher(config, dir)(), undefined);
  await rm(auth);
  assert.equal(await codexMatcher(config, dir)(), undefined);
});
