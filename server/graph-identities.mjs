import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validId, validOrigin, validTarget } from "./config.mjs";
import { backendRevision, listPeers, readResource } from "./peer.mjs";

const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

async function load(path, fallback) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    return fallback;
  }
}

export async function remoteIdentity(peer, revision, signal) {
  const { id } = await readResource(peer, revision, "identity", {}, signal);
  if (!validOrigin(id)) throw new Error("Invalid fleet origin");
  return id;
}

export function verifyRoute(peer, inventory) {
  const current = inventory.find(p => p.id === peer.id);
  if (!current?.target || current.target !== peer.target || current.graphKey !== peer.graphKey)
    throw new Error("Fleet identity changed or ambiguous");
}

// History is evidence of previous observations, never a set of routes or ACLs.
// Bare PI WEB installations have no portable subject.
export async function graphIdentities(directory, config) {
  const path = join(directory, "fleet-identities.json");
  let state = await load(path, { version: 1, owner: config.id, machines: [], addresses: [] });
  for (const rows of [state.machines, state.addresses])
    if (!Array.isArray(rows) || rows.length > 8192) throw new Error("Invalid identity history");
  if (state.version !== 1 || state.owner !== config.id ||
      state.machines.some(([id, first, last]) => !validId(id) || (first !== null && !validTarget(first)) || !validTarget(last)) ||
      state.addresses.some(([key, first]) => !hash(key) || !validTarget(first)) ||
      new Set(state.machines.map(row => row[0])).size !== state.machines.length ||
      new Map(state.addresses).size !== state.addresses.length)
    throw new Error("Invalid identity history or local origin mismatch");

  // Only the active scan's registry is eligible for a partial display.
  // Never reuse a previous registry after routes may have been removed.
  let observations;
  async function inventory(signal) {
    signal.throwIfAborted();
    // A background scan holds the same queue as interactive requests. Don't
    // let the generic 30s HTTP timeout consume several 10s host callbacks.
    const registry = AbortSignal.timeout(3000);
    let peers;
    try {
      peers = await listPeers(config, AbortSignal.any([signal, registry]));
    } catch (error) {
      signal.throwIfAborted();
      if (registry.aborted) throw new Error("PI WEB machine registry (/api/machines) timed out after 3000ms");
      throw error;
    }
    const machines = new Map(state.machines.map(row => [row[0], row.slice()]));
    const addresses = new Map(state.addresses);
    const counts = new Map([[config.id, 1]]);
    const endpoints = new Set();
    const ambiguous = new Set();
    for (const { addressKey } of peers) {
      if (!addressKey) continue;
      if (endpoints.has(addressKey)) ambiguous.add(addressKey);
      endpoints.add(addressKey);
    }
    observations = () => {
      const seen = new Set([config.id]);
      const duplicates = new Set();
      for (const p of peers) {
        const key = p.key ?? machines.get(p.id)?.[2];
        if (seen.has(key)) duplicates.add(key);
        seen.add(key);
      }
      return peers.flatMap(({ id, name, key, addressKey }) => {
        const [, first, last] = machines.get(id) ?? [];
        if (!validOrigin(last) || first !== last || (key && key !== last) || duplicates.has(last) ||
            ambiguous.has(addressKey) || (addresses.has(addressKey) && addresses.get(addressKey) !== last)) return [];
        return [{ id, name, lastKnown: last, identity: "last-known" }];
      });
    };
    let cursor = 0;
    async function probe() {
      while (cursor < peers.length) {
        const peer = peers[cursor++];
        const last = machines.get(peer.id)?.[2];
        try {
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(1800)]);
          peer.revision = await backendRevision(peer, deadline);
          if (peer.revision) {
            peer.origin = await remoteIdentity(peer, peer.revision, deadline);
            peer.key = peer.origin;
          } else if (peer.graphKey) peer.key = "bare:" + peer.graphKey;
        } catch { /* Unreachable, inactive and malformed peers cannot authorize actions. */ }
        if (!peer.key && validOrigin(last)) peer.lastKnown = last;
        const key = peer.key ?? last;
        if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    await Promise.all(Array.from({ length: Math.min(peers.length, 6) }, probe));
    signal.throwIfAborted();
    for (const peer of peers) {
      const { id, key, addressKey } = peer;
      const previous = machines.get(id);
      const address = addresses.get(addressKey);
      peer.conflict = ambiguous.has(addressKey) || counts.get(key ?? previous?.[2]) > 1;
      if (!key) continue;
      // A replacement cannot inherit pending work or accept a stale
      // request, even if PI WEB now routes the same slot elsewhere.
      peer.changed = !!((previous?.[1] && previous[1] !== key) || (address && address !== key));
      // Remember duplicate observations too, so one offline clone cannot
      // silently turn the remaining route into a unique live match.
      machines.set(id, [id, previous?.[1] ?? (peer.conflict || peer.changed ? null : key), key]);
      if (addressKey && !address && !peer.conflict) addresses.set(addressKey, key);
    }
    const next = { version: 1, owner: config.id, machines: [...machines.values()],
      addresses: [...addresses] };
    if (Math.max(machines.size, addresses.size) > 8192) throw new Error("Fleet identity history full");
    if (JSON.stringify(next) !== JSON.stringify(state)) {
      await writeFile(path + ".tmp", JSON.stringify(next), { mode: 0o600, flush: true });
      await rename(path + ".tmp", path);
      state = next;
    }
    for (const peer of peers) {
      const { id, key, origin, conflict } = peer;
      peer.identity = conflict ? "conflict" : !key ? peer.lastKnown ? "last-known" : "unknown"
        : peer.changed ? "changed" : origin ? "confirmed" : "bare";
      if (!key || conflict || peer.changed) continue;
      peer.target = key;
      peer.syncOrigins = origin ? config.syncOrigins[origin] ?? [] : [];
      peer.verify = async deadline => verifyRoute(peer, await scan(deadline));
    }
    return peers;
  }

  // Share only the *next* inventory across queued callers. Joining an
  // already-started scan (even for a short TTL) could authorize a POST from
  // observations made before its preceding stage completed.
  let pending = Promise.resolve(), queued;
  async function scan(signal) {
    signal.throwIfAborted();
    if (!queued) {
      const batch = { controller: new AbortController(), count: 0 };
      queued = batch;
      batch.result = pending.then(() => {
        if (queued === batch) queued = undefined;
        return inventory(batch.controller.signal);
      }).finally(() => { observations = undefined; });
      pending = batch.result.catch(() => {});
    }
    const batch = queued;
    batch.count++;
    const stopped = Promise.withResolvers();
    const cancel = () => {
      if (--batch.count === 0) {
        if (queued === batch) queued = undefined;
        batch.controller.abort();
      }
      stopped.reject(signal.reason);
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const peers = await Promise.race([batch.result, stopped.promise]);
      signal.throwIfAborted();
      return peers;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
  // A read-only view must respect its deadline even when queued behind a
  // background scan. Partial rows deliberately contain no routable target.
  async function overview(signal) {
    signal.throwIfAborted();
    const expired = Promise.withResolvers();
    const partial = () => expired.resolve({ machines: observations?.() ?? [], incomplete: true });
    signal.addEventListener("abort", partial, { once: true });
    try {
      return await Promise.race([expired.promise, scan(signal).then(machines => ({ machines, incomplete: false }))]);
    } finally {
      signal.removeEventListener("abort", partial);
    }
  }
  async function resolve(target, signal) {
    if (!validTarget(target)) throw new Error("Unknown direct fleet peer");
    const peers = await scan(signal);
    const peer = peers.find(p => p.key === target);
    if (!peer && peers.some(p => p.lastKnown === target))
      throw new Error("Direct fleet peer identity unavailable (last-known only). Refresh fleet_peers before retrying");
    if (!peer) throw new Error("Unknown direct fleet peer");
    if (!peer.target) throw new Error("Fleet identity unavailable, changed or ambiguous. Writes disabled");
    return peer;
  }
  return { scan, resolve, overview, drain: () => pending };
}
