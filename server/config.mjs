import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

function check(valid, field) {
  if (!valid) throw new Error("Invalid fleet-node setting: " + field);
}

export const validId = value => typeof value === "string" && /^[a-zA-Z0-9_-][a-zA-Z0-9_.~-]{0,511}$/.test(value);
export const validOrigin = value => typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
export const validTarget = value => validOrigin(value) || (typeof value === "string" && /^bare:[0-9a-f]{64}$/.test(value));
const label = value => typeof value === "string" && value.trim() && value.length <= 128 && !/[\x00-\x1f]/.test(value);

async function optionalFile(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

// Sessiond does not expose the sibling web listener in its v5 context. Read
// only the port from PI WEB's normal global layers. Never read project files.
export async function gatewayOrigin(env = process.env) {
  let port = env.PI_WEB_PORT ?? env.PORT;
  if (!port) {
    const path = env.PI_WEB_CONFIG || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "pi-web", "config.json");
    for (const file of [path, env.PI_WEB_DEFAULTS_CONFIG]) {
      if (!file) continue;
      const raw = await optionalFile(file);
      if (raw === undefined) continue;
      try {
        port = JSON.parse(raw.replace(/^\uFEFF/, "")).port;
      } catch {
        throw new Error("Cannot read PI WEB web port from global config");
      }
      if (port !== undefined) break;
    }
  }
  if (port === undefined || port === "") port = 8504;
  check(/^\d{1,5}$/.test(String(port)) && +port >= 1 && +port <= 65535, "PI WEB web port");
  return "http://127.0.0.1:" + Number(port);
}

// Machine IDs are local to each registry. The origin of a published snapshot
// must stay stable even when another gateway gives this node a different ID.
async function identity(directory) {
  const file = join(directory, "origin");
  let value = await optionalFile(file);
  if (value === undefined) {
    value = randomUUID();
    await writeFile(file, value, { flag: "wx", mode: 0o600, flush: true });
  }
  check(validOrigin(value), "local origin");
  return value;
}

export async function readConfig(settings = {}, directory) {
  const { intervalSeconds = 120, providers = [], allowWrite = false, sync = false,
    shareKnowledge = false, forwardOrigins = [], syncOrigins = {}, projects = {},
    autoExtract = true, autoDistill = false, autoRecall = false, knowledgeModel, embeddingModel } = settings;
  check(Number.isInteger(intervalSeconds) && intervalSeconds >= 30 && intervalSeconds <= 86400, "intervalSeconds");
  for (const [key, value] of Object.entries({ allowWrite, sync })) {
    check(typeof value === "boolean" || (Array.isArray(value) && value.every(key === "allowWrite" ? validTarget : validOrigin)), key);
  }
  check(typeof shareKnowledge === "boolean" && typeof autoExtract === "boolean", "sharing / extraction");
  check(typeof autoDistill === "boolean" && typeof autoRecall === "boolean", "autoDistill / autoRecall");
  check(knowledgeModel === undefined || (typeof knowledgeModel === "string" &&
    /^[^\s/]+\/\S+$/.test(knowledgeModel) && knowledgeModel.length <= 512), "knowledgeModel");
  check(Array.isArray(providers) && providers.length <= 96, "providers");
  for (const p of providers) check(label(p?.name) && (p.account === undefined || label(p.account)), "provider label");
  check(projects && typeof projects === "object" && !Array.isArray(projects) &&
    Object.values(projects).every(label), "projects");
  check(syncOrigins && typeof syncOrigins === "object" && !Array.isArray(syncOrigins), "syncOrigins");
  const extra = new Set();
  for (const [machine, origins] of Object.entries(syncOrigins)) {
    check(validOrigin(machine) && Array.isArray(origins), "syncOrigins");
    for (const origin of origins) {
      check(validOrigin(origin) && !extra.has(origin), "unique sync origin");
      extra.add(origin);
    }
  }
  check(extra.size <= 32 && Array.isArray(forwardOrigins) && forwardOrigins.every(validOrigin), "forwardOrigins");
  const id = await identity(directory);
  check(!forwardOrigins.includes(id) && !extra.has(id), "cannot relay own origin");
  return {
    id, gateway: await gatewayOrigin(), intervalSeconds, providers, allowWrite,
    sync, shareKnowledge, forwardOrigins, syncOrigins, projects, autoExtract, autoDistill, autoRecall, knowledgeModel, embeddingModel,
  };
}
