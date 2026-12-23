# Releasing Fleet Graph

The first planned public version is `1.0.0`. Use a fresh Fleet data
directory for development fixtures. There is no migration from unpublished
prototype layouts.

## Before the first tag

- Check the package scope and the GitHub `npm` environment. Configure
  [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
  for `@compn3rd/pi-web-fleet-graph`, owner `CompN3rd`, repository
  `pi-web-fleet-graph`, workflow `publish.yml`, environment `npm`.
  Verify the publisher is available for this package before triggering CI.
  If the name still needs to be registered, coordinate the first release
  separately. Even [staging a new package](https://docs.npmjs.com/staged-publishing/)
  creates a public placeholder. Keep credentials out of the workflow.
- On Node 24, run `npm ci --ignore-scripts`, `npm run verify` and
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
