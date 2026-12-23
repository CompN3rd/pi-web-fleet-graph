import { validId } from "./config.mjs";
import { finalAnswer, peerGet } from "./peer.mjs";

async function locate(config, origin, signal, known) {
  const peers = await known.scan(signal);
  if (peers.some(p => p.conflict && (p.origin ?? p.lastKnown) === origin))
    throw new Error("Ambiguous source machine");
  if (origin === config.id) return { gateway: config.gateway, id: "local", target: "local" };
  return peers.find(p => p.origin === origin && p.target);
}

export async function readSource(config, card, input, parent, known) {
  const { origin, sessionId, id } = card;
  const ref = { origin, sessionId, id };
  const signal = AbortSignal.any([parent, AbortSignal.timeout(7500)]);
  const peer = await locate(config, origin, signal, known);
  if (!peer) return { ...ref, state: "unavailable" };
  const base = "/api/sessions/" + sessionId;
  const address = await peerGet(peer, base + "/location", signal);
  if (address.sessionId !== sessionId || !validId(address.projectId) || !validId(address.workspaceId))
    throw new Error("Invalid source location");
  const { projectId, workspaceId } = address;
  const target = { ...ref, state: "located", peer: peer.target, machineId: peer.id, projectId, workspaceId };
  await peer.verify?.(signal);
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
  await peer.verify?.(signal);
  return { ...target, excerpts, ...(before ? { before } : {}) };
}
