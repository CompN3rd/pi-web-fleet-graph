import { createHash } from "node:crypto";
import { verifyRoute } from "./graph-identities.mjs";
import { maxOrigins, parseSnapshot } from "./knowledge.mjs";
import { readResource } from "./peer.mjs";

// A delta only describes removals and appends against an exact local base.
// Never trust it as a replacement, even when its version is newer.
async function reconstruct(index, origin, version, delta) {
  if (version === undefined || delta.base !== version || !(delta.version > version) ||
      !Array.isArray(delta.removed) || !Array.isArray(delta.added) ||
      Object.keys(delta).some(k => !["origin", "version", "base", "removed", "added", "digest"].includes(k)))
    throw new Error("Invalid knowledge delta");
  const base = await index.cached(origin);
  if (base?.version !== version || delta.removed.length > base.entries.length) throw new Error("Missing base");
  const removed = new Set(delta.removed);
  const retained = base.entries.filter(e => !removed.has(e.id));
  if (base.entries.length - retained.length !== delta.removed.length) throw new Error("Invalid removals");
  const snapshot = parseSnapshot({ origin, version: delta.version, entries: retained.concat(delta.added) });
  if (createHash("sha256").update(JSON.stringify(snapshot)).digest("hex") !== delta.digest)
    throw new Error("Inconsistent delta");
  return snapshot;
}

async function fetchSnapshot(peer, index, origin, signal) {
  // Don't clone cached cards for the common unchanged case.
  const version = (await index.stats(origin))?.version;
  let bytes = 0;
  async function get(input) {
    const result = await readResource(peer, peer.revision, "knowledge", { origin, ...input }, signal);
    if (result?.origin !== origin) throw new Error("Unexpected fleet identity");
    bytes += Buffer.byteLength(JSON.stringify(result));
    return result;
  }
  let result = await get({ version, delta: true });
  if (result.unchanged === true && version !== undefined && result.version === version && Object.keys(result).length === 3)
    return { kind: "unchanged", bytes };
  if (["base", "removed", "added", "digest"].some(key => Object.hasOwn(result, key))) {
    try {
      const snapshot = await reconstruct(index, origin, version, result);
      return { kind: "delta", bytes, snapshot };
    } catch {
      // One unconditional retry, still inside this peer's original deadline.
      result = await get({});
    }
  }
  if (version !== undefined && !(result.version > version)) throw new Error("Stale knowledge version");
  return { kind: "full", bytes, snapshot: parseSnapshot(result) };
}

export function backgroundSync(config, knowledge, signal, logger, known, labels) {
  const status = new Map(), pulls = new Map(), capacityBlocked = new Set();
  const staleAfterMs = config.intervalSeconds * 2000 + 12000;
  let timer;
  async function cycle() {
    try {
      const peers = await known.scan(signal);
      const direct = new Set(peers.map(p => p.origin ?? p.lastKnown));
      for (const id of status.keys()) if (!direct.has(id)) {
        status.delete(id);
        pulls.delete(id);
        capacityBlocked.delete(id);
      }
      const selected = peers.filter(p => p.target && p.origin);
      const reserved = new Set(await knowledge.origins());
      const updates = [];
      const labelUpdates = [];
      const failed = new Set();
      function finish(attempt, ok) {
        const { peer, origin, attemptAt, durationMs, result } = attempt;
        if (!ok) failed.add(peer.origin);
        // Forwarding failure affects route health but isn't a failed direct pull.
        if (origin === peer.origin) pulls.set(origin, {
          attemptAt, durationMs, staleAfterMs, kind: ok ? result.kind : "failed",
          successAt: ok ? Date.now() : pulls.get(origin)?.successAt, bytes: result?.bytes,
        });
      }
      async function pull(peer) {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
        for (const origin of [peer.origin, ...peer.syncOrigins.filter(id => !direct.has(id))]) {
          const attempt = { peer, origin, attemptAt: Date.now() };
          const start = performance.now();
          // Claim a slot only after validation. A stalled or failing read
          // must not lock another peer out of the last available slot.
          const hasRoom = () => reserved.has(origin) || reserved.size < maxOrigins;
          if (!hasRoom()) {
            failed.add(peer.origin);
            if (origin === peer.origin) capacityBlocked.add(origin);
            continue;
          }
          if (origin === peer.origin) capacityBlocked.delete(origin);
          try {
            const result = await fetchSnapshot(peer, knowledge, origin, deadline);
            // Up to four reads can race for the same remaining capacity.
            if (hasRoom()) {
              reserved.add(origin);
              attempt.result = result;
            }
          } catch { /* Record a failed pull without changing the cache. */ }
          attempt.durationMs = Math.round(performance.now() - start);
          if (attempt.result?.snapshot) updates.push(attempt);
          else finish(attempt, !!attempt.result);
        }
      }
      async function pullLabels(peer) {
        if (!labels) return;
        try {
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
          const snapshot = await readResource(peer, peer.revision, "provider-labels", {}, deadline);
          if (snapshot?.id === peer.origin && Array.isArray(snapshot.rows) && snapshot.rows.length)
            labelUpdates.push({ peer, rows: snapshot.rows });
        } catch { /* Older peers need not support label sync. */ }
      }
      for (let i = 0; i < selected.length && !signal.aborted; i += 4)
        await Promise.all(selected.slice(i, i + 4).flatMap(peer => [pull(peer), pullLabels(peer)]));
      if (updates.length || labelUpdates.length) {
        const current = await known.scan(signal).catch(() => []);
        // Queue verified changes together so they can share a durable commit.
        await Promise.all(updates.map(async attempt => {
          const { peer, origin, result } = attempt;
          try {
            signal.throwIfAborted();
            verifyRoute(peer, current);
            if (origin !== peer.origin && current.some(p => (p.origin ?? p.lastKnown) === origin)) return;
            finish(attempt, await knowledge.merge(origin, result.snapshot));
          } catch { finish(attempt, false); }
        }));
        await Promise.all(labelUpdates.map(async ({ peer, rows }) => {
          try {
            signal.throwIfAborted();
            verifyRoute(peer, current);
            await labels.merge(rows, signal);
          } catch { /* Invalid snapshots and unavailable routes do not change labels. */ }
        }));
      }
      for (const { origin } of selected) {
        if (failed.has(origin) && !signal.aborted && status.get(origin) !== "unavailable")
          logger.warn(capacityBlocked.has(origin) ? "Fleet cache full; pull skipped" : "Fleet index unavailable", { origin });
        status.set(origin, failed.has(origin) ? "unavailable" : "synced");
      }
    } catch {
      if (!signal.aborted) logger.warn("Fleet registry or knowledge index unavailable for sync");
    }
    if (!signal.aborted) timer = setTimeout(cycle, config.intervalSeconds * 1000).unref();
  }
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  return { status, pulls, capacityBlocked, start: cycle };
}
