# PI WEB Fleet Graph

Open **Fleet Graph** to see the selected machine at the center, its incoming
and outgoing connections, and the providers each machine can use. Select a
machine with a click, Enter or Space to highlight its connections. The
panel works without a workspace.

The package includes seventeen Pi tools, a machine-local wiki and background
synchronization. It runs inside PI WEB's web server and session daemon.
An existing local Ollama instance can optionally rank semantic matches.

## Install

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
to see the current direct machines, their identity state, permissions and
pull status. Pass the returned `peer` value to the tools. For Fleet Node
this is the machine's persistent UUID. Save it alongside remote session IDs.
See [machine identity](./docs/identity.md) for identity states and conflicts.
The tools read `GET /api/machines` on demand and use the local gateway's
`/api/machines/{machineId}/…` routes. PI WEB handles remote addresses,
tokens and custom headers. A neighbor seen only through another machine is
visible in the graph and cannot be targeted by these tools.

The session daemon needs HTTP access to its own web API on `127.0.0.1`.
The plugin reads the web port from `PI_WEB_PORT`, then `PORT`, then PI WEB's
global config and defaults, falling back to 8504. For a custom listener,
make the same `PI_WEB_PORT` available to the daemon. The daemon socket and
`PI_WEB_SESSIOND_PORT` serve a different API.

## Permissions and optional settings

Discovery, catalog reads, status, results and local indexing work with default
settings. Remote writes, snapshot sharing, pulls and forwarding default to off.
For example, merge this fragment into the laptop's PI WEB configuration.
Replace the example UUID with the confirmed `peer` from `fleet_peers`.

```json
{
  "plugins": {
    "fleet-node": {
      "settings": {
        "allowWrite": ["d616d203-a589-4e49-86ac-d2f729865813"],
        "sync": ["d616d203-a589-4e49-86ac-d2f729865813"],
        "projects": { "frontend": "vision-training", "backend": "vision-training" },
        "providers": [{ "name": "openai-codex", "account": "alice" }]
      }
    }
  }
}
```

On the GPU machine set `"shareKnowledge": true` in its Fleet Node settings
to let the laptop pull approved notes. The GPU machine needs no reverse
connection to return work to the laptop.

- `allowWrite` and `sync` each accept `false`, a list of origin UUIDs
  or `true` for eligible direct machines including future additions.
  Only `allowWrite` also accepts a route key for a peer without Fleet Node.
  Changed identities require explicit grants and conflicts block access.
  Writes cover every accessible project and workspace on the allowed machine.
- `shareKnowledge` exposes the full local publication snapshot to every
  authorized resource reader. `intervalSeconds` sets the delay between
  pulls, default 120, range 30–86400.
- `autoExtract` defaults to true for local heuristics. `autoDistill` enables
  additional model calls on completed answers. `autoRecall` adds matching
  cards to prompts. Both model-related automation options default to false.
  Optional `knowledgeModel` selects a configured Pi model as `provider/model-id`.
  Otherwise distillation and wiki synthesis use the active model.
- `projects` maps repository keys, directory keys or local folder names to
  logical project names. Prefer repository keys for unique mappings.
- `providers` supplies optional non-secret account labels for grouping.
  `embeddingModel`, `forwardOrigins` and `syncOrigins` are optional.

Use this only within a trusted PI WEB installation. Anyone with access to
the machine-scoped backend operations may be able to search or modify its
index and invoke enabled tools. Snapshot flags govern synchronization.
They provide no per-user isolation. Prompts can start work and incur costs.

## Work across machines

| Tool | Purpose |
| --- | --- |
| `fleet_peers` | Read the persistent origin and direct peers. Use the returned `peer` for tools and settings. |
| `fleet_catalog` | Supply `peer` for projects, add `projectId` for workspaces, then `workspaceId` for sessions. |
| `fleet_spawn` | Supply those three IDs and a `prompt`. Optional fields are `name`, `model` in `provider/model-id` form, `thinkingLevel` and `notify` (default true). |
| `fleet_send` | Add the full `sessionId` and a `prompt` for an existing session. Uses PI WEB's queue behavior. |
| `fleet_status` | Check an exact session's state, message count, model and thinking level. |
| `fleet_wait` | Poll every two seconds until completion, error, abort, intervention or timeout. `timeoutSeconds` defaults to 120, range 1–3600. |
| `fleet_result` | Read the latest final assistant text or the current state. |
| `fleet_reply` | In a spawned worker send one explicit final `text` to the originating session. |
| `fleet_abort` | Stop current work in the exact session and retain its history. |
| `fleet_project` | Inspect the effective logical project and known project names. Set `linkTo` to group repositories or `unlink: true` to reset a local link. |
| `fleet_search` | Search the current or explicit `project` using `query` and optional `limit` (1–50). Each card identifies its origin and session. |
| `fleet_source` | Resolve a card's `origin`, `sessionId` and `id` to its actual PI WEB location. Request excerpts with `read: true` or `query`. |
| `fleet_distill` | Use a Pi model to extract up to three local cards from recent filtered assistant answers. |
| `fleet_wiki` | List topics, read a `topic` or set `refresh: true` to synthesize a cited local page from matching cards. |
| `fleet_promote` | Publish an approved local finding by `id` while retaining its original source session. |
| `fleet_publish` | Save an approved `title`, `summary` and optional `tags` for the current or explicit logical `project`. Uses the publishing session as source. |
| `fleet_remove` | Withdraw a locally authored note or local finding by entry `id`. |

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
PI WEB lists and the last eight messages can contain additional data in
transit. Result tools omit prompts, thinking blocks and tool output.

Creation, naming, configuration, reply registration and prompt submission are
separate requests. After an uncertain response inspect the catalog, session
and result before retrying. The plugin never automatically resends a prompt.
Automatic return starts only after confirmed submission. A lost delivery
acknowledgement can require manual recovery with `fleet_result`.
`replies.json` persists up to 512 incoming and outgoing records across
restarts. Records expire after seven days and may include plaintext answers.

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

1. On the GPU machine, run `fleet_distill` after a benchmark. Inspect
   the local cards, then use `fleet_promote` for the approved finding.
2. On the laptop, after a successful pull, use `fleet_search` with
   `{"query":"batch size"}`. The compact cards remain available offline.
3. Pass the selected hit's `origin`, `sessionId` and `id` to `fleet_source`.
   It locates the original session through the local PI WEB registry. Add
   `query` to retrieve matching assistant excerpts. Pass the returned
   `before` cursor to continue through older messages.
4. Use `fleet_wiki` with `{"topic":"batch size","refresh":true}` to compare
   local and remote findings. Read the resulting page offline by omitting
   `refresh`. Reference numbers point to that page's ordered `refs` array.

## Knowledge sharing

A new card holds a title of up to 96 characters, a single-line summary
of up to 400 and at most five short tags. Each source carries a persistent
machine origin and a session ID. The sync envelope stores the origin once
per snapshot. Automatic findings and generated pages live only on the
reader. `fleet_publish` and `fleet_promote` add approved notes to the
publication snapshot. Withdrawals propagate on the next successful pull.
Removing a machine from PI WEB stops new pulls and preserves its cache.

**Privacy and cost** — Model operations can send filtered text to a remote
provider and incur charges. Use an appropriate local model for private data.
Heuristic filters can miss secrets. Review every publication. Enable
`autoRecall` only if matching summaries may enter the active model's context.
Set `autoExtract` to false to stop local extraction and hide prior private
findings. See [wiki design and limits](./docs/knowledge.md) for details.

For a chain **GPU → laptop → workstation**, let the laptop pull from the GPU.
Read the GPU's persistent origin from its own `fleet_peers` result. On the
laptop set `"forwardOrigins": ["gpu-origin"]`. On the workstation set
`"syncOrigins": { "laptop-origin": ["gpu-origin"] }`. Replace both
placeholders with the respective machines’ UUIDs.
Forward only with permission. The workstation trusts the intermediary to
represent the GPU accurately. Choose one source for each origin.

Default search uses local keyword ranking. For semantic matches set
`"embeddingModel": "embeddinggemma"` with that model already available in
a local, offline Ollama installation. Search falls back to keywords if
embedding fails. See [index design, research and limits](./docs/knowledge.md)
for storage, privacy and recovery details.

## Disposable Docker tests

See [the Docker fleet lab](./lab/README.md) to exercise PI WEB in three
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

Use the same non-secret `account` label on multiple machines to group a
shared login, e.g. `{ "name": "openai-codex", "account": "alice" }`.
Provider names and account labels match case-sensitively after trimming.
Without an account label the graph keeps separate nodes per machine and
shows the machine name beneath the provider. No login data is read.

Pi's provider request and assistant completion events drive activity signals.
A long request renews its signal every 20 seconds. Signals expire after 45
seconds if cleanup is missed. Short calls can fall between refreshes.
Account labels are operator-supplied. Multiple accounts sharing one provider
ID produce a provider-level signal. No credentials, model payloads, byte
counts or billing information are inspected.

The baseline is [PI WEB 1.202612.6](https://github.com/jmfederico/pi-web/releases/tag/v1.202612.6).
The panel, server and extension use [v5 plugin interfaces](https://pi-web.dev/plugins).
Machine inventory, models, session transport and cross-machine resource
discovery additionally rely on version-sensitive browser HTTP routes in
`src/fleet.ts`, `server/peer.mjs` and `server/index.mjs`. Recheck those when
upgrading. CI exercises the locked release and npm's latest package.
Tests use isolated directories, local HTTP fixtures and the installed host's
plugin runtime and session route handlers. They do not operate a live fleet.
