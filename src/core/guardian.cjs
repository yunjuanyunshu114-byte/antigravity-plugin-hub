'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const {
  ensureDir,
  isDir,
  isFile,
  readJsonSafe,
  writeJsonAtomic,
  copyDirRecursive,
  detectAntigravityResourcesDir,
  findAntigravityExecutable
} = require('./paths.cjs');
const {
  detectEntryPoints,
  patchAsar,
  sha256File,
  readAsarHeader
} = require('./asar.cjs');
const {
  MAIN_BEGIN,
  MAIN_END,
  PRELOAD_BEGIN,
  PRELOAD_END,
  stripBlock,
  injectBlock,
  buildMainBootstrap,
  buildPreloadBootstrap,
  inspectBootstrapStatus
} = require('./bootstrap_templates.cjs');
const { dryRunStaticPatches } = require('./conflict_analyzer.cjs');
const { PluginRegistry } = require('./registry.cjs');

const GUARDIAN_TASK_NAME = 'AntigravityPluginHubGuardian';

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function replaceFileAtomicOrFallback(srcPath, dstPath) {
  try {
    fs.renameSync(srcPath, dstPath);
    return;
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      const tmpInSameDir = `${dstPath}.swap.${process.pid}.${Date.now()}`;
      fs.copyFileSync(srcPath, tmpInSameDir);
      try {
        fs.renameSync(tmpInSameDir, dstPath);
        try { fs.rmSync(srcPath, { force: true }); } catch {}
        return;
      } catch (innerErr) {
        try { fs.rmSync(tmpInSameDir, { force: true }); } catch {}
        throw innerErr;
      }
    }
    throw err;
  }
}

function isLockError(err) {
  return Boolean(err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES'));
}

function syncRuntimeFiles(repoRoot, hubHome) {
  const runtimeDir = path.join(hubHome, 'runtime');
  ensureDir(runtimeDir);

  const srcCore = path.join(repoRoot, 'src', 'core');
  const srcRuntime = path.join(repoRoot, 'src', 'runtime');
  if (isDir(srcCore)) {
    copyDirRecursive(srcCore, path.join(runtimeDir, 'core'));
  }
  if (isDir(srcRuntime)) {
    copyDirRecursive(srcRuntime, path.join(runtimeDir, 'runtime'));
  }

  // Write top-level entry shims inside <hubHome>/runtime/ so relative requires in core/ and runtime/ stay identical.
  // EXCEPTION: preload_sandbox.cjs MUST be a direct self-contained copy because Electron sandbox:true forbids relative file require().
  const sandboxSrc = path.join(srcRuntime, 'preload_sandbox.cjs');
  if (isFile(sandboxSrc)) {
    fs.copyFileSync(sandboxSrc, path.join(runtimeDir, 'preload_sandbox.cjs'));
  }

  const shims = {
    'main_runtime.cjs': `'use strict';\nmodule.exports = require('./runtime/main_runtime.cjs');\n`,
    'preload_runtime.cjs': `'use strict';\nmodule.exports = require('./runtime/preload_runtime.cjs');\n`,
    'apply_on_exit.cjs': `'use strict';\nrequire('./runtime/apply_on_exit.cjs');\n`,
    'guardian_cli.cjs': `'use strict';\nrequire('./runtime/guardian_cli.cjs');\n`,
    'guardian_daemon.cjs': `'use strict';\nrequire('./runtime/guardian_daemon.cjs').runDaemon().catch(() => process.exit(1));\n`
  };
  for (const [name, content] of Object.entries(shims)) {
    if (isFile(path.join(runtimeDir, 'runtime', name))) {
      fs.writeFileSync(path.join(runtimeDir, name), content, 'utf-8');
    }
  }

  if (process.platform === 'win32') {
    const daemonEntry = path.join(runtimeDir, 'guardian_daemon.cjs');
    const vbsPath = path.join(runtimeDir, 'start_guardian_hidden.vbs');
    const vbsCmd = `\"\"${process.execPath}\"\" \"\"${daemonEntry}\"\" --hub-home \"\"${hubHome}\"\"`;
    const vbs = `Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run "${vbsCmd}", 0, False\r\n`;
    fs.writeFileSync(vbsPath, vbs, 'utf-8');
  }
  return runtimeDir;
}

function backupVanillaAsar(asarPath, registry) {
  if (!isFile(asarPath)) return null;
  const status = inspectBootstrapStatus(asarPath);
  if (!status.valid) return null;
  if (status.mainPatched || status.preloadPatched) {
    return registry.loadState().latestVanillaBackup || null;
  }

  const sha = status.asarSha256 || sha256File(asarPath);
  const shortSha = sha.slice(0, 12);
  const backupName = `app.asar.vanilla.${shortSha}.bak`;
  const backupPath = path.join(registry.layout.backupsDir, backupName);
  ensureDir(registry.layout.backupsDir);
  if (!isFile(backupPath)) {
    fs.copyFileSync(asarPath, backupPath);
  }

  const state = registry.loadState();
  const prevSha = state.latestVanillaBackup && state.latestVanillaBackup.sha256;
  const backupInfo = {
    path: backupPath,
    sha256: sha,
    backedUpAt: new Date().toISOString(),
    patchedSha256: null
  };
  state.latestVanillaBackup = backupInfo;
  if (prevSha && prevSha !== sha) {
    state.updateHistory.unshift({
      ts: new Date().toISOString(),
      previousVanillaSha: prevSha,
      newVanillaSha: sha
    });
    state.updateHistory = state.updateHistory.slice(0, 30);
  }
  registry.saveState(state);

  // Prune old vanilla backups, keeping the 3 most recent (always retaining backupPath)
  try {
    const bakFiles = fs.readdirSync(registry.layout.backupsDir)
      .filter((f) => f.startsWith('app.asar.vanilla.') && f.endsWith('.bak'))
      .map((f) => {
        const full = path.join(registry.layout.backupsDir, f);
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(full).mtimeMs; } catch {}
        return { full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = 3; i < bakFiles.length; i++) {
      if (path.resolve(bakFiles[i].full) !== path.resolve(backupPath)) {
        try { fs.rmSync(bakFiles[i].full, { force: true }); } catch {}
      }
    }
  } catch {}

  return backupInfo;
}

function resolveAsarPaths(options = {}) {
  const resourcesDir = detectAntigravityResourcesDir(options.installDir);
  if (!resourcesDir) {
    return { resourcesDir: null, asarPath: null, stagedPath: null };
  }
  return {
    resourcesDir,
    asarPath: path.join(resourcesDir, 'app.asar'),
    stagedPath: path.join(resourcesDir, 'app.asar.hub-staged')
  };
}

function applyHubToAsar(options = {}) {
  const registry = options.registry || new PluginRegistry(options);
  registry.ensureStorage();

  if (options.repoRoot) {
    syncRuntimeFiles(options.repoRoot, registry.layout.hubHome);
  }

  const { resourcesDir, asarPath, stagedPath } = resolveAsarPaths(options);
  if (!asarPath || !isFile(asarPath)) {
    throw new Error(`未找到 Antigravity app.asar（可通过 --install-dir 指定 resources 目录）`);
  }

  const currentStatus = inspectBootstrapStatus(asarPath);
  if (!currentStatus.valid) {
    throw new Error(`当前 app.asar 解析失败: ${currentStatus.error || '未知错误'}`);
  }

  let baseAsar = asarPath;
  if (options.baseAsarPath) {
    if (!isFile(options.baseAsarPath)) {
      throw new Error(`指定的基准 ASAR 不存在: ${options.baseAsarPath}`);
    }
    const baseStatus = inspectBootstrapStatus(options.baseAsarPath);
    if (!baseStatus.valid) {
      throw new Error(`指定的基准 ASAR 无法解析: ${baseStatus.error || '未知错误'}`);
    }
    if (!baseStatus.mainPatched && !baseStatus.preloadPatched) {
      backupVanillaAsar(options.baseAsarPath, registry);
    }
    baseAsar = options.baseAsarPath;
  } else {
    // Always capture a vanilla backup if current asar is unpatched
    if (!currentStatus.mainPatched && !currentStatus.preloadPatched) {
      backupVanillaAsar(asarPath, registry);
    }

    const state = registry.loadState();
    const vanilla = state.latestVanillaBackup;

    // Use vanilla backup as base if it exists and matches the previously patched hash (lossless static patch toggling)
    if (
      vanilla &&
      vanilla.path &&
      isFile(vanilla.path) &&
      (vanilla.patchedSha256 === currentStatus.asarSha256 || (!currentStatus.mainPatched && vanilla.sha256 === currentStatus.asarSha256))
    ) {
      baseAsar = vanilla.path;
    }
  }

  const enabledPlugins = registry.listPlugins().filter((p) => p.enabled !== false);
  const enabledStaticPlugins = enabledPlugins.filter(
    (p) => Array.isArray(p.staticPatches) && p.staticPatches.length > 0
  );

  const dryRun = dryRunStaticPatches(baseAsar, enabledStaticPlugins);
  if (!dryRun.ok) {
    const errMsgs = dryRun.issues.filter((i) => i.severity === 'error').map((i) => i.message).join('；');
    throw new Error(`静态补丁干跑校验失败：${errMsgs}`);
  }

  const entries = detectEntryPoints(baseAsar);
  if (!entries.mainEntry) {
    throw new Error('无法定位 app.asar 主进程入口文件 (package.json main / dist/main.js)');
  }

  const transforms = new Map(dryRun.transforms);
  const mainStub = buildMainBootstrap({ hubHome: registry.layout.hubHome });
  const preloadStub = buildPreloadBootstrap({ hubHome: registry.layout.hubHome });

  const prevMainFn = transforms.get(entries.mainEntry);
  transforms.set(entries.mainEntry, (buf, rel) => {
    const input = prevMainFn ? prevMainFn(buf, rel) : buf;
    return Buffer.from(injectBlock(input.toString('utf-8'), MAIN_BEGIN, MAIN_END, mainStub), 'utf-8');
  });

  if (entries.preloadEntry) {
    const prevPreloadFn = transforms.get(entries.preloadEntry);
    transforms.set(entries.preloadEntry, (buf, rel) => {
      const input = prevPreloadFn ? prevPreloadFn(buf, rel) : buf;
      return Buffer.from(injectBlock(input.toString('utf-8'), PRELOAD_BEGIN, PRELOAD_END, preloadStub), 'utf-8');
    });
  }

  const tmpOut = path.join(registry.layout.backupsDir, `app.asar.build.${process.pid}.${Date.now()}.tmp`);
  let buildRes;
  try {
    buildRes = patchAsar(baseAsar, tmpOut, transforms);
  } catch (err) {
    try { fs.rmSync(tmpOut, { force: true }); } catch {}
    throw err;
  }

  // If the live app.asar is already byte-identical to what we just built, do not replace or stage needlessly
  if (buildRes.outputSha256 === currentStatus.asarSha256) {
    try { fs.rmSync(tmpOut, { force: true }); } catch {}
    try { fs.rmSync(stagedPath, { force: true }); } catch {}
    const nextState = registry.loadState();
    nextState.lastVerifiedSha256 = buildRes.outputSha256;
    nextState.stagedPatch = null;
    if (nextState.latestVanillaBackup && baseAsar === nextState.latestVanillaBackup.path) {
      nextState.latestVanillaBackup.patchedSha256 = buildRes.outputSha256;
    }
    registry.saveState(nextState);
    return {
      status: 'already_up_to_date',
      asarPath,
      resourcesDir,
      outputSha256: buildRes.outputSha256,
      mainEntry: entries.mainEntry,
      preloadEntry: entries.preloadEntry,
      staticPatchesApplied: dryRun.applied
    };
  }

  try {
    replaceFileAtomicOrFallback(tmpOut, asarPath);
    try { fs.rmSync(stagedPath, { force: true }); } catch {}

    const nextState = registry.loadState();
    nextState.lastVerifiedSha256 = buildRes.outputSha256;
    nextState.stagedPatch = null;
    if (nextState.latestVanillaBackup && baseAsar === nextState.latestVanillaBackup.path) {
      nextState.latestVanillaBackup.patchedSha256 = buildRes.outputSha256;
    }
    registry.saveState(nextState);
    registry.appendLog('guardian', 'info', `已应用 Hub 核心引导层到 ${asarPath}`);

    return {
      status: 'applied',
      asarPath,
      resourcesDir,
      outputSha256: buildRes.outputSha256,
      mainEntry: entries.mainEntry,
      preloadEntry: entries.preloadEntry,
      staticPatchesApplied: dryRun.applied
    };
  } catch (err) {
    if (!isLockError(err)) {
      try { fs.rmSync(tmpOut, { force: true }); } catch {}
      throw err;
    }

    // Target app.asar is locked by running Antigravity -> stage verified ASAR
    replaceFileAtomicOrFallback(tmpOut, stagedPath);
    const nextState = registry.loadState();
    nextState.stagedPatch = {
      stagedPath,
      stagedSha256: buildRes.outputSha256,
      targetAsarPath: asarPath,
      targetBaseSha256: currentStatus.asarSha256,
      createdAt: new Date().toISOString()
    };
    registry.saveState(nextState);
    registry.appendLog('guardian', 'warn', `app.asar 正在被占用，已暂存通过校验的补丁到 ${stagedPath}`);

    return {
      status: 'staged',
      asarPath,
      stagedPath,
      resourcesDir,
      stagedSha256: buildRes.outputSha256,
      mainEntry: entries.mainEntry,
      preloadEntry: entries.preloadEntry,
      staticPatchesApplied: dryRun.applied
    };
  }
}

function applyStagedAsar(options = {}) {
  const registry = options.registry || new PluginRegistry(options);
  const { resourcesDir, asarPath, stagedPath } = resolveAsarPaths(options);
  if (!stagedPath || !isFile(stagedPath)) {
    return { status: 'no_staged', message: '没有待应用的暂存补丁' };
  }

  readAsarHeader(stagedPath);
  const actualSha = sha256File(stagedPath);
  const state = registry.loadState();
  if (state.stagedPatch && state.stagedPatch.stagedSha256 && state.stagedPatch.stagedSha256 !== actualSha) {
    throw new Error('暂存 ASAR 校验哈希不匹配，已拒绝应用');
  }

  // Anti-downgrade guard: verify live app.asar still matches the base version the staged patch was built for
  if (state.stagedPatch && state.stagedPatch.targetBaseSha256 && isFile(asarPath)) {
    const liveSha = sha256File(asarPath);
    if (liveSha !== state.stagedPatch.targetBaseSha256) {
      const liveStatus = inspectBootstrapStatus(asarPath);
      try { fs.rmSync(stagedPath, { force: true }); } catch {}
      state.stagedPatch = null;
      registry.saveState(state);
      if (liveStatus.valid && liveStatus.mainPatched && (!liveStatus.preloadEntry || liveStatus.preloadPatched)) {
        registry.appendLog('guardian', 'info', '当前 app.asar 已挂载最新引导层，已清理过期暂存包');
        return { status: 'already_patched', asarPath, resourcesDir };
      }
      registry.appendLog('guardian', 'warn', '检测到 app.asar 已更新为新版本，已丢弃旧版暂存补丁以避免降级');
      return { status: 'stale_discarded', asarPath, resourcesDir };
    }
  }

  replaceFileAtomicOrFallback(stagedPath, asarPath);

  state.lastVerifiedSha256 = actualSha;
  state.stagedPatch = null;
  if (state.latestVanillaBackup) {
    state.latestVanillaBackup.patchedSha256 = actualSha;
  }
  registry.saveState(state);
  registry.appendLog('guardian', 'info', `已将暂存补丁成功应用到 ${asarPath}`);

  return {
    status: 'applied',
    asarPath,
    resourcesDir,
    outputSha256: actualSha
  };
}

function getDaemonStatus(hubHome) {
  const lockPath = path.join(hubHome, 'daemon.lock');
  const lock = readJsonSafe(lockPath, null);
  const running = Boolean(lock && lock.pid && isProcessAlive(lock.pid));
  return {
    running,
    pid: running ? lock.pid : null,
    startedAt: lock ? (lock.startedAt || null) : null,
    method: lock ? (lock.method || null) : null
  };
}

function spawnGuardianDaemon(options = {}) {
  const registry = options.registry || new PluginRegistry(options);
  registry.ensureStorage();

  const daemonLockPath = path.join(registry.layout.hubHome, 'daemon.lock');
  const existing = readJsonSafe(daemonLockPath, null);
  if (existing && existing.pid && isProcessAlive(existing.pid)) {
    return { spawned: false, reason: 'already_running', daemonPid: existing.pid };
  }

  const daemonEntry = path.join(registry.layout.runtimeDir, 'guardian_daemon.cjs');
  if (!isFile(daemonEntry)) {
    return { spawned: false, reason: 'daemon_missing' };
  }

  const autoDetectedDir = detectAntigravityResourcesDir();
  const pinInstallDir = (options.installDir && (!autoDetectedDir || path.resolve(options.installDir) !== path.resolve(autoDetectedDir)))
    ? options.installDir
    : '';
  const args = [daemonEntry, '--hub-home', registry.layout.hubHome];
  if (pinInstallDir) {
    args.push('--install-dir', pinInstallDir);
  }

  // On Windows, spawn via WMI Win32_Process.Create so the daemon breaks out of Antigravity's Win32 Job Object!
  if (process.platform === 'win32') {
    const cmdLine = `"${process.execPath}" "${daemonEntry}" --hub-home "${registry.layout.hubHome}"${pinInstallDir ? ` --install-dir "${pinInstallDir}"` : ''}`;
    try {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:AG_DAEMON_CMD }; if ($r.ReturnValue -eq 0) { Write-Output $r.ProcessId } else { exit 1 }'
        ],
        {
          encoding: 'utf-8',
          env: { ...process.env, AG_DAEMON_CMD: cmdLine },
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        }
      ).trim();
      const pid = parseInt(out, 10);
      if (Number.isInteger(pid) && pid > 0) {
        writeJsonAtomic(daemonLockPath, {
          pid,
          startedAt: new Date().toISOString(),
          installDir: pinInstallDir || null,
          method: 'wmi_win32_process'
        });
        return { spawned: true, daemonPid: pid, method: 'wmi_win32_process' };
      }
    } catch {}
  }

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  });
  child.unref();

  writeJsonAtomic(daemonLockPath, {
    pid: child.pid,
    startedAt: new Date().toISOString(),
    installDir: pinInstallDir || null,
    method: 'node_detached'
  });

  return { spawned: true, daemonPid: child.pid, method: 'node_detached' };
}

function requestApplyAndRelaunch(options = {}) {
  const registry = options.registry || new PluginRegistry(options);
  registry.ensureStorage();
  if (options.repoRoot) {
    syncRuntimeFiles(options.repoRoot, registry.layout.hubHome);
  }
  const reqPath = path.join(registry.layout.hubHome, 'relaunch_request.json');
  writeJsonAtomic(reqPath, {
    ts: Date.now(),
    installDir: options.installDir || detectAntigravityResourcesDir() || null
  });
  const daemon = spawnGuardianDaemon({
    registry,
    installDir: options.installDir
  });
  return { ok: true, daemon, requestPath: reqPath };
}

function spawnExitHelper(options = {}) {
  return spawnGuardianDaemon(options);
}

function checkAndProtect(options = {}) {
  const registry = options.registry || new PluginRegistry(options);
  registry.ensureStorage();

  const { resourcesDir, asarPath, stagedPath } = resolveAsarPaths(options);
  if (!asarPath || !isFile(asarPath)) {
    return { state: 'missing_asar', resourcesDir, asarPath };
  }

  const status = inspectBootstrapStatus(asarPath);
  if (!status.valid) {
    return { state: 'invalid_asar', error: status.error, asarPath };
  }

  const expectPreload = Boolean(status.preloadEntry);
  if (status.mainPatched && (!expectPreload || status.preloadPatched)) {
    const state = registry.loadState();
    if (state.lastVerifiedSha256 !== status.asarSha256) {
      state.lastVerifiedSha256 = status.asarSha256;
      registry.saveState(state);
    }
    return {
      state: 'healthy',
      asarPath,
      resourcesDir,
      status
    };
  }

  const config = registry.loadConfig();

  // If a verified staged patch is already prepared for this exact app.asar, ensure daemon is alive and return
  const curState = registry.loadState();
  if (
    curState.stagedPatch &&
    curState.stagedPatch.targetBaseSha256 === status.asarSha256 &&
    stagedPath &&
    isFile(stagedPath)
  ) {
    try {
      if (!curState.stagedPatch.stagedSha256 || sha256File(stagedPath) === curState.stagedPatch.stagedSha256) {
        let daemon = null;
        if (config.guardian.autoReapplyOnUpdate !== false && !options.noSpawnExitHelper) {
          daemon = spawnGuardianDaemon({
            ...options,
            registry,
            installDir: resourcesDir
          });
        }
        return {
          state: 'staged_pending',
          asarPath,
          resourcesDir,
          stagedPath,
          stagedPatch: curState.stagedPatch,
          daemon
        };
      }
    } catch {}
  }

  // Detected unpatched app.asar (fresh install or Antigravity just updated!)
  registry.appendLog('guardian', 'warn', '检测到 app.asar 未挂载 Hub 核心（可能是 Antigravity 更新覆盖），正在自动保护并恢复...');
  backupVanillaAsar(asarPath, registry);

  const res = applyHubToAsar({ ...options, registry });

  let exitHelper = null;
  if (
    res.status === 'staged' &&
    config.guardian.autoReapplyOnUpdate !== false &&
    !options.noSpawnExitHelper
  ) {
    exitHelper = spawnGuardianDaemon({
      ...options,
      registry,
      installDir: resourcesDir
    });
  }

  return {
    state: res.status === 'applied' ? 'repaired' : 'staged_on_update',
    asarPath,
    resourcesDir,
    stagedPath,
    result: res,
    exitHelper
  };
}

function restoreVanilla(options = {}) {
  const registry = options.registry || new PluginRegistry(options);
  const { resourcesDir, asarPath, stagedPath } = resolveAsarPaths(options);
  if (!asarPath || !isFile(asarPath)) {
    return { status: 'missing_asar' };
  }

  try { fs.rmSync(stagedPath, { force: true }); } catch {}

  const status = inspectBootstrapStatus(asarPath);
  if (!status.valid) {
    throw new Error(`app.asar 无法解析: ${status.error}`);
  }

  if (!status.mainPatched && !status.preloadPatched) {
    const state = registry.loadState();
    state.stagedPatch = null;
    registry.saveState(state);
    return { status: 'already_clean', asarPath, resourcesDir };
  }

  const entries = detectEntryPoints(asarPath);
  const transforms = new Map();
  if (entries.mainEntry) {
    transforms.set(entries.mainEntry, (buf) => Buffer.from(stripBlock(buf.toString('utf-8'), MAIN_BEGIN, MAIN_END), 'utf-8'));
  }
  if (entries.preloadEntry) {
    transforms.set(entries.preloadEntry, (buf) => Buffer.from(stripBlock(buf.toString('utf-8'), PRELOAD_BEGIN, PRELOAD_END), 'utf-8'));
  }

  const tmpOut = path.join(registry.layout.backupsDir, `app.asar.restore.${process.pid}.${Date.now()}.tmp`);
  try {
    patchAsar(asarPath, tmpOut, transforms);
    replaceFileAtomicOrFallback(tmpOut, asarPath);
    const state = registry.loadState();
    state.stagedPatch = null;
    state.lastVerifiedSha256 = sha256File(asarPath);
    registry.saveState(state);
    return { status: 'restored', asarPath, resourcesDir };
  } catch (err) {
    try { fs.rmSync(tmpOut, { force: true }); } catch {}
    throw err;
  }
}

const WIN_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

function registerWindowsTask(options = {}) {
  if (process.platform !== 'win32') {
    return { supported: false, reason: 'Windows only' };
  }
  const registry = options.registry || new PluginRegistry(options);
  const vbsPath = path.join(registry.layout.runtimeDir, 'start_guardian_hidden.vbs');
  const daemonPath = path.join(registry.layout.runtimeDir, 'guardian_daemon.cjs');
  const runCmd = isFile(vbsPath)
    ? `wscript.exe "${vbsPath}"`
    : `"${process.execPath}" "${daemonPath}" --hub-home "${registry.layout.hubHome}"`;
  try {
    execFileSync('schtasks', [
      '/Create',
      '/F',
      '/SC', 'ONLOGON',
      '/TN', GUARDIAN_TASK_NAME,
      '/TR', runCmd
    ], { stdio: 'pipe', windowsHide: true });
    return { supported: true, registered: true, method: 'schtasks', taskName: GUARDIAN_TASK_NAME };
  } catch {
    // Standard users cannot create ONLOGON schtasks without elevation; fall back to HKCU Run (hidden VBS)
    try {
      execFileSync('reg', [
        'add',
        WIN_RUN_KEY,
        '/v', GUARDIAN_TASK_NAME,
        '/t', 'REG_SZ',
        '/d', runCmd,
        '/f'
      ], { stdio: 'pipe', windowsHide: true });
      return { supported: true, registered: true, method: 'hkcu_run', key: WIN_RUN_KEY, name: GUARDIAN_TASK_NAME, cmd: runCmd };
    } catch (regErr) {
      return { supported: true, registered: false, error: regErr instanceof Error ? regErr.message : String(regErr) };
    }
  }
}

function unregisterWindowsTask() {
  if (process.platform !== 'win32') {
    return { supported: false };
  }
  let removed = false;
  try {
    execFileSync('schtasks', ['/Delete', '/F', '/TN', GUARDIAN_TASK_NAME], {
      stdio: 'pipe',
      windowsHide: true
    });
    removed = true;
  } catch {}
  try {
    execFileSync('reg', ['delete', WIN_RUN_KEY, '/v', GUARDIAN_TASK_NAME, '/f'], {
      stdio: 'pipe',
      windowsHide: true
    });
    removed = true;
  } catch {}
  return { supported: true, removed };
}

module.exports = {
  GUARDIAN_TASK_NAME,
  syncRuntimeFiles,
  backupVanillaAsar,
  resolveAsarPaths,
  applyHubToAsar,
  applyStagedAsar,
  getDaemonStatus,
  spawnGuardianDaemon,
  requestApplyAndRelaunch,
  spawnExitHelper,
  checkAndProtect,
  restoreVanilla,
  registerWindowsTask,
  unregisterWindowsTask
};
