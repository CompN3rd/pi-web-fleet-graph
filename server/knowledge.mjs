import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";

const maxOrigins = 33;
const maxEntries = 256;
const maxSnapshotBytes = 256 * 1024;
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

function bounded(snapshot) {
  check(Number.isSafeInteger(snapshot.version) && snapshot.version >= 0, "Invalid snapshot version");
  check(snapshot.entries.length <= maxEntries && (snapshot.version > 0 || !snapshot.entries.length),
    "Invalid snapshot entries");
  check(Buffer.byteLength(JSON.stringify(snapshot)) <= maxSnapshotBytes, "Snapshot exceeds 256 KiB");
  return snapshot;
}

function findingKey(entry) {
  return createHash("sha256").update(JSON.stringify([entry.sessionId, entry.summary])).digest("hex");
}

function parseSnapshot(value, own = false) {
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
    check(snapshot.automatic.every(id => ids.has(id)), "Invalid automatic card");
  }
  if (own && value.suppressed !== undefined) {
    snapshot.suppressed = list(value.suppressed, maxEntries, "suppressed");
    check(snapshot.suppressed.every(key => typeof key === "string" && /^[a-f0-9]{64}$/.test(key)),
      "Invalid suppression key");
  }
  return bounded(snapshot);
}

function exported(snapshot) {
  if (!snapshot) return;
  const { origin, version, entries } = snapshot;
  return structuredClone({ origin, version, entries });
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
    await writeFile(temp, JSON.stringify([...state.values()]), { flag: "wx", mode: 0o600, flush: true });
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
  let vectors = new WeakMap();

  // Serialize mutations and expose a new state only after the rename succeeds.
  function access(operation) {
    const result = pending.then(async () => {
      state ??= await load(file, origin);
      return operation(state);
    });
    pending = result.then(() => {}, () => {});
    return result;
  }

  async function replace(snapshot) {
    const next = new Map(state).set(snapshot.origin, snapshot);
    check(next.size <= maxOrigins, "Too many knowledge origins");
    await save(directory, file, next);
    state = next;
  }

  return {
    async publish(value, { automatic = false } = {}) {
      record(value, fields);
      const entry = { id: randomUUID(), ...summaryFields(value) };
      return access(async state => {
        const own = state.get(origin);
        if (automatic) {
          if (own.suppressed?.includes(findingKey(entry))) return false;
          const duplicate = own.entries.find(e => e.sessionId === entry.sessionId &&
            e.project === entry.project && e.summary === entry.summary);
          if (duplicate) return structuredClone(duplicate);
        }
        // Only automatically extracted cards roll off. Explicitly published
        // cards stay until removed. Metadata about retention stays local.
        const next = { ...own, version: own.version + 1, entries: [...own.entries, entry],
          automatic: [...(own.automatic ?? [])] };
        if (automatic) next.automatic.push(entry.id);
        while (next.entries.length > maxEntries || Buffer.byteLength(JSON.stringify(next)) > maxSnapshotBytes) {
          const oldest = next.automatic.shift();
          if (!oldest || oldest === entry.id) throw new Error("Knowledge index full");
          next.entries = next.entries.filter(e => e.id !== oldest);
        }
        await replace(bounded(next));
        return structuredClone(entry);
      });
    },

    async remove({ id }) {
      id = text(id, "id", 128);
      return access(async state => {
        const own = state.get(origin);
        const entries = own.entries.filter(entry => entry.id !== id);
        if (entries.length === own.entries.length) return false;
        const next = { origin, version: own.version + 1, entries,
          automatic: (own.automatic ?? []).filter(key => key !== id) };
        // Resuming a session must not recreate a withdrawn finding.
        const removed = own.entries.find(entry => entry.id === id);
        next.suppressed = [...(own.suppressed ?? []), findingKey(removed)].slice(-maxEntries);
        while (next.suppressed.length && Buffer.byteLength(JSON.stringify(next)) > maxSnapshotBytes) next.suppressed.shift();
        await replace(bounded(next));
        return true;
      });
    },

    async snapshot() {
      return access(state => exported(state.get(origin)));
    },

    async cached(writerOrigin) {
      return access(state => exported(state.get(writerOrigin)));
    },

    async merge(writerOrigin, value) {
      const snapshot = parseSnapshot(value);
      check(writerOrigin !== origin && snapshot.origin === writerOrigin, "Wrong peer origin");
      return access(async state => {
        if (state.get(writerOrigin)?.version >= snapshot.version) return false;
        await replace(snapshot);
        return true;
      });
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
      if (!lexicalOnly && embeddingModel && rows.length) {
        try {
          semantic = await similarities(embeddingModel, query, rows.map(row => row.entry), vectors);
        } catch {
          // A failed batch must not give a subset of the project a ranking boost.
          vectors = new WeakMap();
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
