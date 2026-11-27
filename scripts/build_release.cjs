'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createZipBuffer, parseZipEntries } = require('../src/core/zip.cjs');
const { ensureDir, readJsonSafe } = require('../src/core/paths.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const EXCLUDE_DIRS = new Set(['.git', 'dist', 'node_modules']);
const EXCLUDE_EXTS = ['.log', '.tmp', '.bak'];

function collectFiles(dirPath, prefix, outMap) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (EXCLUDE_DIRS.has(entry.name)) continue;
      collectFiles(path.join(dirPath, entry.name), `${prefix}/${entry.name}`, outMap);
    } else if (entry.isFile()) {
      if (entry.name === '.DS_Store' || entry.name === 'Thumbs.db') continue;
      if (EXCLUDE_EXTS.some((ext) => entry.name.endsWith(ext))) continue;
      const abs = path.join(dirPath, entry.name);
      outMap.set(`${prefix}/${entry.name}`, fs.readFileSync(abs));
    }
  }
}

function main() {
  const pkg = readJsonSafe(path.join(REPO_ROOT, 'package.json'), { version: '1.0.0' });
  const version = String(pkg.version || '1.0.0');
  const rootFolder = `antigravity-plugin-hub-v${version}`;
  const outDir = ensureDir(path.join(REPO_ROOT, 'dist'));
  const zipName = `${rootFolder}.zip`;
  const zipPath = path.join(outDir, zipName);
  const shaPath = `${zipPath}.sha256`;

  const filesMap = new Map();
  collectFiles(REPO_ROOT, rootFolder, filesMap);

  const zipBuf = createZipBuffer(filesMap, { deflate: true });
  fs.writeFileSync(zipPath, zipBuf);

  // Self-verify archive entries
  const parsed = parseZipEntries(fs.readFileSync(zipPath));
  if (parsed.length !== filesMap.size) {
    throw new Error(`ZIP entry count mismatch: expected ${filesMap.size}, got ${parsed.length}`);
  }

  const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');
  fs.writeFileSync(shaPath, `${sha256}  ${zipName}\n`, 'utf-8');

  console.log(JSON.stringify({
    ok: true,
    version,
    zipPath,
    sha256Path: shaPath,
    sha256,
    fileCount: parsed.length,
    bytes: zipBuf.length
  }, null, 2));
}

main();
