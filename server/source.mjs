import { validId } from "./config.mjs";
import { backendRevision, finalAnswer, listPeers, peerGet, readResource } from "./peer.mjs";

async function locate(config, origin, signal) {
  if (origin === config.id) return { gateway: config.gateway, id: "local" };
  const peers = await listPeers(config, signal);
  const matches = [];
  // Resolve the actual writer on this gateway. Never follow a peer-provided URL
  // or substitute the intermediary which happened to forward the snapshot.
  for (let i = 0; i < peers.length && !signal.aborted; i += 6) {
    await Promise.all(peers.slice(i, i + 6).map(async peer => {
      try {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(1800)]);
        const rev = await backendRevision(peer, deadline);
        if (rev && (await readResource(peer, rev, "identity", {}, deadline)).id === origin) matches.push(peer);
      } catch { /* Offline peers remain searchable via the local index. */ }
    }));
  }
  if (matches.length > 1) throw new Error("Ambiguous source machine");
  if (!signal.aborted) return matches[0];
}

export async function readSource(config, card, input, parent) {
  const { origin, sessionId, id } = card;
  const ref = { origin, sessionId, id };
  const signal = AbortSignal.any([parent, AbortSignal.timeout(7500)]);
  const peer = await locate(config, origin, signal);
  if (!peer) return { ...ref, state: "unavailable" };
  const base = "/api/sessions/" + sessionId;
  const address = await peerGet(peer, base + "/location", signal);
  if (address.sessionId !== sessionId || !validId(address.projectId) || !validId(address.workspaceId))
    throw new Error("Invalid source location");
  const { projectId, workspaceId } = address;
  const target = { ...ref, state: "located", peer: peer.id, projectId, workspaceId };
  if (!input.read && !input.query) return target;

  const response = await peerGet(peer, "/api/projects/" + projectId + "/workspaces", signal);
  const matches = response.workspaces?.filter(w => w.id === workspaceId && w.projectId === projectId);
  if (response.projectId !== projectId || matches?.length !== 1 || typeof matches[0].path !== "string")
    throw new Error("Source workspace unavailable");
  const params = new URLSearchParams({ cwd: matches[0].path, limit: "20" });
  if (input.before !== undefined) {
    if (!Number.isSafeInteger(input.before) || input.before < 1) throw new Error("Invalid source cursor");
    params.set("before", input.before);
  }
  const page = await peerGet(peer, base + "/messages?" + params, signal);
  if (!Number.isSafeInteger(page.start) || page.start < 0 || !Array.isArray(page.messages) || page.messages.length > 20)
    throw new Error("Invalid source page");
  const query = input.query?.trim().toLowerCase();
  const excerpts = [];
  let before = page.start;
  for (let i = page.messages.length - 1; i >= 0; i--) {
    const message = page.messages[i];
    if (message.role !== "assistant") continue;
    const result = finalAnswer([message]);
    if (result.state !== "completed") continue;
    const at = query ? result.text.toLowerCase().indexOf(query) : 0;
    if (at < 0) continue;
    const start = Math.max(0, at - 240);
    excerpts.push({ index: page.start + i, text: result.text.slice(start, start + 1000) });
    if (excerpts.length === 4) { before = page.start + i; break; }
  }
  return { ...target, excerpts, ...(before ? { before } : {}) };
}
