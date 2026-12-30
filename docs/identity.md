# Machine identity

On first use Fleet Node generates a UUIDv4 and stores it in
`plugin-data/fleet-node/origin`. Preserve the file together with the
knowledge index, wiki, reply store, spawn journal and identity history. PI WEB owns the
connections, addresses, local registry IDs and authentication.

## Selecting a machine

Run `fleet_peers` on the initiating machine. Its top-level `id` is the
local origin. For each direct machine, use the returned `peer` with tools.
For Fleet Node this is its origin UUID, shared across every gateway.
Keep the UUID with remote project, workspace and session IDs. Use the
same UUID for card references,
`forwardOrigins` and both sides of `syncOrigins`. A relay's UUID is the
key in `syncOrigins` and the list contains the original writers' UUIDs.

`machineId` identifies the slot in this gateway's registry. It is for
diagnostics only. `origin` is the current observation and `lastKnown`
is an offline hint. A null `peer` means there is no safe target.

| Identity | Meaning |
| --- | --- |
| confirmed | A direct peer reported this unique UUID in the current inventory. |
| last-known | A previous observation keeps graph edges together while offline, including after a URL change. No tool target. |
| unknown | No usable identity or history. No tool target. |
| conflict | Two routes share an endpoint or claim one writer, possibly the local writer. A known offline duplicate counts too. No tool target, delivery or direct sync. |
| changed | The slot or address changed owners. No tool target, delivery or direct sync. Review the PI WEB registration. |
| bare | PI WEB reports no Fleet Node. Only the exact local route can be used. |

A peer without Fleet Node has a `bare:` key derived from the local origin,
gateway slot and address. Use it for normal PI WEB tools. Bare peers support history polling. They have no portable
identity, sync or mailbox. Replacement behind the same bare endpoint
cannot be detected. Inactive, malformed and unreachable Fleet Node
installations do not fall back to bare mode.

## Route changes and permissions

- Renaming a machine or changing its address in PI WEB needs no additional
  configuration. After deleting and re-adding a route, the next unique
  live observation of the same UUID restores access through PI WEB.
  While offline, a newly assigned slot cannot be associated by name or URL.
- PI WEB decides access. Remove or restrict a connection there to stop
  future requests over it. Fleet keeps no independent list of permissions.
  A different writer behind a known slot or address is blocked even when
  PI WEB would accept a write. For an intentional replacement, register
  the new writer at a fresh slot and address. Existing jobs and source
  references remain bound to the original UUID.
- `fleet-identities.json` records observations and address fingerprints
  locally. It contains no grants, credentials, names or URLs. A mismatched
  owner or invalid history fails closed. Each collection is limited to
  8,192 records. New entries are blocked at capacity to avoid losing history.
- Keep one direct route per origin. Remove accidental duplicate registrations
  through PI WEB. Isolate a cloned directory and provision a fresh independent
  data directory for the clone. Fleet Node never rewrites another machine's
  identity.

## Jobs and limits

Outgoing jobs store the local owner and target. Polling checks the current
direct route and uniqueness. Offline, missing or ambiguous targets pause
delivery. A confirmed match can resume it through a new gateway ID.
Bare jobs require their unchanged route. Jobs expire after seven days.
The caller marks delivery unconfirmed durably before posting the notification
(or removes the job for legacy records). An uncertain acknowledgment is never
replayed. See [spawn recovery](../README.md#recover-a-spawn--130).

Every remote tool resolves the direct registry live. Fleet Node checks the
current identity, uniqueness, slot, and address fingerprint before each remote
POST. Concurrent requests can share a queued inventory only if it starts
after all of them request it. Finished and in-progress scans are not reused.
The local `fleet_spawn_status` journal is not a route or an identity check. PI WEB's session API has no atomic expected-origin
condition. Avoid changing routes during writes. After an uncertain response,
inspect the destination before retrying.

UUIDs are routing identifiers. Authentication depends on PI WEB. A gateway
cannot distinguish a spoofed UUID or a lone clone replacing the original.
Only observed duplicates can be detected. A new conflict cannot undo
completed writes or separate data already merged under one writer.
A graph edge, cached finding or forwarded snapshot never creates a route.
