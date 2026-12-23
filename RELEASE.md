# Releasing Fleet Graph

The first planned public version is `1.0.0`. Use a fresh Fleet data
directory for development fixtures. There is no migration from unpublished
prototype layouts.

## Before the first tag

1. Before making the repository public, review the entire Git history,
   Actions logs and artifacts for private information. The workflow
   requests [npm provenance](https://docs.npmjs.com/trusted-publishers/),
   which requires a public repository. The README image also uses GitHub.
2. In GitHub Settings → Environments, create `npm`. Under deployment
   branches and tags select only tags matching `v*`. Leave npm tokens out.
3. Check npm access to the `@compn3rd` scope and enable 2FA. If the
   package already exists under your account, skip the bootstrap.
   For a new name, wait until the owner authorizes registration.
   [Staging](https://docs.npmjs.com/staged-publishing/) a new package
   creates a **public** `0.0.0-stage` placeholder. Use a disposable version
   because [staged versions reserve the version number](https://docs.npmjs.com/cli/v11/commands/npm-stage/).
   Never stage `1.0.0` when the workflow will publish it directly.
4. To register the name using npm 11.15 or newer, run the following in a
   new empty directory outside this checkout after logging in. Check
   `npm whoami` first. The package should contain only this manifest.

   ```powershell
   Set-Content -LiteralPath package.json -Encoding Ascii -Value '{"name":"@compn3rd/pi-web-fleet-graph","version":"0.0.0-setup.0"}'
   npm stage publish --access public --tag setup
   ```

   Keep this temporary version unapproved. Reject only the setup stage
   after the production publish.
5. On npmjs.com open the package settings. Add a GitHub Actions trusted
   publisher with owner `CompN3rd`, repository `pi-web-fleet-graph`,
   workflow `publish.yml`, environment `npm`. Allow direct `npm publish`.
   No dist-tag management permission is required. Set this up shortly
   before release. [npm's activation window](https://docs.npmjs.com/trusted-publishers/)
   for the first successful publish is two days.

## Verify the candidate

- With Git and Node 24 installed, run `npm ci --ignore-scripts`, `npm run verify` and
  `git diff --check`. The package check inspects the archive's file list,
  manifest, version and executable files. If shipped files change, update
  the allowlist in `scripts/check-package.mjs`.
- Run `bash lab/run.sh` and `bash lab/run.sh identity` against a local
  Docker engine as described in [the lab guide](./lab/README.md).
  The lab installs the packed plugin into a clean runtime.
- Review the published README, screenshot, license, distribution contents
  and the default sharing behavior. Keep the screenshot in the repository.
  Run the compatibility workflow against the pinned and latest host.

## Publication

Only push a stable tag such as `v1.0.0` once publication is authorized.
The tag must match both manifests and point to a commit on the history of
`main`. A manual dispatch must also select that tag.

[The workflow](./.github/workflows/publish.yml) checks the reference,
runs compatibility tests, builds and checks the archive, and performs a
dry run in an isolated directory. The publish job has no checkout and
receives only the archive. It verifies its SHA-256 digest and package
identity before publishing with OIDC and provenance. Local tests and a
dry run cannot verify external publisher authorization.

After a run, check the public version, archive integrity and provenance
against the workflow artifact before creating a GitHub release. If a
publish response was lost, check the registry before attempting another run.
