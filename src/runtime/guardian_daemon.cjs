'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const {
  isFile,
  isDir,
  readJsonSafe,
  writeJsonAtomic,
  findAntigravityExecutable
} = require('../core/paths.cjs');
const { inspectBootstrapStatus } = require('../core/bootstrap_templates.cjs');
const { PluginRegistry } = require('../core/registry.cjs');
const {
  resolveAsarPaths,
  applyStagedAsar,
  checkAndProtect
} = require('../core/guardian.cjs');

function parseArgs(argv) {
  const out = { once: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--hub-home') out.hubHome = argv[++i];
    else if (a === '--install-dir') out.installDir = argv[++i];
    else if (a === '--once') out.once = true;
  }
  return out;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isAntigravityRunning() {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq Antigravity.exe', '/NH'], {
        encoding: 'utf-8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      return out.toLowerCase().includes('antigravity.exe');
    }
    execFileSync('pgrep', ['-f', 'Antigravity'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function killAntigravity() {
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/F', '/IM', 'Antigravity.exe'], { stdio: 'ignore', windowsHide: true });
    } else {
      execFileSync('pkill', ['-f', 'Antigravity'], { stdio: 'ignore' });
    }
  } catch {}
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isLockError(err) {
  return Boolean(err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES'));
}

async function runDaemon() {
  const args = parseArgs(process.argv.slice(2));
  const registry = new PluginRegistry({ hubHome: args.hubHome });
  registry.ensureStorage();

  const daemonLockPath = path.join(registry.layout.hubHome, 'daemon.lock');
  const relaunchReqPath = path.join(registry.layout.hubHome, 'relaunch_request.json');

  if (!args.once) {
    const existing = readJsonSafe(daemonLockPath, null);
    if (existing && existing.pid && existing.pid !== process.pid && isPidAlive(existing.pid)) {
      return;
    }
    writeJsonAtomic(daemonLockPath, {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      installDir: args.installDir || null
    });
  }

  const cleanupLock = () => {
    if (args.once) return;
    try {
      const cur = readJsonSafe(daemonLockPath, null);
      if (cur && cur.pid === process.pid) {
        fs.rmSync(daemonLockPath, { force: true });
      }
    } catch {}
  };

  let busy = false;
  let lastPendingLogTs = 0;
  let lastHealthyStat = null;

  async function processCycle() {
    if (busy) return;
    busy = true;
    try {
      const { resourcesDir, asarPath, stagedPath } = resolveAsarPaths({ installDir: args.installDir });
      if (!resourcesDir || !asarPath) return;

      // Case A: Explicit one-click Apply & Relaunch request from UI
      if (isFile(relaunchReqPath)) {
        lastHealthyStat = null;
        const reqData = readJsonSafe(relaunchReqPath, null);
        try { fs.rmSync(relaunchReqPath, { force: true }); } catch {}
        if (reqData && Date.now() - Number(reqData.ts || 0) < 60 * 1000) {
          registry.appendLog('guardian', 'info', '收到一键应用并重启 Antigravity 请求');
          killAntigravity();
          const waitEnd = Date.now() + 15000;
          while (isAntigravityRunning() && Date.now() < waitEnd) {
            await sleep(300);
          }
          await sleep(500);

          let applied = false;
          for (let i = 0; i < 15; i++) {
            try {
              if (stagedPath && isFile(stagedPath)) {
                const res = applyStagedAsar({ registry, installDir: resourcesDir });
                if (res.status === 'applied' || res.status === 'already_patched') { applied = true; break; }
                if (res.status === 'stale_discarded') {
                  const rep = checkAndProtect({ registry, installDir: resourcesDir, noSpawnExitHelper: true });
                  if (rep.state === 'healthy' || rep.state === 'repaired') { applied = true; break; }
                }
              } else {
                const res = checkAndProtect({ registry, installDir: resourcesDir, noSpawnExitHelper: true });
                if (res.state === 'healthy' || res.state === 'repaired') { applied = true; break; }
              }
            } catch (err) {
              if (!isLockError(err)) {
                registry.appendLog('guardian', 'error', `一键应用补丁失败: ${err.message}`);
                break;
              }
            }
            await sleep(250);
          }

          const exe = findAntigravityExecutable(resourcesDir);
          if (exe && isFile(exe)) {
            const child = spawn(exe, [], { detached: true, stdio: 'ignore' });
            child.unref();
            registry.appendLog('guardian', 'info', `已重启 Antigravity (applied=${applied})`);
          }
          return;
        }
      }

      // Case B: Pending staged ASAR -> swap as soon as Antigravity releases the file lock
      if (stagedPath && isFile(stagedPath)) {
        lastHealthyStat = null;
        let staleDiscarded = false;
        const running = isAntigravityRunning();
        const maxAttempts = running ? 1 : 8;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          try {
            const res = applyStagedAsar({ registry, installDir: resourcesDir });
            if (res.status === 'applied' || res.status === 'already_patched') {
              return;
            }
            if (res.status === 'stale_discarded') {
              staleDiscarded = true;
              break;
            }
          } catch (err) {
            if (!isLockError(err)) {
              const now = Date.now();
              if (now - lastPendingLogTs > 30000) {
                lastPendingLogTs = now;
                registry.appendLog('guardian', 'error', `应用暂存补丁异常: ${err.message}`);
              }
              break;
            }
          }
          if (!running) await sleep(200);
        }
        if (!staleDiscarded) return;
      }

      // Case C: Check if app.asar was overwritten by an Antigravity update (stat cache -> 0% idle disk I/O)
      if (isFile(asarPath)) {
        let stat;
        try { stat = fs.statSync(asarPath); } catch {}
        if (
          stat &&
          lastHealthyStat &&
          lastHealthyStat.asarPath === asarPath &&
          lastHealthyStat.mtimeMs === stat.mtimeMs &&
          lastHealthyStat.size === stat.size
        ) {
          return;
        }

        const status = inspectBootstrapStatus(asarPath);
        const expectPreload = Boolean(status.preloadEntry);
        if (status.valid && status.mainPatched && (!expectPreload || status.preloadPatched)) {
          if (stat) {
            lastHealthyStat = { asarPath, mtimeMs: stat.mtimeMs, size: stat.size };
          }
          return;
        }
        lastHealthyStat = null;
        if (status.valid) {
          checkAndProtect({
            registry,
            hubHome: registry.layout.hubHome,
            installDir: resourcesDir,
            noSpawnExitHelper: true
          });
        }
      }
    } catch (err) {
      registry.appendLog('guardian', 'error', `守护循环异常: ${err && err.message ? err.message : String(err)}`);
    } finally {
      busy = false;
    }
  }

  await processCycle();
  if (args.once) return;

  let watchDebounce = null;
  const { resourcesDir } = resolveAsarPaths({ installDir: args.installDir });
  if (resourcesDir && isDir(resourcesDir)) {
    try {
      const watcher = fs.watch(resourcesDir, { persistent: false }, () => {
        lastHealthyStat = null;
        if (watchDebounce) clearTimeout(watchDebounce);
        watchDebounce = setTimeout(() => { void processCycle(); }, 250);
      });
      watcher.unref?.();
    } catch {}
  }

  const timer = setInterval(() => { void processCycle(); }, 1500);
  process.once('SIGINT', () => { clearInterval(timer); cleanupLock(); process.exit(0); });
  process.once('SIGTERM', () => { clearInterval(timer); cleanupLock(); process.exit(0); });
  process.once('exit', cleanupLock);
}

if (require.main === module) {
  runDaemon().catch(() => process.exit(1));
}

module.exports = {
  runDaemon
};
