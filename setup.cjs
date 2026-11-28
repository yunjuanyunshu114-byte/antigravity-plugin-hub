'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const {
  ensureDir,
  isDir,
  isFile,
  copyDirRecursive,
  readJsonSafe,
  writeJsonAtomic,
  getHubLayout,
  detectAntigravityResourcesDir,
  findAntigravityExecutable
} = require('./src/core/paths.cjs');
const { inspectBootstrapStatus } = require('./src/core/bootstrap_templates.cjs');
const { PluginRegistry } = require('./src/core/registry.cjs');
const {
  syncRuntimeFiles,
  applyHubToAsar,
  applyStagedAsar,
  getDaemonStatus,
  spawnGuardianDaemon,
  spawnExitHelper,
  checkAndProtect,
  restoreVanilla,
  registerWindowsTask,
  unregisterWindowsTask
} = require('./src/core/guardian.cjs');

const REPO_ROOT = __dirname;

function parseCliArgs(argv) {
  const args = {
    check: false,
    doctor: false,
    applyStaged: false,
    uninstall: false,
    purge: false,
    kill: false,
    relaunch: false,
    launch: false,
    sidecarOnly: false,
    withExamples: false,
    installGuardian: false,
    uninstallGuardian: false,
    armExitHelper: false,
    baseAsar: undefined,
    importDirs: [],
    installDir: undefined,
    hubHome: undefined,
    geminiDir: undefined
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') args.check = true;
    else if (a === '--doctor') args.doctor = true;
    else if (a === '--apply-staged') args.applyStaged = true;
    else if (a === '--uninstall') args.uninstall = true;
    else if (a === '--purge') args.purge = true;
    else if (a === '--kill') args.kill = true;
    else if (a === '--relaunch') args.relaunch = true;
    else if (a === '--launch') args.launch = true;
    else if (a === '--sidecar-only') args.sidecarOnly = true;
    else if (a === '--with-examples') args.withExamples = true;
    else if (a === '--install-guardian') args.installGuardian = true;
    else if (a === '--uninstall-guardian') args.uninstallGuardian = true;
    else if (a === '--arm-exit-helper') args.armExitHelper = true;
    else if (a === '--base-asar') args.baseAsar = argv[++i];
    else if (a === '--import') args.importDirs.push(argv[++i]);
    else if (a === '--install-dir') args.installDir = argv[++i];
    else if (a === '--hub-home') args.hubHome = argv[++i];
    else if (a === '--gemini-dir') args.geminiDir = argv[++i];
  }
  return args;
}

function killAntigravityProcesses() {
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/F', '/IM', 'Antigravity.exe'], { stdio: 'ignore', windowsHide: true });
    } else {
      execFileSync('pkill', ['-f', 'Antigravity'], { stdio: 'ignore' });
    }
    return true;
  } catch {
    return false;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function deploySidecarPlugin(layout) {
  const pluginDir = layout.geminiHubPluginDir;
  const sidecarDir = path.join(pluginDir, 'sidecars', 'plugin-hub');
  ensureDir(pluginDir);
  ensureDir(sidecarDir);

  fs.copyFileSync(path.join(REPO_ROOT, 'plugin.json'), path.join(pluginDir, 'plugin.json'));

  const srcSkills = path.join(REPO_ROOT, 'skills');
  if (isDir(srcSkills)) {
    copyDirRecursive(srcSkills, path.join(pluginDir, 'skills'));
  }

  copyDirRecursive(path.join(REPO_ROOT, 'src', 'core'), path.join(sidecarDir, 'src', 'core'));
  if (isDir(path.join(REPO_ROOT, 'src', 'runtime'))) {
    copyDirRecursive(path.join(REPO_ROOT, 'src', 'runtime'), path.join(sidecarDir, 'src', 'runtime'));
  }
  copyDirRecursive(path.join(REPO_ROOT, 'src', 'sidecar'), path.join(sidecarDir, 'src', 'sidecar'));
  if (isDir(path.join(REPO_ROOT, 'examples'))) {
    copyDirRecursive(path.join(REPO_ROOT, 'examples'), path.join(sidecarDir, 'examples'));
  }

  const baseSidecarManifest = readJsonSafe(path.join(REPO_ROOT, 'src', 'sidecar', 'sidecar.json'), {});
  baseSidecarManifest.command = process.execPath;
  baseSidecarManifest.args = ['src/sidecar/server.cjs'];
  if (!baseSidecarManifest.env || typeof baseSidecarManifest.env !== 'object') {
    baseSidecarManifest.env = {};
  }
  baseSidecarManifest.env.AG_PLUGIN_HUB_HOME = layout.hubHome;
  writeJsonAtomic(path.join(sidecarDir, 'sidecar.json'), baseSidecarManifest);

  return { pluginDir, sidecarDir };
}

function runCheck(args) {
  const layout = getHubLayout({ hubHome: args.hubHome, geminiDir: args.geminiDir });
  const registry = new PluginRegistry({ hubHome: args.hubHome, geminiDir: args.geminiDir });
  const resourcesDir = detectAntigravityResourcesDir(args.installDir);
  const asarPath = resourcesDir ? path.join(resourcesDir, 'app.asar') : null;
  const stagedPath = resourcesDir ? path.join(resourcesDir, 'app.asar.hub-staged') : null;
  const asarStatus = asarPath ? inspectBootstrapStatus(asarPath) : { exists: false, valid: false };

  const sidecarManifest = path.join(layout.geminiHubPluginDir, 'sidecars', 'plugin-hub', 'sidecar.json');
  const runtimeEntry = path.join(layout.runtimeDir, 'main_runtime.cjs');
  const state = isFile(layout.statePath) ? registry.loadState() : null;
  const plugins = isFile(layout.configPath) ? registry.listPlugins() : [];

  const result = {
    hubHome: layout.hubHome,
    geminiHubPluginDir: layout.geminiHubPluginDir,
    sidecarDeployed: isFile(path.join(layout.geminiHubPluginDir, 'plugin.json')) && isFile(sidecarManifest),
    runtimeSynced: isFile(runtimeEntry),
    resourcesDir,
    asarStatus,
    hasStagedPatch: Boolean(stagedPath && isFile(stagedPath)),
    daemonStatus: getDaemonStatus(layout.hubHome),
    latestVanillaBackup: state ? state.latestVanillaBackup : null,
    installedPluginsCount: plugins.length,
    installedPlugins: plugins.map((p) => ({
      id: p.id,
      name: p.name,
      type: p.type,
      enabled: p.enabled,
      runtimeStatus: p.runtimeStatus
    }))
  };

  console.log(JSON.stringify(result, null, 2));
  return result;
}

function runDoctor(args) {
  const layout = getHubLayout({ hubHome: args.hubHome, geminiDir: args.geminiDir });
  const registry = new PluginRegistry({ hubHome: args.hubHome, geminiDir: args.geminiDir });
  const resourcesDir = detectAntigravityResourcesDir(args.installDir);
  const asarPath = resourcesDir ? path.join(resourcesDir, 'app.asar') : null;

  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });

  const majorNode = parseInt(process.versions.node.split('.')[0], 10);
  add('Node.js 版本 >= 18', majorNode >= 18 ? 'pass' : 'fail', `v${process.versions.node}`);

  try {
    registry.ensureStorage();
    add('Hub 外部数据仓可写', 'pass', layout.hubHome);
  } catch (err) {
    add('Hub 外部数据仓可写', 'fail', err.message);
  }

  const runtimeMain = path.join(layout.runtimeDir, 'main_runtime.cjs');
  const runtimePreload = path.join(layout.runtimeDir, 'preload_runtime.cjs');
  add(
    '外部隔离运行时已同步',
    isFile(runtimeMain) && isFile(runtimePreload) ? 'pass' : 'fail',
    layout.runtimeDir
  );

  const sidecarOk =
    isFile(path.join(layout.geminiHubPluginDir, 'plugin.json')) &&
    isFile(path.join(layout.geminiHubPluginDir, 'sidecars', 'plugin-hub', 'sidecar.json'));
  add('Antigravity Sidecar 面板部署', sidecarOk ? 'pass' : 'fail', layout.geminiHubPluginDir);

  if (!asarPath || !isFile(asarPath)) {
    add('定位 Antigravity app.asar', 'warn', '未自动检测到 app.asar，可通过 --install-dir 指定');
  } else {
    const st = inspectBootstrapStatus(asarPath);
    add('app.asar 结构与入口解析', st.valid && st.mainEntry ? 'pass' : 'fail', st.mainEntry || st.error);
    add(
      'app.asar 单口引导层挂载',
      st.mainPatched ? 'pass' : 'warn',
      st.mainPatched ? 'main & preload 已挂载' : '尚未挂载引导层'
    );
  }

  const state = registry.loadState();
  add(
    '原版 app.asar 备份与更新守护',
    state.latestVanillaBackup && isFile(state.latestVanillaBackup.path) ? 'pass' : 'warn',
    state.latestVanillaBackup ? state.latestVanillaBackup.path : '尚无备份'
  );

  const daemonStatus = getDaemonStatus(layout.hubHome);
  add(
    '独立更新守护进程',
    daemonStatus.running ? 'pass' : 'warn',
    daemonStatus.running ? `运行中 (PID ${daemonStatus.pid})` : '未运行（可通过 --arm-exit-helper 或下次启动拉起）'
  );

  const conflicts = registry.getConflictReport();
  add(
    '已安装插件静态冲突检查',
    conflicts.ok ? 'pass' : 'warn',
    `${conflicts.errorCount} 个阻塞冲突, ${conflicts.warningCount} 个协调提醒`
  );

  const passed = checks.filter((c) => c.status === 'pass').length;
  const warnings = checks.filter((c) => c.status === 'warn').length;
  const failed = checks.filter((c) => c.status === 'fail').length;

  console.log(JSON.stringify({ checks, summary: { passed, warnings, failed } }, null, 2));
  if (failed > 0) process.exitCode = 1;
  return { checks, summary: { passed, warnings, failed } };
}

function runInstall(args) {
  const layout = getHubLayout({ hubHome: args.hubHome, geminiDir: args.geminiDir });
  const registry = new PluginRegistry({ hubHome: args.hubHome, geminiDir: args.geminiDir });
  registry.ensureStorage();

  if (args.kill) {
    killAntigravityProcesses();
    sleepSync(800);
  }

  syncRuntimeFiles(REPO_ROOT, layout.hubHome);
  const deployed = deploySidecarPlugin(layout);

  if (args.withExamples && isDir(path.join(REPO_ROOT, 'examples'))) {
    for (const exName of ['hello-badge', 'quick-theme-tweak']) {
      const exDir = path.join(REPO_ROOT, 'examples', exName);
      if (isDir(exDir)) {
        registry.installFromFolder(exDir, { source: 'bundled-example' });
      }
    }
  }

  const importedPlugins = [];
  for (const importDir of args.importDirs || []) {
    if (importDir && isDir(importDir)) {
      const res = registry.installFromFolder(importDir, { source: `local:${importDir}` });
      importedPlugins.push({
        id: res.plugin.id,
        name: res.plugin.name,
        type: res.plugin.type,
        warnings: res.conflicts ? res.conflicts.warningCount : 0
      });
    }
  }

  let coreResult = { status: 'skipped_sidecar_only' };
  const resourcesDir = detectAntigravityResourcesDir(args.installDir);
  if (!args.sidecarOnly && resourcesDir && isFile(path.join(resourcesDir, 'app.asar'))) {
    coreResult = applyHubToAsar({
      registry,
      hubHome: layout.hubHome,
      geminiDir: layout.geminiDir,
      installDir: resourcesDir,
      baseAsarPath: args.baseAsar,
      repoRoot: REPO_ROOT
    });
  } else if (!args.sidecarOnly) {
    coreResult = { status: 'asar_not_found', message: '未找到 app.asar，仅部署了外部运行时与 Sidecar 面板' };
  }

  let exitHelper = null;
  if (args.armExitHelper || coreResult.status === 'staged') {
    exitHelper = spawnGuardianDaemon({
      registry,
      installDir: resourcesDir || args.installDir
    });
  }

  let guardianTask = null;
  if (args.installGuardian) {
    guardianTask = registerWindowsTask({
      registry,
      installDir: resourcesDir || args.installDir
    });
  }

  if (args.relaunch && resourcesDir) {
    const exe = findAntigravityExecutable(resourcesDir);
    if (exe) {
      const child = spawn(exe, [], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  }

  const summary = {
    ok: true,
    hubHome: layout.hubHome,
    deployed,
    importedPlugins,
    coreResult,
    exitHelper,
    guardianTask
  };
  console.log(JSON.stringify(summary, null, 2));
  return summary;
}

function runLaunch(args) {
  const registry = new PluginRegistry({ hubHome: args.hubHome, geminiDir: args.geminiDir });
  syncRuntimeFiles(REPO_ROOT, registry.layout.hubHome);
  const resourcesDir = detectAntigravityResourcesDir(args.installDir);
  if (!resourcesDir) {
    throw new Error('未找到 Antigravity 安装目录，请使用 --install-dir 指定');
  }
  const guardRes = checkAndProtect({
    registry,
    hubHome: registry.layout.hubHome,
    geminiDir: registry.layout.geminiDir,
    installDir: resourcesDir,
    repoRoot: REPO_ROOT,
    noSpawnExitHelper: true
  });
  const exe = findAntigravityExecutable(resourcesDir);
  if (exe) {
    const child = spawn(exe, [], { detached: true, stdio: 'ignore' });
    child.unref();
  }
  const out = { ok: true, guardian: guardRes.state, launchedExe: exe || null };
  console.log(JSON.stringify(out, null, 2));
  return out;
}

function runUninstall(args) {
  const layout = getHubLayout({ hubHome: args.hubHome, geminiDir: args.geminiDir });
  const registry = new PluginRegistry({ hubHome: args.hubHome, geminiDir: args.geminiDir });

  if (args.kill) {
    killAntigravityProcesses();
    sleepSync(800);
  }

  const resourcesDir = detectAntigravityResourcesDir(args.installDir);
  let asarResult = { status: 'asar_not_found' };
  if (resourcesDir && isFile(path.join(resourcesDir, 'app.asar'))) {
    asarResult = restoreVanilla({
      registry,
      installDir: resourcesDir
    });
  }

  try { fs.rmSync(layout.geminiHubPluginDir, { recursive: true, force: true }); } catch {}
  if (isDir(layout.geminiPluginsDir)) {
    for (const d of fs.readdirSync(layout.geminiPluginsDir)) {
      if (d.startsWith('ag-plugin-hub-ext-')) {
        try { fs.rmSync(path.join(layout.geminiPluginsDir, d), { recursive: true, force: true }); } catch {}
      }
    }
  }

  // Never touch real host Windows Run/ScheduledTask registry during isolated custom-dir runs/tests unless explicitly requested
  const isCustomIsolatedRun = Boolean(args.hubHome || args.geminiDir);
  const taskRes = (!isCustomIsolatedRun || args.uninstallGuardian)
    ? unregisterWindowsTask()
    : { supported: true, skipped: 'isolated_custom_dir' };
  if (args.purge) {
    try { fs.rmSync(layout.hubHome, { recursive: true, force: true }); } catch {}
  }

  if (args.relaunch && resourcesDir) {
    const exe = findAntigravityExecutable(resourcesDir);
    if (exe) {
      const child = spawn(exe, [], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  }

  const out = { ok: true, asarResult, taskRes, purgedHubHome: args.purge };
  console.log(JSON.stringify(out, null, 2));
  return out;
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.check) {
    runCheck(args);
  } else if (args.doctor) {
    runDoctor(args);
  } else if (args.applyStaged) {
    const res = applyStagedAsar({
      hubHome: args.hubHome,
      geminiDir: args.geminiDir,
      installDir: args.installDir
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (args.uninstall) {
    runUninstall(args);
  } else if (args.launch) {
    runLaunch(args);
  } else if (args.uninstallGuardian) {
    console.log(JSON.stringify(unregisterWindowsTask(), null, 2));
  } else {
    runInstall(args);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error('[ag-plugin-hub] Error:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

module.exports = {
  parseCliArgs,
  deploySidecarPlugin,
  runCheck,
  runDoctor,
  runInstall,
  runLaunch,
  runUninstall
};
