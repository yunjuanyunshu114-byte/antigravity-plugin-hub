'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { PluginRegistry } = require('../core/registry.cjs');
const { readJsonSafe, safeJoin, isFile } = require('../core/paths.cjs');
const { createIpcGuard } = require('./ipc_guard.cjs');

let activeHookInstalled = false;
const pluginDirOwners = []; // [{ dirPrefix, proxyElectron }]

function installElectronRequireHook() {
  if (activeHookInstalled) return;
  activeHookInstalled = true;
  const origLoad = Module._load;
  Module._load = function agHubModuleLoad(request, parent, isMain) {
    if (request === 'electron' && parent && parent.filename) {
      const resolvedParent = path.resolve(parent.filename);
      for (const item of pluginDirOwners) {
        if (resolvedParent.startsWith(item.dirPrefix)) {
          return item.proxyElectron;
        }
      }
    }
    return origLoad.apply(this, arguments);
  };
}

function registerPluginRequireScope(pluginDir, proxyElectron) {
  const prefix = path.resolve(pluginDir) + path.sep;
  const idx = pluginDirOwners.findIndex((x) => x.dirPrefix === prefix);
  if (idx >= 0) {
    pluginDirOwners[idx].proxyElectron = proxyElectron;
  } else {
    pluginDirOwners.push({ dirPrefix: prefix, proxyElectron });
  }
}

function clearPluginRequireScopes() {
  pluginDirOwners.length = 0;
}

function resolveElectronModule(overrideElectron) {
  if (overrideElectron) return overrideElectron;
  try {
    return require('electron');
  } catch {
    return null;
  }
}

function openManagerWindow(electronMod, registry) {
  if (!electronMod || typeof electronMod.BrowserWindow !== 'function') {
    return { opened: false, reason: 'BrowserWindow unavailable' };
  }
  const serverInfo = readJsonSafe(registry.layout.runtimeServerPath, null);
  const win = new electronMod.BrowserWindow({
    width: 980,
    height: 700,
    title: 'Antigravity 插件管理器',
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  });
  if (serverInfo && serverInfo.port) {
    const tokenQ = serverInfo.token ? `?token=${encodeURIComponent(serverInfo.token)}` : '';
    void win.loadURL(`http://${serverInfo.host || '127.0.0.1'}:${serverInfo.port}/ui.html${tokenQ}`);
  } else {
    const html = '<html><body style="font-family:sans-serif;padding:24px;background:#111;color:#eee"><h2>Antigravity Plugin Hub</h2><p>本地 Sidecar 服务尚未启动，请先在 Antigravity 侧栏打开插件管理器或运行 node src/sidecar/server.cjs。</p></body></html>';
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  }
  return { opened: true };
}

function buildPreloadBundlePayload(registry, isSafeModeOverride) {
  const config = registry.loadConfig();
  const state = registry.loadState();
  const isSafeMode = isSafeModeOverride !== undefined
    ? Boolean(isSafeModeOverride)
    : (process.env.AG_HUB_SAFE_MODE === '1' || Boolean(config.safeMode) || Number(state.bootAttempts || 0) >= 3);
  const serverInfo = readJsonSafe(registry.layout.runtimeServerPath, null);
  const plugins = [];

  if (!isSafeMode) {
    for (const p of registry.listPlugins()) {
      if (!p.enabled) continue;
      let cssText = null;
      let rendererCode = null;
      if (p.styles) {
        try {
          const cssAbs = safeJoin(p.pluginDir, p.styles);
          if (isFile(cssAbs)) cssText = fs.readFileSync(cssAbs, 'utf-8');
        } catch {}
      }
      if (p.renderer) {
        try {
          const renAbs = safeJoin(p.pluginDir, p.renderer);
          if (isFile(renAbs)) rendererCode = fs.readFileSync(renAbs, 'utf-8');
        } catch {}
      }
      plugins.push({
        id: p.id,
        name: p.name,
        enabled: true,
        slot: p.slot || 'none',
        settings: p.settings || {},
        domPatches: Array.isArray(p.domPatches) ? p.domPatches : [],
        cssText,
        rendererCode
      });
    }
  }

  const hasStagedPatch = Boolean(
    state.stagedPatch &&
    state.stagedPatch.stagedPath &&
    isFile(state.stagedPatch.stagedPath)
  );
  const errorCount = Object.values(state.runtimeStatuses || {}).filter((s) => s && s.status === 'error').length;

  return { safeMode: isSafeMode, serverInfo, hasStagedPatch, errorCount, plugins };
}

function collectSessionPreloads(registry, isSafeMode) {
  const out = [];
  const seen = new Set();
  const add = (p) => {
    if (!p) return;
    const resolved = path.resolve(p);
    if (!seen.has(resolved) && isFile(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  };

  const syncedSandbox = path.join(registry.layout.runtimeDir, 'preload_sandbox.cjs');
  const localSandbox = path.join(__dirname, 'preload_sandbox.cjs');
  add(isFile(syncedSandbox) ? syncedSandbox : localSandbox);

  if (!isSafeMode) {
    for (const p of registry.listPlugins()) {
      if (!p.enabled || !p.preload) continue;
      try {
        add(safeJoin(p.pluginDir, p.preload));
      } catch {}
    }
  }
  return out;
}

function attachSessionPreloadHook(electronMod, getPreloadsFn, logger) {
  if (!electronMod) return;

  const attachSession = (ses) => {
    if (!ses) return;
    const hubList = getPreloadsFn();

    // Electron 35+ preferred API: registerPreloadScript({ type: 'frame', filePath })
    if (typeof ses.registerPreloadScript === 'function') {
      const existing = new Set();
      try {
        const currentScripts = typeof ses.getPreloadScripts === 'function' ? ses.getPreloadScripts() : [];
        for (const sc of currentScripts || []) {
          if (sc && sc.filePath) existing.add(path.resolve(String(sc.filePath)));
        }
      } catch {}

      for (const filePath of hubList) {
        const resolved = path.resolve(String(filePath));
        if (existing.has(resolved)) continue;
        try {
          ses.registerPreloadScript({ type: 'frame', filePath: resolved });
          existing.add(resolved);
        } catch (err) {
          if (typeof logger === 'function') {
            logger(`registerPreloadScript 失败 (${resolved}): ${err && err.message ? err.message : String(err)}`);
          }
        }
      }
      return;
    }

    // Legacy Electron fallback: wrap setPreloads on defaultSession only
    if (typeof ses.setPreloads !== 'function' || ses.__agHubPreloadHooked) return;
    ses.__agHubPreloadHooked = true;
    const origSetPreloads = ses.setPreloads.bind(ses);
    ses.setPreloads = (list) => {
      const base = Array.isArray(list) ? list : [];
      const latestHub = getPreloadsFn();
      const merged = [];
      const seen = new Set();
      for (const p of [...base, ...latestHub]) {
        if (!p) continue;
        const norm = path.resolve(String(p));
        if (!seen.has(norm)) {
          seen.add(norm);
          merged.push(String(p));
        }
      }
      return origSetPreloads(merged);
    };
    const cur = typeof ses.getPreloads === 'function' ? ses.getPreloads() : [];
    ses.setPreloads(cur);
  };

  const attachDefaultSession = () => {
    try {
      if (electronMod.session && electronMod.session.defaultSession) {
        attachSession(electronMod.session.defaultSession);
      }
    } catch {}
  };

  const app = electronMod.app;
  if (app && typeof app.isReady === 'function' && app.isReady()) {
    attachDefaultSession();
  } else {
    attachDefaultSession();
  }

  // Only attach to defaultSession (do NOT hook session-created: scriptJail/captureWindow reject preloads on non-default partitions).
  // Prepend before app.whenReady() host handlers so preloads are registered before createWindow().
  if (app) {
    if (typeof app.prependOnceListener === 'function') {
      app.prependOnceListener('ready', attachDefaultSession);
    } else if (typeof app.once === 'function') {
      app.once('ready', attachDefaultSession);
    }
    if (typeof app.whenReady === 'function') {
      Promise.resolve(app.whenReady()).then(attachDefaultSession).catch(() => {});
    }
  }
}

function bootMainRuntime(options = {}) {
  const registry = new PluginRegistry({
    hubHome: options.hubHome,
    geminiDir: options.geminiDir
  });
  registry.ensureStorage();

  const config = registry.loadConfig();
  const state = registry.loadState();
  const electronMod = resolveElectronModule(options.electron);
  const ipcGuard = createIpcGuard(electronMod, (pluginId, level, msg) => {
    registry.appendLog(pluginId, level, msg);
  });
  const hubEvents = new EventEmitter();

  const isSafeMode =
    process.env.AG_HUB_SAFE_MODE === '1' ||
    Boolean(config.safeMode) ||
    Number(state.bootAttempts || 0) >= 3;

  if (!isSafeMode) {
    state.bootAttempts = Number(state.bootAttempts || 0) + 1;
    state.lastBootAt = new Date().toISOString();
    registry.saveState(state);
  } else {
    registry.appendLog('hub', 'warn', '当前处于安全模式，已跳过加载第三方插件');
  }

  // Register Hub control IPC channels
  const hubElectron = ipcGuard.createPluginElectronProxy('ag-hub');
  if (hubElectron && hubElectron.ipcMain) {
    hubElectron.ipcMain.handle('ag-hub:get-runtime-state', () => ({
      safeMode: isSafeMode,
      state: registry.loadState(),
      ipc: ipcGuard.getSnapshot()
    }));
    hubElectron.ipcMain.handle('ag-hub:open-manager-window', () => openManagerWindow(electronMod, registry));
    hubElectron.ipcMain.on('ag-hub:get-preload-bundle-sync', (ev) => {
      try {
        ev.returnValue = buildPreloadBundlePayload(registry);
      } catch {
        ev.returnValue = { safeMode: isSafeMode, serverInfo: null, plugins: [] };
      }
    });
    hubElectron.ipcMain.handle('ag-hub:get-preload-bundle', () => buildPreloadBundlePayload(registry));
  }

  // Register native Electron defaultSession preloads (works under sandbox: true without fs in renderer)
  attachSessionPreloadHook(
    electronMod,
    () => collectSessionPreloads(registry, isSafeMode),
    (msg) => registry.appendLog('hub', 'warn', msg)
  );

  const plugins = registry.listPlugins();
  const runtimeStatuses = {};
  const loadedPlugins = [];

  if (!options.skipRequireHook) {
    installElectronRequireHook();
    clearPluginRequireScopes();
  }

  for (const plugin of plugins) {
    if (!plugin.enabled) {
      runtimeStatuses[plugin.id] = { status: 'disabled', loadedAt: null, error: null };
      continue;
    }

    if (isSafeMode) {
      runtimeStatuses[plugin.id] = { status: 'skipped_safe_mode', loadedAt: null, error: 'Safe Mode active' };
      continue;
    }

    if (!plugin.main) {
      runtimeStatuses[plugin.id] = {
        status: 'active',
        loadedAt: new Date().toISOString(),
        error: null,
        mode: 'renderer-or-declarative'
      };
      loadedPlugins.push({ id: plugin.id, status: 'active' });
      continue;
    }

    let mainAbs;
    try {
      mainAbs = safeJoin(plugin.pluginDir, plugin.main);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      runtimeStatuses[plugin.id] = { status: 'error', loadedAt: null, error: msg };
      registry.appendLog(plugin.id, 'error', `主进程入口路径非法: ${msg}`);
      continue;
    }

    if (!isFile(mainAbs)) {
      runtimeStatuses[plugin.id] = { status: 'error', loadedAt: null, error: `入口文件不存在: ${plugin.main}` };
      registry.appendLog(plugin.id, 'error', `入口文件不存在: ${plugin.main}`);
      continue;
    }

    const proxiedElectron = ipcGuard.createPluginElectronProxy(plugin.id);
    if (!options.skipRequireHook) {
      registerPluginRequireScope(plugin.pluginDir, proxiedElectron);
    }

    const ctx = {
      pluginId: plugin.id,
      pluginDir: plugin.pluginDir,
      dataDir: plugin.dataDir,
      hubVersion: '1.1.0',
      getSettings: () => {
        const cur = registry.getPlugin(plugin.id);
        return cur ? cur.settings : {};
      },
      saveSettings: (next) => registry.updatePluginSettings(plugin.id, next),
      ipc: {
        handle: (subCh, fn) => proxiedElectron && proxiedElectron.ipcMain && proxiedElectron.ipcMain.handle(`ag-hub:${plugin.id}:${subCh}`, fn),
        on: (subCh, fn) => proxiedElectron && proxiedElectron.ipcMain && proxiedElectron.ipcMain.on(`ag-hub:${plugin.id}:${subCh}`, fn)
      },
      electron: proxiedElectron,
      events: hubEvents,
      logger: {
        info: (m) => registry.appendLog(plugin.id, 'info', m),
        warn: (m) => registry.appendLog(plugin.id, 'warn', m),
        error: (m) => registry.appendLog(plugin.id, 'error', m)
      }
    };

    try {
      // Bust Node require cache if reloading inside tests or hot-reload
      delete require.cache[require.resolve(mainAbs)];
      const mod = require(mainAbs);
      if (mod && typeof mod.activate === 'function') {
        const maybePromise = mod.activate(ctx);
        if (maybePromise && typeof maybePromise.catch === 'function') {
          maybePromise.catch((asyncErr) => {
            const errMsg = asyncErr instanceof Error ? asyncErr.message : String(asyncErr);
            const curState = registry.loadState();
            curState.runtimeStatuses[plugin.id] = { status: 'error', loadedAt: null, error: errMsg };
            registry.saveState(curState);
            registry.appendLog(plugin.id, 'error', `异步激活失败: ${errMsg}`);
          });
        }
      }
      runtimeStatuses[plugin.id] = { status: 'active', loadedAt: new Date().toISOString(), error: null };
      loadedPlugins.push({ id: plugin.id, status: 'active' });
      registry.appendLog(plugin.id, 'info', '主进程插件模块已加载');
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      ipcGuard.cleanupPlugin(plugin.id);
      runtimeStatuses[plugin.id] = { status: 'error', loadedAt: null, error: errMsg };
      loadedPlugins.push({ id: plugin.id, status: 'error', error: errMsg });
      registry.appendLog(plugin.id, 'error', `插件主进程加载异常（已隔离）: ${errMsg}`);
    }
  }

  const snap = ipcGuard.getSnapshot();
  const nextState = registry.loadState();
  nextState.runtimeStatuses = runtimeStatuses;
  nextState.runtimeConflicts = snap.collisions;
  registry.saveState(nextState);

  function markBootStable() {
    const s = registry.loadState();
    s.bootAttempts = 0;
    registry.saveState(s);
  }

  if (!isSafeMode && options.stabilityDelayMs !== 0) {
    const delay = Number(options.stabilityDelayMs || 10000);
    const t = setTimeout(markBootStable, delay);
    t.unref?.();
  }

  return {
    safeMode: isSafeMode,
    runtimeStatuses,
    loadedPlugins,
    ipcGuard,
    hubEvents,
    markBootStable
  };
}

module.exports = {
  bootMainRuntime,
  openManagerWindow,
  installElectronRequireHook,
  buildPreloadBundlePayload,
  collectSessionPreloads
};
