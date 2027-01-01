import { graphIdentities } from "./graph-identities.mjs";
import { backgroundSync } from "./sync.mjs";
import { codexMatcher } from "./accounts.mjs";
import { readConfig } from "./config.mjs";
import { createKnowledge } from "./knowledge.mjs";
import { peerRequest } from "./peer.mjs";
import { createWiki, compactCard } from "./wiki.mjs";
import { readSource } from "./source.mjs";
import { createReplies } from "./replies.mjs";
import { createProviderLabels } from "./provider-labels.mjs";

function resource(value) {
  const body = Buffer.from(JSON.stringify(value));
  return { body, contentType: "application/json", contentLength: body.length };
}
export { backgroundSync };

// A neighbor only reports its own origin here. Never request topology while
// assembling topology, even on a cycle of mutually configured gateways.
const syncState = (peer, sync) => peer.target && peer.origin ? sync.status.get(peer.origin) ?? "pending" : "off";

async function topology(known, lifetime, sync, knowledge, origin) {
  const deadline = AbortSignal.any([lifetime, AbortSignal.timeout(3200)]);
  const { machines, incomplete } = await known.overview(deadline).catch(() => ({ machines: [], incomplete: true }));
  const peers = machines.slice(0, 32).map(p => ({
    machineId: p.id, name: p.name, id: p.origin ?? p.lastKnown, identity: p.identity, sync: syncState(p, sync),
  }));
  const observed = peers.filter(p => p.id && ["confirmed", "last-known"].includes(p.identity));
  // One read barrier for the report, including when a corrupt cache fails to load.
  const stats = await knowledge.statsMany([origin, ...observed.map(p => p.id)]).catch(() => new Map());
  const observedAt = Date.now();
  for (const p of observed) {
    p.cached = stats.get(p.id);
    if (sync.capacityBlocked.has(p.id)) p.capacityBlocked = true;
    const pull = sync.pulls.get(p.id);
    if (pull) p.pull = { ...pull, observedAt };
  }
  return { peers, knowledge: stats.get(origin), incomplete: incomplete || machines.length > 32 };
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
    const labels = await createProviderLabels(dataDirectory, config.id).catch(() => {
      logger.warn("Fleet provider label storage unavailable");
    });
    const sync = backgroundSync(config, knowledge, lifetimeSignal, logger, known, labels);
    const replies = await createReplies(config, dataDirectory, lifetimeSignal, logger, known);
    return {
      start() { sync.start(); replies.start(); },
      async dispose() { await replies.drain(); await known.drain(); await labels?.drain(); },
      peer: {
        async resource({ scope, operation, input }) {
          if (scope.kind !== "machine") throw new Error("Expected machine scope");
          if (operation === "identity") return resource({ id: config.id });
          if (operation === "reply") return resource(replies.read(input));
          if (operation === "provider-labels" && labels) return resource({ id: config.id, rows: labels.list() });
          if (operation === "topology") return resource({
            id: config.id, ...await topology(known, lifetimeSignal, sync, knowledge, config.id), providers: activity.list(),
            codexRef: await codexAccount(), providerLabels: labels?.list(),
          });
          if (operation === "knowledge") {
            const requested = input?.origin ?? config.id;
            if (requested !== config.id && !config.forwardOrigins.includes(requested))
              throw new Error("Fleet resource unavailable");
            const result = await knowledge.transfer(requested, input?.version, input?.delta === true);
            if (!result) throw new Error("Fleet resource unavailable");
            return resource(result);
          }
          throw new Error("Fleet resource unavailable");
        },
        async request({ scope, operation, input, signal = lifetimeSignal }) {
          if (scope.kind !== "machine") throw new Error("Expected machine scope");
          if (operation === "activity") return activity.update(input);
          if (operation === "provider-label") {
            if (!labels) throw new Error("Provider label storage unavailable");
            if (input?.origin !== config.id) throw new Error("Provider label target changed");
            const configured = config.providers.filter(p => p.name.trim() === input.name);
            if (configured.length > 1 || configured.some(p => p.account))
              throw new Error("Provider account is configured or ambiguous");
            const ref = input.name === "openai-codex" ? await codexAccount() : undefined;
            if (input.subject !== (ref ?? config.id)) throw new Error("Provider account changed");
            return labels.set(input, signal);
          }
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
          if (operation === "spawn") return replies.spawns.submit(input, signal);
          if (operation === "spawn-status") return replies.spawns.lookup(input);
          if (operation === "remote") {
            if (input.action === "spawn") throw new Error("Reload the Fleet extension to use recoverable spawn");
            // Leave room to identify a slow catalog phase before the host's
            // 10s callback deadline. Never shorten or retry a mutation.
            const catalog = ["projects", "workspaces", "sessions"].includes(input.action);
            const budget = catalog ? AbortSignal.timeout(8500) : undefined;
            const deadline = budget ? AbortSignal.any([signal, budget]) : signal;
            let phase = "identity discovery";
            try {
              const peer = await known.resolve(input.peer, deadline);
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
            autoDistill: config.autoDistill, autoRecall: config.autoRecall, batchExtract: true,
            ...(config.knowledgeModel ? { knowledgeModel: config.knowledgeModel } : {}),
          };
          if (operation === "project") return wiki.project(input);
          if (operation === "search") return wiki.search(input);
          if (operation === "recall") return config.autoRecall ? wiki.search({ ...input, limit: 3 }, true) : [];
          if (operation === "source") return readSource(config, await wiki.lookup(input), input, signal, known);
          if (operation === "wiki-prepare") return wiki.prepare(input);
          if (operation === "wiki") return wiki.page(input);
          if (operation === "extract-batch") {
            if (!Array.isArray(input.cards) || input.cards.length > 5) throw new Error("Invalid knowledge batch");
            const project = wiki.resolve(input);
            const cards = input.cards.map(card => ({ ...compactCard({ ...card, sessionId: input.sessionId }), project }));
            const entries = await knowledge.extractBatch(cards);
            return entries.filter(Boolean).map(entry => ({ ...entry, origin: config.id }));
          }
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
