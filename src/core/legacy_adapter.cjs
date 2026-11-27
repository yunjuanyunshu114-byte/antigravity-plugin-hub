'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isDir, isFile, readJsonSafe, sanitizePluginId, safeJoin } = require('./paths.cjs');

const VALID_SLOTS = new Set([
  'bottom-right',
  'bottom-left',
  'top-right',
  'top-left',
  'input-bar',
  'toolbar',
  'floating',
  'none'
]);

function scanSourceFootprint(codeStr) {
  const text = String(codeStr || '');
  const ipcChannels = new Set();
  const globals = new Set();
  const domIds = new Set();

  const ipcRe = /\bipcMain\.(?:handle|on|once)\s*\(\s*(['"`])([^'"`]+)\1/g;
  let m;
  while ((m = ipcRe.exec(text)) !== null) {
    ipcChannels.add(m[2]);
  }

  const exposeRe = /\bexposeInMainWorld\s*\(\s*(['"`])([^'"`]+)\1/g;
  while ((m = exposeRe.exec(text)) !== null) {
    globals.add(m[2]);
  }

  const winGlobalRe = /\b(?:window|globalThis)\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g;
  while ((m = winGlobalRe.exec(text)) !== null) {
    if (!['onload', 'onerror', 'onresize', 'location'].includes(m[1])) {
      globals.add(m[1]);
    }
  }

  const domIdRe = /\.id\s*=\s*(['"`])([^'"`]+)\1|id\s*=\s*['"]([A-Za-z0-9_-]+)['"]/g;
  while ((m = domIdRe.exec(text)) !== null) {
    const val = m[2] || m[3];
    if (val) domIds.add(val);
  }

  return {
    ipcChannels: Array.from(ipcChannels).sort(),
    globals: Array.from(globals).sort(),
    domIds: Array.from(domIds).sort()
  };
}

function collectJsFootprint(dirPath, relFiles) {
  const merged = {
    ipcChannels: new Set(),
    globals: new Set(),
    domIds: new Set()
  };
  for (const rel of relFiles) {
    if (!rel) continue;
    try {
      const abs = safeJoin(dirPath, rel);
      if (!isFile(abs)) continue;
      const code = fs.readFileSync(abs, 'utf-8');
      const fp = scanSourceFootprint(code);
      fp.ipcChannels.forEach((c) => merged.ipcChannels.add(c));
      fp.globals.forEach((g) => merged.globals.add(g));
      fp.domIds.forEach((d) => merged.domIds.add(d));
    } catch {}
  }
  return {
    ipcChannels: Array.from(merged.ipcChannels).sort(),
    globals: Array.from(merged.globals).sort(),
    domIds: Array.from(merged.domIds).sort()
  };
}

function listSubdirs(dirPath) {
  if (!isDir(dirPath)) return [];
  return fs.readdirSync(dirPath, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

function normalizeStaticPatches(rawPatches) {
  if (!Array.isArray(rawPatches)) return [];
  const out = [];
  for (const item of rawPatches) {
    if (!item || typeof item !== 'object') continue;
    const targetFile = String(item.targetFile || item.file || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!targetFile || item.match === undefined || item.replace === undefined) continue;
    out.push({
      targetFile,
      match: String(item.match),
      replace: String(item.replace),
      isRegex: Boolean(item.isRegex),
      flags: typeof item.flags === 'string' ? item.flags : 'g',
      description: String(item.description || '')
    });
  }
  return out;
}

function normalizeDomPatches(rawPatches) {
  if (!Array.isArray(rawPatches)) return [];
  const out = [];
  for (const item of rawPatches) {
    if (!item || typeof item !== 'object') continue;
    if (item.match === undefined || item.replace === undefined) continue;
    out.push({
      selector: typeof item.selector === 'string' && item.selector ? item.selector : '*',
      match: String(item.match),
      replace: String(item.replace),
      attr: item.attr ? String(item.attr) : null,
      exact: Boolean(item.exact)
    });
  }
  return out;
}

function convertTranslationMapToDomPatches(data) {
  const patches = [];
  if (Array.isArray(data)) {
    return normalizeDomPatches(data);
  }
  if (data && typeof data === 'object') {
    if (Array.isArray(data.domPatches)) {
      return normalizeDomPatches(data.domPatches);
    }
    const mapObj = (data.translations && typeof data.translations === 'object') ? data.translations : data;
    for (const [k, v] of Object.entries(mapObj)) {
      if (typeof v === 'string' && k) {
        patches.push({
          selector: '*',
          match: k,
          replace: v,
          attr: null,
          exact: true
        });
      }
    }
  }
  return patches;
}

function findFirstExisting(dirPath, candidates) {
  for (const rel of candidates) {
    try {
      const p = safeJoin(dirPath, rel);
      if (isFile(p)) return rel;
    } catch {}
  }
  return null;
}

function detectI18nFile(dirPath) {
  const direct = findFirstExisting(dirPath, ['zh-cn.json', 'i18n.json', 'translations.json']);
  if (direct) return direct;
  const localesDir = path.join(dirPath, 'locales');
  if (isDir(localesDir)) {
    const files = fs.readdirSync(localesDir).filter((f) => f.endsWith('.json')).sort();
    if (files.length > 0) return `locales/${files[0]}`;
  }
  return null;
}

/**
 * Inspects any plugin source folder and returns a normalized Hub manifest.
 */
function analyzePluginSource(dirPath) {
  if (!isDir(dirPath)) {
    throw new Error(`Plugin source directory does not exist: ${dirPath}`);
  }

  const dirName = path.basename(path.resolve(dirPath));
  const nativeManifestPath = findFirstExisting(dirPath, ['ag-hub-plugin.json', 'hub-plugin.json']);
  const agyManifest = readJsonSafe(path.join(dirPath, 'plugin.json'), null);
  const pkgJson = readJsonSafe(path.join(dirPath, 'package.json'), null);

  const skills = listSubdirs(path.join(dirPath, 'skills'));
  const sidecars = listSubdirs(path.join(dirPath, 'sidecars'));

  // Antigravity-ZH engine repository (dicts/engine.js + dicts/zh_cn.json)
  if (isFile(path.join(dirPath, 'dicts', 'engine.js')) && isFile(path.join(dirPath, 'dicts', 'zh_cn.json'))) {
    const id = sanitizePluginId(dirName || 'gemini-antigravity-zh');
    let version = '1.0.0';
    if (isFile(path.join(dirPath, 'VERSION'))) {
      const v = fs.readFileSync(path.join(dirPath, 'VERSION'), 'utf-8').trim();
      if (v) version = v;
    }
    return {
      id,
      name: 'Antigravity 中文汉化补丁',
      version,
      description: 'Antigravity 官方桌面端全量中文汉化（引擎 + 菜单栏 + 托盘 + 原生弹窗），由 Plugin Hub 隔离托管。',
      author: 'gemini-antigravity-zh',
      type: 'legacy-i18n',
      main: 'hub_main.cjs',
      preload: 'hub_preload.cjs',
      renderer: null,
      styles: null,
      domPatches: [],
      staticPatches: [],
      sidecars,
      skills,
      slot: 'none',
      ipcChannels: [],
      globals: ['__AG_ZH__'],
      domIds: [],
      permissions: ['electron', 'dom'],
      settingsSchema: [],
      defaultSettings: {},
      hotReloadable: false,
      sourceKind: 'ag-zh-engine'
    };
  }

  if (nativeManifestPath) {
    const raw = readJsonSafe(safeJoin(dirPath, nativeManifestPath), null);
    if (!raw || typeof raw !== 'object') {
      throw new Error(`Invalid JSON in ${nativeManifestPath}`);
    }
    const id = sanitizePluginId(raw.id || raw.name || dirName);
    const footprint = collectJsFootprint(dirPath, [raw.main, raw.preload, raw.renderer]);
    const slot = VALID_SLOTS.has(raw.slot) ? raw.slot : 'none';
    const staticPatches = normalizeStaticPatches(raw.staticPatches);
    const domPatches = normalizeDomPatches(raw.domPatches);

    const manifest = {
      id,
      name: String(raw.displayName || raw.name || id),
      version: String(raw.version || '1.0.0'),
      description: String(raw.description || ''),
      author: raw.author || '',
      type: staticPatches.length > 0 && !raw.main && !raw.preload && !raw.renderer
        ? 'legacy-patch'
        : 'hub-native',
      main: raw.main ? String(raw.main) : null,
      preload: raw.preload ? String(raw.preload) : null,
      renderer: raw.renderer ? String(raw.renderer) : null,
      styles: raw.styles ? String(raw.styles) : null,
      domPatches,
      staticPatches,
      sidecars: Array.isArray(raw.sidecars) ? raw.sidecars : sidecars,
      skills: Array.isArray(raw.skills) ? raw.skills : skills,
      slot,
      ipcChannels: Array.from(new Set([...(raw.ipcChannels || []), ...footprint.ipcChannels])).sort(),
      globals: Array.from(new Set([...(raw.globals || []), ...footprint.globals])).sort(),
      domIds: footprint.domIds,
      permissions: Array.isArray(raw.permissions) ? raw.permissions : [],
      settingsSchema: Array.isArray(raw.settingsSchema) ? raw.settingsSchema : [],
      defaultSettings: (raw.defaultSettings && typeof raw.defaultSettings === 'object') ? raw.defaultSettings : {},
      hotReloadable: !raw.main && staticPatches.length === 0,
      sourceKind: nativeManifestPath
    };
    return manifest;
  }

  // Legacy HUD / app.asar bridge plugin (e.g. gemini-neko-cockpit / antigravity-observer)
  const hudMain = findFirstExisting(dirPath, ['hud/main_bridge.js', 'hud/main.js', 'main_bridge.js']);
  const hudPreload = findFirstExisting(dirPath, ['hud/preload_hud.js', 'hud/preload.js', 'preload_hud.js']);
  if (hudMain || hudPreload) {
    const base = agyManifest || pkgJson || {};
    const id = sanitizePluginId(base.name || dirName);
    const footprint = collectJsFootprint(dirPath, [hudMain, hudPreload]);
    return {
      id,
      name: String(base.displayName || base.name || id),
      version: String(base.version || '1.0.0'),
      description: String(base.description || '自动适配的传统 Antigravity HUD / app.asar 桥接插件'),
      author: base.author || '',
      type: 'legacy-hud',
      main: hudMain,
      preload: hudPreload,
      renderer: null,
      styles: null,
      domPatches: [],
      staticPatches: [],
      sidecars,
      skills,
      slot: 'bottom-right',
      ipcChannels: footprint.ipcChannels,
      globals: footprint.globals,
      domIds: footprint.domIds,
      permissions: ['electron', 'ipc', 'dom'],
      settingsSchema: [],
      defaultSettings: {},
      hotReloadable: !hudMain,
      sourceKind: hudMain ? 'hud-bridge' : 'hud-preload'
    };
  }

  // Legacy static ASAR patch plugin (patches.json / asar-patches.json)
  const patchesFile = findFirstExisting(dirPath, ['patches.json', 'asar-patches.json']);
  if (patchesFile) {
    const rawPatchData = readJsonSafe(safeJoin(dirPath, patchesFile), {});
    const rules = Array.isArray(rawPatchData) ? rawPatchData : rawPatchData.patches;
    const base = agyManifest || pkgJson || (typeof rawPatchData === 'object' && !Array.isArray(rawPatchData) ? rawPatchData : {});
    const id = sanitizePluginId(base.id || base.name || dirName);
    return {
      id,
      name: String(base.displayName || base.name || id),
      version: String(base.version || '1.0.0'),
      description: String(base.description || '声明式 app.asar 静态补丁插件（由 Hub 虚拟补丁层统一合成）'),
      author: base.author || '',
      type: 'legacy-patch',
      main: null,
      preload: null,
      renderer: null,
      styles: null,
      domPatches: [],
      staticPatches: normalizeStaticPatches(rules),
      sidecars,
      skills,
      slot: 'none',
      ipcChannels: [],
      globals: [],
      domIds: [],
      permissions: ['asar-patch'],
      settingsSchema: [],
      defaultSettings: {},
      hotReloadable: false,
      sourceKind: patchesFile
    };
  }

  // Legacy i18n / localization map plugin
  const i18nFile = detectI18nFile(dirPath);
  if (i18nFile) {
    const i18nData = readJsonSafe(safeJoin(dirPath, i18nFile), {});
    const base = agyManifest || pkgJson || {};
    const id = sanitizePluginId(base.name || dirName);
    const domPatches = convertTranslationMapToDomPatches(i18nData);
    return {
      id,
      name: String(base.displayName || base.name || id),
      version: String(base.version || '1.0.0'),
      description: String(base.description || '自动适配的界面本地化/文本替换插件（DOM 补丁层热加载）'),
      author: base.author || '',
      type: 'legacy-i18n',
      main: null,
      preload: null,
      renderer: null,
      styles: null,
      domPatches,
      staticPatches: [],
      sidecars,
      skills,
      slot: 'none',
      ipcChannels: [],
      globals: [],
      domIds: [],
      permissions: ['dom'],
      settingsSchema: [],
      defaultSettings: {},
      hotReloadable: true,
      sourceKind: i18nFile
    };
  }

  // Official Antigravity standard plugin (plugin.json / skills / sidecars / mcp)
  if (agyManifest || skills.length > 0 || sidecars.length > 0 || isFile(path.join(dirPath, 'mcp_config.json'))) {
    const base = agyManifest || {};
    const id = sanitizePluginId(base.name || dirName);
    return {
      id,
      name: String(base.displayName || base.name || id),
      version: String(base.version || '1.0.0'),
      description: String(base.description || '标准 Antigravity 插件（Skills / Sidecar / MCP）'),
      author: base.author || '',
      type: 'antigravity-standard',
      main: null,
      preload: null,
      renderer: null,
      styles: null,
      domPatches: [],
      staticPatches: [],
      sidecars,
      skills,
      slot: 'none',
      ipcChannels: [],
      globals: [],
      domIds: [],
      permissions: ['antigravity-standard'],
      settingsSchema: [],
      defaultSettings: {},
      hotReloadable: true,
      sourceKind: 'plugin.json'
    };
  }

  throw new Error(`无法识别的插件目录结构（缺少 ag-hub-plugin.json / plugin.json / hud/ / patches.json / locales）：${dirPath}`);
}

function extractPythonDictMap(pySrc, varName) {
  const re = new RegExp(`^${varName}\\s*=\\s*\\{([\\s\\S]*?)^\\}`, 'm');
  const m = re.exec(pySrc);
  if (!m) return {};
  try {
    const jsonLike = '{' + m[1].replace(/,\s*$/, '') + '}';
    return JSON.parse(jsonLike);
  } catch {
    return {};
  }
}

function extractPythonTripleQuoted(pySrc, varName) {
  const re = new RegExp(`${varName}\\s*=\\s*"""([\\s\\S]*?)"""`);
  const m = re.exec(pySrc);
  return m ? m[1] : '';
}

function buildAgZhArtifacts(srcDir, destDir) {
  const dictRaw = readJsonSafe(path.join(srcDir, 'dicts', 'zh_cn.json'), {});
  const dictObj = (dictRaw && typeof dictRaw.translations === 'object' && !Array.isArray(dictRaw.translations))
    ? dictRaw.translations
    : (dictRaw || {});

  const items = [];
  for (const [k, v] of Object.entries(dictObj)) {
    if (k.startsWith('__') || typeof v !== 'string') continue;
    items.push(`    ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
  }
  const dictBlock = `// ===== Antigravity Chinese Translation Injection v5-appendonly =====\n  const extraDict = {\n${items.join(',\n')}\n  };\n`;
  const engineTpl = fs.readFileSync(path.join(srcDir, 'dicts', 'engine.js'), 'utf-8');
  const preloadCode = `'use strict';\ntry {\n${engineTpl.replace('__DICT_ITEMS__', dictBlock).trimEnd()}\n} catch (e) {\n  try { console.error('[Antigravity-ZH] 引擎初始化失败', e); } catch (_) {}\n}\n`;
  fs.writeFileSync(path.join(destDir, 'hub_preload.cjs'), preloadCode, 'utf-8');

  // Build hub_main.cjs (MENU_PATCH_JS + DIALOG_PATCH_JS)
  let menuAndDialogJs = '';
  const installPy = path.join(srcDir, 'install.py');
  if (isFile(installPy)) {
    const embeddedPy = path.join(srcDir, 'runtime', 'python.exe');
    const pyBin = isFile(embeddedPy) ? embeddedPy : 'python';
    try {
      menuAndDialogJs = execFileSync(
        pyBin,
        ['-c', 'import sys; sys.path.insert(0, sys.argv[1]); import install; print(install.build_menu_block() + "\\n\\n" + install.build_dialog_block())', srcDir],
        {
          encoding: 'utf-8',
          env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
          maxBuffer: 8 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        }
      );
    } catch {
      const pySrc = fs.readFileSync(installPy, 'utf-8');
      const menuLabels = extractPythonDictMap(pySrc, 'MENU_LABELS');
      const menuRoles = extractPythonDictMap(pySrc, 'MENU_ROLES');
      const dialogLabels = extractPythonDictMap(pySrc, 'DIALOG_LABELS');
      const menuTpl = extractPythonTripleQuoted(pySrc, 'MENU_PATCH_JS').replace(/\\\\/g, '\\');
      const dialogTpl = extractPythonTripleQuoted(pySrc, 'DIALOG_PATCH_JS').replace(/\\\\/g, '\\');
      if (menuTpl && dialogTpl) {
        menuAndDialogJs =
          menuTpl
            .replace('__MENU_LABELS__', JSON.stringify(menuLabels, null, 2))
            .replace('__MENU_ROLES__', JSON.stringify(menuRoles, null, 2)) +
          '\n\n' +
          dialogTpl.replace('__DIALOG_LABELS__', JSON.stringify(dialogLabels, null, 2));
      }
    }
  }

  const refreshExistingMenu = `\ntry {\n  const { Menu } = require('electron');\n  const curMenu = Menu && typeof Menu.getApplicationMenu === 'function' ? Menu.getApplicationMenu() : null;\n  if (curMenu) Menu.setApplicationMenu(curMenu);\n} catch {}\n`;
  const mainCode = `'use strict';\n${menuAndDialogJs || '// No menu/dialog patch extracted'}\n${refreshExistingMenu}`;
  fs.writeFileSync(path.join(destDir, 'hub_main.cjs'), mainCode, 'utf-8');

  return {
    mainFile: path.join(destDir, 'hub_main.cjs'),
    preloadFile: path.join(destDir, 'hub_preload.cjs')
  };
}

module.exports = {
  VALID_SLOTS,
  scanSourceFootprint,
  analyzePluginSource,
  buildAgZhArtifacts,
  normalizeStaticPatches,
  normalizeDomPatches
};
