# Disposable PI WEB fleet

Run from the repository root with Git Bash or Bash, Docker Desktop on Linux
containers (linux/amd64), and Docker Compose. Choose a local socket using
`FLEET_TEST_CONTEXT=default` on a native Linux installation. The default
context is `desktop-linux`. Use a separate run for the optional CPU model.

```sh
bash lab/run.sh
bash lab/run.sh identity
bash lab/run.sh browser
bash lab/run.sh nicknames
bash lab/run.sh model
```

Use `bash lab/run.sh browser` for a standalone panel screenshot and
keyboard-accessible detail controls with the synthetic provider.

Use `bash lab/run.sh nicknames` to edit Boreal's synthetic provider through
Atlas's Fleet Graph and check fresh Chromium profiles on other gateways.
The probe polls each node's own label resource to distinguish stored replicas
from a browser aggregating live peer reports. It recreates Boreal while
both peers are down to verify durable renames and clears, then reconnects
Cedar with its stale nickname and waits for the tombstone to replicate.

Use `bash lab/run.sh identity` for a fresh three-machine identity test.
Two Docker DNS aliases simulate address changes without host networking.
Atlas and Cedar register Boreal with different IDs. Atlas registers a
second route to Boreal, verifies that both targets are blocked, removes
the duplicate and starts a delayed job. It renames Boreal, switches the
URL, makes the route unreachable and restarts its own lab services. The test verifies the offline
hint, retargets the slot to Cedar, checks the collision and deletes the
slot. After adding Boreal again, Atlas must resolve the same origin
and receive the original job result once through the new ID.

Use `bash lab/run.sh relay` to repeat just the forwarding scenario on a
fresh fleet. PI WEB 1.202612.6 reports a denied plugin resource as a generic
HTTP 502. The test verifies a successful read of the intermediary’s own
snapshot on the same endpoint before checking the denial.

The first build downloads the [fork's NAS runtime](https://github.com/CompN3rd/pi-web/blob/310d0b98d9a7b05d7548f6357b2ed490bb59c489/docs/container-images.md)
for PI WEB 1.202612.6, npm dependencies and Chromium. The CPU test also
downloads Ollama 0.6.8, Qwen2.5 1.5B and all-minilm. Allow several GB of
Docker disk space. The machine build compiles the browser, runs `npm pack` and installs the
resulting archive in a clean stage alongside the pinned host package.
The scripts build local images and create disposable
Compose projects. The default image tags are shared, so run one build
at a time. Set `FLEET_LAB_TAG` to a unique lowercase prefix for isolated
machine and probe image tags.
Screenshots remain under `output/playwright/`. On exit the runner removes
only its own project containers, network and volumes. Images stay local.
The test data and registry are deliberately synthetic.

The builds leave the following local image tags available.

| Tag | Contents |
| --- | --- |
| `fleetlab1378183-machine:local` | Fork runtime, Fleet Graph browser build, Fleet Node, Pi extension and synthetic profile initializer |
| `fleetlab1378183-probe:local` | Test provider, protocol driver, Playwright CLI and Chromium |
| `fleetlab1378183-ollama:local` | Optional local inference server with both model weights |

## Isolation and topology

The test fleet uses containers as logical hosts. Each host gets a fresh Pi
profile, PI WEB data volume and projects volume. No host paths, Docker
socket, published ports, external runtime network or account credentials
are provided. Host execution is disabled. Containers use UID 1000, dropped
capabilities and no-new-privileges. Chromium runs without its own user
namespace sandbox inside the isolated probe container.

The NAS recipe separates each host into web and session daemon services.
Fleet Node calls its own gateway at `127.0.0.1:8504`. In this lab the web
service joins its session daemon's network namespace using
`network_mode: service:<daemon>`. Both services share the PI WEB UNIX socket
and local loopback. For separate namespaces, configure `gatewayHost: "web"`
and allow the trusted `web` service name in `hostAccess.hosts` (see the
[deployment instructions](../README.md#optional-settings)).

| Machine | Direct registry entries | Project |
| --- | --- | --- |
| Atlas | Boreal, Cedar | UI |
| Boreal | Atlas | API |
| Cedar | Boreal | UI, renamed checkout using SSH |

PI WEB controls all three machines' access. The only plugin settings
needed for the forwarding scenario are the two relay lists.

The probe supplies a deterministic OpenAI-compatible endpoint for the tool
protocol. It returns tool calls to actual Pi sessions. The sessions load the
built plugin, dispatch tools through the PI WEB backend and report the
results back through the model protocol. No real provider tokens are used.
The CPU test keeps the same driver for tool selection and uses an isolated
Ollama instance for actual extraction, embedding and synthesis on Cedar.

## Coverage and limits

The lab simulates a clone with two gateway routes reporting the same
writer. It does not duplicate a live profile or exercise real DHCP
or authentication rotation.

## Assertions

- Verify startup, project trust, machine discovery, direct-only access,
  catalog, PI WEB writes, all 17 registered tools, spawn recovery, model selection,
  thinking level, delivery with no reverse edge, result retrieval, timeout,
  activity, abort, contextual recall and automatic return.
- Link two repositories and identify differently named clones. Check that
  a completed assistant answer becomes searchable across machines without
  another tool call to publish it. Resolve its original session through its
  live identity, verify the wiki's evidence from all three writers, withdraw
  a source and invalidate the derived page.
- Exercise the browser panel with Playwright CLI, including account grouping,
  reciprocal and one-way arrows, selection, origin details and refresh.
  Stop Boreal and recreate Atlas with the same volumes. Check the three
  graph nodes, offline source, offline search, stored wiki and resumption.
- Check that Atlas serves only its own cards by default. Enable
  forwarding through Atlas and verify Boreal can search that note while
  retaining Cedar's original session reference.
- In the CPU run, validate extracted cards, a semantic hit without shared
  keywords and a cited page preserving both benchmark batch sizes. The
  benchmark is fixture text. This runs no GPU training.

The normal repository suite (`npm test`) adds malformed-request, rejection,
persistence, forwarding, failure-recovery and browser-rendering cases.

## Historical reference: 1.0.0 candidate (2026-12-23)

`npm run verify` passed 65 tests on Node 24.22.3 and checked all 19 files
in the npm archive. An offline npm publish dry run
and `git diff --check` passed. Docker Desktop passed `bash lab/run.sh`,
`bash lab/run.sh identity` and `bash lab/run.sh browser` with the pinned
NAS runtime. Chromium exercised selection, the copy action and closing
details. The full run covered all 16 tools and both direct and relayed sync.
The optional CPU model was not tested in that run.
