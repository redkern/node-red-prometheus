'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const pkg = require('../package.json');

const root = path.join(__dirname, '..');
const packed = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8' }))[0];
const files = new Set(packed.files.map((file) => file.path));
const required = [
  'README.md', 'CHANGELOG.md', 'SECURITY.md', 'LICENSE',
  'nodes/prometheus.js', 'nodes/prometheus.html', 'nodes/migration-plugin.js',
  'nodes/locales/en-US/prometheus.json', 'nodes/locales/en-US/prometheus.html',
  'nodes/icons/redkern-prom-metric.svg', 'nodes/icons/redkern-prom-exporter.svg',
  'observability/grafana-dashboard.json', 'observability/prometheus-rule.yaml'
];
for (const file of required) assert(files.has(file), `npm tarball is missing ${file}`);
for (const file of files) {
  assert(!/^(test|scripts|docs|\.github)\//.test(file), `npm tarball must not contain ${file}`);
  assert(!/\s2\.(?:js|html)$/.test(file), `npm tarball contains a duplicate file ${file}`);
}
for (const [, entry] of Object.entries({ ...pkg['node-red'].nodes, ...pkg['node-red'].plugins })) {
  assert(files.has(entry), `registered entry ${entry} is not packed`);
}
const editor = fs.readFileSync(path.join(root, 'nodes/prometheus.html'), 'utf8');
for (const [, icon] of editor.matchAll(/icon:\s*"([^"]+\.svg)"/g)) assert(files.has(`nodes/icons/${icon}`), `icon ${icon} is not packed`);
const types = [...editor.matchAll(/RED\.nodes\.registerType\("([^"]+)"/g)].map((m) => m[1]);
const examples = new Set();
for (const file of files) {
  if (!file.startsWith('examples/') || !file.endsWith('.json')) continue;
  for (const node of JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'))) examples.add(node.type);
}
for (const type of types) assert(examples.has(type), `examples do not use ${type}`);
assert.equal(pkg.engines.node, '>=22');
assert.equal(pkg['node-red'].version, '>=4.1.0 <6.0.0');
assert(!pkg.dependencies?.['node-red'] && !pkg.peerDependencies?.['node-red'], 'node-red must stay a dev dependency');
for (const [name, range] of Object.entries(pkg.dependencies)) assert(!/^(?:git|https?|file):/.test(range), `${name} must come from npm`);
console.log(`Checked ${files.size} packed files, ${types.length} node types.`);
