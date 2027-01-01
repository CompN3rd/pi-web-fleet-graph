# PI WEB Fleet Graph

Open **Fleet Graph** to see the selected machine at the center, its incoming
and outgoing connections, and the providers each machine can use. Select a
machine with a click, Enter or Space to highlight its connections, copy its
origin UUID and inspect its identity, route, sync and provider activity.
The panel works without a workspace.

![Fleet Graph in PI WEB with Atlas, Boreal and Cedar](https://raw.githubusercontent.com/CompN3rd/pi-web-fleet-graph/main/docs/fleet.png)

## Before you install

**Installation enables automatic sharing.** Leave the package uninstalled
unless you trust the fleet and accept the following:

- **Privacy:** Fleet Node serves compact findings from all local projects to
  authorized resource readers and pulls from eligible direct peers. Completed
  answers and recent answers in resumed sessions can contribute. Filters can
  miss sensitive data.
- **Access and cost:** PI WEB controls gateway, machine and session access.
  Fleet adds no per-user isolation, write allowlist or per-action confirmation.
  Anyone with access to machine-scoped backend operations may be able to
  search or modify the index and invoke tools. Agents can start work, send
  messages and abort sessions within that access. This can incur model costs.
- **Cached copies:** Removing a route stops pulls over it, but existing caches
  remain and other authorized readers can still fetch the writer's index.

## Quick start

1. Install `npm:@compn3rd/pi-web-fleet-graph` under **Settings → Packages → + Install**
   on the laptop and workstation. Use the same version on both.
2. Connect the laptop to the workstation in PI WEB. Open **Fleet Graph**
   on the laptop. Select the workstation to check the direct connection.
3. In a Pi session ask “Use fleet_peers and fleet_catalog to find the test
   workspace on my workstation. Run its tests there and report back.”
   The workstation needs no reverse connection to return the result.
4. After the next sync, try “Search this project's fleet knowledge for
   test failures and show the source session.” Matching clones share a
   project key even when their directories differ.

## Install from source

Build with Node.js 24 and npm in a local checkout.

```sh
npm ci --ignore-scripts
npm test
```

Install the repository path under **Settings → Packages → + Install** on
your gateway and on each participating machine. The browser panel can show
direct machines without the package on those machines. Full topology reports,
activity, explicit replies and knowledge sharing require Fleet Node there.

After installation or settings changes, restart affected services from outside
their sessions when safe. **Restarting the session daemon interrupts active
sessions and terminals.** Refresh the browser and reload idle Pi sessions as
needed. For browser-only edits run `npm run build` and refresh the browser.

## Use PI WEB's machines

Configure each connection once in PI WEB. Run `fleet_peers` in a session
to see the current direct machines, their identity state and
pull status. Pass the returned `peer` value to the tools. For Fleet Node
this is the machine's persistent UUID. Save it alongside remote session IDs.
See [machine identity](./docs/identity.md) for identity states and conflicts.
The tools read `GET /api/machines` on demand and use the local gateway's
`/api/machines/{machineId}/…` routes. PI WEB handles remote addresses,
tokens and custom headers. A neighbor seen only through another machine is
visible in the graph and cannot be targeted by these tools.

The session daemon needs HTTP access to its own web API on `127.0.0.1` by default.
The plugin reads the web port from `PI_WEB_PORT`, then `PORT`, then PI WEB's
global config and defaults, falling back to 8504. For a custom listener,
make the same `PI_WEB_PORT` available to the daemon. The daemon socket and
`PI_WEB_SESSIOND_PORT` serve a different API.

**Split Docker Compose deployments:** If the daemon has a separate network
namespace and the trusted PI WEB service is named `web`, set
`plugins.fleet-node.settings.gatewayHost` to `"web"` in the daemon's PI WEB
configuration and reactivate Fleet Node. Use the internal service port, not
a published host port. If the gateway restricts `hostAccess.hosts`, include
`web` there and restart the web service after changing that policy. Only `127.0.0.1` and `web` are accepted. Use `web`
only on a trusted network where that name uniquely identifies your own API.
Shared-network-namespace deployments need no change.

## Optional settings

Direct work and knowledge sharing need no Fleet settings. For example,
to group projects and label a shared provider account, merge this fragment
into PI WEB's configuration.

```json
{
  "plugins": {
    "fleet-node": {
      "settings": {
        "projects": { "frontend": "vision-training", "backend": "vision-training" },
        "providers": [{ "name": "openai-codex", "account": "alice" }]
      }
    }
  }
}
```

- `intervalSeconds` sets the delay between pulls, default 120, range 30–86400.
- `autoDistill` enables additional model calls on completed answers.
  `autoRecall` adds matching cards to prompts. Both default to false.
  Optional `knowledgeModel` selects a configured Pi model as `provider/model-id`.
  Otherwise distillation and wiki synthesis use the active model.
- `projects` maps repository keys, directory keys or local folder names to
  logical project names. Prefer repository keys for unique mappings.
- `providers` supplies optional non-secret account labels for grouping.
- `matchCodexAccounts` (default false) enables [Codex workspace matching](#provider-accounts).
  `embeddingModel`, `forwardOrigins` and `syncOrigins` are optional.

## Work across machines

The package registers 17 Pi tools. Upgrade the initiating Fleet Node and Pi
extension together and reload older sessions before using spawn.

| Tool | Purpose |
| --- | --- |
| `fleet_peers` | Read the persistent origin and direct peers. Use the returned `peer` for tools and settings. |
| `fleet_catalog` | Supply `peer` for projects, add `projectId` for workspaces, then `workspaceId` for the 20 most recent active sessions. |
| `fleet_spawn` | Supply those three IDs and a `prompt`. Optional fields are `requestId`, `name`, `model` in `provider/model-id` form, `thinkingLevel` and `notify` (default true). |
| `fleet_spawn_status` | Look up `requestId` locally or omit it for the initiating session’s last 20 requests. No peer connection required. |
| `fleet_send` | Add the full `sessionId` and a `prompt` for an existing session. Uses PI WEB's queue behavior. |
| `fleet_status` | Check an exact session's state, message count, model and thinking level. |
| `fleet_wait` | Poll every two seconds until completion, error, abort, intervention or timeout. `timeoutSeconds` defaults to 120, range 1–3600. |
| `fleet_result` | Read the latest final assistant text or the current state. |
| `fleet_reply` | In a spawned worker send one explicit final `text` to the originating session. |
| `fleet_abort` | Stop current work in the exact session and retain its history. |
| `fleet_project` | Inspect the effective logical project and known project names. Set `linkTo` to group repositories or `unlink: true` to reset a local link. |
| `fleet_search` | Search the current or explicit `project` using `query` and optional `limit` (1–50). Each card identifies its origin and session. |
| `fleet_source` | Resolve a card's `origin`, `sessionId` and `id` to its actual PI WEB location. Request excerpts with `read: true` or `query`. |
| `fleet_distill` | Use a Pi model to extract up to three shared cards from recent filtered assistant answers. |
| `fleet_wiki` | List topics, read a `topic` or set `refresh: true` to synthesize a cited local page from matching cards. |
| `fleet_publish` | Save a sanitized `title`, `summary` and optional `tags` for the current or explicit logical `project`. Uses the publishing session as source. |
| `fleet_remove` | Withdraw a locally authored note or automatic finding by entry `id`. |

For example, ask the laptop agent to find the GPU workspace, start a smoke
test and save the returned session ID. Model and thinking overrides are
verified before sending the prompt. For an existing session, capture
`fleet_status.messageCount` before `fleet_send` and pass that value as
`afterMessageCount` to `fleet_wait` to skip the previous answer. Cancelling
a wait or reaching its timeout leaves remote work running.

With notifications enabled, the caller polls every ten seconds. An explicit
`fleet_reply` takes precedence over the worker's automatic final answer.
The caller can also read a completed turn through PI WEB when the remote
extension is absent. Delivery submits a prompt to the original session
with the result marked as untrusted data. This can start another model turn.
Use `notify: false` for manual retrieval. `fleet_send` creates no new return
address. Replies and results are limited to 16,000 UTF-16 code units.
A notification that would exceed 64 KiB after JSON escaping shortens its
text and marks it `truncated`.
PI WEB lists and the last eight messages can contain additional data in
transit. Result tools omit prompts, thinking blocks and tool output.

### Recover a spawn · 1.3.0

Give each assignment a stable `requestId`, for example `smoke-42`. The ID is
scoped to the initiating session. Use 1–128 ASCII letters, digits, `_`, `-`,
`.` or `~`, starting with a letter, digit, `_` or `-`. Without one, identical
arguments generate the same ID. Within seven days the same ID and arguments
return the existing request, even after restart. Changing arguments under
the same ID is rejected. **Use a new ID only for intentional new work.**
After expiry, losing local state or switching caller sessions, this protection
no longer applies. PI WEB does not guarantee exactly-once execution.

Fleet records the request before contacting the peer. Cancelling the tool or
losing its response does not cancel admitted work. The tool waits briefly for
fast spawns. For a slow or interrupted call, check `fleet_spawn_status` from
the same session. Use its `stage` and `sessionId` when available:

| State | Next step |
| --- | --- |
| `running` | Check again. Do not send a prompt or start another session. |
| `failed` | Fleet did not submit the prompt. Inspect any created session with `fleet_status`. Check both model and thinking level before deciding whether to reuse it. |
| `create-unknown` | Creation may have succeeded. Check the workspace catalog; a name alone does not establish identity. |
| `prompt-unknown` | The peer may already be working. Inspect status, result and history. An idle session alone does not prove rejection. |
| `accepted` | The prompt was acknowledged, not necessarily completed. Use `fleet_wait` or `fleet_result` for the answer. |

Only confirmed acceptance arms automatic return. `notification` identifies
`mailbox` or `poll`, or explains why neither is active (`disabled`,
`not-armed`, `unavailable`). `delivery` is `pending`, `delivered` (local prompt
acknowledged) or `unconfirmed` (claimed but no durable acknowledgement).
For a missing notification, retrieve the answer manually. Fleet never replays
an uncertain delivery. `fleet_send` does not apply model or thinking settings
or create a new notification.

For session catalogs, use `limit` (1–50) and `offset` (starting at 0).
`includeArchived: true` adds archived sessions after active ones in host order.
Exact `sessionId` ignores these filters and returns one match or `[]`. Pages
can shift during activity. Older records with relative workspace paths or
incomplete archive metadata may not appear. PI WEB sends the entire list;
Fleet streams up to
64 MiB with a 2 MiB limit per session, including for send and abort checks.
Other responses retain the 2 MiB limit. Catalog labels are capped at 512
UTF-16 units. `fleet_status` and `fleet_result` bypass the list.

Protect the private plugin directory. `spawns.json` retains up to 1,024
requests for seven days, including identifiers, argument digests, progress
and return tickets, not prompt bodies. `replies.json` holds up to 512 incoming
and legacy outgoing records and can contain plaintext answers. Expired
records are ignored and pruned on writes. A restart stops unfinished spawn
steps without resubmitting them; remote work may continue and accepted
notification jobs survive. Use a single writer per data directory. Journal
writes flush the file and replace it by rename. On Windows Node cannot also
flush the directory; after power loss, inspect the peer before retrying.

## One logical project across machines

Two clones with the same Git origin get the same repository fingerprint
even when PI WEB names, checkout directories or common SSH and HTTPS URL
forms differ. Without a usable origin the default key belongs to a single
directory on one machine. Git is optional.

For separate frontend and backend repositories, call `fleet_project` with
`{"linkTo":"vision-training"}` in each participating checkout. This local
link survives restarts. You can also use the plugin's `projects` map above.
New entries default to that key. The link leaves existing publications
intact. A reader can include earlier repository keys in its search by
mapping those keys to the shared name. Use the same key on every participant
and link unrelated repositories only when their knowledge belongs together.

1. Complete a benchmark on the GPU machine. An answer such as “Benchmark
   passed with batch size 8” produces a card automatically. Use
   `fleet_distill` for model-assisted extraction or `fleet_publish` to
   write a specific note.
2. On the laptop, after a successful pull, use `fleet_search` with
   `{"query":"batch size"}`. The compact cards remain available offline.
3. Pass the selected hit's `origin`, `sessionId` and `id` to `fleet_source`.
   It locates the original session through the local PI WEB registry. Add
   `query` to retrieve matching assistant excerpts. Pass the returned
   `before` cursor to continue through older messages.
4. Use `fleet_wiki` with `{"topic":"batch size","refresh":true}` to compare
   local and remote findings. Read the resulting page offline by omitting
   `refresh`. Reference numbers point to that page's ordered `refs` array.

## Knowledge in Fleet Graph · 1.2.0

![Knowledge view with synthetic full, near-full and offline machines](https://raw.githubusercontent.com/CompN3rd/pi-web-fleet-graph/main/docs/knowledge.png)

Below the graph, compare **Cards** and **Bytes** for each direct machine.
The tighter limit is the higher fraction used, not a forecast. Near full
starts at 90%. Open a row or select a machine to inspect the largest project
shares (counts only), automatic and curated usage, and failures or evictions
observed since startup. A version is a revision number, not an eviction count.

**Author** measures that machine’s stored origin JSON. **Gateway cache**
measures a separate copy without the writer’s private retention metadata.
An offline or older machine may have only a cached reading or none at all.
**Gateway pull** describes the local gateway fetching from that writer, not
whether the writer received your cards. Refreshing the panel doesn’t trigger sync.

Since 1.2, Fleet allows **2,048 cards or 1 MiB** per origin, shares automatic
space across projects, coalesces writes and uses incremental pulls where possible.
Upgrade readers and relays before writers exceed the 1.1 limits. Older nodes
reject snapshots above 256 cards or 256 KiB and keep their last copy, including
any subsequently withdrawn cards. See [retention, migration and sync](./docs/knowledge.md).

## Knowledge sharing

A new card holds a title of up to 96 characters, a single-line summary
of up to 400 and at most five short tags. Each source carries a persistent
machine origin and a session ID. The sync envelope stores the origin once
per snapshot. Heuristic findings, distilled cards and explicit notes
share one index. Wiki pages and transcripts stay out of sync snapshots.
Withdrawals propagate on the next successful pull. Use `fleet_remove`
on the writer to withdraw a card. It cannot recall copies already read.

Model operations can send filtered text to a remote provider and incur
charges. Use an appropriate local model for private data. Enable
`autoRecall` only if matching summaries may enter the active model's context.
See [wiki design and limits](./docs/knowledge.md) for details.

Forwarding another writer's cards is a separate choice. Direct routes
take precedence, including routes with a known offline identity.
For a chain **GPU → laptop → workstation**, let the laptop pull from the GPU.
Read the GPU's persistent origin from its own `fleet_peers` result. On the
laptop set `"forwardOrigins": ["gpu-origin"]`. On the workstation set
`"syncOrigins": { "laptop-origin": ["gpu-origin"] }`. Replace both
placeholders with the respective machines’ UUIDs.
The workstation trusts the intermediary to
represent the GPU accurately. Choose one source for each origin.

Default search uses local keyword ranking. For semantic matches set
`"embeddingModel": "embeddinggemma"` with that model already available in
a local, offline Ollama installation. Search falls back to keywords if
embedding fails. See [index design, research and limits](./docs/knowledge.md)
for storage, privacy and recovery details.

## Disposable Docker tests

See [the Docker fleet lab](https://github.com/CompN3rd/pi-web-fleet-graph/tree/main/lab) to exercise PI WEB in three
isolated logical machines with real session daemons and Chromium. Run
`bash lab/run.sh` for the full fleet, `bash lab/run.sh identity` for slot
replacement and pending replies, and `bash lab/run.sh model` for the
separate CPU inference check. These tests use private Docker volumes and
an internal network. No production PI WEB configuration is required.

## Traffic and compatibility

The panel refreshes every 15 seconds while visible. Machine health and
activity are sampled. Model inventories are cached by route and origin for
two minutes. Plugin and topology reports are fetched live. Fleet Node uses
`fleet-identities.json` to keep graph edges together while a peer is offline
and displays conflicts and identity changes in the graph. Original writer
IDs remain stable across gateway renames and re-registration. Browser discovery covers up to
32 direct machines and 128 machine nodes in total. Provider nodes appear
below the machines. Arrows run from each machine
to its providers. Active requests highlight only the corresponding edges.

### Provider accounts

Hover over a provider or focus it with Tab to trace its machines and arrows.
Unlabelled machines share one card per provider with a machine count. This
means availability, **not** a verified shared subscription. Provider IDs
such as `openai` and `openai-codex` stay separate.

- **Shared nicknames:** Select a confirmed machine → **Provider labels**. Enter
  a non-secret nickname, then tab or click away. Give the same provider the same
  nickname on other machines to group them. Clear a field to reset it across the
  fleet. Nicknames are saved on the selected Fleet Node and pulled by upgraded
  peers during their normal sync, including across configured peer chains.
  A pull may take one `intervalSeconds` per hop after peers are reachable. Edits
  require the selected node to be online and upgraded. Use **Share … nickname**
  to explicitly publish an old browser nickname; it is not uploaded automatically.
  Manual nicknames follow the machine's origin, not its display name. Update them
  when you switch logins. Nicknames and clear markers are shared metadata visible
  to topology readers and to peers downstream of a configured pull route. Only
  connect trusted peers and never use secrets as nicknames. Each node stores up
  to 1,024 nickname records, including clear markers.
- **Configured accounts:** Configure the same non-secret `account` on each machine,
  e.g. `{ "name": "openai-codex", "account": "alice" }` in `providers`.
  These labels take precedence, are visible to topology readers and are
  not editable in the browser. Names and labels match case-sensitively after
  trimming. Prefer nicknames over private emails. Never enter keys or tokens.
- **Automatic Codex matching (optional):** Set `matchCodexAccounts: true`
  under `plugins.fleet-node.settings` on each participating machine.
  Only when enabled and no Codex account label is configured, Fleet Node
  reads Pi's local `auth.json` (absolute `PI_CODING_AGENT_DIR` or
  `~/.pi/agent`) to find the stored OAuth `openai-codex.accountId` UUID.
  It parses the file locally, never decodes tokens, and shares only a stable
  provider-specific digest of that UUID (128 bits) with topology readers.
  This allows correlation across machines and gateways. It identifies a
  workspace, not necessarily a person or plan. The graph shows a short
  prefix; rename it in **Provider labels** for all matching machines.
  Different detected IDs remain separate even with identical nicknames.
  Missing or unsupported IDs fall back to ordinary grouping. Results are
  cached for one minute. No login file is read by this feature by default.
  API keys are never used for matching.

Pi's provider request and assistant completion events drive activity signals.
A long request renews its signal every 20 seconds. Signals expire after 45
seconds if cleanup is missed. Short calls can fall between refreshes.
Multiple accounts sharing one provider ID produce a provider-level signal.
Activity tracking does not inspect credentials, model payloads, byte counts
or billing information.

The baseline is [PI WEB 1.202612.6](https://github.com/jmfederico/pi-web/releases/tag/v1.202612.6).
The panel, server and extension use [v5 plugin interfaces](https://pi-web.dev/plugins).
Machine inventory, models, session transport and cross-machine resource
discovery additionally rely on version-sensitive browser HTTP routes in
`src/fleet.ts`, `server/peer.mjs` and `server/index.mjs`. Recheck those when
upgrading. CI exercises the locked release and npm's latest package.
Run `npm run verify` for tests and a package-content check.
Tests use isolated directories, local HTTP fixtures and the installed host's
plugin runtime and session route handlers. They do not operate a live fleet.
