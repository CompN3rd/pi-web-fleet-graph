import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProviderLabels } from "../server/provider-labels.mjs";

async function store(t, origin) {
  const dir = await mkdtemp(join(tmpdir(), "provider-labels-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, labels: await createProviderLabels(dir, origin) };
}

test("durable aliases relay through peers and clears win over stale offline data", async t => {
  const owner = randomUUID(), a = randomUUID(), b = randomUUID();
  const { labels: writer } = await store(t, owner);
  const { labels: relay } = await store(t, a);
  const { dir, labels: reader } = await store(t, b);
  const label = { name: "openai", subject: owner };
  const initial = await writer.set({ ...label, value: " Team " });
  await relay.merge(writer.list());
  await reader.merge(relay.list());
  assert.deepEqual(reader.list(), [initial]);
  const cleared = await writer.set({ ...label, value: " " });
  assert.deepEqual(cleared, ["openai", owner, null, initial[3] + 1, owner]);
  await relay.merge(writer.list());
  await reader.merge(relay.list());
  const restarted = await createProviderLabels(dir, b);
  await restarted.merge([initial]);
  assert.deepEqual(restarted.list(), [cleared]);
  await assert.rejects(restarted.merge([["openai", owner, "Fake owner", 5, a]]), /Invalid/);
  await assert.rejects(restarted.merge([["openai", owner, "bad\nlabel", 5, owner]]), /Invalid/);
  assert.throws(() => restarted.set({ ...label, value: "Wrong machine" }), /Invalid/);
  assert.deepEqual(restarted.list(), [cleared]);
});

test("concurrent updates to a detected workspace converge regardless of arrival order", async t => {
  const [a, b] = [randomUUID(), randomUUID()].sort();
  const { labels: left } = await store(t, a);
  const { labels: right } = await store(t, b);
  const label = { name: "openai-codex", subject: "a".repeat(32) };
  const red = await left.set({ ...label, value: "Red" });
  const blue = await right.set({ ...label, value: "Blue" });
  await Promise.all([left.merge([blue]), right.merge([red])]);
  assert.deepEqual(left.list(), [blue]);
  assert.deepEqual(right.list(), [blue]);
  const cleared = await left.set({ ...label, value: "", seen: blue[3] });
  await right.merge([cleared]);
  assert.deepEqual(right.list(), [cleared]);
});
