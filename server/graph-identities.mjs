import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validId } from "./config.mjs";

// A gateway may restart while a direct machine is offline. Retain the last
// confirmed identity for matching graph edges only. Never route with this map.
export async function graphIdentities(directory, logger) {
  const file = join(directory, "graph-identities.json");
  const entries = new Map();
  try {
    const rows = JSON.parse(await readFile(file, "utf8"));
    for (const [hash, origin] of rows.slice(-256)) {
      if (/^[a-f0-9]{64}$/.test(hash) && validId(origin)) entries.set(hash, origin);
    }
  } catch (error) {
    if (error.code !== "ENOENT") logger.warn("Cannot load cached graph identities");
  }
  let pending = Promise.resolve();
  return {
    get(peer) { return peer.graphKey ? entries.get(peer.graphKey) : undefined; },
    async remember(peer, origin) {
      if (!peer.graphKey || !validId(origin) || entries.get(peer.graphKey) === origin) return;
      entries.set(peer.graphKey, origin);
      if (entries.size > 256) entries.delete(entries.keys().next().value);
      pending = pending.then(async () => {
        await writeFile(file + ".tmp", JSON.stringify([...entries]), { mode: 0o600, flush: true });
        await rename(file + ".tmp", file);
      }).catch(() => logger.warn("Cannot persist cached graph identities"));
      await pending;
    },
  };
}
