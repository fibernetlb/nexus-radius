#!/usr/bin/env node
import { readFileSync, writeFileSync, readdirSync, lstatSync, mkdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createArchive, ARCHIVE_NAME, safeProjectPath, releaseVersion, sha256 } from './core.mjs';

const arguments_ = process.argv.slice(2), project = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
if (arguments_.length !== 4 || arguments_[0] !== '--version' || arguments_[2] !== '--out') throw new Error('Usage: node deploy/update/build-release.mjs --version 1.0.1 --out /path/to/release-assets');
const version = releaseVersion(arguments_[1]).join('.'), destination = resolve(arguments_[3]);
const files = [];
function collect(path) {
  const source = join(project, path), info = lstatSync(source);
  if (info.isSymbolicLink()) throw new Error(`A release cannot include a symlink: ${path}`);
  safeProjectPath(path, info.isDirectory());
  if (info.isDirectory()) {
    for (const name of readdirSync(source).sort()) {
      if (['__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.git', 'node_modules'].includes(name) || /(?:\.py[co]|\.sw[op]|\.tmp|\.temp|~)$/.test(name) || name.startsWith('.#') || name === '.DS_Store') continue;
      collect(`${path}/${name}`);
    }
    return;
  }
  if (!info.isFile()) throw new Error(`A release contains an unsupported file: ${path}`);
  let data = readFileSync(source);
  if (path === 'package.json') { const pkg = JSON.parse(data); pkg.version = version; data = Buffer.from(JSON.stringify(pkg, null, 2) + '\n'); }
  files.push({ path, data });
}
for (const name of ['src', 'public', 'scripts', 'tests', 'deploy', 'package.json', 'README.md', 'DEPLOYMENT.md', 'DESIGN.md', 'PRODUCT.md', 'CONTRACT.md', 'SERVICE_IMPORT.md', '.env.example', '.gitignore', 'docs/REFERENCE-INTERFACE.md']) collect(name);
const archive = createArchive(files);
mkdirSync(destination, { recursive: true });
writeFileSync(join(destination, ARCHIVE_NAME), archive, { flag: 'wx', mode: 0o644 });
writeFileSync(join(destination, 'SHA256SUMS'), `${sha256(archive)}  ${ARCHIVE_NAME}\n`, { flag: 'wx', mode: 0o644 });
console.log(`Prepared stable release v${version}: ${files.length} source files, ${archive.length} bytes. Attach ${ARCHIVE_NAME} and SHA256SUMS to that GitHub release.`);
