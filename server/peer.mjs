import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import { CatalogError, catalogLabel, readSessions, sessionOptions } from "./catalog.mjs";
import { validId } from "./config.mjs";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SESSION_LIST_BYTES = 64 * 1024 * 1024;
export const MAX_PROMPT_BYTES = 64 * 1024;
const TIMEOUT_MS = 30_000;

export class PeerError extends Error {}

function peerOrigin(peer) {
  if (typeof peer.gateway !== "string" || !/^http:\/\/(?:127\.0\.0\.1|web):[0-9]{1,5}$/.test(peer.gateway)
    || !URL.canParse(peer.gateway) || new URL(peer.gateway).port === "0") throw new PeerError("Invalid local gateway");
  if (peer.id !== undefined && !validId(peer.id)) throw new PeerError("Invalid machine ID");
  return peer.gateway;
}

function apiUrl(origin, path) {
  if (typeof path !== "string" || path.length > 128 * 1024 || !path.startsWith("/api/") ||
      /[\x00-\x20\x7f\\#]/.test(path) || !path.split("?", 1)[0].slice(5).split("/").every(validId)) {
    throw new PeerError("Invalid peer API path");
  }
  return origin + path;
}

async function* responseChunks(response, limit) {
  if (!response.ok || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new PeerError(response.ok ? "Peer response too large" : "Peer HTTP " + response.status);
  }
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new PeerError("Peer response too large");
    yield chunk;
  }
}

async function readJson(response) {
  const chunks = [];
  for await (const chunk of responseChunks(response, MAX_RESPONSE_BYTES)) chunks.push(chunk);
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    return JSON.parse(text);
  } catch (error) {
    throw new PeerError("Invalid peer JSON");
  }
}

function client(peer, signal, onDispatch) {
  const origin = peerOrigin(peer);
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  return async (path, body, catalog) => {
    const url = apiUrl(origin, peer.id === undefined ? path : "/api/machines/" + peer.id + path.slice(4));
    const headers = { accept: "application/json" };
    const options = { headers, signal: combined, redirect: "manual", credentials: "omit" };
    if (body !== undefined) {
      // Resolve again after workspace/session discovery and between spawn stages.
      if (peer.id !== "local") await peer.verify(combined);
      headers["content-type"] = "application/json";
      // Fetch may replay a buffered POST on HTTP 421. A one-shot stream prevents that.
      options.method = "POST";
      options.body = Readable.from([JSON.stringify(body)]);
      options.duplex = "half";
    }
    try {
      combined.throwIfAborted();
      if (body !== undefined) onDispatch?.();
      const response = await fetch(url, options);
      if (!catalog) return await readJson(response);
      if (response.status === 206 || response.headers.has("content-range")) {
        await response.body?.cancel();
        throw new PeerError("Incomplete peer list");
      }
      return await readSessions(responseChunks(response, MAX_SESSION_LIST_BYTES), catalog);
    } catch (error) {
      if (signal?.aborted) throw new PeerError("Peer request cancelled");
      if (deadline.aborted) throw new PeerError("Peer request timed out");
      if (error instanceof PeerError || error instanceof CatalogError) throw error;
      throw new PeerError("Peer request failed");
    }
  };
}

// All traffic goes through the local web process. PI WEB alone selects the
// remote origin and credentials, including any custom authentication headers.
export async function peerGet(peer, path, signal) {
  if (typeof path !== "string" || !path.startsWith("/api/")) throw new PeerError("Invalid peer API path");
  return client(peer, signal)(path);
}

export async function listPeers(config, signal) {
  const { machines } = await peerGet({ gateway: config.gateway }, "/api/machines", signal);
  const known = new Set();
  if (!Array.isArray(machines)) throw new PeerError("Invalid PI WEB machine registry");
  return machines.filter(m => m?.kind === "remote").map(({ id, name, baseUrl }) => {
    if (!validId(id) || id === "local" || known.has(id)) throw new PeerError("Invalid or ambiguous machine ID");
    known.add(id);
    const graphKey = typeof baseUrl === "string"
      ? createHash("sha256").update(JSON.stringify([config.id, id, baseUrl])).digest("hex") : undefined;
    return { id, name: typeof name === "string" ? name : id, gateway: config.gateway, graphKey,
      addressKey: typeof baseUrl === "string" ? createHash("sha256").update(baseUrl).digest("hex") : undefined };
  });
}

export async function backendRevision(peer, signal) {
  const { plugins } = await peerGet(peer, "/api/plugins", signal);
  if (!Array.isArray(plugins)) throw new PeerError("Invalid plugin inventory");
  const matches = plugins.filter(p => p?.id === "fleet-node");
  if (!matches.length) return null;
  const server = matches[0].server;
  if (matches.length !== 1 || server?.state !== "active" || typeof server.activeRevision !== "string" || !server.activeRevision)
    throw new PeerError("Fleet Node unavailable on peer");
  return server.activeRevision;
}

export async function readResource(peer, revision, operation, input, signal) {
  if (!revision) throw new PeerError("Fleet Node unavailable on peer");
  const query = new URLSearchParams({ revision, input: JSON.stringify(input) });
  return peerGet(peer, "/api/paired-plugin-backends/fleet-node/resources/" + operation + "?" + query, signal);
}

export async function bindReply(peer, revision, input, signal) {
  const result = await client(peer, signal)("/api/paired-plugin-backends/fleet-node/bind", {
    scope: "machine", revision, input,
  });
  if (result !== true) throw new PeerError("Reply registration unconfirmed");
}

function projectStatus(status, sessionId) {
  if (status?.sessionId !== sessionId || typeof status.isStreaming !== "boolean" ||
    !Number.isSafeInteger(status.messageCount) || status.messageCount < 0) throw new PeerError("Invalid session status");
  const busy = status.isStreaming || status.isCompacting || status.isBashRunning || status.pendingMessageCount > 0;
  const state = status.interventionRequired ? "needs-input" : busy ? "running" : "idle";
  return { sessionId, state, messageCount: status.messageCount,
    model: status.model ? status.model.provider + "/" + status.model.id : null,
    thinkingLevel: typeof status.thinkingLevel === "string" ? status.thinkingLevel : null };
}

export function finalAnswer(messages) {
  if (!Array.isArray(messages)) throw new PeerError("Invalid session messages");
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "user" || m?.role === "toolResult") break;
    if (m?.role !== "assistant") continue;
    if (m.stopReason === "aborted" || m.stopReason === "error") return { state: m.stopReason };
    const parts = Array.isArray(m.content) ? m.content : [];
    if (m.stopReason === "toolUse" || parts.some(p => p?.type === "toolCall")) break;
    const text = typeof m.content === "string" ? m.content : parts.filter(p => p?.type === "text"
      && typeof p.text === "string").map(p => p.text).join("\n");
    if (!text.trim()) break;
    return { state: m.stopReason === "length" ? "incomplete" : "completed",
      text: text.slice(0, 16000), truncated: text.length > 16000 };
  }
  return { state: "pending" };
}

function rows(value) {
  if (!Array.isArray(value) || !value.every(row => validId(row?.id))) {
    throw new PeerError("Invalid peer list");
  }
  return value;
}

function exact(items, id, label) {
  const matches = items.filter(item => item.id === id);
  if (matches.length !== 1) throw new PeerError(label + " missing or ambiguous");
  return matches[0];
}

function requireText(value, field, limit) {
  if (typeof value !== "string" || value.length > limit || !value.trim() || Buffer.byteLength(value) > limit) {
    throw new PeerError("Invalid or oversized " + field);
  }
}

export function validateSpawn(input) {
  if (!validId(input.projectId) || !validId(input.workspaceId)) throw new PeerError("Invalid projectId or workspaceId");
  if (input.notify !== undefined && typeof input.notify !== "boolean") throw new PeerError("Invalid notify");
  if (input.model !== undefined && (typeof input.model !== "string" ||
    !/^[^\s/]+\/\S+$/.test(input.model) || input.model.length > 512)) throw new PeerError("Expected provider/model-id");
  if (input.thinkingLevel !== undefined) requireText(input.thinkingLevel, "thinking level", 64);
  requireText(input.prompt, "prompt", MAX_PROMPT_BYTES);
  if (input.name !== undefined) requireText(input.name, "name", 512);
}

/**
 * List actions return arrays of display metadata. Sessions, spawn and send resolve
 * cwd from projectId + workspaceId. Writes return { sessionId, accepted: true }.
 * A failed spawn after confirmed creation throws with error.sessionId for recovery.
 */
export async function peerRequest(peer, input, signal, { onCreate, beforeSend, checkpoint, onDispatch } = {}) {
  const { action, projectId, workspaceId, sessionId, prompt, name } = input ?? {};
  if (!["projects", "workspaces", "sessions", "spawn", "send", "status", "result", "abort"].includes(action))
    throw new PeerError("Unknown peer action");
  if (["spawn", "send", "abort"].includes(action) && peer.id !== "local" && typeof peer.verify !== "function")
    throw new PeerError("Unverified peer route");
  if (["send", "status", "result", "abort"].includes(action) && !validId(sessionId))
    throw new PeerError("Invalid sessionId");
  if (action === "spawn") validateSpawn(input);
  if (action === "send") requireText(prompt, "prompt", MAX_PROMPT_BYTES);
  // Background spawns have their own overall budget. Do not spend one
  // HTTP deadline across all six independent mutations and their scans.
  const request = action === "spawn" && checkpoint
    ? (...args) => client(peer, signal, onDispatch)(...args)
    : client(peer, signal, onDispatch);
  const catalog = action === "sessions" ? sessionOptions(input) : { sessionId };
  if (action === "projects") {
    return rows(await request("/api/projects")).map(({ id, name }) => ({ id, name: catalogLabel(name, id) }));
  }
  if (!validId(projectId)) throw new PeerError("Invalid projectId");
  if (action !== "workspaces" && !validId(workspaceId)) throw new PeerError("Invalid workspaceId");
  const resolution = await request("/api/projects/" + projectId + "/workspaces");
  if (resolution?.projectId !== projectId || !rows(resolution.workspaces).every(w => w.projectId === projectId)) {
    throw new PeerError("Peer workspace project mismatch");
  }
  if (action === "workspaces") {
    return resolution.workspaces.map(({ id, label, isMain }) => ({
      id, label: catalogLabel(label, id), isMain: isMain === true,
    }));
  }
  const cwd = exact(resolution.workspaces, workspaceId, "Workspace").path;
  if (typeof cwd !== "string" || cwd.length > 32768 || !/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(cwd) ||
      /[\x00-\x1f\x7f]/.test(cwd) || !cwd.isWellFormed()) {
    throw new PeerError("Invalid peer workspace path");
  }

  if (action === "status" || action === "result") {
    const base = "/api/sessions/" + sessionId;
    const query = "?cwd=" + encodeURIComponent(cwd);
    const status = projectStatus(await request(base + "/status" + query), sessionId);
    if (action === "status" || status.state !== "idle") return status;
    if (!status.messageCount) return { ...status, state: "pending" };
    const page = await request(base + "/messages" + query + "&limit=8");
    // Browser pages also count compaction summaries and custom messages.
    // Recheck the runtime count instead of equating it with the page total.
    const latest = projectStatus(await request(base + "/status" + query), sessionId);
    if (latest.state !== "idle") return latest;
    if (latest.messageCount !== status.messageCount) return { ...latest, state: "pending" };
    return { ...status, ...finalAnswer(page.messages) };
  }

  if (action !== "spawn") {
    const sessions = await request("/api/sessions?cwd=" + encodeURIComponent(cwd), undefined, { cwd, ...catalog });
    if (action === "sessions") return sessions;
    if (exact(sessions, sessionId, "Session").archived) throw new PeerError("Session archived or outside workspace");
  }

  if (action === "abort") {
    const result = await request("/api/sessions/" + sessionId + "/abort", { cwd });
    if (result?.aborted !== true) throw new PeerError("Abort unconfirmed");
    return { sessionId, aborted: true };
  }

  let target = action === "send" ? sessionId : undefined;
  let stage = "session creation";
  try {
    if (action === "spawn") {
      await checkpoint?.("create");
      const created = await request("/api/sessions", { cwd });
      if (!validId(created?.id) || created.cwd !== cwd || created.archived) {
        throw new PeerError("Invalid created session");
      }
      target = created.id;
      const path = "/api/sessions/" + target;
      if (name !== undefined) {
        stage = "name";
        await checkpoint?.("name", target);
        const renamed = await request(path + "/name", { cwd, name });
        if (renamed?.accepted !== true) throw new PeerError("Missing acceptance");
      }
      if (input.model !== undefined) {
        stage = "model";
        await checkpoint?.("model", target);
        const slash = input.model.indexOf("/");
        const provider = input.model.slice(0, slash), modelId = input.model.slice(slash + 1);
        const status = await request(path + "/model", { cwd, provider, modelId });
        if (status?.sessionId !== target || status.model?.provider !== provider || status.model?.id !== modelId)
          throw new PeerError("Requested model was not selected");
      }
      if (input.thinkingLevel !== undefined) {
        stage = "thinking level";
        await checkpoint?.("thinking", target);
        const status = await request(path + "/thinking-level", { cwd, level: input.thinkingLevel });
        if (status?.sessionId !== target || status.thinkingLevel !== input.thinkingLevel)
          throw new PeerError("Requested thinking level was not selected");
      }
      if (onCreate) {
        stage = "reply registration";
        await checkpoint?.("bind", target);
        await onCreate(target);
      }
    }
    stage = "prompt";
    await checkpoint?.("prompt", target);
    if (beforeSend) await beforeSend();
    const sent = await request("/api/sessions/" + target + "/prompt", { cwd, text: prompt });
    if (sent?.accepted !== true) throw new PeerError("Missing acceptance");
    return { sessionId: target, accepted: true };
  } catch (error) {
    const created = action === "spawn" && target !== undefined;
    const detail = error instanceof PeerError ? error.message : "Request failed";
    const prefix = created ? "Session created, " : "Peer ";
    const failure = new PeerError(prefix + stage + " unconfirmed. " + detail);
    if (created) failure.sessionId = target;
    throw failure;
  }
}
