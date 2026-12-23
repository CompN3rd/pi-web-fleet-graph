# Disposable PI WEB fleet

Run from the repository root with Git Bash or Bash, Docker Desktop on Linux
containers (linux/amd64), and Docker Compose. Choose a local socket using
`FLEET_TEST_CONTEXT=default` on a native Linux installation. The default
context is `desktop-linux`. Use a separate run for the optional CPU model.

```sh
bash lab/run.sh
bash lab/run.sh identity
bash lab/run.sh model
```

Use `bash lab/run.sh identity` for a fresh three-machine identity test.
Two Docker DNS aliases simulate address changes without host networking.
Atlas and Cedar register Boreal with different IDs. Atlas registers a
second route to Boreal, verifies that both targets are blocked, removes
the duplicate and starts a delayed job. It renames Boreal, switches the
URL, makes the route unreachable and restarts its own lab services with
writes restricted to Boreal’s origin UUID. The test verifies the offline
hint, retargets the slot to Cedar, checks the collision and deletes the
slot. After adding Boreal again, Atlas must recover its targeted permission
and receive the original job result once through the new ID.

Use `bash lab/run.sh relay` to repeat just the forwarding scenario on a
fresh fleet. PI WEB 1.202612.6 reports a denied plugin resource as a generic
HTTP 502. The test verifies a successful read of the intermediary’s own
snapshot on the same endpoint before checking the denial.

The first build downloads the [fork's NAS runtime](https://github.com/CompN3rd/pi-web/blob/310d0b98d9a7b05d7548f6357b2ed490bb59c489/docs/container-images.md)
for PI WEB 1.202612.6, npm dependencies and Chromium. The CPU test also
downloads Ollama 0.6.8, Qwen2.5 1.5B and all-minilm. Allow several GB of
Docker disk space. The scripts build local images and create disposable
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
and local loopback. A deployment with separate network namespaces would
need equivalent loopback connectivity.

| Machine | Direct registry entries | Project | Writes |
| --- | --- | --- | --- |
| Atlas | Boreal, Cedar | UI | enabled |
| Boreal | Atlas | API | enabled |
| Cedar | Boreal | UI, renamed checkout using SSH | disabled |

The probe supplies a deterministic OpenAI-compatible endpoint for the tool
protocol. It returns tool calls to actual Pi sessions. The sessions load the
built plugin, dispatch tools through the PI WEB backend and report the
results back through the model protocol. No real provider tokens are used.
The CPU test keeps the same driver for tool selection and uses an isolated
Ollama instance for actual extraction, embedding and synthesis on Cedar.

## Identity verification on 2026-12-23

The local Docker Desktop run against the pinned fork image passed both
`bash lab/run.sh` and `bash lab/run.sh identity`. This covered all 17 tools,
Chromium online and offline, recovery, forwarding and the identity scenario
above. The repository suite passed 62 tests with Node 24, including
revocation, rejection of gateway IDs as targets, mailbox origin checks,
a change during workspace lookup, a duplicate local ID and the loss of
an acknowledgment. `git diff --check` passed.

The lab simulates a clone with two gateway routes reporting the same
writer. It does not duplicate a live profile or exercise real DHCP,
authentication rotation or the optional CPU model in this verification.

## Assertions

- Verify startup, project trust, machine discovery, direct-only access,
  catalog, read-only permissions, all 17 registered tools, model selection,
  thinking level, delivery with no reverse edge, result retrieval, timeout,
  activity, abort, contextual recall and automatic return.
- Link two repositories and identify differently named clones. Extract a
  local card, publish selected findings and resolve the original session
  through its live identity. Check private entries stay local, then withdraw
  a source and invalidate the derived wiki page.
- Exercise the browser panel with Playwright CLI, including account grouping,
  reciprocal and one-way arrows, selection and refresh.
  Stop Boreal and recreate Atlas with the same volumes. Check the three
  graph nodes, offline source, offline search, stored wiki and resumption.
- Check Cedar's note is private to direct subscribers by default. Allow
  forwarding through Atlas and verify Boreal can search that note while
  retaining Cedar's original session reference.
- In the CPU run, validate extracted cards, a semantic hit without shared
  keywords and a cited page preserving both benchmark batch sizes. The
  benchmark is fixture text. This runs no GPU training.

The normal repository suite (`npm test`) adds malformed-request, rejection,
persistence, forwarding, failure-recovery and browser-rendering cases.
