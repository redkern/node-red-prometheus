'use strict';

// PRM-NR-1 and PRM-UI-1 (KIT-NR-2..5): strict IIFE, i18n keys exist, every type has a template and help.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'nodes/prometheus.html'), 'utf8');
const help = fs.readFileSync(path.join(root, 'nodes/locales/en-US/prometheus.html'), 'utf8');
const catalog = JSON.parse(fs.readFileSync(path.join(root, 'nodes/locales/en-US/prometheus.json'), 'utf8'));

const script = html.match(/<script type="text\/javascript">([\s\S]*?)<\/script>/)[1];
assert.match(script.trim(), /^\(function \(\) \{\s*"use strict";/, 'editor code must be a strict-mode IIFE');
new vm.Script(script, { filename: 'prometheus.html' });

const types = [...script.matchAll(/RED\.nodes\.registerType\("([^"]+)"/g)].map((m) => m[1]);
assert.deepEqual(types, ['redkern-prom-metric-config', 'redkern-prom-metric', 'redkern-prom-exporter']);
for (const type of types) {
  assert.match(html, new RegExp(`data-template-name="${type}"`), `${type} has no edit template`);
  assert.match(help, new RegExp(`data-help-name="${type}"`), `${type} has no help`);
}
for (const type of ['redkern-prom-metric', 'redkern-prom-exporter']) {
  assert.match(script, new RegExp(`registerType\\("${type}", \\{\\s*category: [^,]+,\\s*color: "#FDD0A2"`), `${type}: catalog color must be inline`);
}

const lookup = (key) => key.split('.').reduce((node, part) => (node && typeof node === 'object' ? node[part] : undefined), catalog);
const keys = new Set();
for (const [, key] of html.matchAll(/data-i18n="(?:\[[a-z]+\])?([^"]+)"/g)) keys.add(key);
for (const [, key] of html.matchAll(/NS \+ "([^"]+)"/g)) keys.add(`redkern-prom.${key}`);
for (const key of keys) assert.equal(typeof lookup(key), 'string', `missing message catalog key ${key}`);
assert.doesNotMatch(script, /\bconst\b|\blet\b|=>/, 'editor code stays ES5 inside the IIFE for old editor browsers');
console.log(`Editor checks passed for ${types.length} node types and ${keys.size} message keys.`);
