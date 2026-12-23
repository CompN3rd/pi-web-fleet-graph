# PI WEB Fleet Graph

A portable, read-only application panel for PI WEB. The goal is to visualize
configured machines and the connections between them.

**Current scope:** the Fleet Graph tab shows the selected machine's name, kind
and ID, even without an open workspace. Switching machines updates the panel.
This is the plugin scaffold, not yet a fleet inventory or a graph.

PI WEB's public browser API v5 supplies the selected machine. In the baseline
release, the catalog lists projects, workspaces and sessions on that machine,
not every machine configured on the gateway. A supported source for fleet
inventory and connections is the next design decision. The plugin does not
read host configuration, call private routes or track selection history.

## Develop

Use Node.js 24 and npm:

```sh
npm ci --ignore-scripts
npm test
```

The test command compiles `src/index.ts` to `dist/browser/index.js`, loads
the entry declared in `package.json`, and exercises the panel with Lit and
local/remote machine fixtures. There is no server entry or runtime dependency
to install on each remote machine.

To try the built plugin, open **Settings → Packages → + Install** on the
gateway and select the local repository path. Reload the browser and open
**Fleet Graph**. Run `npm run build` after source changes.

## Compatibility

The baseline is [PI WEB 1.202612.6](https://github.com/jmfederico/pi-web/releases/tag/v1.202612.6).
Use only the [public plugin API](https://pi-web.dev/plugins#agent-development).
GitHub Actions runs the build and smoke tests against both the locked release
and npm's current `latest` on pushes to main, pull requests, every Monday
and on manual dispatch. The latest check does not change the lockfile in Git.
These tests detect API and entrypoint regressions, not visual changes in the
running host. Before a release, check both local and remote selection in PI WEB.
