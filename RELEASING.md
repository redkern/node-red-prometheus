# Releasing

## Pre-releases (alpha, beta, rc)

Pre-releases never go to npm. Push a tag such as `v1.0.0-rc.1` that matches `package.json`; the `prerelease` job in
`.github/workflows/ci.yml` runs after the full test matrix and attaches `npm pack` output to a GitHub pre-release.
Dev images install it from the release tarball URL.

## Stable releases (1.0.0 and later)

Stable versions publish only from `.github/workflows/release.yml`; never run `npm publish` from a workstation after
the first release.

1. Set the stable version in `package.json` and `package-lock.json` and add a dated `## X.Y.Z - YYYY-MM-DD` entry to
   `CHANGELOG.md`.
2. Push the reviewed commit and wait for CI on the Node.js 22/24 × Node-RED 4.1/5 matrix.
3. Push the matching `vX.Y.Z` tag. The workflow repeats the matrix, `check:release`, `check:editor`,
   `verify:requirements`, `check:pack`, `npm audit` and `node-red-dev validate`, then publishes with provenance.
4. Verify the npm version, tarball and provenance (`npm audit signatures @redkern/node-red-prometheus`).
5. Submit the package at <https://flows.nodered.org/add/node> and check the Flow Library listing (PRM-NR-1).

## First publication (bootstrap)

npm accepts a trusted publisher only for an existing package, so 1.0.0 follows the kit standard bootstrap procedure
(section 8, rule 8): publish once from the release workflow with a short-lived granular token stored in the protected
`npm` environment, then immediately:

- add the GitHub Actions trusted publisher (owner `redkern`, repository `node-red-prometheus`, workflow `release.yml`,
  environment `npm`);
- delete the token from GitHub and revoke it on npm;
- grant the `redkern:developers` team read-write on the package (`npm access grant read-write redkern:developers @redkern/node-red-prometheus`).

Protect the `npm` environment with required reviewers and protect `v*` tags.
