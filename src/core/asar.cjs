'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const INTEGRITY_BLOCK_SIZE = 4 * 1024 * 1024; // 4 MiB

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function computeIntegrity(buf) {
  const blocks = [];
  if (buf.length === 0) {
    blocks.push(sha256Hex(Buffer.alloc(0)));
  } else {
    for (let offset = 0; offset < buf.length; offset += INTEGRITY_BLOCK_SIZE) {
      const end = Math.min(offset + INTEGRITY_BLOCK_SIZE, buf.length);
      blocks.push(sha256Hex(buf.subarray(offset, end)));
    }
  }
  return {
    algorithm: 'SHA256',
    hash: sha256Hex(buf),
    blockSize: INTEGRITY_BLOCK_SIZE,
    blocks
  };
}

/**
 * Parses an Electron ASAR archive's Chromium Pickle header.
 * Layout:
 *   [0..4)  sizePicklePayloadSize (uint32LE, must be 4)
 *   [4..8)  headerPickleSize      (uint32LE)
 *   [8..12) headerPicklePayload   (uint32LE)
 *   [12..16) jsonByteLen          (uint32LE)
 *   [16..16+jsonByteLen)          UTF-8 JSON string
 *   dataOffset = 8 + headerPickleSize
 */
function readAsarHeader(asarPath) {
  const stat = fs.statSync(asarPath);
  if (stat.size < 16) {
    throw new Error(`Invalid ASAR file (too small: ${stat.size} bytes): ${asarPath}`);
  }
  const fd = fs.openSync(asarPath, 'r');
  try {
    const prefix = Buffer.allocUnsafe(16);
    fs.readSync(fd, prefix, 0, 16, 0);

    const sizePicklePayload = prefix.readUInt32LE(0);
    if (sizePicklePayload !== 4) {
      throw new Error(`Invalid ASAR size pickle payload (${sizePicklePayload}) in ${asarPath}`);
    }
    const headerPickleSize = prefix.readUInt32LE(4);
    if (headerPickleSize < 8 || 8 + headerPickleSize > stat.size) {
      throw new Error(`Invalid ASAR header pickle size (${headerPickleSize}) in ${asarPath}`);
    }

    const headerBuf = Buffer.allocUnsafe(headerPickleSize);
    fs.readSync(fd, headerBuf, 0, headerPickleSize, 8);

    const headerPayloadSize = headerBuf.readUInt32LE(0);
    const jsonByteLen = headerBuf.readUInt32LE(4);
    if (8 + jsonByteLen > headerBuf.length || 4 + jsonByteLen > headerPayloadSize) {
      throw new Error(`Invalid ASAR JSON length (${jsonByteLen}) in ${asarPath}`);
    }

    const headerJson = headerBuf.subarray(8, 8 + jsonByteLen).toString('utf-8');
    const header = JSON.parse(headerJson);
    if (!header || typeof header !== 'object' || typeof header.files !== 'object') {
      throw new Error(`Malformed ASAR header tree in ${asarPath}`);
    }

    return {
      header,
      headerSize: headerPickleSize,
      dataOffset: 8 + headerPickleSize,
      fileSize: stat.size
    };
  } finally {
    fs.closeSync(fd);
  }
}

function normalizeRelPath(relPath) {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/');
}

function findNode(header, relPath) {
  const norm = normalizeRelPath(relPath);
  if (!norm) return header;
  const parts = norm.split('/').filter(Boolean);
  let cur = header;
  for (const part of parts) {
    if (!cur || !cur.files || !Object.prototype.hasOwnProperty.call(cur.files, part)) {
      return null;
    }
    cur = cur.files[part];
  }
  return cur;
}

function walkTree(node, prefix, out) {
  if (!node || !node.files) return;
  for (const name of Object.keys(node.files)) {
    const child = node.files[name];
    const rel = prefix ? `${prefix}/${name}` : name;
    if (child && typeof child.files === 'object') {
      walkTree(child, rel, out);
    } else if (child) {
      out.push({ path: rel, meta: child });
    }
  }
}

function listFiles(asarPath) {
  const { header } = readAsarHeader(asarPath);
  const out = [];
  walkTree(header, '', out);
  return out;
}

function extractFile(asarPath, relPath) {
  const { header, dataOffset } = readAsarHeader(asarPath);
  const norm = normalizeRelPath(relPath);
  const node = findNode(header, norm);
  if (!node || typeof node.files === 'object') {
    return null;
  }
  if (node.link) {
    return extractFile(asarPath, node.link);
  }
  if (node.unpacked) {
    const unpackedPath = path.join(`${asarPath}.unpacked`, ...norm.split('/'));
    return fs.existsSync(unpackedPath) ? fs.readFileSync(unpackedPath) : null;
  }
  const size = Number(node.size || 0);
  const offset = Number(node.offset || 0);
  if (size === 0) return Buffer.alloc(0);

  const buf = Buffer.allocUnsafe(size);
  const fd = fs.openSync(asarPath, 'r');
  try {
    const bytesRead = fs.readSync(fd, buf, 0, size, dataOffset + offset);
    return bytesRead === size ? buf : buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

function buildHeaderPickleBuffer(headerObj) {
  const jsonBuf = Buffer.from(JSON.stringify(headerObj), 'utf-8');
  const rawPayloadLen = 4 + jsonBuf.length;
  const alignedPayloadLen = Math.ceil(rawPayloadLen / 4) * 4;
  const headerBuf = Buffer.alloc(4 + alignedPayloadLen);
  headerBuf.writeUInt32LE(alignedPayloadLen, 0);
  headerBuf.writeUInt32LE(jsonBuf.length, 4);
  jsonBuf.copy(headerBuf, 8);

  const sizeBuf = Buffer.alloc(8);
  sizeBuf.writeUInt32LE(4, 0);
  sizeBuf.writeUInt32LE(headerBuf.length, 4);

  return Buffer.concat([sizeBuf, headerBuf]);
}

function setNestedEntry(root, relPath, meta) {
  const parts = normalizeRelPath(relPath).split('/').filter(Boolean);
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    if (!cur.files[seg] || typeof cur.files[seg].files !== 'object') {
      cur.files[seg] = { files: {} };
    }
    cur = cur.files[seg];
  }
  cur.files[parts[parts.length - 1]] = meta;
}

/**
 * Builds an ASAR archive buffer from a Map/Object of entries:
 *   entry value can be Buffer | string | { content?: Buffer|string, unpacked?: boolean, executable?: boolean, link?: string, size?: number, integrity?: object }
 */
function buildAsarBuffer(entries) {
  const iter = entries instanceof Map ? entries.entries() : Object.entries(entries);
  const sorted = Array.from(iter).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const root = { files: {} };
  const chunks = [];
  let offset = 0;

  for (const [rawRel, val] of sorted) {
    const rel = normalizeRelPath(rawRel);
    if (!rel) continue;

    if (val && typeof val === 'object' && !Buffer.isBuffer(val) && val.link) {
      setNestedEntry(root, rel, { link: String(val.link) });
      continue;
    }

    if (val && typeof val === 'object' && !Buffer.isBuffer(val) && val.unpacked) {
      const meta = {
        size: Number(val.size || 0),
        unpacked: true
      };
      if (val.executable) meta.executable = true;
      if (val.integrity) meta.integrity = val.integrity;
      else if (val.content !== undefined) {
        const b = Buffer.isBuffer(val.content) ? val.content : Buffer.from(String(val.content), 'utf-8');
        meta.size = b.length;
        meta.integrity = computeIntegrity(b);
      }
      setNestedEntry(root, rel, meta);
      continue;
    }

    let buf;
    let executable = false;
    if (Buffer.isBuffer(val)) {
      buf = val;
    } else if (typeof val === 'string') {
      buf = Buffer.from(val, 'utf-8');
    } else if (val && typeof val === 'object') {
      const rawContent = val.content ?? Buffer.alloc(0);
      buf = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(String(rawContent), 'utf-8');
      executable = Boolean(val.executable);
    } else {
      buf = Buffer.alloc(0);
    }

    const meta = {
      size: buf.length,
      offset: String(offset),
      integrity: computeIntegrity(buf)
    };
    if (executable) meta.executable = true;
    setNestedEntry(root, rel, meta);
    chunks.push(buf);
    offset += buf.length;
  }

  const headerPrefix = buildHeaderPickleBuffer(root);
  return Buffer.concat([headerPrefix, ...chunks]);
}

function packFilesToAsar(entries, outputPath) {
  const buf = buildAsarBuffer(entries);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, buf);
  return outputPath;
}

/**
 * Rewrites `asarPath` to `outputPath` while applying `transforms` (Map<relPath, fn(Buffer, relPath) => Buffer|null>).
 * Untouched files are streamed/copied byte-for-byte; modified files have fresh integrity recalculated.
 * Verifies the written archive by re-parsing its header and matching SHA-256 of modified entries.
 */
function patchAsar(asarPath, outputPath, transforms = new Map()) {
  const normalizedTransforms = new Map();
  if (transforms instanceof Map) {
    for (const [k, v] of transforms.entries()) {
      normalizedTransforms.set(normalizeRelPath(k), v);
    }
  } else if (transforms && typeof transforms === 'object') {
    for (const [k, v] of Object.entries(transforms)) {
      normalizedTransforms.set(normalizeRelPath(k), v);
    }
  }

  const { header, dataOffset } = readAsarHeader(asarPath);
  const srcFd = fs.openSync(asarPath, 'r');

  const fileList = [];
  walkTree(header, '', fileList);

  const newRoot = { files: {} };
  const dataBuffers = [];
  const expectedModifiedHashes = new Map();
  let nextOffset = 0;

  try {
    for (const { path: rel, meta } of fileList) {
      if (meta.link) {
        setNestedEntry(newRoot, rel, { link: meta.link });
        continue;
      }
      if (meta.unpacked) {
        const cloned = { ...meta };
        setNestedEntry(newRoot, rel, cloned);
        continue;
      }

      const origSize = Number(meta.size || 0);
      const origOffset = Number(meta.offset || 0);
      let buf = Buffer.allocUnsafe(origSize);
      if (origSize > 0) {
        const bytesRead = fs.readSync(srcFd, buf, 0, origSize, dataOffset + origOffset);
        if (bytesRead !== origSize) {
          throw new Error(`Short read on ASAR entry ${rel}: expected ${origSize}, got ${bytesRead}`);
        }
      }

      const fn = normalizedTransforms.get(rel);
      if (typeof fn === 'function') {
        const updated = fn(buf, rel);
        if (updated === null) {
          // Entry deleted by transform
          continue;
        }
        buf = Buffer.isBuffer(updated) ? updated : Buffer.from(String(updated), 'utf-8');
        expectedModifiedHashes.set(rel, sha256Hex(buf));
      }

      const newMeta = {
        size: buf.length,
        offset: String(nextOffset),
        integrity: meta.integrity && !fn ? meta.integrity : computeIntegrity(buf)
      };
      if (meta.executable) newMeta.executable = true;
      setNestedEntry(newRoot, rel, newMeta);
      dataBuffers.push(buf);
      nextOffset += buf.length;
    }
  } finally {
    fs.closeSync(srcFd);
  }

  const headerBuf = buildHeaderPickleBuffer(newRoot);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const tmpOut = `${outputPath}.tmp.${process.pid}.${Date.now()}`;
  const outFd = fs.openSync(tmpOut, 'w');
  try {
    fs.writeSync(outFd, headerBuf, 0, headerBuf.length);
    for (const chunk of dataBuffers) {
      if (chunk.length > 0) {
        fs.writeSync(outFd, chunk, 0, chunk.length);
      }
    }
    fs.fsyncSync(outFd);
  } finally {
    fs.closeSync(outFd);
  }

  // Self-verify before moving into outputPath
  for (const [rel, expectedHash] of expectedModifiedHashes.entries()) {
    const readBack = extractFile(tmpOut, rel);
    if (!readBack || sha256Hex(readBack) !== expectedHash) {
      try { fs.rmSync(tmpOut, { force: true }); } catch {}
      throw new Error(`ASAR integrity self-check failed for modified entry: ${rel}`);
    }
  }
  readAsarHeader(tmpOut);
  fs.renameSync(tmpOut, outputPath);

  return {
    outputPath,
    outputSha256: sha256File(outputPath),
    modifiedEntries: Array.from(expectedModifiedHashes.keys())
  };
}

function detectEntryPoints(asarPath) {
  const files = listFiles(asarPath);
  const fileSet = new Set(files.map((f) => f.path));

  let mainEntry = null;
  const pkgBuf = extractFile(asarPath, 'package.json');
  if (pkgBuf) {
    try {
      const pkg = JSON.parse(pkgBuf.toString('utf-8'));
      if (pkg && typeof pkg.main === 'string') {
        const candidate = normalizeRelPath(pkg.main.replace(/^\.\//, ''));
        if (fileSet.has(candidate)) {
          mainEntry = candidate;
        }
      }
    } catch {}
  }

  if (!mainEntry) {
    for (const cand of ['dist/main.js', 'out/main.js', 'main.js', 'dist/main.cjs', 'out/main.cjs']) {
      if (fileSet.has(cand)) {
        mainEntry = cand;
        break;
      }
    }
  }

  let preloadEntry = null;
  const preloadCandidates = ['dist/preload.js', 'out/preload.js', 'preload.js', 'dist/preload.cjs', 'out/preload.cjs'];
  for (const cand of preloadCandidates) {
    if (fileSet.has(cand)) {
      preloadEntry = cand;
      break;
    }
  }
  if (!preloadEntry) {
    const fuzzy = files
      .map((f) => f.path)
      .filter((p) => /^(dist|out)\/.*preload.*\.(js|cjs)$/i.test(p))
      .sort();
    if (fuzzy.length > 0) preloadEntry = fuzzy[0];
  }

  return {
    mainEntry,
    preloadEntry,
    fileCount: files.length
  };
}

module.exports = {
  INTEGRITY_BLOCK_SIZE,
  sha256Hex,
  sha256File,
  computeIntegrity,
  readAsarHeader,
  listFiles,
  extractFile,
  buildAsarBuffer,
  packFilesToAsar,
  patchAsar,
  detectEntryPoints,
  normalizeRelPath
};
