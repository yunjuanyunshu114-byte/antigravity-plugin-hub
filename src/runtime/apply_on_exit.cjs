'use strict';

const fs = require('node:fs');
const { execFileSync, spawn } = require('node:child_process');
const { applyStagedAsar } = require('../core/guardian.cjs');
const { PluginRegistry } = require('../core/registry.cjs');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--watch-pid') out.watchPid = parseInt(argv[++i], 10);
    else if (a === '--watch-process') out.watchProcess = argv[++i];
    else if (a === '--hub-home') out.hubHome = argv[++i];
    else if (a === '--install-dir') out.installDir = argv[++i];
    else if (a === '--relaunch-exe') out.relaunchExe = argv[++i];
  }
  return out;
}

function isProcessNameRunning(imageName) {
  if (!imageName) return false;
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${imageName}`, '/NH'], {
        encoding: 'utf-8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      return out.toLowerCase().includes(imageName.toLowerCase());
    }
    execFileSync('pgrep', ['-f', imageName], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const registry = new PluginRegistry({ hubHome: args.hubHome });

  const deadline = Date.now() + 24 * 60 * 60 * 1000;
  if (args.watchProcess) {
    while (isProcessNameRunning(args.watchProcess) && Date.now() < deadline) {
      await sleep(1500);
    }
    await sleep(600);
  } else if (args.watchPid) {
    while (isAlive(args.watchPid) && Date.now() < deadline) {
      await sleep(400);
    }
    await sleep(300);
  }

  let lastErr = null;
  let applied = false;
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      const res = applyStagedAsar({
        registry,
        hubHome: args.hubHome,
        installDir: args.installDir || undefined
      });
      if (res.status === 'applied' || res.status === 'no_staged') {
        applied = true;
        break;
      }
    } catch (err) {
      lastErr = err;
    }
    await sleep(250);
  }

  if (!applied && lastErr) {
    registry.appendLog('guardian', 'error', `退出自动恢复补丁失败: ${lastErr.message}`);
  }

  try { fs.rmSync(registry.layout.guardianLockPath, { force: true }); } catch {}

  if (applied && args.relaunchExe && fs.existsSync(args.relaunchExe)) {
    try {
      const child = spawn(args.relaunchExe, [], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false
      });
      child.unref();
    } catch {}
  }
}

main().catch(() => process.exit(1));
