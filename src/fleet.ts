import type { ApplicationPanelContextV5 } from "@jmfederico/pi-web/plugin-api";

type Provider = { name: string; account?: string; active: boolean };
type Node = {
  id: string;
  name: string;
  status: "online" | "offline" | "unknown";
  providers: Provider[];
};
export type Fleet = {
  center: string;
  nodes: Node[];
  edges: { from: string; to: string }[];
  warnings: string[];
};

type Peer = { id: string; name: string; machineId?: string };
type Report = { incomplete?: boolean; id?: string; peers: Peer[]; providers: Provider[] };
const valid = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 256;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const machineId = (id: unknown): id is string =>
  valid(id) && /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(id);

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
async function catalog(path: string, signal: AbortSignal) {
  const entry = cache.get(path);
  if (entry && entry.expires > Date.now()) return entry.value;
  const value = await get(path, signal);
  signal.throwIfAborted();
  if (cache.size >= 128) cache.clear();
  cache.set(path, { expires: Date.now() + 120000, value });
  return value;
}

async function report(base: string, signal: AbortSignal): Promise<Report> {
  const path = base + "plugins";
  const { plugins } = await catalog(path, signal);
  if (!Array.isArray(plugins)) throw new Error("Invalid plugin inventory");
  const server = plugins.find(p => p?.id === "fleet-node")?.server;
  if (server?.state !== "active" || !valid(server.activeRevision))
    return { peers: [], providers: [] };
  const query = new URLSearchParams({ revision: server.activeRevision, input: "{}" });
  const result = await get(base + "paired-plugin-backends/fleet-node/resources/topology?" + query, signal)
    .catch(error => { cache.delete(path); throw error; });
  if (!Array.isArray(result.peers) || !Array.isArray(result.providers))
    throw new Error("Invalid topology");
  return {
    incomplete: result.incomplete === true,
    id: machineId(result.id) ? result.id : undefined,
    peers: result.peers.slice(0, 32).flatMap(p =>
      machineId(p?.id) && valid(p.name)
        ? [{ id: p.id, name: p.name, machineId: machineId(p.machineId) ? p.machineId : undefined }] : []),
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
  const [detail, catalogResult] = await Promise.allSettled([
    report(base, signal), catalog(base + "models", signal),
  ]);
  if (detail.status === "rejected") warnings.push(node.name + " · topology unavailable");
  const data = detail.status === "fulfilled" ? detail.value : undefined;
  if (data?.incomplete) warnings.push(node.name + " · local registry unavailable");
  node.providers = data?.providers ?? [];
  const names = new Set(node.providers.map(p => p.name));
  if (catalogResult.status === "fulfilled" && Array.isArray(catalogResult.value.models)) {
    for (const model of catalogResult.value.models) {
      if (names.size >= 128) break;
      if (valid(model?.provider) && !names.has(model.provider)) {
        names.add(model.provider);
        node.providers.push({ name: model.provider, active: false });
      }
    }
  } else warnings.push(node.name + " · model inventory unavailable");
  return data;
}

export async function loadFleet({ machine }: ApplicationPanelContextV5, signal: AbortSignal): Promise<Fleet> {
  const { machines } = await get("machines", signal);
  if (!Array.isArray(machines)) throw new Error("Invalid PI WEB machine inventory");
  const nodes = new Map<string, Node>();
  const warnings: string[] = [];
  for (const m of [machine, ...machines]) {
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
  const aliases = new Map<string, string>();
  // Gateway aliases also resolve a peer whose machine is currently offline.
  for (const peer of reports.get("local")?.peers ?? [])
    if (peer.machineId && nodes.has(peer.machineId)) aliases.set(peer.id, peer.machineId);
  for (const node of direct) {
    if (nodes.has("local")) connect("local", node.id);
    const id = reports.get(node.id)?.id;
    if (!id) continue;
    if (aliases.has(id) && aliases.get(id) !== node.id) {
      warnings.push("Conflicting fleet ID · " + id);
      aliases.set(id, "");
    } else aliases.set(id, node.id);
  }
  for (const node of direct) {
    for (const peer of reports.get(node.id)?.peers ?? []) {
      const id = aliases.get(peer.id) || "peer:" + peer.id;
      if (!nodes.has(id)) {
        if (nodes.size >= 128) {
          if (!warnings.includes("Additional peers omitted")) warnings.push("Additional peers omitted");
          continue;
        }
        nodes.set(id, { id, name: peer.name, status: "unknown", providers: [] });
      }
      connect(node.id, id);
    }
  }
  return { center: machine.id, nodes: [...nodes.values()], edges, warnings };
}
