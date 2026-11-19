'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const files = [];
for (const dir of ['lib', 'nodes', 'scripts', 'test/unit', 'test/integration']) {
  for (const entry of fs.readdirSync(path.join(root, dir))) if (entry.endsWith('.js')) files.push(path.join(root, dir, entry));
}
for (const file of files) execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
console.log(`Syntax OK in ${files.length} files.`);
