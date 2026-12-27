import { graphIdentities, verifyRoute } from "./graph-identities.mjs";
import { codexMatcher } from "./accounts.mjs";
import { readConfig } from "./config.mjs";
import { createKnowledge } from "./knowledge.mjs";
import { peerRequest, readResource } from "./peer.mjs";
import { createWiki, compactCard } from "./wiki.mjs";
import { readSource } from "./source.mjs";
import { createReplies } from "./replies.mjs";

function resource(value) {
  const body = Buffer.from(JSON.stringify(value));
  return { body, contentType: "application/json", contentLength: body.length };
}

async function fetchSnapshot(peer, revision, origin, version, signal) {
  const result = await readResource(peer, revision, "knowledge", { version, origin }, signal);
  if (result?.origin !== origin) throw new Error("Unexpected fleet identity");
  if (result.unchanged === true && version !== undefined && result.version === version) return;
  return result;
}

async function batches(items, signal, run) {
  for (let i = 0; i < items.length && !signal.aborted; i += 4)
    await Promise.all(items.slice(i, i + 4).map(run));
}

export function backgroundSync(config, knowledge, signal, logger, known) {
  const status = new Map();
  let timer;
  async function cycle() {
    try {
      const peers = await known.scan(signal);
      // One discovery pass and one confirmation pass per cycle, independent
      // of the number of sources. A direct writer takes precedence over relays.
      const direct = new Set(peers.map(p => p.origin ?? p.lastKnown));
      const selected = peers.filter(p => p.target && p.origin);
      const updates = [];
      const failed = new Set();
      await batches(selected, signal, async peer => {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
        const sources = [peer.origin, ...peer.syncOrigins.filter(origin => !direct.has(origin))];
        for (const origin of sources) {
          try {
            const cached = await knowledge.cached(origin);
            const snapshot = await fetchSnapshot(peer, peer.revision, origin, cached?.version, deadline);
            if (snapshot) updates.push({ peer, origin, snapshot });
          } catch { failed.add(peer.origin); }
        }
      });
      if (updates.length) {
        const current = await known.scan(signal);
        for (const { peer, origin, snapshot } of updates) {
          try {
            verifyRoute(peer, current);
            if (origin !== peer.origin && current.some(p => (p.origin ?? p.lastKnown) === origin)) continue;
            await knowledge.merge(origin, snapshot);
          } catch { failed.add(peer.origin); }
        }
      }
      for (const { origin } of selected) {
        if (failed.has(origin) && !signal.aborted && status.get(origin) !== "unavailable")
          logger.warn("Fleet index unavailable", { origin });
        status.set(origin, failed.has(origin) ? "unavailable" : "synced");
      }
    } catch {
      if (!signal.aborted) logger.warn("PI WEB machine registry unavailable for sync");
    }
    if (!signal.aborted) timer = setTimeout(cycle, config.intervalSeconds * 1000).unref();
  }
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  return {
    status,
    start: cycle,
  };
}

// A neighbor only reports its own origin here. Never request topology while
// assembling topology, even on a cycle of mutually configured gateways.
const syncState = (peer, sync) => peer.target && peer.origin ? sync.status.get(peer.origin) ?? "pending" : "off";

async function topology(known, lifetime, sync) {
  try {
    const machines = await known.scan(AbortSignal.any([lifetime, AbortSignal.timeout(3200)]));
    return { peers: machines.slice(0, 32).map(p => ({
      machineId: p.id, name: p.name, id: p.origin ?? p.lastKnown, identity: p.identity, sync: syncState(p, sync),
    })), incomplete: machines.length > 32 };
  } catch {
    return { peers: [], incomplete: true };
  }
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
      const labels = providers.map(({ name, account }) => ({ name: name.trim(), account, active: false }));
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
    const wiki = await createWiki(config, dataDirectory, knowledge);
    const known = await graphIdentities(dataDirectory, config);
    const activity = activityTracker(config.providers);
    const codexAccount = codexMatcher(config);
    const sync = backgroundSync(config, knowledge, lifetimeSignal, logger, known);
    const replies = await createReplies(config, dataDirectory, lifetimeSignal, logger, known);
    return {
      start() { sync.start(); replies.start(); },
      peer: {
        async resource({ scope, operation, input }) {
          if (scope.kind !== "machine") throw new Error("Expected machine scope");
          if (operation === "identity") return resource({ id: config.id });
          if (operation === "reply") return resource(replies.read(input));
          if (operation === "topology") return resource({
            id: config.id, ...await topology(known, lifetimeSignal, sync), providers: activity.list(),
            codexRef: await codexAccount(),
          });
          if (operation === "knowledge") {
            const requested = input?.origin ?? config.id;
            const snapshot = requested === config.id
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
            const peers = await known.scan(signal);
            return {
              id: config.id,
              peers: peers.map(p => ({
                machineId: p.id, peer: p.target ?? null, name: p.name,
                origin: p.origin ?? null, lastKnown: p.lastKnown ?? null, identity: p.identity,
                sync: syncState(p, sync),
              })),
            };
          }
          if (operation === "remote") {
            // Leave room to identify a slow catalog phase before the host's
            // 10s callback deadline. Never shorten or retry a mutation.
            const catalog = ["projects", "workspaces", "sessions"].includes(input.action);
            const budget = catalog ? AbortSignal.timeout(8500) : undefined;
            const deadline = budget ? AbortSignal.any([signal, budget]) : signal;
            let phase = "identity discovery";
            try {
              const peer = await known.resolve(input.peer, deadline);
              if (input.action === "spawn") return await replies.spawn(peer, input, input.parent, signal);
              phase = "catalog read";
              const result = await peerRequest(peer, input, deadline);
              phase = "route verification";
              if (!["send", "abort"].includes(input.action)) await peer.verify(deadline);
              return result;
            } catch (error) {
              if (budget?.aborted && !signal.aborted)
                throw new Error(`Fleet ${input.action} exceeded 8500ms total during ${phase}`);
              if (error.sessionId) throw new Error(error.message + " Session ID: " + error.sessionId);
              throw error;
            }
          }
          if (operation === "preferences") return {
            autoDistill: config.autoDistill, autoRecall: config.autoRecall,
            ...(config.knowledgeModel ? { knowledgeModel: config.knowledgeModel } : {}),
          };
          if (operation === "project") return wiki.project(input);
          if (operation === "search") return wiki.search(input);
          if (operation === "recall") return config.autoRecall ? wiki.search({ ...input, limit: 3 }, true) : [];
          if (operation === "source") return readSource(config, await wiki.lookup(input), input, signal, known);
          if (operation === "wiki-prepare") return wiki.prepare(input);
          if (operation === "wiki") return wiki.page(input);
          if (operation === "extract" || operation === "publish") {
            const card = compactCard(input);
            const entry = await knowledge.publish({ ...card, project: wiki.resolve(input) },
              { automatic: operation === "extract" });
            return entry && { ...entry, origin: config.id };
          }
          if (operation === "remove") return knowledge.remove(input);
          throw new Error("Unknown fleet operation");
        },
      },
    };
  },
};
