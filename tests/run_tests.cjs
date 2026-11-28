'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');

const {
  buildAsarBuffer,
  packFilesToAsar,
  readAsarHeader,
  listFiles,
  extractFile,
  patchAsar,
  sha256Hex,
  sha256File
} = require('../src/core/asar.cjs');
const {
  createZipBuffer,
  extractZipBuffer,
  unwrapSingleRootDir
} = require('../src/core/zip.cjs');
const {
  MAIN_BEGIN,
  MAIN_END,
  PRELOAD_BEGIN,
  PRELOAD_END,
  injectBlock,
  stripBlock,
  buildPreloadBootstrap,
  inspectBootstrapStatus
} = require('../src/core/bootstrap_templates.cjs');
const { analyzePluginSource } = require('../src/core/legacy_adapter.cjs');
const { analyzeConflicts, dryRunStaticPatches } = require('../src/core/conflict_analyzer.cjs');
const { PluginRegistry } = require('../src/core/registry.cjs');
const {
  backupVanillaAsar,
  checkAndProtect,
  applyStagedAsar,
  restoreVanilla
} = require('../src/core/guardian.cjs');
const { bootMainRuntime } = require('../src/runtime/main_runtime.cjs');
const { createSlotCoordinator, applyDomPatchesToRoot } = require('../src/runtime/preload_runtime.cjs');
const { HubSidecarServer } = require('../src/sidecar/server.cjs');

function createMockAsar(asarPath, opts = {}) {
  const versionTag = opts.versionTag || 'v1';
  const extraMainMarker = opts.thirdPartyMarker ? '\n// ===== AG_ZH_BEGIN =====\nconst AG_ZH = true;\n// ===== AG_ZH_END =====\n' : '';
  const files = new Map([
    ['package.json', JSON.stringify({ name: 'antigravity-mock', version: versionTag, main: './dist/main.js' })],
    ['dist/main.js', `// Antigravity ${versionTag} Main\nconst appVersion = ${JSON.stringify(versionTag)};\n${extraMainMarker}`],
    ['dist/preload.js', `// Antigravity ${versionTag} Preload\nconst preloadVersion = ${JSON.stringify(versionTag)};\n`],
    ['assets/logo.bin', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ['empty.txt', Buffer.alloc(0)]
  ]);
  packFilesToAsar(files, asarPath);
  return asarPath;
}

function createMockElectron() {
  const handleMap = new Map();
  const onMap = new Map();
  return {
    ipcMain: {
      handle(ch, fn) {
        if (handleMap.has(ch)) {
          throw new Error(`Attempted to register a second handler for '${ch}'`);
        }
        handleMap.set(ch, fn);
      },
      on(ch, fn) {
        if (!onMap.has(ch)) onMap.set(ch, []);
        onMap.get(ch).push(fn);
      },
      once(ch, fn) {
        this.on(ch, fn);
      },
      removeHandler(ch) {
        handleMap.delete(ch);
      },
      removeListener(ch, fn) {
        const list = onMap.get(ch);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      }
    },
    BrowserWindow: function MockBrowserWindow() {
      this.loadURL = async () => {};
    },
    _invokeHandle(ch, ...args) {
      const fn = handleMap.get(ch);
      if (!fn) throw new Error(`No handler for ${ch}`);
      return fn({}, ...args);
    }
  };
}

async function run() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hub-test-'));
  let passed = 0;

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`PASS: ${name}`);
    } catch (err) {
      console.error(`FAIL: ${name}`);
      throw err;
    }
  }

  try {
    // 1. ASAR Engine
    await test('1. ASAR packing, UTF-8/binary/unpacked/symlink, integrity & lossless patching', async () => {
      const asarPath = path.join(tempRoot, 't1', 'app.asar');
      const binPayload = Buffer.from([1, 2, 3, 4, 255, 0, 128]);
      const zhText = '你好，Antigravity 插件管理器！';
      const origMain = `// Vanilla Main\n// ===== AG_ZH_BEGIN =====\nconsole.log('zh');\n// ===== AG_ZH_END =====\n`;
      const entries = new Map([
        ['package.json', JSON.stringify({ main: './dist/main.js' })],
        ['dist/main.js', origMain],
        ['dist/preload.js', '// Vanilla Preload\n'],
        ['文档/说明.txt', zhText],
        ['empty.txt', Buffer.alloc(0)],
        ['bin/data.bin', binPayload],
        ['native/addon.node', { unpacked: true, size: 12, content: Buffer.alloc(12, 7) }],
        ['alias/main-link.js', { link: 'dist/main.js' }]
      ]);
      packFilesToAsar(entries, asarPath);

      const { header } = readAsarHeader(asarPath);
      const files = listFiles(asarPath);
      assert.equal(files.length, 8);
      assert.equal(extractFile(asarPath, '文档/说明.txt').toString('utf-8'), zhText);
      assert.equal(extractFile(asarPath, 'empty.txt').length, 0);
      assert.deepEqual(extractFile(asarPath, 'bin/data.bin'), binPayload);
      assert.equal(header.files['native'].files['addon.node'].unpacked, true);
      assert.equal(header.files['bin'].files['data.bin'].integrity.hash, sha256Hex(binPayload));
      assert.equal(header.files['empty.txt'].integrity.blocks[0], sha256Hex(Buffer.alloc(0)));

      // Patch main & preload, preserve untouched & AG_ZH marker, idempotent re-patch, then strip
      const patchedOut = path.join(tempRoot, 't1', 'app.patched.asar');
      const transforms = new Map([
        ['dist/main.js', (buf) => Buffer.from(injectBlock(buf.toString('utf-8'), MAIN_BEGIN, MAIN_END, '/* hub-main */'), 'utf-8')],
        ['dist/preload.js', (buf) => Buffer.from(injectBlock(buf.toString('utf-8'), PRELOAD_BEGIN, PRELOAD_END, '/* hub-preload */'), 'utf-8')]
      ]);
      patchAsar(asarPath, patchedOut, transforms);
      const status = inspectBootstrapStatus(patchedOut);
      assert.equal(status.valid, true);
      assert.equal(status.mainPatched, true);
      assert.equal(status.preloadPatched, true);
      assert.ok(status.thirdPartyMarkers.some((m) => m.id === 'AG_ZH'));
      assert.deepEqual(extractFile(patchedOut, 'bin/data.bin'), binPayload);

      // Idempotent second patch
      const patchedTwice = path.join(tempRoot, 't1', 'app.patched2.asar');
      patchAsar(patchedOut, patchedTwice, transforms);
      const mainTwice = extractFile(patchedTwice, 'dist/main.js').toString('utf-8');
      assert.equal(mainTwice.split(MAIN_BEGIN).length - 1, 1);

      // Clean strip preserves AG_ZH
      const stripped = stripBlock(mainTwice, MAIN_BEGIN, MAIN_END);
      assert.equal(stripped.includes(MAIN_BEGIN), false);
      assert.equal(stripped.includes('AG_ZH_BEGIN'), true);
    });

    // 2. ZIP Engine & Zip-Slip Protection
    await test('2. ZIP extraction with single-root unwrap and Zip-Slip traversal block', async () => {
      const zipBuf = createZipBuffer({
        'my-plugin-main/ag-hub-plugin.json': JSON.stringify({ id: 'zipped-demo', name: 'Zipped Demo' }),
        'my-plugin-main/renderer.js': 'exports.mount = () => {};'
      });
      const extractDir = path.join(tempRoot, 't2', 'ok');
      extractZipBuffer(zipBuf, extractDir);
      const unwrapped = unwrapSingleRootDir(extractDir);
      assert.equal(path.basename(unwrapped), 'my-plugin-main');
      assert.ok(fs.existsSync(path.join(unwrapped, 'ag-hub-plugin.json')));

      // Malicious Zip-Slip archive
      const evilZip = createZipBuffer({
        '../../evil.txt': 'pwned'
      });
      assert.throws(() => {
        extractZipBuffer(evilZip, path.join(tempRoot, 't2', 'evil'));
      }, /Zip-Slip|traversal|Unsafe/i);
    });

    // 3. Legacy Adapter & Conflict Analyzer
    await test('3. Legacy HUD/i18n/static-patch adapters and conflict detection', async () => {
      // Analyze built-in examples
      const ex1 = analyzePluginSource(path.join(REPO_ROOT, 'examples', 'hello-badge'));
      const ex2 = analyzePluginSource(path.join(REPO_ROOT, 'examples', 'quick-theme-tweak'));
      const exReport = analyzeConflicts([ex1, ex2]);
      assert.equal(exReport.ok, true);
      assert.equal(exReport.warningCount, 1);
      assert.equal(exReport.conflicts[0].type, 'slot_overlap');

      // Mock gemini-neko-cockpit style legacy HUD folder
      const legacyHudDir = path.join(tempRoot, 't3', 'neko-mock');
      fs.mkdirSync(path.join(legacyHudDir, 'hud'), { recursive: true });
      fs.mkdirSync(path.join(legacyHudDir, 'sidecars', 'cockpit'), { recursive: true });
      fs.mkdirSync(path.join(legacyHudDir, 'skills', 'cockpit'), { recursive: true });
      fs.writeFileSync(path.join(legacyHudDir, 'plugin.json'), JSON.stringify({ name: 'neko-mock', displayName: 'Neko Mock' }));
      fs.writeFileSync(path.join(legacyHudDir, 'hud', 'main_bridge.js'), `const { ipcMain } = require('electron'); ipcMain.handle('neko:get-quota', () => ({ ok: true }));`);
      fs.writeFileSync(path.join(legacyHudDir, 'hud', 'preload_hud.js'), `window.__NEKO_HUD__ = true;`);
      fs.writeFileSync(path.join(legacyHudDir, 'sidecars', 'cockpit', 'sidecar.json'), '{}');
      fs.writeFileSync(path.join(legacyHudDir, 'skills', 'cockpit', 'SKILL.md'), '# test');

      const hudManifest = analyzePluginSource(legacyHudDir);
      assert.equal(hudManifest.type, 'legacy-hud');
      assert.deepEqual(hudManifest.ipcChannels, ['neko:get-quota']);
      assert.ok(hudManifest.globals.includes('__NEKO_HUD__'));

      // Mock legacy i18n
      const i18nDir = path.join(tempRoot, 't3', 'zh-mock');
      fs.mkdirSync(path.join(i18nDir, 'locales'), { recursive: true });
      fs.writeFileSync(path.join(i18nDir, 'locales', 'zh-cn.json'), JSON.stringify({ Settings: '设置', Plugins: '插件' }));
      const i18nManifest = analyzePluginSource(i18nDir);
      assert.equal(i18nManifest.type, 'legacy-i18n');
      assert.equal(i18nManifest.domPatches.length, 2);

      // Static patch dry-run conflict vs disjoint
      const mockAsar = createMockAsar(path.join(tempRoot, 't3', 'app.asar'), { versionTag: 'v1' });
      const pA = {
        id: 'patch-a',
        enabled: true,
        staticPatches: [{ targetFile: 'dist/main.js', match: 'appVersion = "v1"', replace: 'appVersion = "v1-a"' }]
      };
      const pBCollide = {
        id: 'patch-b',
        enabled: true,
        staticPatches: [{ targetFile: 'dist/main.js', match: 'appVersion = "v1"', replace: 'appVersion = "v1-b"' }]
      };
      const pCDisjoint = {
        id: 'patch-c',
        enabled: true,
        staticPatches: [{ targetFile: 'dist/preload.js', match: 'preloadVersion = "v1"', replace: 'preloadVersion = "v1-c"' }]
      };
      const dryFail = dryRunStaticPatches(mockAsar, [pA, pBCollide]);
      assert.equal(dryFail.ok, false);
      const dryOk = dryRunStaticPatches(mockAsar, [pA, pCDisjoint]);
      assert.equal(dryOk.ok, true);
      assert.equal(dryOk.applied.length, 2);
    });

    // 4. Isolated Multi-Plugin Runtime, IPC Guard, Circuit Breaker & Slot Coordinator
    await test('4. Multi-plugin runtime isolation, IPC collision guard, Safe Mode & Slot stacking', async () => {
      const hubHome = path.join(tempRoot, 't4', 'hub-home');
      const geminiDir = path.join(tempRoot, 't4', 'gemini');
      const registry = new PluginRegistry({ hubHome, geminiDir });

      // (a) Healthy native plugin
      const pNativeDir = path.join(tempRoot, 't4', 'src-native');
      fs.mkdirSync(pNativeDir, { recursive: true });
      fs.writeFileSync(path.join(pNativeDir, 'ag-hub-plugin.json'), JSON.stringify({
        id: 'p-native',
        name: 'Native Test',
        main: 'main.js'
      }));
      fs.writeFileSync(path.join(pNativeDir, 'main.js'), `
        exports.activate = function(ctx) {
          ctx.ipc.handle('ping', () => ({ pong: true, plugin: ctx.pluginId }));
        };
      `);
      registry.installFromFolder(pNativeDir);

      // (b) Legacy plugin 1 owning 'shared-ch'
      const pLeg1Dir = path.join(tempRoot, 't4', 'src-leg1');
      fs.mkdirSync(path.join(pLeg1Dir, 'hud'), { recursive: true });
      fs.writeFileSync(path.join(pLeg1Dir, 'plugin.json'), JSON.stringify({ name: 'leg-one' }));
      fs.writeFileSync(path.join(pLeg1Dir, 'hud', 'main_bridge.js'), `
        const { ipcMain } = require('electron');
        ipcMain.handle('shared-ch', () => 'from-leg-one');
      `);
      registry.installFromFolder(pLeg1Dir);

      // (c) Legacy plugin 2 colliding on 'shared-ch' (force install to test runtime guard)
      const pLeg2Dir = path.join(tempRoot, 't4', 'src-leg2');
      fs.mkdirSync(path.join(pLeg2Dir, 'hud'), { recursive: true });
      fs.writeFileSync(path.join(pLeg2Dir, 'plugin.json'), JSON.stringify({ name: 'leg-two' }));
      fs.writeFileSync(path.join(pLeg2Dir, 'hud', 'main_bridge.js'), `
        const { ipcMain } = require('electron');
        ipcMain.handle('shared-ch', () => 'hijacked-by-two');
      `);
      registry.installFromFolder(pLeg2Dir, { force: true });

      // (d) Crashing plugin
      const pCrashDir = path.join(tempRoot, 't4', 'src-crash');
      fs.mkdirSync(pCrashDir, { recursive: true });
      fs.writeFileSync(path.join(pCrashDir, 'ag-hub-plugin.json'), JSON.stringify({
        id: 'p-crash',
        name: 'Crash Test',
        main: 'main.js'
      }));
      fs.writeFileSync(path.join(pCrashDir, 'main.js'), `throw new Error('boom during activate');`);
      registry.installFromFolder(pCrashDir);

      const mockElectron = createMockElectron();
      const rt1 = bootMainRuntime({ hubHome, geminiDir, electron: mockElectron, stabilityDelayMs: 0 });
      assert.equal(rt1.safeMode, false);
      assert.equal(rt1.runtimeStatuses['p-native'].status, 'active');
      assert.equal(rt1.runtimeStatuses['leg-one'].status, 'active');
      assert.equal(rt1.runtimeStatuses['leg-two'].status, 'active');
      assert.equal(rt1.runtimeStatuses['p-crash'].status, 'error');
      assert.deepEqual(mockElectron._invokeHandle('ag-hub:p-native:ping'), { pong: true, plugin: 'p-native' });
      assert.equal(mockElectron._invokeHandle('shared-ch'), 'from-leg-one');
      assert.equal(rt1.ipcGuard.getSnapshot().collisions.length, 1);
      assert.equal(rt1.ipcGuard.getSnapshot().collisions[0].contenderPluginId, 'leg-two');

      // Circuit breaker: 3rd unstabilized boot enters Safe Mode
      bootMainRuntime({ hubHome, geminiDir, electron: createMockElectron(), stabilityDelayMs: 0 });
      bootMainRuntime({ hubHome, geminiDir, electron: createMockElectron(), stabilityDelayMs: 0 });
      const rtSafe = bootMainRuntime({ hubHome, geminiDir, electron: createMockElectron(), stabilityDelayMs: 0 });
      assert.equal(rtSafe.safeMode, true);
      assert.equal(rtSafe.runtimeStatuses['p-native'].status, 'skipped_safe_mode');

      // Preload SlotCoordinator & DOM patch test
      const coordinator = createSlotCoordinator();
      const pos1 = coordinator.register('hello-badge', 'bottom-right', { width: 140, height: 40 });
      const pos2 = coordinator.register('quick-theme-tweak', 'bottom-right', { width: 140, height: 40 });
      assert.equal(pos1.bottom, 16);
      assert.equal(pos2.bottom, 68);

      const fakeTextNode = { nodeType: 3, nodeValue: 'Settings' };
      const fakeRoot = {
        querySelectorAll: () => [{ childNodes: [fakeTextNode] }]
      };
      const patchCount = applyDomPatchesToRoot(fakeRoot, [{ selector: '*', match: 'Settings', replace: '设置', exact: true }]);
      assert.equal(patchCount, 1);
      assert.equal(fakeTextNode.nodeValue, '设置');
    });

    // 5. Zero-Reinstall Update Guardian Simulation (v1 -> v2 overwrite)
    await test('5. Zero-reinstall Update Guardian recovers automatically after Antigravity v2 overwrite', async () => {
      const resourcesDir = path.join(tempRoot, 't5', 'app', 'resources');
      const hubHome = path.join(tempRoot, 't5', 'hub-home');
      const geminiDir = path.join(tempRoot, 't5', 'gemini');
      const asarPath = path.join(resourcesDir, 'app.asar');
      createMockAsar(asarPath, { versionTag: 'v1.0.0', thirdPartyMarker: true });

      // Install via setup.cjs CLI against isolated mock dirs
      const installOut = execFileSync(process.execPath, [
        path.join(REPO_ROOT, 'setup.cjs'),
        '--install-dir', resourcesDir,
        '--hub-home', hubHome,
        '--gemini-dir', geminiDir,
        '--with-examples'
      ], { encoding: 'utf-8' });
      const installJson = JSON.parse(installOut);
      assert.equal(installJson.ok, true);
      assert.equal(installJson.coreResult.status, 'applied');

      // Verify --check and --doctor
      const checkOut = JSON.parse(execFileSync(process.execPath, [
        path.join(REPO_ROOT, 'setup.cjs'),
        '--check',
        '--install-dir', resourcesDir,
        '--hub-home', hubHome,
        '--gemini-dir', geminiDir
      ], { encoding: 'utf-8' }));
      assert.equal(checkOut.sidecarDeployed, true);
      assert.equal(checkOut.runtimeSynced, true);
      assert.equal(checkOut.asarStatus.mainPatched, true);
      assert.equal(checkOut.asarStatus.preloadPatched, true);
      assert.equal(checkOut.installedPluginsCount, 2);

      const doctorOut = JSON.parse(execFileSync(process.execPath, [
        path.join(REPO_ROOT, 'setup.cjs'),
        '--doctor',
        '--install-dir', resourcesDir,
        '--hub-home', hubHome,
        '--gemini-dir', geminiDir
      ], { encoding: 'utf-8' }));
      assert.equal(doctorOut.summary.failed, 0);

      // Simulate Antigravity official update overwriting app.asar with brand-new unpatched v2.0.0!
      createMockAsar(asarPath, { versionTag: 'v2.0.0', thirdPartyMarker: false });
      const v2VanillaSha = sha256File(asarPath);
      assert.equal(inspectBootstrapStatus(asarPath).mainPatched, false);

      // Update Guardian detects v2 overwrite and restores Hub bootstrapper automatically
      const guardRes = checkAndProtect({
        hubHome,
        geminiDir,
        installDir: resourcesDir,
        noSpawnExitHelper: true
      });
      assert.equal(guardRes.state, 'repaired');

      const postStatus = inspectBootstrapStatus(asarPath);
      assert.equal(postStatus.mainPatched, true);
      assert.equal(postStatus.preloadPatched, true);

      // Both v2.0.0 code AND all user plugins are intact without reinstalling!
      const v2Main = extractFile(asarPath, 'dist/main.js').toString('utf-8');
      assert.ok(v2Main.includes('v2.0.0'));
      assert.ok(v2Main.includes(MAIN_BEGIN));

      const reg = new PluginRegistry({ hubHome, geminiDir });
      assert.equal(reg.listPlugins().length, 2);
      assert.equal(reg.loadState().latestVanillaBackup.sha256, v2VanillaSha);

      // Test staged apply path manually
      const stagedPath = path.join(resourcesDir, 'app.asar.hub-staged');
      fs.copyFileSync(asarPath, stagedPath);
      const st = reg.loadState();
      st.stagedPatch = { stagedPath, stagedSha256: sha256File(stagedPath) };
      reg.saveState(st);
      const applyRes = applyStagedAsar({ registry: reg, installDir: resourcesDir });
      assert.equal(applyRes.status, 'applied');
      assert.equal(fs.existsSync(stagedPath), false);
    });

    // 6. Sidecar HTTP Server & UI API
    await test('6. Sidecar HTTP server auth, HTML boot injection, ZIP install, toggle, reorder & uninstall', async () => {
      const hubHome = path.join(tempRoot, 't6', 'hub-home');
      const geminiDir = path.join(tempRoot, 't6', 'gemini');
      const resourcesDir = path.join(tempRoot, 't6', 'resources');
      createMockAsar(path.join(resourcesDir, 'app.asar'), { versionTag: 'v1' });

      const srv = new HubSidecarServer({
        hubHome,
        geminiDir,
        installDir: resourcesDir,
        repoRoot: REPO_ROOT,
        port: 0,
        token: 'test-secret-token',
        disableAutoGuardian: true
      });
      await srv.start();
      try {
        const base = `http://127.0.0.1:${srv.port}`;
        const authHdr = { 'X-Sidecar-Token': 'test-secret-token', 'Content-Type': 'application/json' };

        // Unauthorized API call -> 401
        const unauthRes = await fetch(`${base}/api/status`);
        assert.equal(unauthRes.status, 401);

        // Authorized UI HTML contains __SIDECAR_BOOT__
        const uiRes = await fetch(`${base}/ui.html?token=test-secret-token`);
        assert.equal(uiRes.status, 200);
        const uiHtml = await uiRes.text();
        assert.ok(uiHtml.includes('__SIDECAR_BOOT__'));
        assert.ok(uiHtml.includes('插件管理') && uiHtml.includes('Antigravity Plugin Hub'));

        // Install two examples via local install endpoint
        const installEx1 = await fetch(`${base}/api/plugins/install-local`, {
          method: 'POST',
          headers: authHdr,
          body: JSON.stringify({ path: path.join(REPO_ROOT, 'examples', 'hello-badge') })
        });
        assert.equal(installEx1.status, 200);

        const installEx2 = await fetch(`${base}/api/plugins/install-local`, {
          method: 'POST',
          headers: authHdr,
          body: JSON.stringify({ path: path.join(REPO_ROOT, 'examples', 'quick-theme-tweak') })
        });
        assert.equal(installEx2.status, 200);

        // Install a 3rd plugin via ZIP base64
        const zipBuf = createZipBuffer({
          'demo-zip/ag-hub-plugin.json': JSON.stringify({ id: 'demo-zip', name: 'Demo Zip', renderer: 'r.js' }),
          'demo-zip/r.js': 'exports.mount = () => {};'
        });
        const installZipRes = await fetch(`${base}/api/plugins/install-zip`, {
          method: 'POST',
          headers: authHdr,
          body: JSON.stringify({ filename: 'demo-zip.zip', base64: zipBuf.toString('base64') })
        });
        assert.equal(installZipRes.status, 200);

        // Toggle demo-zip off
        const toggleRes = await fetch(`${base}/api/plugins/demo-zip/toggle`, {
          method: 'POST',
          headers: authHdr,
          body: JSON.stringify({ enabled: false })
        });
        const toggleJson = await toggleRes.json();
        assert.equal(toggleJson.plugin.enabled, false);

        // Reorder priority
        const reorderRes = await fetch(`${base}/api/plugins/reorder`, {
          method: 'POST',
          headers: authHdr,
          body: JSON.stringify({ order: ['quick-theme-tweak', 'hello-badge', 'demo-zip'] })
        });
        const reorderJson = await reorderRes.json();
        assert.equal(reorderJson.plugins[0].id, 'quick-theme-tweak');

        // Conflicts endpoint reports slot_overlap warning
        const conflictsRes = await fetch(`${base}/api/conflicts`, { headers: authHdr });
        const conflictsJson = await conflictsRes.json();
        assert.equal(conflictsJson.ok, true);
        assert.ok(conflictsJson.conflicts.some((c) => c.type === 'slot_overlap'));

        // Delete demo-zip
        const delRes = await fetch(`${base}/api/plugins/demo-zip?purgeData=true`, {
          method: 'DELETE',
          headers: authHdr
        });
        assert.equal(delRes.status, 200);

        const listAfter = await (await fetch(`${base}/api/plugins`, { headers: authHdr })).json();
        assert.equal(listAfter.plugins.length, 2);
      } finally {
        await srv.stop();
      }
    });

    // 7. Clean Uninstall
    await test('7. Clean uninstall strips Hub markers, preserves third-party markers, removes Sidecar', async () => {
      const resourcesDir = path.join(tempRoot, 't7', 'resources');
      const hubHome = path.join(tempRoot, 't7', 'hub-home');
      const geminiDir = path.join(tempRoot, 't7', 'gemini');
      const asarPath = path.join(resourcesDir, 'app.asar');
      createMockAsar(asarPath, { versionTag: 'v1', thirdPartyMarker: true });

      execFileSync(process.execPath, [
        path.join(REPO_ROOT, 'setup.cjs'),
        '--install-dir', resourcesDir,
        '--hub-home', hubHome,
        '--gemini-dir', geminiDir
      ]);
      assert.equal(inspectBootstrapStatus(asarPath).mainPatched, true);

      const uninstOut = JSON.parse(execFileSync(process.execPath, [
        path.join(REPO_ROOT, 'setup.cjs'),
        '--uninstall',
        '--install-dir', resourcesDir,
        '--hub-home', hubHome,
        '--gemini-dir', geminiDir
      ], { encoding: 'utf-8' }));
      assert.equal(uninstOut.ok, true);
      assert.equal(uninstOut.taskRes.skipped, 'isolated_custom_dir');

      const post = inspectBootstrapStatus(asarPath);
      assert.equal(post.mainPatched, false);
      assert.equal(post.preloadPatched, false);
      assert.ok(post.thirdPartyMarkers.some((m) => m.id === 'AG_ZH'));
      assert.equal(fs.existsSync(path.join(geminiDir, 'config', 'plugins', 'ag-plugin-hub')), false);
    });

    // 8. ag-zh-engine adapter, duplicate-Sidecar guard, sandbox preload & session.setPreloads merge
    await test('8. ag-zh-engine adapter, duplicate Sidecar guard & sandbox-safe session preloads', async () => {
      const hubHome = path.join(tempRoot, 't8', 'hub-home');
      const geminiDir = path.join(tempRoot, 't8', 'gemini');
      const reg = new PluginRegistry({ hubHome, geminiDir });

      // Mock ag-zh-engine source
      const zhDir = path.join(tempRoot, 't8', 'gemini-antigravity-zh');
      fs.mkdirSync(path.join(zhDir, 'dicts'), { recursive: true });
      fs.writeFileSync(path.join(zhDir, 'VERSION'), '1.7.0');
      fs.writeFileSync(path.join(zhDir, 'dicts', 'zh_cn.json'), JSON.stringify({ Settings: '设置', __meta: 'ignore' }));
      fs.writeFileSync(path.join(zhDir, 'dicts', 'engine.js'), `(function(){ const dictionary = {}; __DICT_ITEMS__ globalThis.__AG_ZH__ = extraDict; })();`);
      fs.writeFileSync(path.join(zhDir, 'install.py'), `
MENU_LABELS = {"File": "文件"}
MENU_ROLES = {"quit": "退出"}
DIALOG_LABELS = {"Cancel": "取消"}
MENU_PATCH_JS = """(function(){ var L = __MENU_LABELS__; var R = __MENU_ROLES__; })();"""
DIALOG_PATCH_JS = """(function(){ var D = __DIALOG_LABELS__; })();"""
`);

      const zhInstall = reg.installFromFolder(zhDir);
      assert.equal(zhInstall.plugin.sourceKind, 'ag-zh-engine');
      assert.equal(zhInstall.plugin.version, '1.7.0');
      const zhMain = path.join(zhInstall.plugin.pluginDir, 'hub_main.cjs');
      const zhPreload = path.join(zhInstall.plugin.pluginDir, 'hub_preload.cjs');
      assert.ok(fs.existsSync(zhMain));
      assert.ok(fs.existsSync(zhPreload));
      execFileSync(process.execPath, ['-c', zhMain]);
      execFileSync(process.execPath, ['-c', zhPreload]);

      // Pre-existing direct gemini plugin directory should NOT be duplicated as ag-plugin-hub-ext-<id>
      const existingNekoDir = path.join(geminiDir, 'config', 'plugins', 'neko-existing');
      fs.mkdirSync(path.join(existingNekoDir, 'sidecars', 'neko'), { recursive: true });
      fs.writeFileSync(path.join(existingNekoDir, 'hud_prefs.json'), '{"size":112}');
      const nekoSrc = path.join(tempRoot, 't8', 'neko-existing');
      fs.mkdirSync(path.join(nekoSrc, 'hud'), { recursive: true });
      fs.mkdirSync(path.join(nekoSrc, 'sidecars', 'neko'), { recursive: true });
      fs.writeFileSync(path.join(nekoSrc, 'plugin.json'), JSON.stringify({ name: 'neko-existing' }));
      fs.writeFileSync(path.join(nekoSrc, 'hud', 'preload_hud.js'), 'globalThis.__NEKO_OK__ = true;');
      const nekoRes = reg.installFromFolder(nekoSrc);
      assert.equal(nekoRes.syncedExtDir, existingNekoDir);
      assert.equal(fs.existsSync(path.join(geminiDir, 'config', 'plugins', 'ag-plugin-hub-ext-neko-existing')), false);

      // Sandbox-safe preload stub must NOT use node:fs / fs
      const preloadStub = buildPreloadBootstrap();
      assert.equal(preloadStub.includes('node:fs'), false);
      assert.equal(preloadStub.includes("require('fs')"), false);
      assert.ok(preloadStub.includes('ag-hub:get-preload-bundle-sync'));

      // 1) Modern Electron registerPreloadScript + prependOnceListener('ready') runs BEFORE host window creation,
      //    and does NOT touch non-default sessions (session-created).
      const { EventEmitter } = require('node:events');
      const fakeApp = new EventEmitter();
      let ready = false;
      fakeApp.isReady = () => ready;
      fakeApp.whenReady = () => Promise.resolve();

      const registeredScripts = [];
      const hostCallOrder = [];
      fakeApp.on('ready', () => {
        hostCallOrder.push({ at: 'host-createWindow', count: registeredScripts.length });
      });

      const modernDefaultSession = {
        getPreloadScripts: () => registeredScripts,
        registerPreloadScript: (sc) => {
          registeredScripts.push(sc);
          hostCallOrder.push({ at: 'registerPreloadScript', filePath: sc.filePath });
        }
      };
      const isolatedSession = {
        registerPreloadScript: () => { throw new Error('must not touch non-default session'); }
      };
      const modernEl = createMockElectron();
      modernEl.app = fakeApp;
      modernEl.session = {
        get defaultSession() {
          if (!ready) throw new Error('Cannot access defaultSession before app is ready');
          return modernDefaultSession;
        }
      };
      const syncHandlers = {};
      const origOn = modernEl.ipcMain.on.bind(modernEl.ipcMain);
      modernEl.ipcMain.on = (ch, fn) => {
        syncHandlers[ch] = fn;
        return origOn(ch, fn);
      };

      bootMainRuntime({ hubHome, geminiDir, electron: modernEl, stabilityDelayMs: 0 });
      ready = true;
      fakeApp.emit('session-created', isolatedSession);
      fakeApp.emit('ready');

      const hostWindowEvent = hostCallOrder.find((x) => x.at === 'host-createWindow');
      assert.ok(hostWindowEvent && hostWindowEvent.count === 3, 'all 3 preloads must be registered BEFORE host ready listener runs');
      assert.ok(registeredScripts.every((s) => s.type === 'frame'));
      assert.ok(registeredScripts.some((s) => s.filePath.endsWith('preload_sandbox.cjs')));
      assert.ok(registeredScripts.some((s) => s.filePath.endsWith('hub_preload.cjs')));
      assert.ok(registeredScripts.some((s) => s.filePath.endsWith('preload_hud.js')));

      const fakeEv = { returnValue: null };
      syncHandlers['ag-hub:get-preload-bundle-sync'](fakeEv);
      assert.equal(fakeEv.returnValue.safeMode, false);
      assert.equal(fakeEv.returnValue.plugins.length, 2);

      // 2) Legacy setPreloads fallback merges Hub sandbox + plugin preloads even after host calls setPreloads
      let sessionPreloads = [];
      const legacySession = {
        getPreloads: () => sessionPreloads,
        setPreloads: (list) => { sessionPreloads = [...list]; }
      };
      const legacyEl = createMockElectron();
      legacyEl.session = { defaultSession: legacySession };
      bootMainRuntime({ hubHome, geminiDir, electron: legacyEl, stabilityDelayMs: 0 });
      legacySession.setPreloads(['C:/host/some-preload.js']);
      assert.ok(sessionPreloads.includes('C:/host/some-preload.js'));
      assert.ok(sessionPreloads.some((p) => p.endsWith('preload_sandbox.cjs')));
      assert.ok(sessionPreloads.some((p) => p.endsWith('hub_preload.cjs')));
      assert.ok(sessionPreloads.some((p) => p.endsWith('preload_hud.js')));
    });

    // 9. Self-contained preload_sandbox.cjs & guardian_daemon --once staged/update recovery
    await test('9. Self-contained preload_sandbox copy & guardian_daemon --once recovery', async () => {
      const resourcesDir = path.join(tempRoot, 't9', 'resources');
      const hubHome = path.join(tempRoot, 't9', 'hub-home');
      const geminiDir = path.join(tempRoot, 't9', 'gemini');
      const asarPath = path.join(resourcesDir, 'app.asar');
      createMockAsar(asarPath, { versionTag: 'v2.0.0' });

      execFileSync(process.execPath, [
        path.join(REPO_ROOT, 'setup.cjs'),
        '--install-dir', resourcesDir,
        '--hub-home', hubHome,
        '--gemini-dir', geminiDir
      ]);

      // Verify synced preload_sandbox.cjs is self-contained (no relative require('./runtime/'))
      const syncedSandbox = fs.readFileSync(path.join(hubHome, 'runtime', 'preload_sandbox.cjs'), 'utf-8');
      assert.ok(syncedSandbox.includes('ipcRenderer'));
      assert.equal(syncedSandbox.includes("require('./runtime/"), false);

      // Simulate staged ASAR waiting for swap -> guardian_daemon --once swaps it cleanly
      const stagedPath = path.join(resourcesDir, 'app.asar.hub-staged');
      fs.copyFileSync(asarPath, stagedPath);
      const reg = new PluginRegistry({ hubHome, geminiDir });
      const st = reg.loadState();
      st.stagedPatch = {
        stagedPath,
        stagedSha256: sha256File(stagedPath),
        targetAsarPath: asarPath,
        targetBaseSha256: sha256File(asarPath)
      };
      reg.saveState(st);

      execFileSync(process.execPath, [
        path.join(hubHome, 'runtime', 'guardian_daemon.cjs'),
        '--once',
        '--hub-home', hubHome,
        '--install-dir', resourcesDir
      ]);
      assert.equal(fs.existsSync(stagedPath), false);

      // Simulate Antigravity overwriting app.asar with v3.0.0 vanilla -> daemon --once auto-repairs it!
      createMockAsar(asarPath, { versionTag: 'v3.0.0' });
      assert.equal(inspectBootstrapStatus(asarPath).mainPatched, false);

      execFileSync(process.execPath, [
        path.join(hubHome, 'runtime', 'guardian_daemon.cjs'),
        '--once',
        '--hub-home', hubHome,
        '--install-dir', resourcesDir
      ]);
      const post = inspectBootstrapStatus(asarPath);
      assert.equal(post.mainPatched, true);
      assert.equal(post.preloadPatched, true);
      assert.ok(extractFile(asarPath, 'dist/main.js').toString('utf-8').includes('v3.0.0'));
    });

    // 10. Anti-downgrade guard, backup pruning, sidebar entry & Light/Dark theme support
    await test('10. Anti-downgrade guard, backup pruning, sidebar entry & Light/Dark theme support', async () => {
      const resourcesDir = path.join(tempRoot, 't10', 'resources');
      const hubHome = path.join(tempRoot, 't10', 'hub-home');
      const geminiDir = path.join(tempRoot, 't10', 'gemini');
      const asarPath = path.join(resourcesDir, 'app.asar');
      createMockAsar(asarPath, { versionTag: 'v3.0.0' });

      execFileSync(process.execPath, [
        path.join(REPO_ROOT, 'setup.cjs'),
        '--install-dir', resourcesDir,
        '--hub-home', hubHome,
        '--gemini-dir', geminiDir
      ]);

      // Stage a v3.0.0-based patch, then simulate Antigravity updating to v4.0.0 vanilla BEFORE swap
      const reg = new PluginRegistry({ hubHome, geminiDir });
      const stagedPath = path.join(resourcesDir, 'app.asar.hub-staged');
      fs.copyFileSync(asarPath, stagedPath);
      const st = reg.loadState();
      st.stagedPatch = {
        stagedPath,
        stagedSha256: sha256File(stagedPath),
        targetAsarPath: asarPath,
        targetBaseSha256: '0000000000000000000000000000000000000000000000000000000000000000'
      };
      reg.saveState(st);

      createMockAsar(asarPath, { versionTag: 'v4.0.0' });
      // Daemon --once must discard stale v3 staged file and immediately patch v4 instead of downgrading!
      execFileSync(process.execPath, [
        path.join(hubHome, 'runtime', 'guardian_daemon.cjs'),
        '--once',
        '--hub-home', hubHome,
        '--install-dir', resourcesDir
      ]);
      assert.equal(fs.existsSync(stagedPath), false);
      assert.equal(inspectBootstrapStatus(asarPath).mainPatched, true);
      assert.ok(extractFile(asarPath, 'dist/main.js').toString('utf-8').includes('v4.0.0'));

      // Backup pruning keeps at most 3 vanilla backups
      for (const ver of ['v5.1', 'v5.2', 'v5.3', 'v5.4']) {
        const tmpAsar = path.join(tempRoot, 't10', `vanilla-${ver}.asar`);
        createMockAsar(tmpAsar, { versionTag: ver });
        backupVanillaAsar(tmpAsar, reg);
      }
      const bakCount = fs.readdirSync(reg.layout.backupsDir).filter((f) => f.startsWith('app.asar.vanilla.') && f.endsWith('.bak')).length;
      assert.ok(bakCount <= 3, `expected <= 3 vanilla backups, got ${bakCount}`);

      // Verify preload_sandbox.cjs has sidebar entry (no top-right floating pill) and theme sync
      const sbSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'runtime', 'preload_sandbox.cjs'), 'utf-8');
      assert.equal(sbSrc.includes("doc.createElement('button');\n    btn.id = 'ag-hub-launcher-pill'"), false);
      assert.equal(sbSrc.includes("require('fs')"), false);
      assert.equal(sbSrc.includes("require('node:fs')"), false);
      assert.ok(sbSrc.includes('ag-hub-sidebar-item'));
      assert.ok(sbSrc.includes('自定义'));
      assert.ok(sbSrc.includes('customizations'));
      assert.ok(sbSrc.includes('detectHostTheme'));
      assert.ok(sbSrc.includes('theme-change'));

      // Verify ui.html has Light & Dark theme support
      const uiSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'sidecar', 'ui.html'), 'utf-8');
      assert.ok(uiSrc.includes('[data-theme="light"]'));
      assert.ok(uiSrc.includes('[data-theme="dark"]'));
      assert.ok(uiSrc.includes('theme-change'));
    });

    console.log(`\nALL TESTS PASSED (${passed}/10)`);
  } finally {
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
