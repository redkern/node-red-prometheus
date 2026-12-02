'use strict';

const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
const tag = process.env.GITHUB_REF_NAME;
const blockers = [];

// Stable versions go to npm; pre-releases ship as GitHub Release tarballs.
if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) blockers.push(`version ${pkg.version} is not a stable release`);
if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) blockers.push('package-lock.json version does not match package.json');
if (tag && tag !== `v${pkg.version}`) blockers.push(`tag ${tag} does not match v${pkg.version}`);
const heading = new RegExp(`^## ${pkg.version.replaceAll('.', '\\.')} - \\d{4}-\\d{2}-\\d{2}$`, 'm');
if (!heading.test(changelog)) blockers.push(`CHANGELOG.md has no dated entry for ${pkg.version}`);
if (!pkg.keywords?.includes('node-red')) blockers.push('the node-red keyword is required');
if (pkg.publishConfig?.access !== 'public') blockers.push('publishConfig.access must be public');
if (pkg.repository?.url !== 'git+https://github.com/redkern/node-red-prometheus.git') blockers.push('repository.url is not canonical');
if (pkg.redkern?.reqPrefix !== 'PRM') blockers.push('redkern.reqPrefix must be PRM');

if (blockers.length) {
  console.error(`Release blocked for ${pkg.name}@${pkg.version}:`);
  for (const blocker of blockers) console.error(`- ${blocker}`);
  process.exitCode = 1;
} else {
  console.log(`Release gates passed for ${pkg.name}@${pkg.version}`);
}
