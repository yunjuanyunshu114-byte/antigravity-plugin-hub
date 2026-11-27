'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;

function isValidPluginId(id) {
  return typeof id === 'string' && PLUGIN_ID_RE.test(id);
}

function sanitizePluginId(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (cleaned && /^[a-z0-9]/.test(cleaned)) return cleaned;
  return 'plugin-' + crypto.createHash('sha1').update(String(raw || 'unknown')).digest('hex').slice(0, 8);
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!isFile(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data, mode) {
  ensureDir(path.dirname(filePath));
  const payload = JSON.stringify(data, null, 2) + '\n';
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, payload, mode ? { encoding: 'utf-8', mode } : { encoding: 'utf-8' });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

function safeJoin(baseDir, relPath) {
  const resolvedBase = path.resolve(baseDir);
  if (typeof relPath !== 'string' || !relPath) {
    throw new Error('Invalid relative path');
  }
  const normalized = relPath.replace(/\\/g, '/');
  if (
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.includes('\0')
  ) {
    throw new Error(`Unsafe path rejected: ${relPath}`);
  }
  const target = path.resolve(resolvedBase, normalized);
  const rel = path.relative(resolvedBase, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }
  return target;
}

function copyDirRecursive(srcDir, dstDir, options = {}) {
  const excludeNames = new Set(options.excludeNames || ['.git', 'node_modules/.cache']);
  ensureDir(dstDir);
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (excludeNames.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath, options);
    } else if (entry.isSymbolicLink()) {
      const target = fs.readlinkSync(srcPath);
      try { fs.rmSync(dstPath, { force: true }); } catch {}
      fs.symlinkSync(target, dstPath);
    } else if (entry.isFile()) {
      ensureDir(path.dirname(dstPath));
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function resolveHubHome(overrideDir) {
  const raw = overrideDir || process.env.AG_PLUGIN_HUB_HOME || path.join(os.homedir(), '.ag-plugin-hub');
  return path.resolve(raw);
}

function resolveGeminiDir(overrideDir) {
  const raw = overrideDir || process.env.AG_GEMINI_DIR || path.join(os.homedir(), '.gemini');
  return path.resolve(raw);
}

function getHubLayout(options = {}) {
  const hubHome = resolveHubHome(options.hubHome);
  const geminiDir = resolveGeminiDir(options.geminiDir);
  return {
    hubHome,
    geminiDir,
    configPath: path.join(hubHome, 'config.json'),
    statePath: path.join(hubHome, 'state.json'),
    pluginsDir: path.join(hubHome, 'plugins'),
    dataDir: path.join(hubHome, 'data'),
    backupsDir: path.join(hubHome, 'backups'),
    logsDir: path.join(hubHome, 'logs'),
    runtimeDir: path.join(hubHome, 'runtime'),
    runtimeServerPath: path.join(hubHome, 'runtime_server.json'),
    guardianLockPath: path.join(hubHome, 'guardian.lock'),
    geminiPluginsDir: path.join(geminiDir, 'config', 'plugins'),
    geminiHubPluginDir: path.join(geminiDir, 'config', 'plugins', 'ag-plugin-hub')
  };
}

function compareSemverLoose(a, b) {
  const pa = String(a || '').replace(/^app-/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^app-/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

function detectAntigravityResourcesDir(overrideDir) {
  if (overrideDir) {
    const resolved = path.resolve(overrideDir);
    if (isFile(path.join(resolved, 'app.asar'))) return resolved;
    if (isFile(path.join(resolved, 'resources', 'app.asar'))) return path.join(resolved, 'resources');
    if (isFile(resolved) && path.basename(resolved) === 'app.asar') return path.dirname(resolved);
    return resolved;
  }

  const envInstallDir = (process.env.ANTIGRAVITY_INSTALL_DIR || '').trim();
  if (envInstallDir) {
    return detectAntigravityResourcesDir(envInstallDir);
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const progFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

    candidates.push(path.join(localApp, 'Programs', 'Antigravity', 'resources'));
    candidates.push(path.join(progFiles, 'Antigravity', 'resources'));
    candidates.push(path.join(progFilesX86, 'Antigravity', 'resources'));

    // Squirrel-style app-X.Y.Z directories (pick newest)
    const squirrelBase = path.join(localApp, 'Antigravity');
    if (isDir(squirrelBase)) {
      const appDirs = fs.readdirSync(squirrelBase, { withFileTypes: true })
        .filter((d) => d.isDirectory() && /^app-\d+/.test(d.name))
        .sort((a, b) => compareSemverLoose(b.name, a.name));
      for (const d of appDirs) {
        candidates.push(path.join(squirrelBase, d.name, 'resources'));
      }
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Antigravity.app/Contents/Resources');
    candidates.push(path.join(os.homedir(), 'Applications', 'Antigravity.app', 'Contents', 'Resources'));
  } else {
    candidates.push('/opt/Antigravity/resources');
    candidates.push('/usr/lib/antigravity/resources');
    candidates.push('/usr/share/antigravity/resources');
    candidates.push(path.join(os.homedir(), '.local', 'share', 'Antigravity', 'resources'));
  }

  for (const dir of candidates) {
    if (isFile(path.join(dir, 'app.asar'))) {
      return dir;
    }
  }
  return null;
}

function findAntigravityExecutable(resourcesDir) {
  if (!resourcesDir) return null;
  const appRoot = path.dirname(resourcesDir);
  const candidates = process.platform === 'win32'
    ? [
        path.join(appRoot, 'Antigravity.exe'),
        path.join(path.dirname(appRoot), 'Antigravity.exe')
      ]
    : process.platform === 'darwin'
      ? [path.join(path.dirname(appRoot), 'MacOS', 'Antigravity')]
      : [path.join(appRoot, 'antigravity'), path.join(appRoot, 'Antigravity')];

  for (const exe of candidates) {
    if (isFile(exe)) return exe;
  }
  return null;
}

module.exports = {
  PLUGIN_ID_RE,
  isValidPluginId,
  sanitizePluginId,
  ensureDir,
  isDir,
  isFile,
  readJsonSafe,
  writeJsonAtomic,
  safeJoin,
  copyDirRecursive,
  resolveHubHome,
  resolveGeminiDir,
  getHubLayout,
  detectAntigravityResourcesDir,
  findAntigravityExecutable
};
