import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validId } from "./config.mjs";

const hash = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const keyOf = card => ({ origin: card.origin, sessionId: card.sessionId, id: card.id });
function label(value, max = 128) {
  if (typeof value !== "string" || !value.trim() || value.length > max || !value.isWellFormed() ||
      /[\p{Cc}\u2028-\u202e\u2066-\u2069]/u.test(value)) throw new Error("Invalid knowledge label");
  return value.trim();
}

export function compactCard(input) {
  const { sessionId } = input;
  if (!validId(sessionId) || sessionId.length > 256) throw new Error("Missing knowledge source session");
  const tags = input.tags ?? [];
  if (!Array.isArray(tags) || tags.length > 5) throw new Error("Expected up to five tags");
  return { sessionId, title: label(input.title, 96), summary: label(input.summary, 400),
    tags: tags.map(tag => label(tag, 32)) };
}

// Project links and derived pages are private to the reader. Source snapshots
// retain their original project and writer so links never rewrite remote history.
export async function createWiki(config, directory, knowledge, findings) {
  const file = join(directory, "wiki.json");
  let state = { links: [], pages: [] };
  try {
    state = JSON.parse(await readFile(file, "utf8"));
    if (!Array.isArray(state.links) || !Array.isArray(state.pages)) throw new Error("Invalid local wiki");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  let pending = Promise.resolve();
  function mutate(change) {
    const operation = pending.then(async () => {
      const next = structuredClone(state);
      change(next);
      if (next.links.length > 512 || next.pages.length > 256) throw new Error("Local wiki capacity reached");
      await writeFile(file + ".tmp", JSON.stringify(next), { mode: 0o600, flush: true });
      await rename(file + ".tmp", file);
      state = next;
    });
    pending = operation.catch(() => {});
    return operation;
  }
  function workspaceKey(workspace) {
    if (workspace?.repo && /^repo-[a-f0-9]{32}$/.test(workspace.repo)) return workspace.repo;
    if (!/^[a-f0-9]{32}$/.test(workspace?.local)) throw new Error("Missing workspace identity");
    return "local-" + hash([config.id, workspace.local]).slice(0, 32);
  }
  const link = key => state.links.find(row => row.key === key)?.project ??
    (Object.hasOwn(config.projects, key) ? config.projects[key] : undefined);
  function resolve(input) {
    if (input.project !== undefined) return label(input.project);
    const key = workspaceKey(input.workspace);
    const name = input.workspace.name;
    return label(link(key) ?? (Object.hasOwn(config.projects, name) ? config.projects[name] : key));
  }
  async function project(input) {
    const key = workspaceKey(input.workspace);
    if (input.linkTo !== undefined) {
      const target = input.linkTo === null ? null : label(input.linkTo);
      await mutate(next => {
        next.links = next.links.filter(row => row.key !== key);
        if (target && target !== key) next.links.push({ key, project: target });
      });
    }
    const names = new Set([resolve(input), ...state.links.map(l => l.project), ...Object.values(config.projects),
      ...await knowledge.projects(), ...(config.autoExtract ? await findings.projects() : [])]);
    return { origin: config.id, key, project: resolve(input), scope: key.startsWith("repo-") ? "repository" : "directory",
      knownProjects: [...names].slice(0, 100), more: names.size > 100 };
  }
  function members(project, workspace) {
    const keys = new Set([project]);
    for (const key of [...state.links.map(l => l.key), ...Object.keys(config.projects)])
      if (link(key) === project) keys.add(key);
    if (workspace && resolve({ workspace }) === project) keys.add(workspaceKey(workspace));
    return keys;
  }
  async function search(input, lexicalOnly = false) {
    const project = resolve(input);
    const keys = members(project, input.workspace);
    const args = { project, query: input.query, limit: input.limit };
    const [published, local] = await Promise.all([
      knowledge.search(args, keys, lexicalOnly),
      config.autoExtract ? findings.search(args, keys, lexicalOnly) : [],
    ]);
    const fingerprint = row => JSON.stringify([row.origin, row.sessionId, row.project, row.title, row.summary, row.tags]);
    const approved = new Set(published.map(fingerprint));
    return [...published, ...local.filter(note => !approved.has(fingerprint(note))).map(note => ({ ...note, localOnly: true }))]
      .filter(note => validId(note.sessionId) && validId(note.origin) && validId(note.id))
      .sort((a, b) => b.score - a.score).slice(0, input.limit ?? 10);
  }
  async function lookup(ref) {
    if (!validId(ref.origin) || !validId(ref.id)) throw new Error("Invalid source reference");
    const row = await knowledge.lookup(ref) ?? (config.autoExtract ? await findings.lookup(ref) : undefined);
    if (!row || !validId(row.sessionId) || (ref.sessionId !== undefined && ref.sessionId !== row.sessionId))
      throw new Error("Source missing or withdrawn");
    return row;
  }

  // Bind each citation to a specific card revision. Discard a derived page
  // when its inputs disappear or move outside the selected project.
  async function evidence(project, refs, workspace) {
    if (!Array.isArray(refs) || !refs.length || refs.length > 8) throw new Error("Invalid wiki references");
    const keys = members(project, workspace);
    const cards = await Promise.all(refs.map(lookup));
    if (cards.some(card => !keys.has(card.project))) throw new Error("Unrelated wiki reference");
    return cards;
  }
  async function page(input) {
    const project = resolve(input);
    if (input.topic === undefined && !input.draft) {
      const topics = state.pages.filter(item => item.project === project)
        .map(({ topic, updated }) => ({ topic, updated }));
      return { project, topics };
    }
    const topic = label(input.topic, 96);
    const matches = item => item.project === project && item.topic === topic;
    if (input.draft) {
      const { summary, conflicts = [], refs, revision } = input.draft;
      const cards = await evidence(project, refs, input.workspace);
      if (revision !== hash(cards)) throw new Error("Wiki evidence changed during synthesis");
      if (!Array.isArray(conflicts) || conflicts.length > 4) throw new Error("Invalid conflicts");
      const lines = [label(summary, 1200), ...conflicts.map(c => label(c, 300))];
      for (const line of lines) {
        const ids = [...line.matchAll(/\[(\d+)\]/g)].map(m => Number(m[1]));
        if (!ids.length || ids.some(n => !n || n > refs.length)) throw new Error("Invalid wiki citation");
      }
      const updated = { id: randomUUID(), project, topic, summary: lines[0], conflicts: lines.slice(1),
        refs: cards.map(keyOf), revision, updated: Date.now() };
      await mutate(next => {
        next.pages = next.pages.filter(item => !matches(item));
        next.pages.push(updated);
      });
    }
    const current = state.pages.find(matches);
    if (!current) return { project, topic, state: "missing" };
    const cards = await evidence(project, current.refs, input.workspace).catch(() => undefined);
    if (!cards || hash(cards) !== current.revision) {
      await mutate(next => { next.pages = next.pages.filter(row => row.id !== current.id); });
      return { project, topic, state: "stale" };
    }
    const related = state.pages.filter(item => item.project === project && item.topic !== topic &&
      item.refs.some(r => current.refs.some(c => c.id === r.id && c.origin === r.origin && c.sessionId === r.sessionId))).map(p => p.topic);
    return { ...current, state: "ready", related };
  }
  async function prepare(input) {
    const project = resolve(input);
    const hits = await search({ ...input, query: label(input.topic, 96), limit: 8 });
    if (!hits.length) return { project, cards: [] };
    const cards = await evidence(project, hits, input.workspace);
    return { project, cards, revision: hash(cards) };
  }
  return { project, resolve, search, lookup, prepare, page };
}
