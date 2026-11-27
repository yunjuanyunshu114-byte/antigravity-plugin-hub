'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  ensureDir,
  isDir,
  isFile,
  readJsonSafe,
  writeJsonAtomic,
  copyDirRecursive,
  getHubLayout,
  isValidPluginId,
  sanitizePluginId
} = require('./paths.cjs');
const { extractZipBuffer, unwrapSingleRootDir } = require('./zip.cjs');
const { analyzePluginSource, buildAgZhArtifacts } = require('./legacy_adapter.cjs');
const { analyzeConflicts } = require('./conflict_analyzer.cjs');

const MAX_LOG_LINES = 500;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024; // 50 MiB

function defaultConfig() {
  return {
    version: 1,
    safeMode: false,
    guardian: {
      autoReapplyOnUpdate: true,
      autoRelaunch: false,
      checkIntervalSec: 60
    },
    order: [],
    plugins: {}
  };
}

function defaultState() {
  return {
    version: 1,
    bootAttempts: 0,
    lastBootAt: null,
    lastVerifiedSha256: null,
    latestVanillaBackup: null,
    stagedPatch: null,
    runtimeStatuses: {},
    runtimeConflicts: [],
    updateHistory: []
  };
}

function resolveInstallUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('无效的 URL 地址');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('出于安全限制，仅支持 HTTPS 下载地址');
  }

  // GitHub repo URL -> codeload zip URLs (try main then master)
  const ghMatch = parsed.hostname === 'github.com'
    && parsed.pathname.replace(/\/+$/, '').match(/^\/([^/]+)\/([^/]+?)(?:\.git)?$/);
  if (ghMatch) {
    const [, owner, repo] = ghMatch;
    return [
      `https://codeload.github.com/${owner}/${repo}/zip/refs/heads/main`,
      `https://codeload.github.com/${owner}/${repo}/zip/refs/heads/master`
    ];
  }
  return [parsed.toString()];
}

async function fetchBufferWithLimit(url, maxBytes = MAX_DOWNLOAD_BYTES, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: 'follow' });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }
    const contentLength = Number(res.headers.get('content-length') || 0);
    if (contentLength > maxBytes) {
      throw new Error(`下载文件超过大小限制 (${Math.round(maxBytes / 1024 / 1024)} MiB)`);
    }
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(`下载内容超过大小限制 (${Math.round(maxBytes / 1024 / 1024)} MiB)`);
    }
    return Buffer.from(ab);
  } finally {
    clearTimeout(timer);
  }
}

class PluginRegistry {
  constructor(options = {}) {
    this.options = options;
    this.layout = getHubLayout(options);
  }

  ensureStorage() {
    ensureDir(this.layout.hubHome);
    ensureDir(this.layout.pluginsDir);
    ensureDir(this.layout.dataDir);
    ensureDir(this.layout.backupsDir);
    ensureDir(this.layout.logsDir);
    ensureDir(this.layout.runtimeDir);

    if (!isFile(this.layout.configPath)) {
      writeJsonAtomic(this.layout.configPath, defaultConfig());
    }
    if (!isFile(this.layout.statePath)) {
      writeJsonAtomic(this.layout.statePath, defaultState());
    }
  }

  loadConfig() {
    this.ensureStorage();
    const raw = readJsonSafe(this.layout.configPath, {});
    const def = defaultConfig();
    return {
      ...def,
      ...(raw && typeof raw === 'object' ? raw : {}),
      guardian: {
        ...def.guardian,
        ...(raw && raw.guardian && typeof raw.guardian === 'object' ? raw.guardian : {})
      },
      order: Array.isArray(raw && raw.order) ? raw.order : [],
      plugins: (raw && raw.plugins && typeof raw.plugins === 'object') ? raw.plugins : {}
    };
  }

  saveConfig(config) {
    this.ensureStorage();
    writeJsonAtomic(this.layout.configPath, config);
    return config;
  }

  loadState() {
    this.ensureStorage();
    const raw = readJsonSafe(this.layout.statePath, {});
    const def = defaultState();
    return {
      ...def,
      ...(raw && typeof raw === 'object' ? raw : {}),
      runtimeStatuses: (raw && raw.runtimeStatuses && typeof raw.runtimeStatuses === 'object') ? raw.runtimeStatuses : {},
      runtimeConflicts: Array.isArray(raw && raw.runtimeConflicts) ? raw.runtimeConflicts : [],
      updateHistory: Array.isArray(raw && raw.updateHistory) ? raw.updateHistory : []
    };
  }

  saveState(state) {
    this.ensureStorage();
    writeJsonAtomic(this.layout.statePath, state);
    return state;
  }

  appendLog(pluginId, level, message, extra = null) {
    try {
      ensureDir(this.layout.logsDir);
      const logPath = path.join(this.layout.logsDir, 'runtime.log');
      const entry = {
        ts: new Date().toISOString(),
        pluginId: String(pluginId || 'hub'),
        level: String(level || 'info'),
        message: String(message || '')
      };
      if (extra !== null && extra !== undefined) entry.extra = extra;
      let lines = [];
      if (isFile(logPath)) {
        lines = fs.readFileSync(logPath, 'utf-8').split(/\r?\n/).filter(Boolean);
      }
      lines.push(JSON.stringify(entry));
      if (lines.length > MAX_LOG_LINES) {
        lines = lines.slice(lines.length - MAX_LOG_LINES);
      }
      fs.writeFileSync(logPath, lines.join('\n') + '\n', 'utf-8');
    } catch {}
  }

  readLogs(options = {}) {
    const limit = Math.max(1, Math.min(500, Number(options.limit || 200)));
    const filterPluginId = options.pluginId ? String(options.pluginId) : null;
    const logPath = path.join(this.layout.logsDir, 'runtime.log');
    if (!isFile(logPath)) return [];
    const lines = fs.readFileSync(logPath, 'utf-8').split(/\r?\n/).filter(Boolean);
    const parsed = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (!filterPluginId || obj.pluginId === filterPluginId) {
          parsed.push(obj);
        }
      } catch {}
    }
    return parsed.slice(-limit);
  }

  listPlugins() {
    const config = this.loadConfig();
    const state = this.loadState();
    const ids = new Set([
      ...config.order,
      ...Object.keys(config.plugins)
    ]);

    const result = [];
    for (const id of ids) {
      const entry = config.plugins[id];
      if (!entry) continue;
      const pluginDir = path.join(this.layout.pluginsDir, id);
      const resolved = readJsonSafe(path.join(pluginDir, 'ag-hub-resolved.json'), null);
      const settingsPath = path.join(this.layout.dataDir, id, 'settings.json');
      const savedSettings = readJsonSafe(settingsPath, null);
      const manifest = resolved || entry.manifest || { id, name: id, type: 'hub-native' };
      const rt = state.runtimeStatuses[id] || null;

      result.push({
        ...manifest,
        id,
        enabled: entry.enabled !== false,
        installedAt: entry.installedAt || null,
        updatedAt: entry.updatedAt || null,
        source: entry.source || 'local',
        pluginDir,
        dataDir: path.join(this.layout.dataDir, id),
        settings: savedSettings && typeof savedSettings === 'object'
          ? savedSettings
          : { ...(manifest.defaultSettings || {}) },
        runtimeStatus: entry.enabled === false
          ? 'disabled'
          : (rt ? rt.status : 'pending'),
        runtimeError: rt ? (rt.error || null) : null,
        lastLoadedAt: rt ? (rt.loadedAt || null) : null
      });
    }
    return result;
  }

  getPlugin(id) {
    if (!isValidPluginId(id)) return null;
    return this.listPlugins().find((p) => p.id === id) || null;
  }

  previewFromFolder(srcDir) {
    const manifest = analyzePluginSource(srcDir);
    const existing = this.listPlugins().filter((p) => p.id !== manifest.id);
    const report = analyzeConflicts(existing, {
      candidatePlugin: { ...manifest, enabled: true }
    });
    return { manifest, conflicts: report };
  }

  previewFromZipBuffer(zipBuf, filename = 'plugin.zip') {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hub-prev-'));
    try {
      extractZipBuffer(zipBuf, tmpBase);
      const rootDir = unwrapSingleRootDir(tmpBase);
      const preview = this.previewFromFolder(rootDir);
      return { ...preview, filename };
    } finally {
      try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
    }
  }

  syncPluginAntigravityAssets(manifest, pluginDir) {
    const nativePluginDir = path.join(this.layout.geminiPluginsDir, manifest.id);
    if (isDir(nativePluginDir)) {
      // Plugin is already installed directly under ~/.gemini/config/plugins/<id>; do not duplicate Sidecars/Skills
      const legacyDupDir = path.join(this.layout.geminiPluginsDir, `ag-plugin-hub-ext-${manifest.id}`);
      if (isDir(legacyDupDir)) {
        try { fs.rmSync(legacyDupDir, { recursive: true, force: true }); } catch {}
      }
      return nativePluginDir;
    }

    const extDir = path.join(this.layout.geminiPluginsDir, `ag-plugin-hub-ext-${manifest.id}`);
    const hasSkills = isDir(path.join(pluginDir, 'skills'));
    const hasSidecars = isDir(path.join(pluginDir, 'sidecars'));
    const hasMcp = isFile(path.join(pluginDir, 'mcp_config.json'));

    if (!hasSkills && !hasSidecars && !hasMcp) {
      try { fs.rmSync(extDir, { recursive: true, force: true }); } catch {}
      return null;
    }

    try { fs.rmSync(extDir, { recursive: true, force: true }); } catch {}
    ensureDir(extDir);

    if (hasSkills) copyDirRecursive(path.join(pluginDir, 'skills'), path.join(extDir, 'skills'));
    if (hasSidecars) copyDirRecursive(path.join(pluginDir, 'sidecars'), path.join(extDir, 'sidecars'));
    if (hasMcp) fs.copyFileSync(path.join(pluginDir, 'mcp_config.json'), path.join(extDir, 'mcp_config.json'));

    writeJsonAtomic(path.join(extDir, 'plugin.json'), {
      name: `ag-plugin-hub-ext-${manifest.id}`,
      displayName: `${manifest.name} (Hub 托管)`,
      version: manifest.version || '1.0.0',
      description: manifest.description || `Managed by Antigravity Plugin Hub (${manifest.id})`
    });
    return extDir;
  }

  installFromFolder(srcDir, opts = {}) {
    this.ensureStorage();
    const manifest = analyzePluginSource(srcDir);
    if (opts.idOverride) {
      manifest.id = sanitizePluginId(opts.idOverride);
    }

    const existing = this.listPlugins().filter((p) => p.id !== manifest.id);
    const conflictReport = analyzeConflicts(existing, {
      candidatePlugin: { ...manifest, enabled: true }
    });

    const blockingErrors = conflictReport.conflicts.filter(
      (c) => c.severity === 'error' && Array.isArray(c.pluginIds) && c.pluginIds.includes(manifest.id)
    );

    if (blockingErrors.length > 0 && !opts.force) {
      const err = new Error(
        `检测到阻塞冲突，无法安装 "${manifest.name}"：${blockingErrors.map((c) => c.message).join('；')}`
      );
      err.code = 'CONFLICT_DETECTED';
      err.conflicts = conflictReport;
      throw err;
    }

    const destPluginDir = path.join(this.layout.pluginsDir, manifest.id);
    const destDataDir = path.join(this.layout.dataDir, manifest.id);
    try { fs.rmSync(destPluginDir, { recursive: true, force: true }); } catch {}
    copyDirRecursive(srcDir, destPluginDir, {
      excludeNames: ['.git', 'node_modules/.cache', '__pycache__', 'dist', 'docs', 'runtime', '_archive']
    });
    if (manifest.sourceKind === 'ag-zh-engine') {
      buildAgZhArtifacts(srcDir, destPluginDir);
    }
    writeJsonAtomic(path.join(destPluginDir, 'ag-hub-resolved.json'), manifest);

    ensureDir(destDataDir);
    const settingsPath = path.join(destDataDir, 'settings.json');
    if (!isFile(settingsPath)) {
      writeJsonAtomic(settingsPath, { ...(manifest.defaultSettings || {}) });
    } else {
      const prev = readJsonSafe(settingsPath, {});
      writeJsonAtomic(settingsPath, { ...(manifest.defaultSettings || {}), ...(prev || {}) });
    }

    const syncedExtDir = this.syncPluginAntigravityAssets(manifest, destPluginDir);

    const config = this.loadConfig();
    const now = new Date().toISOString();
    const prevEntry = config.plugins[manifest.id];
    config.plugins[manifest.id] = {
      id: manifest.id,
      enabled: opts.enabled !== undefined ? Boolean(opts.enabled) : (prevEntry ? prevEntry.enabled : true),
      installedAt: prevEntry ? prevEntry.installedAt : now,
      updatedAt: now,
      source: opts.source || srcDir,
      manifest
    };
    if (!config.order.includes(manifest.id)) {
      config.order.push(manifest.id);
    }
    this.saveConfig(config);

    this.appendLog(manifest.id, 'info', `已安装插件 ${manifest.name} (${manifest.type}, v${manifest.version})`);

    return {
      plugin: this.getPlugin(manifest.id),
      conflicts: conflictReport,
      syncedExtDir,
      requiresRestart: !manifest.hotReloadable
    };
  }

  installFromZipBuffer(zipBuf, filename = 'plugin.zip', opts = {}) {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hub-zip-'));
    try {
      extractZipBuffer(zipBuf, tmpBase);
      const rootDir = unwrapSingleRootDir(tmpBase);
      return this.installFromFolder(rootDir, {
        ...opts,
        source: opts.source || `zip:${filename}`
      });
    } finally {
      try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
    }
  }

  async installFromUrl(url, opts = {}) {
    const candidates = resolveInstallUrl(url);
    let lastErr = null;
    for (const candidateUrl of candidates) {
      try {
        const buf = await fetchBufferWithLimit(candidateUrl);
        return this.installFromZipBuffer(buf, candidateUrl, {
          ...opts,
          source: `url:${url}`
        });
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('无法从 URL 下载插件压缩包');
  }

  setEnabled(id, enabled) {
    if (!isValidPluginId(id)) throw new Error(`非法插件 ID: ${id}`);
    const config = this.loadConfig();
    if (!config.plugins[id]) throw new Error(`插件不存在: ${id}`);
    config.plugins[id].enabled = Boolean(enabled);
    config.plugins[id].updatedAt = new Date().toISOString();
    this.saveConfig(config);
    this.appendLog(id, 'info', enabled ? '已启用插件' : '已禁用插件');
    return this.getPlugin(id);
  }

  reorderPlugins(orderedIds) {
    if (!Array.isArray(orderedIds)) throw new Error('order 必须是数组');
    const config = this.loadConfig();
    const validKnown = new Set(Object.keys(config.plugins));
    const nextOrder = [];
    for (const id of orderedIds) {
      if (validKnown.has(id) && !nextOrder.includes(id)) {
        nextOrder.push(id);
      }
    }
    for (const id of config.order) {
      if (validKnown.has(id) && !nextOrder.includes(id)) {
        nextOrder.push(id);
      }
    }
    for (const id of validKnown) {
      if (!nextOrder.includes(id)) nextOrder.push(id);
    }
    config.order = nextOrder;
    this.saveConfig(config);
    this.appendLog('hub', 'info', `已调整插件加载优先级: ${nextOrder.join(' -> ')}`);
    return this.listPlugins();
  }

  updatePluginSettings(id, settings) {
    if (!isValidPluginId(id)) throw new Error(`非法插件 ID: ${id}`);
    const plugin = this.getPlugin(id);
    if (!plugin) throw new Error(`插件不存在: ${id}`);
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new Error('插件配置必须是 JSON 对象');
    }
    const settingsPath = path.join(this.layout.dataDir, id, 'settings.json');
    writeJsonAtomic(settingsPath, settings);
    this.appendLog(id, 'info', '已更新插件设置');
    return this.getPlugin(id);
  }

  uninstallPlugin(id, opts = {}) {
    if (!isValidPluginId(id)) throw new Error(`非法插件 ID: ${id}`);
    const config = this.loadConfig();
    if (!config.plugins[id]) throw new Error(`插件不存在: ${id}`);

    delete config.plugins[id];
    config.order = config.order.filter((x) => x !== id);
    this.saveConfig(config);

    const pluginDir = path.join(this.layout.pluginsDir, id);
    const extDir = path.join(this.layout.geminiPluginsDir, `ag-plugin-hub-ext-${id}`);
    try { fs.rmSync(pluginDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(extDir, { recursive: true, force: true }); } catch {}
    if (opts.purgeData) {
      const dataDir = path.join(this.layout.dataDir, id);
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
    }

    const state = this.loadState();
    delete state.runtimeStatuses[id];
    this.saveState(state);
    this.appendLog('hub', 'info', `已卸载插件 ${id}`);
    return { uninstalled: id };
  }

  getConflictReport() {
    return analyzeConflicts(this.listPlugins());
  }

  setSafeMode(enabled) {
    const config = this.loadConfig();
    config.safeMode = Boolean(enabled);
    this.saveConfig(config);
    const state = this.loadState();
    if (!enabled) state.bootAttempts = 0;
    this.saveState(state);
    this.appendLog('hub', 'warn', enabled ? '已开启核心安全模式' : '已关闭核心安全模式');
    return config;
  }

  updateGuardianConfig(patch) {
    const config = this.loadConfig();
    config.guardian = {
      ...config.guardian,
      ...(patch && typeof patch === 'object' ? patch : {})
    };
    this.saveConfig(config);
    return config.guardian;
  }
}

module.exports = {
  PluginRegistry,
  defaultConfig,
  defaultState,
  resolveInstallUrl
};
