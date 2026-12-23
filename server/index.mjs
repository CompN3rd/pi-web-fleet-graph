import { graphIdentities } from "./graph-identities.mjs";
import { readConfig, validId } from "./config.mjs";
import { createKnowledge } from "./knowledge.mjs";
import { backendRevision, listPeers, peerRequest, readResource } from "./peer.mjs";
import { createWiki, compactCard } from "./wiki.mjs";
import { readSource } from "./source.mjs";
import { createReplies } from "./replies.mjs";

function resource(value) {
  const body = Buffer.from(JSON.stringify(value));
  return { body, contentType: "application/json", contentLength: body.length };
}

async function remoteIdentity(peer, revision, signal) {
  const { id } = await readResource(peer, revision, "identity", {}, signal);
  if (!validId(id) || id.length > 128) throw new Error("Invalid fleet origin");
  return id;
}

export async function pull(peer, knowledge, version, signal, origin, revision) {
  revision ??= await backendRevision(peer, signal);
  origin ??= await remoteIdentity(peer, revision, signal);
  const result = await readResource(peer, revision, "knowledge", { version, origin }, signal);
  if (result?.origin !== origin) throw new Error("Unexpected fleet identity");
  if (result.unchanged === true && version !== undefined && result.version === version) return version;
  await knowledge.merge(origin, result);
  return result.version;
}

async function batches(items, signal, run) {
  for (let i = 0; i < items.length && !signal.aborted; i += 4)
    await Promise.all(items.slice(i, i + 4).map(run));
}

function backgroundSync(config, knowledge, signal, logger, known) {
  const status = new Map();
  let timer;
  async function cycle() {
    try {
      const peers = await listPeers(config, signal);
      const selected = peers.filter(p => p.sync || p.syncOrigins.length);
      const sources = new Set();
      await batches(selected, signal, async peer => {
        try {
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
          const revision = await backendRevision(peer, deadline);
          const origins = [...peer.syncOrigins];
          if (peer.sync) {
            const origin = await remoteIdentity(peer, revision, deadline);
            await known.remember(peer, origin);
            origins.unshift(origin);
          }
          for (const origin of origins) {
            if (origin === config.id || sources.has(origin)) throw new Error("Conflicting origin");
            sources.add(origin);
            const cached = await knowledge.cached(origin);
            await pull(peer, knowledge, cached?.version, deadline, origin, revision);
          }
          status.set(peer.id, "synced");
        } catch {
          if (!signal.aborted && status.get(peer.id) !== "unavailable")
            logger.warn("Fleet index unavailable", { peer: peer.id });
          status.set(peer.id, "unavailable");
        }
      });
    } catch {
      if (!signal.aborted) logger.warn("PI WEB machine registry unavailable for sync");
    }
    if (!signal.aborted) timer = setTimeout(cycle, config.intervalSeconds * 1000).unref();
  }
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  return {
    status,
    start() {
      if (config.sync === true || (Array.isArray(config.sync) && config.sync.length) || Object.keys(config.syncOrigins).length) void cycle();
    },
  };
}

// A neighbor only reports its own origin here. Never request topology while
// assembling topology, even on a cycle of mutually configured gateways.
function topology(config, lifetimeSignal, known) {
  let expires = 0;
  let cache;
  async function inventory() {
    const signal = AbortSignal.any([lifetimeSignal, AbortSignal.timeout(3200)]);
    const machines = await listPeers(config, signal);
    const direct = machines.slice(0, 32);
    await batches(direct, signal, async peer => {
      try {
        const revision = await backendRevision(peer, signal);
        if (revision) await known.remember(peer, await remoteIdentity(peer, revision, signal));
      } catch { /* Retain the last known alias for offline machines. */ }
    });
    return { peers: direct.map(peer => ({
      machineId: peer.id, name: peer.name, id: known.get(peer) ?? config.id + "." + peer.id,
    })), incomplete: machines.length > direct.length };
  }
  return () => {
    if (Date.now() >= expires) {
      expires = Date.now() + 120000;
      cache = inventory().catch(() => {
        expires = Date.now() + 10000;
        return { peers: [], incomplete: true };
      });
    }
    return cache;
  };
}

function activityTracker(providers) {
  const requests = new Map();
  function prune() {
    for (const [key, request] of requests)
      if (request.expires <= Date.now()) requests.delete(key);
  }
  return {
    update({ key, provider }) {
      prune();
      if (typeof key !== "string" || key.length > 64) throw new Error("Invalid activity key");
      if (provider === null) requests.delete(key);
      else {
        if (typeof provider !== "string" || !provider.trim() || provider.length > 128)
          throw new Error("Invalid provider");
        if (requests.size < 512 || requests.has(key))
          requests.set(key, { provider, expires: Date.now() + 45000 });
      }
      return true;
    },
    list() {
      prune();
      const labels = providers.map(({ name, account }) => ({ name, account, active: false }));
      const active = new Set([...requests.values()].map(r => r.provider));
      for (const name of active) {
        const matches = labels.filter(p => p.name === name);
        // A provider signal alone cannot identify one of multiple login accounts.
        if (matches.length === 1) matches[0].active = true;
        else labels.push({ name, active: true });
      }
      return labels;
    },
  };
}

export default {
  apiVersion: 5,
  name: "Fleet Node",
  async activate({ dataDirectory, lifetimeSignal, logger, settings }) {
    const config = await readConfig(settings, dataDirectory);
    const options = { directory: dataDirectory, origin: config.id, embeddingModel: config.embeddingModel };
    const knowledge = createKnowledge(options);
    const findings = createKnowledge({ ...options, localOnly: true });
    const wiki = await createWiki(config, dataDirectory, knowledge, findings);
    const known = await graphIdentities(dataDirectory, logger);
    const neighbors = topology(config, lifetimeSignal, known);
    const activity = activityTracker(config.providers);
    const sync = backgroundSync(config, knowledge, lifetimeSignal, logger, known);
    const replies = await createReplies(config, dataDirectory, lifetimeSignal, logger);
    return {
      start() { sync.start(); replies.start(); },
      peer: {
        async resource({ scope, operation, input }) {
          if (scope.kind !== "machine") throw new Error("Expected machine scope");
          if (operation === "identity") return resource({ id: config.id });
          if (operation === "reply") return resource(replies.read(input));
          if (operation === "topology") return resource({
            id: config.id, ...await neighbors(), providers: activity.list(),
          });
          if (operation === "knowledge") {
            const requested = input?.origin ?? config.id;
            const snapshot = requested === config.id && config.shareKnowledge
              ? await knowledge.snapshot()
              : config.forwardOrigins.includes(requested) ? await knowledge.cached(requested) : undefined;
            if (!snapshot) throw new Error("Fleet resource unavailable");
            const { origin, version } = snapshot;
            return resource(input?.version === version ? { origin, version, unchanged: true } : snapshot);
          }
          throw new Error("Fleet resource unavailable");
        },
        async request({ scope, operation, input, signal = lifetimeSignal }) {
          if (scope.kind !== "machine") throw new Error("Expected machine scope");
          if (operation === "activity") return activity.update(input);
          if (operation === "bind") return replies.bind(input);
          if (operation === "reply") return replies.answer(input, false);
          if (operation === "finish") return replies.answer(input, true);
          if (operation === "status") {
            const peers = await listPeers(config, signal);
            return {
              id: config.id, shareKnowledge: config.shareKnowledge, autoExtract: config.autoExtract,
              peers: peers.map(p => ({
                id: p.id, name: p.name, allowWrite: p.allowWrite,
                sync: p.sync || p.syncOrigins.length ? sync.status.get(p.id) ?? "pending" : "off",
              })),
            };
          }
          if (operation === "remote") {
            const peer = (await listPeers(config, signal)).find(p => p.id === input.peer);
            if (!peer) throw new Error("Unknown direct fleet peer");
            try {
              if (input.action === "spawn") return await replies.spawn(peer, input, input.parent, signal);
              return await peerRequest(peer, input, signal);
            } catch (error) {
              if (error.sessionId) throw new Error(error.message + " Session ID: " + error.sessionId);
              throw error;
            }
          }
          if (operation === "preferences") return {
            autoExtract: config.autoExtract, autoDistill: config.autoDistill, autoRecall: config.autoRecall,
            ...(config.knowledgeModel ? { knowledgeModel: config.knowledgeModel } : {}),
          };
          if (operation === "project") return wiki.project(input);
          if (operation === "search") return wiki.search(input);
          if (operation === "recall") return config.autoRecall ? wiki.search({ ...input, limit: 3 }, true) : [];
          if (operation === "source") return readSource(config, await wiki.lookup(input), input, signal);
          if (operation === "wiki-prepare") return wiki.prepare(input);
          if (operation === "wiki") return wiki.page(input);
          if (operation === "promote") {
            if (!config.autoExtract || !validId(input.id)) throw new Error("Invalid local finding");
            const row = await findings.lookup({ origin: config.id, id: input.id });
            if (!row) throw new Error("Local finding unavailable");
            const entry = await knowledge.publish({ ...compactCard(row), project: row.project }, { reuse: true });
            return { ...entry, origin: config.id };
          }
          if (operation === "extract" || operation === "publish") {
            const local = operation === "extract";
            if (local && !config.autoExtract) return false;
            const card = compactCard(input);
            const entry = await (local ? findings : knowledge).publish({ ...card, project: wiki.resolve(input) });
            return entry && { ...entry, origin: config.id, ...(local ? { localOnly: true } : {}) };
          }
          if (operation === "remove") return await knowledge.remove(input) || findings.remove(input);
          throw new Error("Unknown fleet operation");
        },
      },
    };
  },
};
