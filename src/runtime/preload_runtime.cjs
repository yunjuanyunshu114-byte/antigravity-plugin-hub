'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { PluginRegistry } = require('../core/registry.cjs');
const { readJsonSafe, safeJoin, isFile } = require('../core/paths.cjs');

/**
 * Pure slot layout coordinator so multiple widgets claiming the same corner
 * automatically stack without overlapping.
 */
function createSlotCoordinator() {
  const items = []; // [{ pluginId, slot, width, height }]

  function register(pluginId, slot, size = {}) {
    const normalizedSlot = slot || 'none';
    if (normalizedSlot === 'none') return null;

    const existingIdx = items.findIndex((i) => i.pluginId === pluginId);
    const record = {
      pluginId,
      slot: normalizedSlot,
      width: Number(size.width || 140),
      height: Number(size.height || 44)
    };
    if (existingIdx >= 0) items[existingIdx] = record;
    else items.push(record);

    return getLayoutFor(pluginId);
  }

  function unregister(pluginId) {
    const idx = items.findIndex((i) => i.pluginId === pluginId);
    if (idx >= 0) items.splice(idx, 1);
  }

  function getLayoutFor(pluginId) {
    const target = items.find((i) => i.pluginId === pluginId);
    if (!target) return null;
    const peers = items.filter((i) => i.slot === target.slot);
    const index = peers.findIndex((i) => i.pluginId === pluginId);

    const gap = 12;
    const baseMargin = 16;
    let offsetY = baseMargin;
    for (let i = 0; i < index; i++) {
      offsetY += peers[i].height + gap;
    }

    const baseZ = 2147480000 + index;
    switch (target.slot) {
      case 'bottom-right':
        return { slot: target.slot, index, position: 'fixed', bottom: offsetY, right: baseMargin, zIndex: baseZ };
      case 'bottom-left':
        return { slot: target.slot, index, position: 'fixed', bottom: offsetY, left: baseMargin, zIndex: baseZ };
      case 'top-right':
        return { slot: target.slot, index, position: 'fixed', top: offsetY + 36, right: baseMargin, zIndex: baseZ };
      case 'top-left':
        return { slot: target.slot, index, position: 'fixed', top: offsetY + 36, left: baseMargin, zIndex: baseZ };
      default:
        return { slot: target.slot, index, position: 'relative', order: index, zIndex: baseZ };
    }
  }

  function getAllLayouts() {
    const out = {};
    for (const item of items) {
      out[item.pluginId] = getLayoutFor(item.pluginId);
    }
    return out;
  }

  return { register, unregister, getLayoutFor, getAllLayouts };
}

function applyDomPatchesToRoot(rootEl, patches) {
  if (!rootEl || !Array.isArray(patches) || patches.length === 0) return 0;
  let applied = 0;
  for (const rule of patches) {
    if (!rule || !rule.match) continue;
    let nodes = [];
    try {
      if (typeof rootEl.querySelectorAll === 'function') {
        nodes = Array.from(rootEl.querySelectorAll(rule.selector || '*'));
      }
    } catch {
      continue;
    }
    for (const node of nodes) {
      if (rule.attr && typeof node.getAttribute === 'function') {
        const curAttr = node.getAttribute(rule.attr);
        if (typeof curAttr === 'string') {
          const nextAttr = rule.exact
            ? (curAttr.trim() === rule.match ? rule.replace : curAttr)
            : curAttr.split(rule.match).join(rule.replace);
          if (nextAttr !== curAttr) {
            node.setAttribute(rule.attr, nextAttr);
            applied++;
          }
        }
      } else if (node.childNodes) {
        for (const child of Array.from(node.childNodes)) {
          if (child.nodeType === 3 && typeof child.nodeValue === 'string') {
            const orig = child.nodeValue;
            const next = rule.exact
              ? (orig.trim() === rule.match ? orig.replace(orig.trim(), rule.replace) : orig)
              : orig.split(rule.match).join(rule.replace);
            if (next !== orig) {
              child.nodeValue = next;
              applied++;
            }
          }
        }
      }
    }
  }
  return applied;
}

function buildManagerModalOverlay(doc, registry) {
  if (!doc || !doc.body) return null;
  let backdrop = doc.getElementById('ag-hub-modal-backdrop');
  if (backdrop) return backdrop;

  backdrop = doc.createElement('div');
  backdrop.id = 'ag-hub-modal-backdrop';
  backdrop.style.cssText = [
    'position:fixed',
    'inset:0',
    'z-index:2147483646',
    'background:rgba(10,12,18,0.68)',
    'backdrop-filter:blur(6px)',
    'display:none',
    'align-items:center',
    'justify-content:center'
  ].join(';');

  const card = doc.createElement('div');
  card.style.cssText = [
    'width:min(1040px,92vw)',
    'height:min(760px,88vh)',
    'background:#12151f',
    'color:#eef2ff',
    'border:1px solid rgba(148,163,184,0.28)',
    'border-radius:14px',
    'box-shadow:0 24px 70px rgba(0,0,0,0.55)',
    'display:flex',
    'flex-direction:column',
    'overflow:hidden'
  ].join(';');

  const topBar = doc.createElement('div');
  topBar.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:10px 16px;border-bottom:1px solid rgba(148,163,184,0.18);font-family:system-ui,sans-serif;font-size:13px;';
  const title = doc.createElement('span');
  title.textContent = 'Antigravity 插件管理中心 (Plugin Hub)';
  title.style.fontWeight = '600';

  const closeBtn = doc.createElement('button');
  closeBtn.textContent = '✕ 关闭';
  closeBtn.style.cssText = 'background:rgba(255,255,255,0.08);color:#fff;border:0;border-radius:6px;padding:4px 10px;cursor:pointer;font-size:12px;';
  closeBtn.onclick = () => { backdrop.style.display = 'none'; };

  topBar.appendChild(title);
  topBar.appendChild(closeBtn);

  const frame = doc.createElement('iframe');
  frame.id = 'ag-hub-modal-iframe';
  frame.style.cssText = 'flex:1;width:100%;border:0;background:#0f1117;';

  card.appendChild(topBar);
  card.appendChild(frame);
  backdrop.appendChild(card);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) backdrop.style.display = 'none';
  });
  doc.body.appendChild(backdrop);

  function openModal() {
    const serverInfo = readJsonSafe(registry.layout.runtimeServerPath, null);
    if (serverInfo && serverInfo.port) {
      const tok = serverInfo.token ? `?token=${encodeURIComponent(serverInfo.token)}&embed=modal` : '?embed=modal';
      frame.src = `http://${serverInfo.host || '127.0.0.1'}:${serverInfo.port}/ui.html${tok}`;
    } else {
      frame.srcdoc = '<div style="font-family:system-ui,sans-serif;color:#e2e8f0;padding:32px"><h3>Plugin Hub 后台服务未连接</h3><p>请在右侧 Sidecar 面板打开「插件管理器」或运行 <code>npm run serve</code> 后重试。</p></div>';
    }
    backdrop.style.display = 'flex';
  }

  return { backdrop, openModal };
}

function mountFloatingLauncher(doc, openModal) {
  if (!doc || !doc.body) return;
  if (doc.getElementById('ag-hub-launcher-pill')) return;

  const btn = doc.createElement('button');
  btn.id = 'ag-hub-launcher-pill';
  btn.title = '打开 Antigravity 插件管理器 (Alt+Shift+P)';
  btn.textContent = '🧩 插件中心';
  btn.style.cssText = [
    'position:fixed',
    'top:10px',
    'right:150px',
    'z-index:2147483640',
    'padding:4px 10px',
    'border-radius:999px',
    'border:1px solid rgba(139,92,246,0.45)',
    'background:rgba(24,26,38,0.88)',
    'color:#e9d5ff',
    'font-family:system-ui,sans-serif',
    'font-size:12px',
    'font-weight:600',
    'cursor:pointer',
    'box-shadow:0 4px 14px rgba(0,0,0,0.28)'
  ].join(';');
  btn.addEventListener('click', openModal);
  doc.body.appendChild(btn);

  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', (ev) => {
      if (ev.altKey && ev.shiftKey && String(ev.key).toLowerCase() === 'p') {
        ev.preventDefault();
        openModal();
      }
    });
  }
}

function bootPreloadRuntime(options = {}) {
  const registry = new PluginRegistry({
    hubHome: options.hubHome,
    geminiDir: options.geminiDir
  });
  registry.ensureStorage();

  const slotCoordinator = createSlotCoordinator();
  const mountedPlugins = new Map(); // id -> { cleanupFns }

  function syncDomPlugins(doc) {
    if (!doc || !doc.body) return;
    let stage = doc.getElementById('ag-hub-stage');
    if (!stage) {
      stage = doc.createElement('div');
      stage.id = 'ag-hub-stage';
      doc.body.appendChild(stage);
    }

    const config = registry.loadConfig();
    const state = registry.loadState();
    const isSafeMode = process.env.AG_HUB_SAFE_MODE === '1' || Boolean(config.safeMode) || Number(state.bootAttempts || 0) >= 3;
    const plugins = registry.listPlugins();
    const enabledIds = new Set();

    if (!isSafeMode) {
      for (const plugin of plugins) {
        if (!plugin.enabled) continue;
        enabledIds.add(plugin.id);
        if (mountedPlugins.has(plugin.id)) continue;

        const cleanups = [];
        // 1. Mount styles
        if (plugin.styles) {
          try {
            const cssPath = safeJoin(plugin.pluginDir, plugin.styles);
            if (isFile(cssPath)) {
              const styleEl = doc.createElement('style');
              styleEl.setAttribute('data-ag-plugin-style', plugin.id);
              styleEl.textContent = fs.readFileSync(cssPath, 'utf-8');
              (doc.head || doc.body).appendChild(styleEl);
              cleanups.push(() => styleEl.remove());
            }
          } catch (err) {
            registry.appendLog(plugin.id, 'error', `样式加载失败: ${err.message}`);
          }
        }

        // 2. Mount isolated wrapper element
        const container = doc.createElement('div');
        container.setAttribute('data-ag-plugin-id', plugin.id);
        stage.appendChild(container);
        cleanups.push(() => container.remove());

        const slotPos = slotCoordinator.register(plugin.id, plugin.slot, { width: 160, height: 42 });
        if (slotPos && slotPos.position === 'fixed') {
          container.style.position = 'fixed';
          container.style.zIndex = String(slotPos.zIndex);
          if (slotPos.bottom !== undefined) container.style.bottom = `${slotPos.bottom}px`;
          if (slotPos.top !== undefined) container.style.top = `${slotPos.top}px`;
          if (slotPos.left !== undefined) container.style.left = `${slotPos.left}px`;
          if (slotPos.right !== undefined) container.style.right = `${slotPos.right}px`;
        }
        cleanups.push(() => slotCoordinator.unregister(plugin.id));

        // 3. Run renderer or legacy preload safely
        const entryRel = plugin.renderer || plugin.preload;
        if (entryRel) {
          try {
            const abs = safeJoin(plugin.pluginDir, entryRel);
            if (isFile(abs)) {
              delete require.cache[require.resolve(abs)];
              const mod = require(abs);
              if (mod && typeof mod.mount === 'function') {
                const disposer = mod.mount({
                  pluginId: plugin.id,
                  container,
                  slotLayout: slotPos,
                  settings: plugin.settings || {},
                  logger: {
                    info: (m) => registry.appendLog(plugin.id, 'info', m),
                    error: (m) => registry.appendLog(plugin.id, 'error', m)
                  }
                });
                if (typeof disposer === 'function') cleanups.push(disposer);
              }
            }
          } catch (err) {
            registry.appendLog(plugin.id, 'error', `渲染层脚本异常（已隔离）: ${err.message}`);
          }
        }

        mountedPlugins.set(plugin.id, { cleanups });
      }
    }

    // Unmount disabled or removed plugins live
    for (const [id, info] of Array.from(mountedPlugins.entries())) {
      if (!enabledIds.has(id)) {
        for (const fn of info.cleanups) {
          try { fn(); } catch {}
        }
        mountedPlugins.delete(id);
      }
    }

    // Apply declarative DOM patches (i18n etc.)
    const allDomPatches = [];
    if (!isSafeMode) {
      for (const p of plugins) {
        if (p.enabled && Array.isArray(p.domPatches)) {
          allDomPatches.push(...p.domPatches);
        }
      }
    }
    if (allDomPatches.length > 0) {
      applyDomPatchesToRoot(doc.body, allDomPatches);
    }
  }

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const attach = () => {
      const modal = buildManagerModalOverlay(document, registry);
      if (modal) mountFloatingLauncher(document, modal.openModal);
      syncDomPlugins(document);

      let timer = null;
      const observer = new MutationObserver(() => {
        if (timer) return;
        timer = setTimeout(() => {
          timer = null;
          const plugins = registry.listPlugins().filter((p) => p.enabled && p.domPatches && p.domPatches.length > 0);
          const patches = plugins.flatMap((p) => p.domPatches);
          if (patches.length > 0) applyDomPatchesToRoot(document.body, patches);
        }, 120);
      });
      observer.observe(document.body, { childList: true, subtree: true });

      setInterval(() => syncDomPlugins(document), 2500).unref?.();
    };

    if (document.readyState === 'loading') {
      window.addEventListener('DOMContentLoaded', attach, { once: true });
    } else {
      attach();
    }
  }

  return {
    slotCoordinator,
    syncDomPlugins
  };
}

module.exports = {
  createSlotCoordinator,
  applyDomPatchesToRoot,
  bootPreloadRuntime
};
