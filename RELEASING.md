# Releasing

## Pre-releases (alpha, beta, rc)

Pre-releases never go to npm. Push a tag such as `v1.0.0-rc.1` that matches `package.json`; the `prerelease` job in
`.github/workflows/ci.yml` runs after the full test matrix and attaches `npm pack` output to a GitHub pre-release.
Dev images install it from the release tarball URL.

## Stable releases (1.0.0 and later)

Stable versions publish only from `.github/workflows/release.yml`; never run `npm publish` from a workstation after
the first release.

The initial `0.1.0` bootstrap release uses the `bootstrap` dist-tag solely to register the package so npm Trusted
Publishing can be configured. npm also creates `latest` on a package's first publish, even when publishing with
`--tag bootstrap`; attempts to remove `latest` currently fail with `400 Dist-tag request rejected`. Keep the tag as-is
for the bootstrap release; the stable release publishes with `--tag latest` and advances it to 1.0.0. The bootstrap
version remains available as `@bootstrap`.

Before preparing the first stable release, deploy the latest RC to a production-like environment with a copy of the
production flows and scrape configuration. Verify the existing `Nodered | Runtime overview` dashboard queries without
changes (enable `hostLabel` for this check), bearer-token scraping, redeploy counter retention, cardinality drops, and
the `RedkernPromExporterDown` alert when the exporter is removed. The CI matrix also runs `npm run bench:heap`, which
processes 10 million messages and fails if post-GC retained heap grows by more than 16 MiB. Do not promote to stable
until these checks and the CI matrix pass.

For 1.1.0 only, the release owner has explicitly deferred the production-like validation until after publication.
This is a one-release exception: the checks remain pending and must not be reported as passed; complete them before the
next stable release.

1. After bootstrap verification and Trusted Publisher setup, set the stable version in `package.json` and
   `package-lock.json` and add a dated `## X.Y.Z - YYYY-MM-DD` entry to
   `CHANGELOG.md`.
2. Push the reviewed commit and wait for CI on the Node.js 22/24 × Node-RED 4.1/5 matrix.
3. Push the matching `vX.Y.Z` tag. The workflow repeats the matrix, `check:release`, `check:editor`,
   `verify:requirements`, `check:pack`, `npm audit` and `node-red-dev validate`, then publishes with provenance.
4. Verify the published version and its link back to this GitHub release:
   - `npm view @redkern/node-red-prometheus@X.Y.Z version repository.url dist.tarball dist.integrity` must show the expected version and `git+https://github.com/redkern/node-red-prometheus.git`.
   - In a clean temporary directory, install that exact version and run `npm audit signatures`:
     ```sh
     verify_dir="$(mktemp -d)"
     npm install --prefix "$verify_dir" --ignore-scripts --no-audit --no-fund @redkern/node-red-prometheus@X.Y.Z
     npm --prefix "$verify_dir" audit signatures
     ```
     The audit must report a verified provenance attestation.
   - On the npm package page, confirm the provenance points to `redkern/node-red-prometheus`, `.github/workflows/release.yml`, and the commit for tag `vX.Y.Z`.
5. Submit the package at <https://flows.nodered.org/add/node> and check the Flow Library listing (PRM-NR-1).

## Bootstrap and Trusted Publishing

The already-published `0.1.0` bootstrap used `NPM_BOOTSTRAP_TOKEN`. Before stable publication, configure npm Trusted
Publishing for GitHub Actions (owner `redkern`, repository `node-red-prometheus`, workflow `release.yml`, environment
`npm`) with direct `npm publish` allowed. The stable workflow intentionally does not read the bootstrap secret and
publishes only via OIDC; it must fail rather than fall back to a token. After OIDC publication is verified, remove
the GitHub secret and revoke the old npm token.

Do not add required reviewers to the `npm` environment. Protect `v*` tags. Grant the `redkern:developers` team
read-write on the package (`npm access grant read-write redkern:developers @redkern/node-red-prometheus`).
