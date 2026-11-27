'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { ensureDir, safeJoin } = require('./paths.cjs');

const SIG_EOCD = 0x06054b50;
const SIG_CDFH = 0x02014b50;
const SIG_LFH = 0x04034b50;

// Standard CRC-32 table
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function validateZipEntryName(rawName) {
  if (typeof rawName !== 'string' || !rawName) {
    throw new Error('Empty ZIP entry name');
  }
  const normalized = rawName.replace(/\\/g, '/');
  if (
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.includes('\0')
  ) {
    throw new Error(`Unsafe ZIP path (absolute or invalid): ${rawName}`);
  }
  const parts = normalized.split('/');
  for (const part of parts) {
    if (part === '..') {
      throw new Error(`Zip-Slip traversal detected in entry: ${rawName}`);
    }
  }
  return normalized;
}

function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        return i;
      }
    }
  }
  throw new Error('Invalid ZIP archive: End of Central Directory record not found');
}

function parseZipEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('Invalid ZIP buffer');
  }
  const eocdOffset = findEocdOffset(buf);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Corrupt ZIP archive: Central Directory out of bounds');
  }

  const entries = [];
  let ptr = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== SIG_CDFH) {
      throw new Error(`Corrupt ZIP Central Directory header at offset ${ptr}`);
    }
    const flags = buf.readUInt16LE(ptr + 8);
    const method = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const uncompressedSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);

    const isUtf8 = (flags & 0x0800) !== 0;
    const rawName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString(isUtf8 ? 'utf8' : 'utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    const safeName = validateZipEntryName(rawName);
    const isDirectory = safeName.endsWith('/');

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== SIG_LFH) {
      throw new Error(`Corrupt ZIP Local File Header for ${safeName}`);
    }
    const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(`ZIP entry truncated: ${safeName}`);
    }

    let data = Buffer.alloc(0);
    if (!isDirectory) {
      const slice = buf.subarray(dataStart, dataEnd);
      if (method === 0) {
        data = Buffer.from(slice);
      } else if (method === 8) {
        data = zlib.inflateRawSync(slice);
      } else {
        throw new Error(`Unsupported ZIP compression method (${method}) for ${safeName}`);
      }
      if (uncompressedSize && data.length !== uncompressedSize) {
        throw new Error(`ZIP size mismatch for ${safeName}`);
      }
    }

    entries.push({
      name: safeName,
      isDirectory,
      data
    });
  }
  return entries;
}

function extractZipBuffer(buf, destDir) {
  ensureDir(destDir);
  const entries = parseZipEntries(buf);
  const writtenFiles = [];
  for (const entry of entries) {
    const target = safeJoin(destDir, entry.name);
    if (entry.isDirectory) {
      ensureDir(target);
    } else {
      ensureDir(path.dirname(target));
      fs.writeFileSync(target, entry.data);
      writtenFiles.push(entry.name);
    }
  }
  return { destDir, fileCount: writtenFiles.length, files: writtenFiles };
}

function extractZipFile(zipPath, destDir) {
  const buf = fs.readFileSync(zipPath);
  return extractZipBuffer(buf, destDir);
}

function unwrapSingleRootDir(dirPath) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    .filter((d) => d.name !== '__MACOSX' && d.name !== '.DS_Store');
  if (entries.length === 1 && entries[0].isDirectory()) {
    return path.join(dirPath, entries[0].name);
  }
  return dirPath;
}

/**
 * Creates a valid ZIP archive buffer from a Map/Object of { relativePath: Buffer|string }.
 */
function createZipBuffer(entries, options = {}) {
  const useDeflate = options.deflate !== false;
  const iter = entries instanceof Map ? entries.entries() : Object.entries(entries);
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const [rawName, content] of iter) {
    const name = String(rawName).replace(/\\/g, '/').replace(/^\/+/, '');
    const nameBuf = Buffer.from(name, 'utf-8');
    const rawData = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf-8');
    const crc = crc32(rawData);

    let method = 0;
    let compressed = rawData;
    if (useDeflate && rawData.length > 0) {
      const def = zlib.deflateRawSync(rawData);
      if (def.length < rawData.length) {
        method = 8;
        compressed = def;
      }
    }

    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(SIG_LFH, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(rawData.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    nameBuf.copy(lfh, 30);

    localParts.push(lfh, compressed);

    const cdfh = Buffer.alloc(46 + nameBuf.length);
    cdfh.writeUInt32LE(SIG_CDFH, 0);
    cdfh.writeUInt16LE(20, 4); // version made by
    cdfh.writeUInt16LE(20, 6); // version needed
    cdfh.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdfh.writeUInt16LE(method, 10);
    cdfh.writeUInt16LE(0, 12);
    cdfh.writeUInt16LE(0, 14);
    cdfh.writeUInt32LE(crc, 16);
    cdfh.writeUInt32LE(compressed.length, 20);
    cdfh.writeUInt32LE(rawData.length, 24);
    cdfh.writeUInt16LE(nameBuf.length, 28);
    cdfh.writeUInt16LE(0, 30);
    cdfh.writeUInt16LE(0, 32);
    cdfh.writeUInt16LE(0, 34);
    cdfh.writeUInt16LE(0, 36);
    cdfh.writeUInt32LE(0, 38);
    cdfh.writeUInt32LE(offset, 42);
    nameBuf.copy(cdfh, 46);

    cdParts.push(cdfh);
    offset += lfh.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(cdParts.length, 8);
  eocd.writeUInt16LE(cdParts.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

module.exports = {
  parseZipEntries,
  extractZipBuffer,
  extractZipFile,
  unwrapSingleRootDir,
  createZipBuffer
};
