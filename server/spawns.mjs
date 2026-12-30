import { createHash, randomUUID } from "node:crypto";
import { open, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validId, validOrigin, validTarget } from "./config.mjs";
import { bindReply, PeerError, peerRequest, validateSpawn } from "./peer.mjs";

const retention = 7 * 86400000;
const capacity = 1024;
const stages = ["discovery", "workspace", "create", "name", "model", "thinking", "bind", "prompt"];
const validKey = id => validId(id) && id.length <= 128;
const keyOf = row => JSON.stringify([row.parent, row.requestId]);
const live = row => row.expires > Date.now();
const uncertain = stage => stage === "create" ? "create-unknown" : stage === "prompt" ? "prompt-unknown" : "failed";

function validRecord(row) {
  return validKey(row?.requestId) && validOrigin(row.generation) && validId(row.parent) && validTarget(row.peer) &&
    validId(row.projectId) && validId(row.workspaceId) && Number.isSafeInteger(row.expires) &&
    typeof row.digest === "string" && /^[a-f0-9]{64}$/.test(row.digest) && stages.includes(row.stage) &&
    ["running", "failed", "accepted", "create-unknown", "prompt-unknown"].includes(row.state) &&
    (stages.indexOf(row.stage) <= 2 ? row.sessionId === undefined : validId(row.sessionId)) &&
    (row.state !== "accepted" || row.stage === "prompt") &&
    ["disabled", "not-armed", "unavailable", "mailbox", "poll"].includes(row.notification) &&
    (["mailbox", "poll"].includes(row.notification)
      ? row.state === "accepted" && validOrigin(row.ticket) && ["pending", "unconfirmed", "delivered"].includes(row.delivery)
      : row.delivery === undefined && row.ticket === undefined);
}

// Flush the directory entry as well as the file before authorizing a POST.
// Node does not support opening a directory for fsync on Windows.
async function syncDirectory(directory) {
  if (process.platform === "win32") return;
  const handle = await open(directory, "r");
  try { await handle.sync(); }
  finally { await handle.close(); }
}

function report(row) {
  const { requestId, peer, projectId, workspaceId, sessionId, state, stage, notification, delivery, expires, error } = row;
  return { requestId, peer, origin: validOrigin(peer) ? peer : null, projectId, workspaceId,
    state, stage, accepted: state === "accepted", notification, expires,
    ...(sessionId && { sessionId }), ...(delivery && { delivery }), ...(error && { error }) };
}

// One writer per plugin directory. Only the live task holds the prompt. Commit
// intent before every POST; a restart never restarts or advances an assignment.
export async function createSpawns(config, directory, lifetime, logger, known) {
  const file = join(directory, "spawns.json");
  let records = new Map();
  try {
    const data = JSON.parse(await readFile(file, "utf8"));
    if (data.version !== 1 || data.owner !== config.id || !Array.isArray(data.rows) || data.rows.length > capacity)
      throw new Error("Invalid Fleet spawn journal or owner");
    for (const row of data.rows) {
      if (!validRecord(row) || records.has(keyOf(row))) throw new Error("Invalid Fleet spawn record");
      if (row.state === "running") {
        row.state = uncertain(row.stage);
        row.error = "Fleet stopped during spawn. Inspect the destination before starting new work.";
      }
      records.set(keyOf(row), row);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  let pending = Promise.resolve();
  const tasks = new Set();
  function update(key, transform) {
    const operation = pending.then(async () => {
      const previous = records.get(key);
      const row = transform(previous && live(previous) ? previous : undefined);
      if (row === previous) return row;
      const next = new Map([...records].filter(([, value]) => live(value)));
      next.set(key, row);
      if (next.size > capacity) throw new Error("Fleet spawn journal full");
      const data = { version: 1, owner: config.id, rows: [...next.values()] };
      await writeFile(file + ".tmp", JSON.stringify(data), { mode: 0o600, flush: true });
      await rename(file + ".tmp", file);
      await syncDirectory(directory);
      records = next;
      return row;
    });
    pending = operation.catch(() => {});
    return operation;
  }

  async function run(key, generation, input) {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(120000)]);
    const ticket = randomUUID();
    let stage = "discovery", sessionId, dispatched = false, accepted = false;
    const save = patch => update(key, previous => {
      if (previous?.generation !== generation || previous.state !== "running") throw new Error("Inactive Fleet spawn");
      return { ...previous, stage, sessionId, ...patch };
    });
    async function checkpoint(next, id) {
      stage = next;
      sessionId = id;
      dispatched = false;
      await save({});
      signal.throwIfAborted();
    }
    try {
      const peer = await known.resolve(input.peer, signal);
      await checkpoint("workspace");
      await peerRequest(peer, { ...input, action: "spawn" }, signal, {
        checkpoint, onDispatch() { dispatched = true; },
        onCreate: input.notify !== false && peer.revision ? id =>
          bindReply(peer, peer.revision, { ticket, sessionId: id, origin: peer.origin }, signal) : undefined,
      });
      accepted = true;
      // A single commit arms notification and records acceptance. Neither
      // transport failure nor a later unrelated answer can arm a failed spawn.
      await save({ state: "accepted", ...(input.notify === false ? {} : {
        ticket, notification: peer.origin ? "mailbox" : "poll", delivery: "pending",
      }) });
    } catch (error) {
      const failure = accepted ? { state: "accepted", notification: input.notify === false ? "disabled" : "unavailable",
        error: "Prompt accepted. Check fleet_result manually." } : {
        state: dispatched ? uncertain(stage) : "failed",
        error: error instanceof PeerError || stage === "discovery" && /^(Unknown direct|Direct fleet|Fleet identity)/.test(error.message)
          ? error.message : "Fleet spawn stopped during " + stage,
      };
      try { await save(failure); }
      catch {
        // Disk unavailable: preserve the observed outcome in memory. The last
        // durable intent still blocks replay after restart, but may be uncertain.
        const row = records.get(key);
        if (row?.generation === generation && row.state === "running") {
          records.set(key, { ...row, stage, sessionId, ...failure,
            error: failure.error + " Journal update failed; this result may not survive restart." });
          logger.warn("Fleet spawn journal unavailable. Inspect the destination before retrying.");
        }
      }
    }
  }

  async function submit(input, signal) {
    validateSpawn(input);
    const { parent, peer, projectId, workspaceId, prompt, name, model, thinkingLevel, notify = true } = input;
    if (!validId(parent) || !validTarget(peer)) throw new Error("Invalid Fleet parent or peer");
    const digest = createHash("sha256").update(JSON.stringify([
      parent, peer, projectId, workspaceId, prompt, name, model, thinkingLevel, notify,
    ])).digest("hex");
    const { requestId = digest } = input;
    if (!validKey(requestId)) throw new Error("Invalid Fleet requestId");
    const key = keyOf({ parent, requestId });
    let start = false;
    const row = await update(key, previous => {
      if (previous) {
        if (previous.digest !== digest) throw new Error("Fleet requestId already used with different arguments");
        return previous;
      }
      signal.throwIfAborted();
      lifetime.throwIfAborted();
      if (tasks.size >= 16) throw new Error("Too many concurrent Fleet spawns");
      start = true;
      return { parent, requestId, generation: randomUUID(), digest, peer, projectId, workspaceId, expires: Date.now() + retention,
        state: "running", stage: "discovery", notification: notify ? "not-armed" : "disabled" };
    });
    if (start) {
      const task = run(key, row.generation, input).finally(() => tasks.delete(task));
      tasks.add(task);
    }
    return report(row);
  }

  async function lookup({ parent, requestId }) {
    if (!validId(parent)) throw new Error("Invalid Fleet parent");
    // An observer can be cancelled while its reservation is still flushing.
    await pending;
    if (requestId === undefined) return [...records.values()].reverse()
      .filter(row => row.parent === parent && live(row)).slice(0, 20).map(report);
    const row = records.get(keyOf({ parent, requestId }));
    if (!row || !live(row)) throw new Error("Unknown or expired Fleet spawn. Inspect the destination before retrying.");
    return report(row);
  }

  const jobs = () => [...records.values()].filter(row => live(row) && row.delivery === "pending")
    .map(row => ({ ...row, target: row.peer, owner: config.id }));
  function isPending(job) {
    const row = records.get(keyOf(job));
    return row?.ticket === job.ticket && row.delivery === "pending";
  }
  function delivery(job, next, signal) {
    return update(keyOf(job), row => {
      signal?.throwIfAborted();
      if (row?.ticket !== job.ticket || row.delivery !== (next === "unconfirmed" ? "pending" : "unconfirmed"))
        throw new Error("Inactive Fleet delivery");
      return { ...row, delivery: next };
    });
  }
  async function drain() {
    await pending;
    await Promise.allSettled([...tasks]);
    await pending;
  }
  return { submit, lookup, jobs, delivery, isPending, drain };
}
