import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";

export const maxOrigins = 33;
const maxEntries = 2048;
const maxSnapshotBytes = 1024 * 1024;
const autoLimit = Math.floor(maxEntries * 0.9);
const autoByteLimit = Math.floor(maxSnapshotBytes * 0.9);
const fields = ["project", "title", "summary", "tags", "sessionId"];

function check(condition, message) {
  if (!condition) throw new TypeError(message);
}

function record(value, allowed) {
  check(value && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).every(key => allowed.includes(key)), "Invalid knowledge record or unexpected field");
}

function text(value, field, max, multiline = false) {
  check(typeof value === "string" && value.length <= max && value.isWellFormed(), "Invalid " + field);
  const singleLine = multiline ? value.replace(/[\n\r\t]/g, "") : value;
  check(value.trim() && !/[\p{Cc}\u2028-\u202e\u2066-\u2069]/u.test(singleLine), "Invalid " + field);
  return value.trim();
}

function identity(value) {
  check(text(value, "origin", 128) === value, "Invalid origin");
  return value;
}

function list(value, limit, field) {
  check(Array.isArray(value) && value.length <= limit, "Invalid " + field);
  return Array.from(value);
}

function summaryFields(value) {
  const result = {
    project: text(value.project, "project", 128),
    title: text(value.title, "title", 200),
    summary: text(value.summary, "summary", 2000, true),
    tags: list(value.tags === undefined ? [] : value.tags, 16, "tags").map(tag => text(tag, "tag", 64)),
  };
  if (value.sessionId !== undefined) result.sessionId = text(value.sessionId, "sessionId", 256);
  return result;
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

function bounded(snapshot, bytes) {
  check(Number.isSafeInteger(snapshot.version) && snapshot.version >= 0, "Invalid snapshot version");
  check(snapshot.entries.length <= maxEntries && (snapshot.version > 0 || !snapshot.entries.length),
    "Invalid snapshot entries");
  check((bytes ?? jsonBytes(snapshot)) <= maxSnapshotBytes, "Snapshot exceeds 1 MiB");
  return snapshot;
}

function findingKey(sessionId, summary) {
  return createHash("sha256").update(JSON.stringify([sessionId, summary])).digest("hex");
}

// Only fold spacing in plain prose. Case, punctuation, quotes, code and
// multiline layout can distinguish otherwise very similar findings.
const comparableSummaries = new WeakMap();
function comparable(entry) {
  if (!comparableSummaries.has(entry)) {
    const { summary } = entry;
    comparableSummaries.set(entry, /^[\p{L}\p{M}\p{N} ,.!?;:…]+$/u.test(summary)
      ? summary.normalize("NFC").replace(/ +/g, " ") : summary);
  }
  return comparableSummaries.get(entry);
}

export function parseSnapshot(value, own = false) {
  const keys = ["origin", "version", "entries"];
  if (own) keys.push("suppressed", "automatic");
  record(value, keys);
  const origin = identity(value.origin);
  const ids = new Set();
  const entries = list(value.entries, maxEntries, "entries").map(entry => {
    record(entry, ["id", ...fields]);
    const id = text(entry.id, "id", 128);
    check(!ids.has(id), "Duplicate entry id");
    ids.add(id);
    return { id, ...summaryFields(entry) };
  });
  const snapshot = { origin, version: value.version, entries };
  if (own && value.automatic !== undefined) {
    snapshot.automatic = list(value.automatic, maxEntries, "automatic");
    check(new Set(snapshot.automatic).size === snapshot.automatic.length &&
      snapshot.automatic.every(id => ids.has(id)), "Invalid automatic card");
  }
  if (own && value.suppressed !== undefined) {
    snapshot.suppressed = list(value.suppressed, maxEntries, "suppressed");
    check(snapshot.suppressed.every(key => typeof key === "string" && /^[a-f0-9]{64}$/.test(key)),
      "Invalid suppression key");
  }
  return bounded(snapshot);
}

// Immutable cards are reused across versions. Size each card once rather
// than stringify the growing index for every publication in a burst.
const cardSizes = new WeakMap();
function cardSize(entry) {
  if (!cardSizes.has(entry)) {
    const bytes = jsonBytes(entry) + 1;
    cardSizes.set(entry, { bytes, autoBytes: bytes + jsonBytes(entry.id) + 1 });
  }
  return cardSizes.get(entry);
}

function usage({ origin, version, entries, automatic, suppressed }) {
  const ids = new Set(automatic);
  const header = { origin, version, entries: [], automatic: [] };
  // Each size includes a comma: subtract one per nonempty array. Charge
  // automatic cards their own snapshot envelope, but not withdrawal keys.
  let bytes = jsonBytes({ ...header, automatic: automatic && [], suppressed });
  if (entries.length) bytes--;
  if (ids.size) bytes--;
  let autoBytes = ids.size ? jsonBytes(header) - 2 : 0;
  for (const entry of entries) {
    const size = cardSize(entry);
    if (ids.has(entry.id)) {
      bytes += size.autoBytes;
      autoBytes += size.autoBytes;
    } else bytes += size.bytes;
  }
  return { bytes, autoBytes, ids };
}

function retain(next, incoming) {
  // Removing a curated card can add a version digit without shrinking the
  // automatic envelope. Reserve that growth only when admitting cards.
  const versionReserve = String(Number.MAX_SAFE_INTEGER).length - String(next.version).length;
  let evictions = 0;
  while (true) {
    const { bytes, autoBytes, ids } = usage(next);
    const bytePressure = bytes > maxSnapshotBytes || autoBytes + versionReserve > autoByteLimit;
    if (!bytePressure && next.entries.length <= maxEntries && ids.size <= autoLimit) {
      return { snapshot: bounded(next, bytes), evictions };
    }
    // Projects may borrow all unused space. Under pressure reclaim from
    // the largest automatic share of the constrained resource, oldest first.
    const projects = new Map();
    for (const entry of next.entries) {
      if (!ids.has(entry.id)) continue;
      const share = projects.get(entry.project) ?? { oldest: entry, weight: 0 };
      share.weight += bytePressure ? cardSize(entry).autoBytes : 1;
      projects.set(entry.project, share);
    }
    let largest;
    for (const share of projects.values()) {
      if (share.oldest !== incoming && (!largest || share.weight > largest.weight)) largest = share;
    }
    if (!largest) throw new Error("Knowledge index full");
    next.entries = next.entries.filter(entry => entry !== largest.oldest);
    next.automatic = next.automatic.filter(id => id !== largest.oldest.id);
    evictions++;
  }
}

function createEntry(value) {
  record(value, fields);
  return { id: randomUUID(), ...summaryFields(value) };
}

function stagePublish(own, entry, automatic) {
  if (automatic) {
    const summary = comparable(entry);
    // Older caches hashed the original summary without normalization.
    if (own.suppressed?.length && (own.suppressed.includes(findingKey(entry.sessionId, summary)) ||
      (summary !== entry.summary && own.suppressed.includes(findingKey(entry.sessionId, entry.summary))))) {
      return { value: false };
    }
    const duplicate = own.entries.find(e => e.project === entry.project &&
      (e.sessionId === entry.sessionId ? comparable(e) === summary :
        e.summary === entry.summary && own.automatic?.includes(e.id)));
    if (duplicate) return { value: structuredClone(duplicate) };
  }
  const next = { ...own, version: own.version + 1, entries: [...own.entries, entry],
    automatic: [...(own.automatic ?? [])] };
  if (automatic) next.automatic.push(entry.id);
  return { ...retain(next, entry), value: structuredClone(entry) };
}

// Immutable origin snapshots let us reuse the UTF-8 bytes of unchanged
// peers across both panel refreshes and local commits. Never export these
// buffers: the local one also includes private retention metadata.
const encoded = new WeakMap();
function storedBytes(snapshot) {
  if (!encoded.has(snapshot)) encoded.set(snapshot, Buffer.from(JSON.stringify(snapshot)));
  return encoded.get(snapshot);
}

function aggregate(snapshot) {
  const counts = new Map();
  for (const { project } of snapshot.entries) counts.set(project, (counts.get(project) ?? 0) + 1);
  return {
    cards: snapshot.entries.length, cardLimit: maxEntries, bytes: storedBytes(snapshot).length, byteLimit: maxSnapshotBytes,
    version: snapshot.version, projects: counts.size, largest: [...counts.values()].sort((a, b) => b - a).slice(0, 3),
  };
}

function publicFields(snapshot) {
  if (!snapshot) return;
  const { origin, version, entries } = snapshot;
  return { origin, version, entries };
}

async function load(file, origin) {
  let contents;
  try {
    const { size } = await stat(file);
    check(size <= maxOrigins * (maxSnapshotBytes + 1) + 1, "Oversized knowledge cache");
    contents = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(file));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return new Map([[origin, { origin, version: 0, entries: [] }]]);
  }
  // The first snapshot always belongs to this directory's writer.
  const snapshots = list(JSON.parse(contents), maxOrigins, "cache").map((row, i) => parseSnapshot(row, i === 0));
  const state = new Map(snapshots.map(snapshot => [snapshot.origin, snapshot]));
  check(snapshots[0]?.origin === origin && state.size === snapshots.length, "Invalid cache or wrong origin");
  return state;
}

async function save(directory, file, state) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    // Stream one origin at a time instead of building another cache-sized
    // JSON string and UTF-8 copy for every flush.
    function* chunks() {
      let separator = "[";
      for (const snapshot of state.values()) {
        yield Buffer.from(separator);
        yield storedBytes(snapshot);
        separator = ",";
      }
      yield Buffer.from("]");
    }
    await writeFile(temp, chunks(), { flag: "wx", mode: 0o600, flush: true });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

function terms(value) {
  return new Set(value.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu));
}

function lexical(entry, words) {
  const title = terms(entry.title);
  const tags = terms(entry.tags.join(" "));
  const summary = terms(entry.summary);
  let score = 0;
  for (const word of words) {
    score += 3 * title.has(word) + 2 * tags.has(word) + summary.has(word);
  }
  return score / (6 * words.size || 1);
}

async function embed(model, input, signal) {
  // Direct loopback connection without an environment proxy or redirect handling.
  const response = await new Promise((resolve, reject) => {
    const req = http.request("http://127.0.0.1:11434/api/embed", {
      method: "POST", agent: false, signal, headers: { "Content-Type": "application/json" },
    }, resolve);
    req.on("error", reject);
    req.end(JSON.stringify({ model, input }));
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error("Embedding request failed");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    check(size <= 2 * 1024 * 1024, "Oversized embedding response");
    chunks.push(chunk);
  }
  const { embeddings } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  check(Array.isArray(embeddings) && embeddings.length === input.length, "Invalid embedding count");
  return embeddings.map(vector => {
    check(Array.isArray(vector) && vector.length > 0 && vector.length <= 2048 &&
      vector.length === embeddings[0].length && vector.every(Number.isFinite), "Invalid vector");
    const norm = Math.hypot(...vector);
    check(Number.isFinite(norm) && norm > 0, "Invalid vector norm");
    return Float32Array.from(vector, value => value / norm);
  });
}

async function similarities(model, query, entries, vectors) {
  const signal = AbortSignal.timeout(5000);
  const missing = entries.filter(entry => !vectors.has(entry));
  let target;
  do {
    const batch = missing.splice(0, 32);
    const input = batch.map(entry => [entry.title, ...entry.tags, entry.summary].join("\n"));
    if (!target) input.unshift(query);
    const result = await embed(model, input, signal);
    target ??= result.shift();
    check(result.every(vector => vector.length === target.length), "Embedding dimensions changed");
    batch.forEach((entry, i) => vectors.set(entry, result[i]));
  } while (missing.length);

  return entries.map(entry => {
    const vector = vectors.get(entry);
    check(vector.length === target.length, "Embedding dimensions changed");
    return vector.reduce((sum, value, i) => sum + value * target[i], 0);
  });
}

export function createKnowledge({ directory, origin, embeddingModel }) {
  identity(origin);
  check(typeof directory === "string" && directory.trim(), "Invalid directory");
  if (embeddingModel !== undefined) {
    check(text(embeddingModel, "embeddingModel", 128) === embeddingModel &&
      /^[\w.-]+(?::[\w.-]+)?$/.test(embeddingModel) && !/cloud/i.test(embeddingModel),
      "Expected a local embedding model name");
  }
  const file = join(directory, "knowledge.json");
  let state;
  let pending = Promise.resolve();
  let batch;
  // Keep the optional vector cache near its pre-1.2 worst case (64 MiB
  // at 2048 dimensions), independent of the larger card budgets.
  const maxVectors = 8192;
  let vectors = new WeakMap();
  let reservedVectors = 0;
  const history = [];
  const aggregates = new WeakMap();
  const counters = { evictions: 0, failedWrites: 0, rejections: 0 };

  // Reads are barriers: they see prior durable writes, never a later write
  // that arrived in the same turn. A failed operation cannot poison the queue.
  function access(operation) {
    batch = undefined;
    const result = pending.then(async () => {
      if (batch?.done === result) batch = undefined;
      state ??= await load(file, origin);
      return operation(state);
    });
    pending = result.then(() => {}, () => {});
    return result;
  }

  async function flush(operations) {
    const next = new Map(state);
    let changed = false;
    let evictions = 0;
    for (const item of operations) {
      try {
        const update = item.operation(next);
        item.value = update.value;
        if (!update.snapshot) continue;
        const writer = update.snapshot.origin;
        check(next.has(writer) || next.size < maxOrigins, "Too many knowledge origins");
        next.set(writer, update.snapshot);
        changed = true;
        evictions += update.evictions ?? 0;
      } catch (error) {
        counters.rejections++;
        item.error = error;
      }
    }
    if (!changed) return;
    try {
      await save(directory, file, next);
    } catch (error) {
      counters.failedWrites++;
      throw error;
    }
    if (next.get(origin) !== state.get(origin)) {
      history.push(state.get(origin));
      if (history.length > 4) history.shift();
    }
    counters.evictions += evictions;
    state = next;
  }

  function mutate(operation) {
    if (!batch) {
      const operations = [];
      batch = { operations, done: access(() => flush(operations)) };
    }
    const item = { operation };
    batch.operations.push(item);
    return batch.done.then(() => {
      if (item.error) throw item.error;
      return item.value;
    });
  }

  function statsFor(state, writerOrigin) {
    const snapshot = state.get(writerOrigin);
    if (!snapshot) return;
    if (!aggregates.has(snapshot)) {
      const stats = aggregate(snapshot);
      if (writerOrigin === origin) {
        const automatic = snapshot.automatic?.length ?? 0;
        Object.assign(stats, { automatic, curated: stats.cards - automatic,
          autoLimit, autoByteLimit, autoBytes: usage(snapshot).autoBytes });
      }
      aggregates.set(snapshot, stats);
    }
    const stats = structuredClone(aggregates.get(snapshot));
    return writerOrigin === origin ? Object.assign(stats, counters) : stats;
  }

  return {
    async publish(value, { automatic = false } = {}) {
      const entry = createEntry(value);
      return mutate(state => stagePublish(state.get(origin), entry, automatic));
    },

    async extractBatch(cards) {
      check(Array.isArray(cards), "Invalid knowledge batch");
      const entries = Array.from(cards, createEntry);
      return mutate(state => {
        let own = state.get(origin);
        let evictions = 0;
        const results = [];
        for (const entry of entries) {
          const update = stagePublish(own, entry, true);
          results.push(update.value);
          if (!update.snapshot) continue;
          own = update.snapshot;
          evictions += update.evictions;
        }
        if (own === state.get(origin)) return { value: results };
        // A later card may have displaced an earlier result, including a duplicate.
        if (evictions) {
          const retained = new Set(own.entries.map(entry => entry.id));
          for (const [i, result] of results.entries()) {
            if (result && !retained.has(result.id)) results[i] = false;
          }
        }
        return { snapshot: own, evictions, value: results };
      });
    },

    async remove({ id }) {
      id = text(id, "id", 128);
      return mutate(state => {
        const own = state.get(origin);
        const removed = own.entries.find(entry => entry.id === id);
        if (!removed) return { value: false };
        const next = { origin, version: own.version + 1, entries: own.entries.filter(entry => entry !== removed),
          automatic: (own.automatic ?? []).filter(key => key !== id) };
        // Resuming a session must not recreate a withdrawn finding.
        const key = findingKey(removed.sessionId, comparable(removed));
        next.suppressed = [...(own.suppressed ?? []), key].slice(-maxEntries);
        let { bytes } = usage(next);
        while (next.suppressed.length && bytes > maxSnapshotBytes) {
          next.suppressed.shift();
          bytes = usage(next).bytes;
        }
        return { snapshot: bounded(next, bytes), value: true };
      });
    },

    async snapshot() {
      return access(state => structuredClone(publicFields(state.get(origin))));
    },

    async cached(writerOrigin) {
      return access(state => structuredClone(publicFields(state.get(writerOrigin))));
    },

    async origins() {
      return access(state => [...state.keys()]);
    },

    async stats(writerOrigin = origin) {
      return access(state => statsFor(state, writerOrigin));
    },

    async statsMany(origins) {
      const writers = [...new Set(origins)];
      return access(state => new Map(writers.map(writer => [writer, statsFor(state, writer)])));
    },

    async transfer(writerOrigin, version, delta) {
      return access(state => {
        const snapshot = state.get(writerOrigin);
        if (!snapshot) return;
        if (version === snapshot.version) return { origin: writerOrigin, version, unchanged: true };
        const full = publicFields(snapshot);
        const base = delta && writerOrigin === origin && history.find(row => row.version === version);
        if (!base) return structuredClone(full);
        // Local cards are immutable and append-only except for deletions.
        const before = new Set(base.entries.map(e => e.id));
        const after = new Set(full.entries.map(e => e.id));
        const json = JSON.stringify(full);
        const patch = {
          origin, version: full.version, base: version,
          removed: [...before].filter(id => !after.has(id)),
          added: full.entries.filter(e => !before.has(e.id)),
          digest: createHash("sha256").update(json).digest("hex"),
        };
        return structuredClone(jsonBytes(patch) < Buffer.byteLength(json) ? patch : full);
      });
    },

    async merge(writerOrigin, value) {
      const snapshot = parseSnapshot(value);
      check(writerOrigin !== origin && snapshot.origin === writerOrigin, "Wrong peer origin");
      return mutate(state => state.get(writerOrigin)?.version >= snapshot.version
        ? { value: false } : { snapshot, value: true });
    },

    async projects() {
      return access(state => [...new Set([...state.values()].flatMap(s => s.entries.map(e => e.project)))]);
    },

    async lookup({ origin, id }) {
      return access(state => {
        const entry = state.get(origin)?.entries.find(e => e.id === id);
        return entry && structuredClone({ origin, ...entry });
      });
    },

    async search({ project, query, limit = 10 }, projects, lexicalOnly = false) {
      project = text(project, "project", 128);
      query = text(query, "query", 512, true);
      check(Number.isInteger(limit) && limit >= 1 && limit <= 50, "Invalid limit");
      const words = terms(query);
      const rows = await access(state => [...state.values()].flatMap(snapshot => snapshot.entries
        .filter(entry => projects ? projects.has(entry.project) : entry.project === project)
        .map(entry => ({ origin: snapshot.origin, entry }))));
      let semantic;
      if (!lexicalOnly && embeddingModel && rows.length && rows.length <= maxVectors) {
        const entries = rows.map(row => row.entry);
        const missing = entries.filter(entry => !vectors.has(entry)).length;
        if (reservedVectors + missing > maxVectors) {
          vectors = new WeakMap();
          reservedVectors = entries.length;
        } else reservedVectors += missing;
        try {
          semantic = await similarities(embeddingModel, query, entries, vectors);
        } catch {
          // A failed batch must not give a subset of the project a ranking boost.
          vectors = new WeakMap();
          reservedVectors = 0;
        }
      }
      const matches = rows.map(({ origin, entry }, i) => ({
        origin, ...entry, score: lexical(entry, words) + Math.max(0, (semantic?.[i] ?? 0) - 0.3),
      })).filter(row => row.score > 0);
      matches.sort((a, b) => b.score - a.score || a.origin.localeCompare(b.origin) || a.id.localeCompare(b.id));
      return structuredClone(matches.slice(0, limit));
    },
  };
}
