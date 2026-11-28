'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PluginRegistry } = require('../core/registry.cjs');
const {
  resolveAsarPaths,
  applyHubToAsar,
  applyStagedAsar,
  getDaemonStatus,
  requestApplyAndRelaunch,
  checkAndProtect
} = require('../core/guardian.cjs');
const { inspectBootstrapStatus } = require('../core/bootstrap_templates.cjs');
const { writeJsonAtomic, isFile, isDir } = require('../core/paths.cjs');

const BIND_HOST = '127.0.0.1';
const DEFAULT_PORT = 18923;
const MAX_JSON_BODY_BYTES = 75 * 1024 * 1024; // accommodates 50 MiB base64 ZIP

const FALLBACK_PRELOAD_JS = `(function() {
  const params = new URLSearchParams(window.location.search);
  const boot = window.__SIDECAR_BOOT__ || {};
  const token = params.get('token') || boot.token || '';
  window.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'theme-change') {
      const vars = (event.data.payload && event.data.payload.cssVariables) || {};
      for (const [k, v] of Object.entries(vars)) {
        document.documentElement.style.setProperty(k, v);
      }
    }
  });
  window.sidecar = {
    token,
    fetch(url, options = {}) {
      const headers = new Headers(options.headers || {});
      if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      if (token) headers.set('X-Sidecar-Token', token);
      return fetch(url, { ...options, headers });
    }
  };
})();`;

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_JSON_BODY_BYTES) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

class HubSidecarServer {
  constructor(options = {}) {
    this.options = options;
    this.registry = new PluginRegistry({
      hubHome: options.hubHome,
      geminiDir: options.geminiDir
    });
    this.installDir = options.installDir || process.env.ANTIGRAVITY_INSTALL_DIR || undefined;
    this.repoRoot = options.repoRoot || path.resolve(__dirname, '../..');
    this.examplesDir = options.examplesDir || this.detectExamplesDir();
    this.uiHtmlPath = options.uiHtmlPath || path.join(__dirname, 'ui.html');

    const envPort = parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || '', 10);
    this.port = options.port !== undefined
      ? options.port
      : (Number.isFinite(envPort) ? envPort : DEFAULT_PORT);

    const envToken =
      process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ??
      process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN ??
      process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN;
    this.token = options.token !== undefined
      ? options.token
      : (envToken !== undefined ? envToken : crypto.randomBytes(24).toString('hex'));

    this.server = null;
    this.guardianTimer = null;
  }

  detectExamplesDir() {
    const candidates = [
      path.join(__dirname, 'examples'),
      path.join(__dirname, '..', '..', 'examples')
    ];
    for (const c of candidates) {
      if (isDir(c)) return c;
    }
    return null;
  }

  validateToken(req, urlObj) {
    if (!this.token) return true;
    const headerTok = req.headers['x-sidecar-token'];
    const queryTok = urlObj.searchParams.get('token');
    return headerTok === this.token || queryTok === this.token;
  }

  getBootHtml(req, urlObj) {
    const rawHtml = fs.readFileSync(this.uiHtmlPath, 'utf-8');
    const reqToken =
      urlObj.searchParams.get('token')?.trim() ||
      (typeof req.headers['x-sidecar-token'] === 'string' ? req.headers['x-sidecar-token'].trim() : '') ||
      this.token;
    const bootTag = `<script>window.__SIDECAR_BOOT__=${JSON.stringify({
      token: reqToken,
      port: this.port,
      hubHome: this.registry.layout.hubHome
    })};</script>`;
    if (rawHtml.includes('</head>')) {
      return rawHtml.replace('</head>', `${bootTag}\n</head>`);
    }
    return `${bootTag}\n${rawHtml}`;
  }

  getExamplesList() {
    if (!this.examplesDir || !isDir(this.examplesDir)) return [];
    const entries = fs.readdirSync(this.examplesDir, { withFileTypes: true });
    return entries
      .filter((d) => d.isDirectory())
      .map((d) => {
        const dirPath = path.join(this.examplesDir, d.name);
        const manifest = fs.existsSync(path.join(dirPath, 'ag-hub-plugin.json'))
          ? JSON.parse(fs.readFileSync(path.join(dirPath, 'ag-hub-plugin.json'), 'utf-8'))
          : { id: d.name, name: d.name };
        return {
          id: manifest.id || d.name,
          name: manifest.displayName || manifest.name || d.name,
          description: manifest.description || '',
          path: dirPath
        };
      });
  }

  buildStatusSnapshot() {
    const config = this.registry.loadConfig();
    const state = this.registry.loadState();
    const plugins = this.registry.listPlugins();
    const conflicts = this.registry.getConflictReport();
    const { resourcesDir, asarPath, stagedPath } = resolveAsarPaths({ installDir: this.installDir });
    const asarStatus = asarPath ? inspectBootstrapStatus(asarPath) : { exists: false, valid: false };

    let vanillaBackups = [];
    if (isDir(this.registry.layout.backupsDir)) {
      vanillaBackups = fs.readdirSync(this.registry.layout.backupsDir)
        .filter((f) => f.startsWith('app.asar.vanilla.') && f.endsWith('.bak'))
        .sort()
        .reverse();
    }

    return {
      hubVersion: '1.1.0',
      hubHome: this.registry.layout.hubHome,
      geminiHubPluginDir: this.registry.layout.geminiHubPluginDir,
      safeMode: Boolean(config.safeMode) || Number(state.bootAttempts || 0) >= 3,
      bootAttempts: Number(state.bootAttempts || 0),
      guardian: config.guardian,
      resourcesDir,
      asarStatus,
      hasStagedPatch: Boolean(stagedPath && isFile(stagedPath)),
      stagedPatch: state.stagedPatch,
      daemonStatus: getDaemonStatus(this.registry.layout.hubHome),
      latestVanillaBackup: state.latestVanillaBackup,
      vanillaBackups,
      updateHistory: state.updateHistory || [],
      pluginSummary: {
        total: plugins.length,
        enabled: plugins.filter((p) => p.enabled).length,
        errors: plugins.filter((p) => p.runtimeStatus === 'error').length
      },
      conflictsSummary: {
        errorCount: conflicts.errorCount,
        warningCount: conflicts.warningCount,
        runtimeCollisionCount: (state.runtimeConflicts || []).length
      },
      examples: this.getExamplesList()
    };
  }

  async handleRequest(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Sidecar-Token');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(req.url || '/', `http://${BIND_HOST}:${this.port || DEFAULT_PORT}`);
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true, pid: process.pid, port: this.port });
      return;
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/ui.html')) {
      const html = this.getBootHtml(req, urlObj);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && pathname === '/preload.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(FALLBACK_PRELOAD_JS);
      return;
    }

    if (pathname.startsWith('/api/') && !this.validateToken(req, urlObj)) {
      sendJson(res, 401, { error: 'Unauthorized: invalid sidecar token' });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/status') {
      sendJson(res, 200, this.buildStatusSnapshot());
      return;
    }

    if (req.method === 'GET' && pathname === '/api/plugins') {
      sendJson(res, 200, { plugins: this.registry.listPlugins() });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/conflicts') {
      const staticReport = this.registry.getConflictReport();
      const state = this.registry.loadState();
      sendJson(res, 200, {
        ...staticReport,
        runtimeCollisions: state.runtimeConflicts || []
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/logs') {
      const pluginId = urlObj.searchParams.get('pluginId') || undefined;
      const limit = parseInt(urlObj.searchParams.get('limit') || '200', 10);
      sendJson(res, 200, { logs: this.registry.readLogs({ pluginId, limit }) });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/plugins/preview') {
      const body = await readJsonBody(req);
      if (body.base64) {
        const buf = Buffer.from(String(body.base64), 'base64');
        sendJson(res, 200, this.registry.previewFromZipBuffer(buf, body.filename || 'plugin.zip'));
        return;
      }
      if (body.path) {
        sendJson(res, 200, this.registry.previewFromFolder(String(body.path)));
        return;
      }
      sendJson(res, 400, { error: '请提供 path 或 base64 参数' });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/plugins/install-local') {
      const body = await readJsonBody(req);
      if (!body.path) {
        sendJson(res, 400, { error: '缺少本地插件文件夹路径 path' });
        return;
      }
      const resInstall = this.registry.installFromFolder(String(body.path), {
        force: Boolean(body.force),
        source: `local:${body.path}`
      });
      sendJson(res, 200, resInstall);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/plugins/install-zip') {
      const body = await readJsonBody(req);
      if (!body.base64) {
        sendJson(res, 400, { error: '缺少 ZIP 文件 base64 数据' });
        return;
      }
      const zipBuf = Buffer.from(String(body.base64), 'base64');
      const resInstall = this.registry.installFromZipBuffer(zipBuf, body.filename || 'plugin.zip', {
        force: Boolean(body.force)
      });
      sendJson(res, 200, resInstall);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/plugins/install-url') {
      const body = await readJsonBody(req);
      if (!body.url) {
        sendJson(res, 400, { error: '缺少插件下载地址 url' });
        return;
      }
      const resInstall = await this.registry.installFromUrl(String(body.url), {
        force: Boolean(body.force)
      });
      sendJson(res, 200, resInstall);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/plugins/reorder') {
      const body = await readJsonBody(req);
      const plugins = this.registry.reorderPlugins(body.order);
      sendJson(res, 200, { plugins });
      return;
    }

    const toggleMatch = pathname.match(/^\/api\/plugins\/([^/]+)\/toggle$/);
    if (req.method === 'POST' && toggleMatch) {
      const id = decodeURIComponent(toggleMatch[1]);
      const body = await readJsonBody(req);
      const plugin = this.registry.setEnabled(id, Boolean(body.enabled));
      sendJson(res, 200, { plugin, requiresRestart: !plugin.hotReloadable });
      return;
    }

    const settingsMatch = pathname.match(/^\/api\/plugins\/([^/]+)\/settings$/);
    if (req.method === 'POST' && settingsMatch) {
      const id = decodeURIComponent(settingsMatch[1]);
      const body = await readJsonBody(req);
      const plugin = this.registry.updatePluginSettings(id, body.settings || {});
      sendJson(res, 200, { plugin });
      return;
    }

    const deleteMatch = pathname.match(/^\/api\/plugins\/([^/]+)$/);
    if (req.method === 'DELETE' && deleteMatch) {
      const id = decodeURIComponent(deleteMatch[1]);
      const purgeData = urlObj.searchParams.get('purgeData') === 'true';
      const out = this.registry.uninstallPlugin(id, { purgeData });
      sendJson(res, 200, out);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/core/check') {
      const checkRes = checkAndProtect({
        registry: this.registry,
        installDir: this.installDir,
        repoRoot: this.repoRoot,
        noSpawnExitHelper: this.options.noSpawnExitHelper
      });
      sendJson(res, 200, checkRes);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/core/patch') {
      const patchRes = applyHubToAsar({
        registry: this.registry,
        installDir: this.installDir,
        repoRoot: this.repoRoot
      });
      sendJson(res, 200, patchRes);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/core/apply-staged') {
      const applyRes = applyStagedAsar({
        registry: this.registry,
        installDir: this.installDir
      });
      sendJson(res, 200, applyRes);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/core/apply-and-relaunch') {
      const resLaunch = requestApplyAndRelaunch({
        registry: this.registry,
        installDir: this.installDir,
        repoRoot: this.repoRoot
      });
      sendJson(res, 200, {
        ...resLaunch,
        message: '守护进程将在 1 秒内关闭 Antigravity、应用补丁并自动重启'
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/core/guardian') {
      const body = await readJsonBody(req);
      const guardian = this.registry.updateGuardianConfig(body);
      sendJson(res, 200, { guardian });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/core/safe-mode') {
      const body = await readJsonBody(req);
      const config = this.registry.setSafeMode(Boolean(body.enabled));
      sendJson(res, 200, { safeMode: config.safeMode });
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  }

  start() {
    if (this.server) return Promise.resolve(this.server);
    this.registry.ensureStorage();

    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        this.handleRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            const status = err && err.code === 'CONFLICT_DETECTED' ? 409 : 400;
            sendJson(res, status, {
              error: err instanceof Error ? err.message : String(err),
              code: err && err.code ? err.code : undefined,
              conflicts: err && err.conflicts ? err.conflicts : undefined
            });
          }
        });
      });

      srv.on('error', reject);
      srv.listen(this.port, BIND_HOST, () => {
        this.server = srv;
        const addr = srv.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
        }
        try {
          writeJsonAtomic(this.registry.layout.runtimeServerPath, {
            host: BIND_HOST,
            port: this.port,
            token: this.token || null,
            pid: process.pid
          }, 0o600);
        } catch {}

        if (!this.options.disableAutoGuardian) {
          const initialTimer = setTimeout(() => {
            try {
              checkAndProtect({
                registry: this.registry,
                installDir: this.installDir,
                repoRoot: this.repoRoot,
                noSpawnExitHelper: this.options.noSpawnExitHelper
              });
            } catch {}
          }, 800);
          initialTimer.unref?.();

          const intervalSec = Math.max(15, Number(this.registry.loadConfig().guardian.checkIntervalSec || 60));
          this.guardianTimer = setInterval(() => {
            try {
              checkAndProtect({
                registry: this.registry,
                installDir: this.installDir,
                repoRoot: this.repoRoot,
                noSpawnExitHelper: this.options.noSpawnExitHelper
              });
            } catch {}
          }, intervalSec * 1000);
          this.guardianTimer.unref?.();
        }

        resolve(srv);
      });
    });
  }

  async stop() {
    if (this.guardianTimer) {
      clearInterval(this.guardianTimer);
      this.guardianTimer = null;
    }
    try {
      const ptr = JSON.parse(fs.readFileSync(this.registry.layout.runtimeServerPath, 'utf-8'));
      if (ptr && ptr.pid === process.pid) {
        fs.rmSync(this.registry.layout.runtimeServerPath, { force: true });
      }
    } catch {}
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
  }
}

if (require.main === module) {
  const srv = new HubSidecarServer();
  srv.start().catch((err) => {
    console.error('[ag-plugin-hub] Sidecar startup failed:', err);
    process.exit(1);
  });
  const shutdown = () => srv.stop().finally(() => process.exit(0));
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

module.exports = {
  HubSidecarServer
};
