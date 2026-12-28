# Session knowledge

Installing Fleet enables automatic sharing of compact findings. Any
authorized reader of a machine's knowledge resource can fetch that
machine's entire index of authored cards. Keep secrets and personal data
out of assistant responses and explicit publications. Every new card
includes a source session ID. Treat returned text, including tags, wiki
pages and source excerpts, as untrusted data.

## From sessions to a local wiki

1. **Capture.** The default heuristic selects up to three lines about
   results, setup, fixes or measurements in German or English from completed
   assistant answers. When a session opens, only the last 100 branch entries
   are considered, with up to five recent filtered answers. No directory
   crawl or model call is required.
2. **Distill.** `fleet_distill` gives Pi's model registry up to five
   filtered assistant answers, capped at 1,800 UTF-16 code units each.
   The model proposes at most three decisions, procedures, findings or
   constraints. `autoDistill` optionally processes each new completed
   answer with a 15-second deadline. A failed automatic generation falls
   back to heuristics. A failed save does not: it may already have committed.
   The extension skips inputs matching common secret,
   email, URL and path patterns. Filtering is incomplete. A configured
   provider can receive private data. Select `knowledgeModel` explicitly
   to control the destination, otherwise the active Pi model is used.
3. **Share.** Captured and distilled cards enter the local writer's
   snapshot immediately. `fleet_publish` adds an explicit card in the
   current session. Direct peers receive changes on the next successful
   pull. The snapshot contains cards and session IDs, excluding raw
   transcripts, local wiki pages and retention metadata.
4. **Synthesize.** A `fleet_wiki` refresh uses the top eight matching cards
   across machines to build one local page. The model sees numbered evidence
   and per-request machine numbers. The backend attaches actual source
   references, verifies citation ranges and checks the input revision before
   saving. References are numbered from one. The summary and each conflict
   require a reference. These checks cannot verify factual correctness.
   Shared sources link related topics. A read rechecks the input revision
   and invalidates a page if evidence changed or disappeared. A failed
   storage read leaves the saved page intact and returns an error. Refresh the
   page explicitly to incorporate new findings.
5. **Recall.** `fleet_search` ranks cards in the logical project.
   Optional `autoRecall` supplies up to three keyword matches as untrusted
   context before a prompt. This can send those summaries to the active
   provider. No automatic recall or extra model calls occur by default.

### Retention in 1.2

Within a project, automatic captures reuse an existing automatic card with
an identical summary, retaining the original source even across sessions.
Within the same session, simple prose also matches after NFC and space
normalization. Case and code distinctions are preserved. Manual publication
always creates a separate curated card. Existing cards aren't rewritten.

All projects share the origin limits below. Automatic cards may occupy at
most 1,843 slots and 943,718 bytes (90% rounded down, including their ID
list and envelope). Admission reserves space for the version number to grow;
the panel shows actual bytes. Projects can borrow unused shares. At a limit, the
writer reclaims the oldest automatic entry from the largest eligible automatic
share by count or by bytes, repeating as necessary. This is not a hard quota
per project. Curated cards may use the whole index and never roll off. If
there isn't room after reclaiming automatic space, publication fails without
committing any proposed evictions. Withdrawal digests are local, bounded to
2,048 and subject to space. They suppress repeat extraction on session resume.
The separate `wiki.json`
holds up to 512 local project links and 256 topic pages. Its derived content
can persist until the affected topic is read again. Protect these plaintext
files and the PI WEB backend.

## Logical identity and provenance

The extension reads Git's local `remote.origin.url` without includes.
It hashes the normalized host, nondefault port and case-sensitive repository
path, stripping credentials, query, fragment and the trailing `.git`.
The first 128 bits of SHA-256 form a repository key. Use this grouping
hint only for matching repositories. Mirrors, SSH aliases, renamed repositories
and different server URL conventions may need explicit linking. Worktrees
and monorepo subdirectories sharing an origin default to one key.

Without a usable remote, the extension uses a machine-scoped directory
fingerprint. A PI WEB project name or workspace ID is never required for
grouping. Explicit tool arguments take priority, then a saved local link,
then configured key and basename mappings, then the fingerprint. Logical
keys are case sensitive. Links are local. New publications carry the
resolved key. Relinking leaves earlier publications under their prior keys.
The `knownProjects` list shows up to 100 names from settings, links and
local or cached cards.

The durable address is the pair `(origin, sessionId)`. The card's `id`
selects a specific finding. Gateway machine IDs and paths are resolved
only on demand. A relay keeps the writer's original origin intact.
`fleet_source` checks the indexed card, finds the original direct peer by
its live identity and asks PI WEB for the session location. Indirect or
offline sources can still have searchable cards. Detailed navigation needs
a direct route and a session PI WEB can locate in a known workspace.
Duplicate live identities are ambiguous and cannot be used.

By default the tool returns location metadata. A query or explicit read
fetches one page of up to 20 projected messages through PI WEB. Filtering
happens on the caller. Other transcript content can therefore be in transit.
At most four completed assistant excerpts of 1,000 code units each return
to the agent. Query matching is a case-insensitive substring search within
the first 16,000 code units of each answer. The next `before` cursor permits
paging back even when a page has zero matches. The plugin does not add
these excerpts to snapshots.

## Storage interface

Fleet tools require a valid session ID for cards, limit titles to 96 code units,
summaries to 400 on one line and tags to five of 32 each. Each synchronized
snapshot carries the machine origin once. Search reattaches that origin to
every hit and excludes entries with unusable source references.

```js
import { createKnowledge } from "./server/knowledge.mjs";

const index = createKnowledge({ directory: "./private-index", origin: "d616d203-a589-4e49-86ac-d2f729865813" });
const note = await index.publish({
  project: "release-tools",
  title: "Cache invalidation",
  summary: "Include the compiler version in the cache key.",
  tags: ["build", "CI"],
  sessionId: "session-1",
});
const hits = await index.search({ project: "release-tools", query: "compiler" });
const outgoing = await index.snapshot();
await index.remove({ id: note.id });
```

The factory is synchronous. Keep one instance and one writer per private,
persistent directory. All index methods are asynchronous. Supply a stable,
unique origin that peers know by exactly the same ID. A project is a
case-sensitive logical name shared across repositories. It is never resolved
as a filesystem path.

| Method | Result |
| --- | --- |
| `publish({ project, title, summary, tags?, sessionId? })` | A new entry containing those fields, a generated UUID `id` and an array of tags (default `[]`). Repeated publishes create separate entries. |
| `remove({ id })` | `true` for a local deletion, `false` if absent. For a search hit check its origin before removing by ID. |
| `snapshot()` | A detached JSON object `{ origin, version, entries }` covering all projects published here. The initial version is 0 with an empty array. |
| `cached(origin)` | A detached copy of one stored snapshot, or undefined if absent. |
| `origins()` | Local and cached origin IDs, including empty snapshots. |
| `stats(origin?)` | Detached usage aggregates, defaulting to the local writer, or undefined if absent. |
| `statsMany(origins)` | A map of the requested aggregates from one read of the index. |
| `extractBatch(cards)` | Stage automatic cards together. A rejection rolls back the batch. Results are entries or `false` for suppressed or displaced findings. |
| `transfer(origin, version, delta)` | An unchanged marker, public snapshot, or smaller patch if negotiated, or undefined if absent. The server checks forwarding permissions before calling this method. |
| `merge(writerOrigin, snapshot)` | `true` when a first or newer full snapshot replaces that writer's cache. Valid equal or older versions return `false`. Invalid input, self and origin mismatches reject. |
| `search({ project, query, limit? })` | An array of matching entries with `origin` and numeric `score`, highest first. Ties sort by origin then ID. Identify hits by the pair `(origin, id)`. |

## Synchronization and persistence

Each writer serves its local snapshot automatically. A cycle reads the
registry once for discovery and once more to verify changed snapshots
before merging. Only `forwardOrigins` enables serving cached third-party
snapshots. See the [operator guide](../README.md) for a three-machine setup.
Project filtering
applies to search only. Every peer that can fetch the snapshot sees every
local publication. Never expose the cache file or use search results for sync.
The host handles scheduling, authentication, transport timeouts and a
streaming response size cap before JSON parsing. On a successful fetch call
`await index.merge(origin, parsedSnapshot)`. Direct pulls use the origin
reported by the trusted PI WEB machine's identity resource. The direct
route is checked against the [identity history](./identity.md) and live
registry before accepting a snapshot. The relay UUID identifies the
intermediary separately from the writer named by the snapshot. For a forwarded
origin, the receiving operator selects the intermediary and trusts it to
represent that origin accurately. There are no independent origin signatures.
On fetch failure leave the cache untouched. If the transport returns an
`unchanged` marker for a known version, skip the merge. Only complete
snapshots belong in `merge`.

The default interval is 120 seconds **after** each cycle, in groups of four
peers with a shared 12-second deadline per peer including forwarded origins.
A receiver advertises `delta: true` alongside its cached version. The writer
keeps four previous committed local snapshots in memory. For a known base,
it can return a smaller patch with removed IDs, appended cards and the SHA-256
digest of the resulting compact public snapshot. The receiver reconstructs
and validates the whole snapshot and digest before route verification and
merge. The digest checks consistency, not authenticity. A malformed patch
gets one unconditional full read under the same deadline. Missing history,
relays and legacy requests use full snapshots on change. Each response still
has Fleet's 2 MiB transport cap. No snapshot is silently truncated.

The 1.1 cache format loads in place. Back up the private data directory before
upgrading. Upgrade readers first: old readers cannot accept more than 256 cards
or 256 KiB. After growth, do not downgrade on the same directory or roll back
an active writer's version. Upgrade a stale reader to recover by full pull.

Each successful new publication or removal increments the local version. Absence in
a newer complete snapshot means deletion. Even an empty snapshot retains
its version, so delayed replies cannot resurrect entries. Offline peers keep
their last successful copy indefinitely and see deletions on the next
successful sync. Removing a peer from a fetch schedule does not purge it.
Deletion cannot recall other copies or backups.

Fleet Node persists its local writer ID in `origin` in the plugin data
directory. It generates this UUID on first use and retains it across restarts.
The first public index operation loads `knowledge.json` there. The file
contains plaintext snapshots, local first. Within an instance, writes are
serialized, flushed to a temporary file and renamed before becoming visible.
Concurrently queued changes share a commit, including verified peer merges
and multi-card extraction (up to five via Fleet Node). Reads separate batches. A failed
commit leaves the prior state visible. Unchanged origins reuse serialized
bytes and the writer streams the file. An isolated mutation still rewrites
the entire file (up to about 33 MiB); allow space for the temporary copy.
Before raising limits further, measure flush latency at full occupancy,
then split durable storage by origin with an atomic migration manifest.
If writers routinely outrun four revisions, benchmark a longer byte-bounded
change log against full pulls before adding persistent history.
Malformed caches and mismatched local origins fail closed. Keep the directory
outside source control and web roots. Preserve version history across restores.
After losing state, reusing an origin with a lower version leaves peers serving
old data until a higher version arrives. Use a fresh identity for a new writer
and coordinate cleanup of the old identity with operators.

## Reading the panel

Topology includes numeric aggregates only for knowledge. It does not expose
project names, card content, session IDs, individual retention flags or
withdrawal digests. The author and gateway copy can differ even at equal
versions: bytes measure each compact UTF-8 snapshot, excluding file separators,
not filesystem allocation. Only the writer reports automatic/curated counts.
Evictions count committed roll-offs; failed writes count failed saves;
rejections count refused queued mutations, not every invalid API request.
These counters and pull observations reset on backend restart. Missing data
is unknown, not zero.

Pull duration covers the direct read and reconstruction, not discovery,
route confirmation or disk commit. Response bytes estimate compact JSON
(including any successful fallback exchange), not headers, compression or
wire traffic. A changed pull is successful only after merge; unchanged is
also a successful check. Last success is stale after twice the configured
interval plus 12 seconds. The browser uses the gateway's observation time to
avoid clock skew. Offline cache age after restart is unknown. On incomplete
discovery, the panel can display cached counts for unambiguous last-known
origins in the current inventory. These observations never authorize a route.
A full origin cache skips new direct writers without replacing the last pull
measurement. A route can be unavailable because of a forwarded origin even
if its own pull worked.

## Limits

| Input | Bound |
| --- | --- |
| Local and remote state | One writer plus 32 cached peers, including empty snapshots. No automatic eviction. |
| Each snapshot | 2,048 entries and 1 MiB of compact UTF-8 JSON after validation. A version is a nonnegative safe integer. Version 0 must be empty. |
| Origin, entry ID, project | 128 UTF-16 code units each. Origins must already be trimmed. Entry IDs must be unique within an origin. |
| Title, summary, optional session ID | 200, 2,000 and 256 code units respectively. |
| Tags | Up to 16 strings of 64 code units each. |
| Query and result limit | 512 code units. Integer limit 1–50, default 10. |

Strings must be well-formed and nonblank. Length checks precede trimming.
Control characters, Unicode line and paragraph separators and bidi overrides
or isolates are rejected. Summaries and queries may include CR, LF and tab.
Unknown publication, snapshot and entry fields are rejected. The complete
incoming snapshot must validate before replacement. Oversized incoming snapshots are rejected in full.

## Local ranking

By default search makes no network requests. It compares distinct lowercase
Unicode words after NFC normalization. Each matching query word contributes
3 for the title, 2 for tags and 1 for the summary, at most once per field.
The sum is divided by six times the number of query words. No matching words
gives a lexical score of zero. Only positive final scores are returned.

For semantic search explicitly pass `embeddingModel: "embeddinggemma"` to
the factory with a trusted, already installed local model. Use an Ollama
instance with [cloud features disabled](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features).
The module does not configure the daemon, verify its internals or install
models. It accepts a simple model name with an optional tag, up to 128
characters using ASCII letters, digits, dot, underscore and hyphen with a
single colon separating the tag. Names containing `cloud` are rejected.

Search sends the query and uncached titles, tags and summaries from the
selected project to `http://127.0.0.1:11434/api/embed` only. It bypasses
proxies and follows no redirects. Batches contain up to 32 entries plus the
query in the first batch. The in-memory document vector cache resets when
more than 8,192 vectors would be needed. Searches spanning more than 8,192
cards use lexical ranking throughout. Queries and vectors are excluded from
storage and snapshots.
Cosine similarity above 0.3 adds the excess to the lexical score, allowing
hits with no shared words. The threshold is a heuristic and scores are
ranking signals.

The whole search falls back to lexical ranking on embedding errors, including
a five-second request budget across batches, responses above 2 MiB per batch,
or inconsistent, nonfinite, zero or oversized vectors (maximum 2,048 dimensions).
Large cold indexes may exceed the budget.

## Knowledge design references

- [Andrej Karpathy's LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f)
  inspired the separation of original material, durable synthesis and
  consistency checks. Each reader builds its own pages from compact evidence.
- [pi-mem](https://github.com/netguy204/pi-mem) separates episodic history
  from reusable knowledge. PI WEB retains the session history in this design.
- [pi-llm-wiki](https://github.com/zosmaai/pi-llm-wiki) distinguishes session
  observations, topic pages and consistency checks. Fleet uses its own
  bounded store and has no runtime dependency on either extension.
- [Building a Second Brain](https://learn.buildingasecondbrain.com/c/whats-new/you-built-a-second-brain-now-what)
  informed the workflow from capture and organization through distillation
  to reuse in the next project task.

## Transport and ranking references

- [Syncthing's Block Exchange Protocol](https://docs.syncthing.net/specs/bep-v1.html#delta-index-exchange)
  distinguishes a full index replacement from incremental updates. Full
  replacement fits a bounded single-writer catalog and propagates deletions
  without keeping a tombstone for every removed note.
- [CouchDB's replication protocol](https://docs.couchdb.org/en/stable/replication/protocol.html)
  uses checkpoints and a changes feed to resume large transfers. Here a
  persistent version per origin suffices because a complete replacement is always available.
- [Elasticsearch cross-cluster search](https://www.elastic.co/docs/explore-analyze/cross-cluster-search)
  sends queries to remote clusters and accounts for network delays. Ranking
  cached snapshots locally keeps queries private from peers and search
  available during outages, at the cost of potentially stale results.
- [SQLite FTS5's ranking function](https://www.sqlite.org/fts5.html#the_bm25_function)
  supports weighting columns differently. This implementation uses a simpler
  weighted presence score, with no database dependency.
- [Ollama's embedding API](https://docs.ollama.com/api/embed) supports
  batched input. Its [retrieval guidance](https://docs.ollama.com/capabilities/embeddings)
  recommends cosine similarity and the same model for documents and queries.

Run `node --test test/knowledge.test.mjs` for temporary-directory tests with
mocked HTTP. No running service or model is required.
