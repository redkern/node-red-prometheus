'use strict';

// Every PRM requirement of docs/spec.md that is in scope for this release must be referenced by code,
// tests, README or observability assets (definition of done, section 5 of the ecosystem plan).

const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const spec = fs.readFileSync(path.join(root, 'docs/spec.md'), 'utf8');
// PRM-MET-7 ships in 1.1.0 with kit trace support (KIT-TRC-1); migration requirements were dropped (spec section 13, В5).
const deferred = new Set(['PRM-MET-7', 'PRM-MET-5', 'PRM-MIG-1', 'PRM-MIG-2', 'PRM-MIG-3']);
const required = [...new Set([...spec.matchAll(/\bPRM-[A-Z]+-\d+\b/g)].map((m) => m[0]))].filter((id) => !deferred.has(id)).sort();
const roots = ['README.md', 'lib', 'nodes', 'test', 'observability'];
const found = new Set();

function visit(file) {
  if (!fs.existsSync(file)) return;
  if (fs.statSync(file).isDirectory()) {
    for (const entry of fs.readdirSync(file)) visit(path.join(file, entry));
    return;
  }
  if (!/\.(?:js|md|html|json|ya?ml)$/.test(file)) return;
  for (const match of fs.readFileSync(file, 'utf8').matchAll(/\bPRM-[A-Z]+-\d+\b/g)) found.add(match[0]);
}

for (const entry of roots) visit(path.join(root, entry));
const missing = required.filter((id) => !found.has(id));
const unknown = [...found].filter((id) => !required.includes(id) && !deferred.has(id)).sort();
if (required.length === 0) {
  console.error('docs/spec.md lists no PRM requirements');
  process.exitCode = 1;
} else if (missing.length || unknown.length) {
  if (missing.length) console.error(`Requirements without a reference: ${missing.join(', ')}`);
  if (unknown.length) console.error(`References to requirements not in docs/spec.md: ${unknown.join(', ')}`);
  process.exitCode = 1;
} else {
  console.log(`All ${required.length} in-scope PRM requirements are referenced.`);
}
