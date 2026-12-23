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

// History is evidence of previous observations, never a set of routes or ACLs.
// Bare PI WEB installations have no portable subject.
export async function graphIdentities(directory, config) {
  const path = join(directory, "fleet-identities.json");
  let state = await load(path, { version: 1, owner: config.id, machines: [], addresses: [], changed: [] });
  for (const rows of [state.machines, state.addresses, state.changed])
    if (!Array.isArray(rows) || rows.length > 8192) throw new Error("Invalid identity history");
  if (state.version !== 1 || state.owner !== config.id ||
      state.machines.some(([id, first, last]) => !validId(id) || (first !== null && !validTarget(first)) || !validTarget(last)) ||
      state.addresses.some(([key, first]) => !hash(key) || !validTarget(first)) ||
      state.changed.some(key => !validTarget(key)) ||
      new Set(state.machines.map(row => row[0])).size !== state.machines.length ||
      new Map(state.addresses).size !== state.addresses.length)
    throw new Error("Invalid identity history or local origin mismatch");

  async function inventory(signal) {
    signal.throwIfAborted();
    const peers = await listPeers(config, signal);
    const machines = new Map(state.machines.map(row => [row[0], row.slice()]));
    const addresses = new Map(state.addresses);
    const changed = new Set(state.changed);
    const established = new Set(state.machines.map(([, first]) => first));
    const counts = new Map([[config.id, 1]]);
    const endpoints = new Set();
    const ambiguous = new Set();
    for (const { addressKey } of peers) {
      if (!addressKey) continue;
      if (endpoints.has(addressKey)) ambiguous.add(addressKey);
      endpoints.add(addressKey);
    }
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
      // Reusing a known slot or address never grants blanket access to
      // its replacement. An explicit grant follows only its own writer.
      peer.replaced = !!((previous?.[1] && previous[1] !== key) || (address && address !== key));
      if (peer.replaced && !established.has(key)) changed.add(key);
      // Remember duplicate observations too, so one offline clone cannot
      // silently turn the remaining route into a unique live match.
      machines.set(id, [id, previous?.[1] ?? (peer.conflict ? null : key), key]);
      if (addressKey && !address && !peer.conflict) addresses.set(addressKey, key);
    }
    const next = { version: 1, owner: config.id, machines: [...machines.values()],
      addresses: [...addresses], changed: [...changed] };
    if (Math.max(machines.size, addresses.size, changed.size) > 8192) throw new Error("Fleet identity history full");
    if (JSON.stringify(next) !== JSON.stringify(state)) {
      await writeFile(path + ".tmp", JSON.stringify(next), { mode: 0o600, flush: true });
      await rename(path + ".tmp", path);
      state = next;
    }
    for (const peer of peers) {
      const { id, key, origin, conflict } = peer;
      peer.changed = peer.replaced || changed.has(key);
      peer.identity = conflict ? "conflict" : !key ? peer.lastKnown ? "last-known" : "unknown"
        : peer.changed ? "changed" : origin ? "confirmed" : "bare";
      if (!key || conflict || (!origin && peer.changed)) continue;
      peer.target = key;
      const enabled = rule => rule === true ? !peer.changed : Array.isArray(rule) && rule.includes(key);
      peer.allowWrite = enabled(config.allowWrite);
      peer.sync = !!origin && enabled(config.sync);
      peer.syncOrigins = origin ? config.syncOrigins[origin] ?? [] : [];
      peer.verify = async deadline => {
        const current = (await scan(deadline)).find(p => p.id === id);
        if (!current?.target || current.key !== key || current.graphKey !== peer.graphKey ||
            current.allowWrite !== peer.allowWrite || current.sync !== peer.sync ||
            JSON.stringify(current.syncOrigins) !== JSON.stringify(peer.syncOrigins))
          throw new Error("Fleet identity changed or ambiguous");
      };
    }
    return peers;
  }

  let pending = Promise.resolve();
  function scan(signal) {
    const operation = pending.then(() => inventory(signal));
    pending = operation.catch(() => {});
    return operation;
  }
  async function resolve(target, signal) {
    if (!validTarget(target)) throw new Error("Unknown direct fleet peer");
    const peer = (await scan(signal)).find(p => p.key === target);
    if (!peer) throw new Error("Unknown direct fleet peer");
    if (!peer.target) throw new Error("Fleet identity unavailable, changed or ambiguous. Writes disabled");
    return peer;
  }
  return { scan, resolve };
}
