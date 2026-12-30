import { validId } from "./config.mjs";

const MAX_SESSION_BYTES = 2 * 1024 * 1024;

export class CatalogError extends Error {}

export function catalogLabel(value, fallback, limit = 512) {
  if (typeof value !== "string") return fallback;
  if (value.length > limit && /[\uD800-\uDBFF]/.test(value[limit - 1])) limit--;
  // Copy even short slices: a projected field must not retain the entire JSON row.
  return Buffer.from(value.slice(0, limit)).toString();
}

export function sessionOptions({ sessionId, limit = 20, offset = 0, includeArchived = false }) {
  if (sessionId !== undefined && !validId(sessionId)) throw new CatalogError("Invalid sessionId");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new CatalogError("Invalid session limit");
  if (!Number.isSafeInteger(offset) || offset < 0) throw new CatalogError("Invalid session offset");
  if (typeof includeArchived !== "boolean") throw new CatalogError("Invalid includeArchived");
  return { sessionId, limit, offset, includeArchived };
}

// Frame only the outer array and its object boundaries. ASCII delimiters cannot
// occur inside UTF-8 multibyte sequences; JSON.parse validates each whole object.
async function scanSessions(chunks, visit) {
  const row = Buffer.allocUnsafe(MAX_SESSION_BYTES);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let state = "start", depth = 0, length = 0, quoted = false, escaped = false;
  for await (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i], char = String.fromCharCode(byte);
      if (!depth) {
        if (char === " " || char === "\n" || char === "\r" || char === "\t") continue;
        if (state === "start" && char === "[") { state = "first"; continue; }
        if (state === "separator" && char === ",") { state = "next"; continue; }
        if ((state === "first" || state === "separator") && char === "]") { state = "end"; continue; }
        if ((state !== "first" && state !== "next") || char !== "{") throw new CatalogError("Invalid peer list");
      }
      if (length === row.length) throw new CatalogError("Peer session too large");
      row[length++] = byte;
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === "{") depth++;
      else if (char === "}" && --depth === 0) {
        let session;
        try {
          session = JSON.parse(decoder.decode(row.subarray(0, length)));
        } catch {
          throw new CatalogError("Invalid peer JSON");
        }
        visit(session);
        state = "separator";
        length = 0;
      }
    }
  }
  if (state !== "end") throw new CatalogError("Incomplete peer list");
}

export async function readSessions(chunks, { cwd, sessionId, limit, offset, includeArchived }) {
  const page = [];
  // PI WEB orders active sessions newest first, then archives newest first.
  // Scan past the page or exact match to reject malformed tails and ambiguous IDs.
  await scanSessions(chunks, ({ id, cwd: path, archived = false, name, modified }) => {
    if (!validId(id) || typeof archived !== "boolean" || (name != null && typeof name !== "string") ||
        (modified != null && typeof modified !== "string")) throw new CatalogError("Invalid peer list");
    if (path !== cwd) {
      // PI WEB can include legacy relative header paths. We cannot resolve
      // these on the caller, so never display or authorize them as a match.
      if (id !== sessionId && typeof path === "string" && path && !/^(?:[\\/]|[a-z]:[\\/])/i.test(path)) return;
      throw new CatalogError("Session outside workspace");
    }
    if (sessionId !== undefined) {
      if (id !== sessionId) return;
      if (page.length) throw new CatalogError("Session missing or ambiguous");
    } else {
      if (archived && !includeArchived) return;
      if (offset > 0) { offset--; return; }
      if (page.length >= limit) return;
    }
    page.push({ id: catalogLabel(id), name: catalogLabel(name, null), modified: catalogLabel(modified, null, 64), archived });
  });
  return page;
}
