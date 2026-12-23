import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { basename, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const digest = value => createHash("sha256").update(value).digest("hex").slice(0, 32);

// Do not persist or send Git URLs, credentials, query strings or absolute paths.
// Preserve repository path case. Default SSH and HTTPS transports share a key.
export function repositoryKey(remote) {
  try {
    let value = remote.trim();
    if (!value.includes("://")) {
      const match = /^(?:[^/@\s]+@)?([^/:\s]+):(.+)$/.exec(value);
      if (!match || match[1].length === 1) return;
      value = "ssh://" + match[1] + "/" + match[2];
    }
    const url = new URL(value);
    if (!["ssh:", "https:", "http:", "git:"].includes(url.protocol)) return;
    if (url.protocol === "ssh:" && url.port === "22") url.port = "";
    const path = url.pathname.replace(/\/+$/, "").replace(/\.git$/, "");
    if (url.hostname && path.length > 1) return "repo-" + digest(url.host.toLowerCase() + path);
  } catch { /* Local-only repositories use a machine-scoped directory key. */ }
}

export async function workspaceIdentity(cwd) {
  const path = resolve(cwd);
  const local = digest(process.platform === "win32" ? path.toLowerCase() : path);
  let repo;
  try {
    const { stdout } = await run("git", ["config", "--local", "--no-includes", "--get", "remote.origin.url"],
      { cwd: path, windowsHide: true, timeout: 1200, maxBuffer: 8192 });
    repo = repositoryKey(stdout);
  } catch { /* Git is optional. */ }
  return { local, name: basename(path), ...(repo ? { repo } : {}) };
}
