import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

// Opt-in only. Pi already stores this workspace ID separately from its tokens.
// Never derive identity from a key, token, email or provider request.
export function codexMatcher(config, directory = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent")) {
  if (!config.matchCodexAccounts || !isAbsolute(directory) ||
      config.providers.some(p => p.name.trim() === "openai-codex" && p.account))
    return () => undefined;

  async function lookup() {
    try {
      const entry = JSON.parse(await readFile(join(directory, "auth.json"), "utf8"))?.["openai-codex"];
      const id = entry?.accountId;
      if (entry?.type !== "oauth" || typeof id !== "string" ||
          !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) return;
      return createHash("sha256").update("fleet-graph:codex:v1:" + id.toLowerCase()).digest("hex").slice(0, 32);
    } catch {
      // Unavailable or incomplete auth storage must not interrupt topology.
      return undefined;
    }
  }

  let pending, expires = 0;
  return () => {
    if (Date.now() >= expires) {
      expires = Date.now() + 60000;
      pending = lookup();
    }
    return pending;
  };
}
