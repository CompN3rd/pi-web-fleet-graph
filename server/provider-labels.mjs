import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validOrigin } from "./config.mjs";

const limit = 1024;
const clean = value => typeof value === "string" && value.length <= 128 && !/[\x00-\x1f\x7f]/.test(value);
const clock = value => Number.isSafeInteger(value) && value >= 0;
const subjectValid = (name, subject) => validOrigin(subject) ||
  (name === "openai-codex" && typeof subject === "string" && /^[a-f0-9]{32}$/.test(subject));
const key = (name, subject) => JSON.stringify([name, subject]);

// Rows: [provider, origin or detected workspace ref, nickname or null, clock, writer].
// Retain clears as tombstones so offline peers cannot resurrect an old nickname.
function parse(rows) {
  if (!Array.isArray(rows) || rows.length > limit) throw new Error("Invalid provider label snapshot");
  const result = new Map();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 5) throw new Error("Invalid provider label record");
    const [name, subject, value, version, writer] = row;
    if (!clean(name) || !name || name !== name.trim() || !subjectValid(name, subject) ||
        (value !== null && (!clean(value) || !value || value !== value.trim())) ||
        !clock(version) || !version || !validOrigin(writer) || (validOrigin(subject) && writer !== subject))
      throw new Error("Invalid provider label record");
    const id = key(name, subject);
    if (result.has(id)) throw new Error("Duplicate provider label record");
    result.set(id, row);
  }
  return result;
}

function wins(row, old) {
  if (!old) return true;
  if (row[3] !== old[3]) return row[3] > old[3];
  if (row[4] !== old[4]) return row[4] > old[4];
  return old[2] !== null && (row[2] === null || row[2] > old[2]);
}

export async function createProviderLabels(directory, origin) {
  const path = join(directory, "provider-labels.json");
  let state = new Map();
  try {
    const saved = JSON.parse(await readFile(path, "utf8"));
    if (saved.id !== origin) throw new Error("Provider label origin mismatch");
    state = parse(saved.rows);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  let pending = Promise.resolve();
  function update(change, signal) {
    const result = pending.then(async () => {
      signal?.throwIfAborted();
      const next = new Map(state);
      const value = change(next);
      if (next.size > limit) throw new Error("Provider label store full");
      if (next.size !== state.size || [...next].some(([id, row]) => row !== state.get(id))) {
        await writeFile(path + ".tmp", JSON.stringify({ id: origin, rows: [...next.values()] }), { mode: 0o600, flush: true });
        await rename(path + ".tmp", path);
        state = next;
      }
      return value;
    });
    pending = result.catch(() => {});
    return result;
  }
  return {
    list: () => [...state.values()],
    drain: () => pending,
    set({ name, subject, value, seen = 0 }, signal) {
      if (!clean(name) || !name || name !== name.trim() || !subjectValid(name, subject) ||
          (validOrigin(subject) && subject !== origin) || !clean(value) || !clock(seen))
        throw new Error("Invalid provider label");
      return update(next => {
        const id = key(name, subject);
        const nickname = value.trim() || null;
        const old = next.get(id);
        if (old && old[2] === nickname && old[3] >= seen) return old;
        const version = Math.max(old?.[3] ?? 0, seen) + 1;
        if (!clock(version)) throw new Error("Provider label version exhausted");
        const row = [name, subject, nickname, version, origin];
        next.set(id, row);
        return row;
      }, signal);
    },
    async merge(rows, signal) {
      const incoming = parse(rows);
      return update(next => {
        for (const [id, row] of incoming) {
          if (row[4] !== origin && wins(row, next.get(id))) next.set(id, row);
        }
      }, signal);
    },
  };
}
