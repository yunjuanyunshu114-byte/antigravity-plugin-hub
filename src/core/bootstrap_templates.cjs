'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  readAsarHeader,
  extractFile,
  detectEntryPoints,
  sha256File
} = require('./asar.cjs');
const { resolveHubHome } = require('./paths.cjs');

const MAIN_BEGIN = '// ===== AG_PLUGIN_HUB_MAIN_BEGIN =====';
const MAIN_END = '// ===== AG_PLUGIN_HUB_MAIN_END =====';
const PRELOAD_BEGIN = '// ===== AG_PLUGIN_HUB_PRELOAD_BEGIN =====';
const PRELOAD_END = '// ===== AG_PLUGIN_HUB_PRELOAD_END =====';

const KNOWN_THIRD_PARTY_MARKERS = [
  { id: 'AG_ZH', label: 'Antigravity 中文汉化补丁', pattern: /AG_ZH_BEGIN|AG_ZH_LOCALIZATION|antigravity-zh/i },
  { id: 'GEMINI_NEKO_HUD', label: 'Gemini 猫娘观察台补丁', pattern: /GEMINI_NEKO_HUD_BEGIN/i }
];

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripBlock(source, beginMarker, endMarker) {
  const text = String(source ?? '');
  const re = new RegExp(
    `[\\r\\n]*${escapeRegExp(beginMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}[\\r\\n]*`,
    'g'
  );
  return text.replace(re, '\n').replace(/\n+$/, '\n');
}

function injectBlock(source, beginMarker, endMarker, payload) {
  const cleaned = stripBlock(source, beginMarker, endMarker).replace(/\s+$/, '');
  const block = `${beginMarker}\n${String(payload).trim()}\n${endMarker}\n`;
  return cleaned ? `${cleaned}\n\n${block}` : block;
}

function hasBlock(source, beginMarker, endMarker) {
  const text = String(source ?? '');
  return text.includes(beginMarker) && text.includes(endMarker);
}

function buildBootstrapBody(runtimeFilename, options = {}) {
  const defaultHubLiteral = options.hubHome
    ? JSON.stringify(path.resolve(options.hubHome))
    : 'null';
  const stageName = runtimeFilename.startsWith('main') ? 'main' : 'preload';

  return `(() => {
  try {
    if (typeof process !== 'undefined' && process.env && process.env.AG_HUB_SAFE_MODE === '1') return;
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const hubHome = (typeof process !== 'undefined' && process.env && process.env.AG_PLUGIN_HUB_HOME)
      || ${defaultHubLiteral}
      || path.join(os.homedir(), '.ag-plugin-hub');
    const statePath = path.join(hubHome, 'state.json');
    const configPath = path.join(hubHome, 'config.json');
    try {
      if (fs.existsSync(configPath)) {
        const cfg = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
        if (cfg && cfg.safeMode) return;
      }
      if (fs.existsSync(statePath)) {
        const st = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
        if (st && Number(st.bootAttempts || 0) >= 3) return;
      }
    } catch {}
    const runtimeEntry = path.join(hubHome, 'runtime', ${JSON.stringify(runtimeFilename)});
    if (!fs.existsSync(runtimeEntry)) return;
    const mod = require(runtimeEntry);
    const bootFn = mod && (mod.boot || mod.bootMainRuntime || mod.bootPreloadRuntime);
    if (typeof bootFn === 'function') {
      bootFn({ hubHome, stage: ${JSON.stringify(stageName)} });
    }
  } catch (err) {
    try {
      const fs = require('node:fs');
      const os = require('node:os');
      const path = require('node:path');
      const hubHome = (typeof process !== 'undefined' && process.env && process.env.AG_PLUGIN_HUB_HOME)
        || ${defaultHubLiteral}
        || path.join(os.homedir(), '.ag-plugin-hub');
      const logDir = path.join(hubHome, 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        level: 'error',
        pluginId: 'ag-hub-bootstrap',
        stage: ${JSON.stringify(stageName)},
        message: err && err.stack ? err.stack : String(err)
      }) + '\\n';
      fs.appendFileSync(path.join(logDir, 'bootstrap.log'), line, 'utf-8');
    } catch {}
  }
})();`;
}

function buildMainBootstrap(options = {}) {
  return buildBootstrapBody('main_runtime.cjs', options);
}

function buildPreloadBootstrap() {
  // Sandbox-safe preload fallback: uses ONLY require('electron').ipcRenderer (no fs/os/path).
  // Native session preloads (preload_sandbox.cjs + enabled plugin preloads) load via session.setPreloads().
  return `(() => {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.__AG_HUB_SANDBOX_PRELOAD__) return;
    const { ipcRenderer } = require('electron');
    if (!ipcRenderer || typeof ipcRenderer.sendSync !== 'function') return;
    const bundle = ipcRenderer.sendSync('ag-hub:get-preload-bundle-sync');
    if (bundle && typeof bundle === 'object') {
      globalThis.__AG_HUB_PRELOAD_FALLBACK_BUNDLE__ = bundle;
    }
  } catch {}
})();`;
}

function detectThirdPartyMarkers(content) {
  const found = [];
  for (const marker of KNOWN_THIRD_PARTY_MARKERS) {
    if (marker.pattern.test(content)) {
      found.push({ id: marker.id, label: marker.label });
    }
  }
  return found;
}

function inspectBootstrapStatus(asarPath) {
  if (!asarPath || !fs.existsSync(asarPath)) {
    return {
      exists: false,
      valid: false,
      error: 'app.asar not found',
      mainEntry: null,
      preloadEntry: null,
      mainPatched: false,
      preloadPatched: false,
      thirdPartyMarkers: [],
      asarSha256: null
    };
  }

  try {
    readAsarHeader(asarPath);
    const entries = detectEntryPoints(asarPath);
    const mainBuf = entries.mainEntry ? extractFile(asarPath, entries.mainEntry) : null;
    const preloadBuf = entries.preloadEntry ? extractFile(asarPath, entries.preloadEntry) : null;
    const mainText = mainBuf ? mainBuf.toString('utf-8') : '';
    const preloadText = preloadBuf ? preloadBuf.toString('utf-8') : '';

    const markersMap = new Map();
    for (const m of [...detectThirdPartyMarkers(mainText), ...detectThirdPartyMarkers(preloadText)]) {
      markersMap.set(m.id, m);
    }

    return {
      exists: true,
      valid: true,
      asarPath,
      asarSha256: sha256File(asarPath),
      fileCount: entries.fileCount,
      mainEntry: entries.mainEntry,
      preloadEntry: entries.preloadEntry,
      mainPatched: hasBlock(mainText, MAIN_BEGIN, MAIN_END),
      preloadPatched: hasBlock(preloadText, PRELOAD_BEGIN, PRELOAD_END),
      thirdPartyMarkers: Array.from(markersMap.values())
    };
  } catch (err) {
    return {
      exists: true,
      valid: false,
      asarPath,
      error: err instanceof Error ? err.message : String(err),
      mainEntry: null,
      preloadEntry: null,
      mainPatched: false,
      preloadPatched: false,
      thirdPartyMarkers: [],
      asarSha256: null
    };
  }
}

module.exports = {
  MAIN_BEGIN,
  MAIN_END,
  PRELOAD_BEGIN,
  PRELOAD_END,
  stripBlock,
  injectBlock,
  hasBlock,
  buildMainBootstrap,
  buildPreloadBootstrap,
  inspectBootstrapStatus,
  resolveHubHome
};
