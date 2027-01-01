import type { ApplicationPanelContextV5 } from "@jmfederico/pi-web/plugin-api";

type Provider = { name: string; account?: string; ref?: string; active: boolean };
export type Stats = {
  cards: number; cardLimit: number; bytes: number; byteLimit: number;
  version: number; projects: number; largest: number[];
  automatic?: number; curated?: number; autoLimit?: number; autoBytes?: number; autoByteLimit?: number;
  evictions?: number; failedWrites?: number; rejections?: number;
};
type Pull = {
  attemptAt: number; successAt?: number; durationMs: number; staleAfterMs: number;
  kind: "full" | "delta" | "unchanged" | "failed"; bytes?: number;
};
type GatewayHint = { sync?: string; cached?: Stats; pull?: Pull; capacityBlocked?: boolean };
type Node = GatewayHint & {
  id: string;
  slot?: string;
  name: string;
  identity?: string;
  connection?: "local" | "direct" | "indirect";
  writeRouteConfirmed?: boolean;
  labelRevision?: string;
  origin?: string;
  knowledge?: Stats;
  status: "online" | "offline" | "unknown";
  providers: Provider[];
};
export type Fleet = {
  center: string;
  nodes: Node[];
  edges: { from: string; to: string }[];
  warnings: string[];
  providerLabels?: Map<string, LabelRow>;
};

export type LabelRow = [name: string, subject: string, value: string | null, version: number, writer: string];
export const labelId = (name: string, subject: string) => JSON.stringify([name, subject]);

export function mergeLabel(labels: Map<string, LabelRow>, row: LabelRow) {
  const id = labelId(row[0], row[1]);
  const old = labels.get(id);
  if (!old || row[3] > old[3] || (row[3] === old[3] && (row[4] > old[4] ||
      (row[4] === old[4] && old[2] !== null && (row[2] === null || row[2] > old[2]))))) labels.set(id, row);
}


type Peer = GatewayHint & { id?: string; name: string; machineId?: string; identity?: string };
type Report = {
  codexRef?: string; incomplete?: boolean; id?: string; bare?: boolean; peers: Peer[]; providers: Provider[]; knowledge?: Stats;
  providerLabels?: LabelRow[]; labelRevision?: string;
};
const valid = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 256;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const originId = (id: unknown): id is string =>
  typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
function labelRow(value: unknown): value is LabelRow {
  if (!Array.isArray(value) || value.length !== 5) return false;
  const [name, subject, nickname, version, writer] = value;
  const text = (s: unknown): s is string => valid(s) && s.length <= 128 && s === s.trim() && !/[\x00-\x1f\x7f]/.test(s);
  return text(name) && originId(writer) && (originId(subject) ? writer === subject :
    name === "openai-codex" && typeof subject === "string" && /^[a-f0-9]{32}$/.test(subject)) &&
    (nickname === null || text(nickname)) && Number.isSafeInteger(version) && version > 0;
}

export async function saveProviderLabel(node: Node, name: string, subject: string, value: string, seen: number, signal: AbortSignal) {
  if (!node.slot || !node.labelRevision || !node.origin) throw new Error("Shared provider labels unavailable");
  const response = await fetch("./api/machines/" + encodeURIComponent(node.slot) + "/paired-plugin-backends/fleet-node/provider-label", {
    method: "POST", redirect: "error", credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scope: "machine", revision: node.labelRevision,
      input: { origin: node.origin, name, subject, value, seen } }), signal,
  });
  if (!response.ok) throw new Error("Unable to save provider label");
  const row: unknown = await response.json();
  if (!labelRow(row) || row[0] !== name || row[1] !== subject || row[2] !== (value || null) || row[3] < seen)
    throw new Error("Unconfirmed provider label");
  return row;
}

const machineId = (id: unknown): id is string =>
  valid(id) && /^[a-zA-Z0-9_-][a-zA-Z0-9._~-]*$/.test(id);

// This is the compatibility boundary for PI WEB's browser endpoints. Use only
// gateway-relative URLs, including when a remote reports additional peers.
async function get(path: string, signal: AbortSignal) {
  const response = await fetch("./api/" + path, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    redirect: "error", cache: "no-store", credentials: "same-origin",
  });
  if (!response.ok) throw new Error("PI WEB request failed");
  const data: unknown = await response.json();
  if (!record(data)) throw new Error("Invalid PI WEB response");
  return data;
}

const cache = new Map<string, { expires: number; value: Record<string, unknown> }>();
async function catalog(path: string, signal: AbortSignal, origin: string) {
  const key = path + ":" + origin;
  const entry = cache.get(key);
  if (entry && entry.expires > Date.now()) return entry.value;
  const value = await get(path, signal);
  signal.throwIfAborted();
  if (cache.size >= 128) cache.clear();
  cache.set(key, { expires: Date.now() + 120000, value });
  return value;
}

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// Keep only bounded, numeric aggregates. A malformed extension to topology
// must not discard the machine, its routes or its provider inventory.
function stats(value: unknown, author: boolean): Stats | undefined {
  if (!record(value)) return;
  const { cards, cardLimit, bytes, byteLimit, version, projects, largest } = value;
  if (!count(cards) || !count(cardLimit) || !cardLimit || cards > cardLimit ||
      !count(bytes) || !count(byteLimit) || !byteLimit || bytes > byteLimit ||
      !count(version) || !count(projects) || projects > cards || (cards > 0 && (!version || !projects || !bytes)) ||
      !Array.isArray(largest) ||
      largest.length > Math.min(3, projects) || !largest.every(n => count(n) && n > 0) ||
      largest.reduce((sum, n) => sum + n, 0) > cards) return;
  const result: Stats = { cards, cardLimit, bytes, byteLimit, version, projects, largest };
  if (author) {
    for (const key of ["automatic", "curated", "autoLimit", "autoBytes", "autoByteLimit",
      "evictions", "failedWrites", "rejections"] as const) {
      if (value[key] === undefined) continue;
      if (!count(value[key])) return;
      result[key] = value[key];
    }
    const { curated, autoLimit = cardLimit, autoBytes, autoByteLimit = byteLimit } = result;
    const automatic = result.automatic ?? (curated !== undefined ? cards - curated : undefined);
    if (!autoLimit || autoLimit > cardLimit || !autoByteLimit || autoByteLimit > byteLimit ||
        (automatic ?? 0) > Math.min(cards, autoLimit) || (curated ?? 0) > cards ||
        (automatic !== undefined && curated !== undefined && automatic + curated !== cards) ||
        (autoBytes ?? 0) > Math.min(cards ? bytes : 0, autoByteLimit) ||
        (automatic !== undefined && autoBytes !== undefined && (automatic === 0) !== (autoBytes === 0))) return;
  }
  return result;
}

function pullStats(value: unknown): Pull | undefined {
  if (!record(value)) return;
  const { kind, attemptAt, successAt, observedAt, durationMs, staleAfterMs, bytes } = value;
  if ((kind !== "full" && kind !== "delta" && kind !== "unchanged" && kind !== "failed") ||
      !count(attemptAt) || !count(staleAfterMs) || !staleAfterMs ||
      (observedAt !== undefined && !count(observedAt)) ||
      typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return;
  // Anchor the gateway's reported ages once, so they keep advancing between polls.
  const offset = observedAt === undefined ? 0 : Date.now() - observedAt;
  return { kind, attemptAt: attemptAt + offset, durationMs, staleAfterMs,
    successAt: count(successAt) ? successAt + offset : undefined, bytes: count(bytes) ? bytes : undefined };
}

async function report(base: string, signal: AbortSignal): Promise<Report> {
  const path = base + "plugins";
  const { plugins } = await get(path, signal);
  if (!Array.isArray(plugins)) throw new Error("Invalid plugin inventory");
  const matches = plugins.filter(p => p?.id === "fleet-node");
  const server = matches[0]?.server;
  if (matches.length !== 1 || server?.state !== "active" || !valid(server.activeRevision))
    return { bare: matches.length === 0, peers: [], providers: [] };
  const query = new URLSearchParams({ revision: server.activeRevision, input: "{}" });
  const result = await get(base + "paired-plugin-backends/fleet-node/resources/topology?" + query, signal);
  if (!originId(result.id) || !Array.isArray(result.peers) || !Array.isArray(result.providers))
    throw new Error("Invalid topology");
  const providerLabels = Array.isArray(result.providerLabels) && result.providerLabels.length <= 1024
    ? result.providerLabels.filter(labelRow) : undefined;
  return {
    providerLabels, labelRevision: providerLabels ? server.activeRevision : undefined,
    codexRef: typeof result.codexRef === "string" && /^[0-9a-f]{32}$/.test(result.codexRef)
      ? result.codexRef : undefined,
    incomplete: result.incomplete === true,
    id: result.id,
    knowledge: stats(result.knowledge, true),
    peers: result.peers.slice(0, 32).flatMap(p =>
      valid(p?.name) && (originId(p.id) || machineId(p.machineId))
        ? [{ id: originId(p.id) ? p.id : undefined, name: p.name,
          machineId: machineId(p.machineId) ? p.machineId : undefined,
          cached: stats(p.cached, false), pull: pullStats(p.pull),
          capacityBlocked: typeof p.capacityBlocked === "boolean" ? p.capacityBlocked : undefined,
          sync: ["off", "pending", "synced", "unavailable"].includes(p.sync) ? p.sync : undefined,
          identity: ["confirmed", "conflict", "changed", "last-known", "bare", "unknown"].includes(p.identity)
            ? p.identity : undefined }] : []),
    providers: result.providers.slice(0, 128).flatMap(p =>
      valid(p?.name) ? [{ name: p.name, active: p.active === true,
        ...(valid(p.account) ? { account: p.account } : {}) }] : []),
  };
}

async function inspect(node: Node, signal: AbortSignal, warnings: string[]) {
  const base = "machines/" + encodeURIComponent(node.id) + "/";
  const health = await get(base + "health", signal);
  node.status = health.ok === true ? "online" : health.status === "offline" ? "offline" : "unknown";
  if (node.status !== "online") return;
  if (record(health.sessiond) && health.sessiond.available === false) {
    node.status = "offline";
    warnings.push(node.name + " · web reachable, session daemon unavailable");
    return;
  }
  const data = await report(base, signal).catch(() => {
    warnings.push(node.name + " · topology unavailable");
    return undefined;
  });
  const catalogResult = await (data?.id ? catalog(base + "models", signal, data.id) : get(base + "models", signal))
    .catch(() => undefined);
  if (data?.incomplete) warnings.push(node.name + " · discovery incomplete");
  node.providers = data?.providers ?? [];
  const names = new Set(node.providers.map(p => p.name));
  if (Array.isArray(catalogResult?.models)) {
    for (const model of catalogResult.models) {
      if (names.size >= 128) break;
      if (valid(model?.provider) && !names.has(model.provider)) {
        names.add(model.provider);
        node.providers.push({ name: model.provider, active: false });
      }
    }
  } else warnings.push(node.name + " · model inventory unavailable");
  if (data?.codexRef) {
    const codex = node.providers.filter(p => p.name.trim() === "openai-codex");
    if (codex.length === 1 && !codex[0].account) codex[0].ref = data.codexRef;
  }
  return data;
}

export async function loadFleet({ machine }: ApplicationPanelContextV5, signal: AbortSignal): Promise<Fleet> {
  const { machines } = await get("machines", signal);
  if (!Array.isArray(machines)) throw new Error("Invalid PI WEB machine inventory");
  const nodes = new Map<string, Node>();
  const warnings: string[] = [];
  const selected = machines.find(m => m?.id === machine.id) ?? machine;
  for (const m of [selected, ...machines]) {
    if (nodes.size >= 32) { warnings.push("Showing up to 32 gateway machines"); break; }
    if (machineId(m?.id) && valid(m.name) && !nodes.has(m.id))
      nodes.set(m.id, { id: m.id, name: m.name, status: "unknown", providers: [] });
  }
  const direct = [...nodes.values()];
  const reports = new Map<string, Report>();
  let cursor = 0;
  async function worker() {
    while (cursor < direct.length) {
      signal.throwIfAborted();
      const node = direct[cursor++];
      try {
        const result = await inspect(node, signal, warnings);
        if (result) reports.set(node.id, result);
      } catch {
        signal.throwIfAborted();
        warnings.push(node.name + " · status unavailable");
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, direct.length) }, worker));
  signal.throwIfAborted();
  const edges: Fleet["edges"] = [];
  function connect(from: string, to: string) {
    if (from !== to && !edges.some(e => e.from === from && e.to === to)) edges.push({ from, to });
  }
  // Match gateway slots only within the local report. Other gateways can
  // give the same origin entirely different machine IDs.
  const hints = new Map(reports.get("local")?.peers.map(p => [p.machineId, p]));
  const owners = new Map<string, Node[]>();
  const slots = new Map(nodes);
  nodes.clear();
  for (const [slot, node] of slots) {
    const hint = hints.get(slot);
    const live = reports.get(slot)?.id;
    const origin = live ?? hint?.id;
    node.slot = slot;
    node.connection = slot === "local" ? "local" : "direct";
    node.origin = origin;
    node.identity = live && hint?.id && live !== hint.id ? "conflict"
      : hint?.identity === "conflict" || hint?.identity === "changed" ? hint.identity
      : live ? "confirmed" : origin ? "last-known" : hint?.identity;
    if (!origin && node.identity === "conflict") warnings.push(node.name + " · ambiguous gateway route");
    if (origin) {
      const group = owners.get(origin) ?? [];
      group.push(node);
      owners.set(origin, group);
    }
    node.id = "machine:" + slot;
  }
  for (const [origin, group] of owners) {
    if (group.length > 1 || group[0].identity === "conflict") {
      for (const node of group) node.identity = "conflict";
      warnings.push("Conflicting fleet ID · " + origin + " · " + group.map(n => n.name).join(", "));
    } else group[0].id = origin;
  }
  const providerLabels = new Map<string, LabelRow>();
  for (const [slot, node] of slots) {
    nodes.set(node.id, node);
    if (node.identity === "changed") warnings.push(node.name + " · fleet identity changed");
    if (node.identity === "changed" || node.identity === "conflict") continue;
    const live = reports.get(slot);
    node.knowledge = live?.knowledge;
    const hint = hints.get(slot);
    if (node.identity === "confirmed") {
      for (const row of live?.providerLabels ?? []) mergeLabel(providerLabels, row);
      if (slot === "local" || (hint?.identity === "confirmed" && live?.id === hint.id))
        node.labelRevision = live?.labelRevision;
    }
    if (slot === "local" || !hint) continue;
    node.writeRouteConfirmed = (hint.identity === "confirmed" && !!live?.id && live.id === hint.id) ||
      (hint.identity === "bare" && !hint.id && live?.bare === true);
    // Last-known origins may retain a gateway copy even when unreachable.
    if (hint.id && hint.id === node.origin) {
      node.sync = hint.sync;
      node.cached = hint.cached;
      node.pull = hint.pull;
      node.capacityBlocked = hint.capacityBlocked;
    }
  }
  const local = slots.get("local");
  for (const [slot, node] of slots) {
    if (local) connect(local.id, node.id);
    if (slot === "local") continue;
    for (const peer of reports.get(slot)?.peers ?? []) {
      const conflict = peer.identity === "conflict" || (peer.id && owners.get(peer.id)?.some(n => n.identity === "conflict"));
      if (conflict) {
        warnings.push(node.name + " · ambiguous neighbor " + peer.name);
        continue;
      }
      const id = peer.id ?? "neighbor:" + node.id + ":" + peer.machineId;
      if (!nodes.has(id)) {
        if (nodes.size >= 128) {
          if (!warnings.includes("Additional peers omitted")) warnings.push("Additional peers omitted");
          continue;
        }
        nodes.set(id, { id, name: peer.name, status: "unknown", connection: "indirect", origin: peer.id, identity: peer.identity, providers: [] });
      }
      connect(node.id, id);
    }
  }
  return { center: slots.get(machine.id)?.id ?? machine.id, nodes: [...nodes.values()], edges, warnings, providerLabels };
}
