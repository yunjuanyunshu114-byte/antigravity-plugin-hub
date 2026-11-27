'use strict';

(function initAgHubSandboxPreload() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.top !== window || globalThis.__AG_HUB_SANDBOX_PRELOAD__) return;
  globalThis.__AG_HUB_SANDBOX_PRELOAD__ = true;

  const { ipcRenderer } = require('electron');

  function createSlotCoordinator() {
    const items = [];
    function register(pluginId, slot, size = {}) {
      const normalizedSlot = slot || 'none';
      if (normalizedSlot === 'none') return null;
      const idx = items.findIndex((i) => i.pluginId === pluginId);
      const rec = {
        pluginId,
        slot: normalizedSlot,
        width: Number(size.width || 140),
        height: Number(size.height || 44)
      };
      if (idx >= 0) items[idx] = rec;
      else items.push(rec);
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
      for (let i = 0; i < index; i++) offsetY += peers[i].height + gap;
      const baseZ = 2147480000 + index;
      switch (target.slot) {
        case 'bottom-right': return { slot: target.slot, index, position: 'fixed', bottom: offsetY, right: baseMargin, zIndex: baseZ };
        case 'bottom-left': return { slot: target.slot, index, position: 'fixed', bottom: offsetY, left: baseMargin, zIndex: baseZ };
        case 'top-right': return { slot: target.slot, index, position: 'fixed', top: offsetY + 36, right: baseMargin, zIndex: baseZ };
        case 'top-left': return { slot: target.slot, index, position: 'fixed', top: offsetY + 36, left: baseMargin, zIndex: baseZ };
        default: return { slot: target.slot, index, position: 'relative', order: index, zIndex: baseZ };
      }
    }
    return { register, unregister, getLayoutFor };
  }

  function applyDomPatchesToRoot(rootEl, patches) {
    if (!rootEl || !Array.isArray(patches) || patches.length === 0) return 0;
    let applied = 0;
    for (const rule of patches) {
      if (!rule || !rule.match) continue;
      let nodes = [];
      try {
        nodes = Array.from(rootEl.querySelectorAll(rule.selector || '*'));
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

  function fetchBundleSync() {
    try {
      const res = ipcRenderer.sendSync('ag-hub:get-preload-bundle-sync');
      if (res && typeof res === 'object') return res;
    } catch {}
    return { safeMode: false, serverInfo: null, plugins: [] };
  }

  async function fetchBundleAsync() {
    try {
      const res = await ipcRenderer.invoke('ag-hub:get-preload-bundle');
      if (res && typeof res === 'object') return res;
    } catch {}
    return null;
  }

  function buildManagerModalOverlay(doc, initialBundle) {
    if (!doc || !doc.body) return null;
    let backdrop = doc.getElementById('ag-hub-modal-backdrop');
    if (backdrop) return { backdrop, openModal: backdrop._openModal };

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

    let latestBundle = initialBundle;
    async function openModal() {
      const fresh = await fetchBundleAsync();
      if (fresh) latestBundle = fresh;
      const serverInfo = latestBundle && latestBundle.serverInfo;
      if (serverInfo && serverInfo.port) {
        const tok = serverInfo.token ? `?token=${encodeURIComponent(serverInfo.token)}&embed=modal` : '?embed=modal';
        frame.src = `http://${serverInfo.host || '127.0.0.1'}:${serverInfo.port}/ui.html${tok}`;
      } else {
        frame.srcdoc = '<div style="font-family:system-ui,sans-serif;color:#e2e8f0;padding:32px"><h3>Plugin Hub Sidecar 面板尚未启动</h3><p>请先在右侧 Sidecar 面板点开一次「插件管理中心」，或点击刷新后再试。</p></div>';
      }
      backdrop.style.display = 'flex';
    }
    backdrop._openModal = openModal;
    return { backdrop, openModal };
  }

  function mountFloatingLauncher(doc, openModal) {
    if (!doc || !doc.body || doc.getElementById('ag-hub-launcher-pill')) return;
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
    btn.addEventListener('click', () => { void openModal(); });
    doc.body.appendChild(btn);

    window.addEventListener('keydown', (ev) => {
      if (ev.altKey && ev.shiftKey && String(ev.key).toLowerCase() === 'p') {
        ev.preventDefault();
        void openModal();
      }
    });
  }

  const slotCoordinator = createSlotCoordinator();
  const mounted = new Map();
  let activeDomPatches = [];

  function applyBundle(doc, bundle) {
    if (!doc || !doc.body || !bundle) return;
    let stage = doc.getElementById('ag-hub-stage');
    if (!stage) {
      stage = doc.createElement('div');
      stage.id = 'ag-hub-stage';
      doc.body.appendChild(stage);
    }

    const enabledIds = new Set();
    const nextDomPatches = [];

    if (!bundle.safeMode && Array.isArray(bundle.plugins)) {
      for (const p of bundle.plugins) {
        if (!p || !p.enabled) continue;
        enabledIds.add(p.id);
        if (Array.isArray(p.domPatches)) nextDomPatches.push(...p.domPatches);
        if (mounted.has(p.id)) continue;

        const cleanups = [];
        if (p.cssText) {
          const styleEl = doc.createElement('style');
          styleEl.setAttribute('data-ag-plugin-style', p.id);
          styleEl.textContent = p.cssText;
          (doc.head || doc.body).appendChild(styleEl);
          cleanups.push(() => styleEl.remove());
        }

        if (p.rendererCode) {
          const container = doc.createElement('div');
          container.setAttribute('data-ag-plugin-id', p.id);
          stage.appendChild(container);
          cleanups.push(() => container.remove());

          const slotPos = slotCoordinator.register(p.id, p.slot, { width: 160, height: 42 });
          if (slotPos && slotPos.position === 'fixed') {
            container.style.position = 'fixed';
            container.style.zIndex = String(slotPos.zIndex);
            if (slotPos.bottom !== undefined) container.style.bottom = `${slotPos.bottom}px`;
            if (slotPos.top !== undefined) container.style.top = `${slotPos.top}px`;
            if (slotPos.left !== undefined) container.style.left = `${slotPos.left}px`;
            if (slotPos.right !== undefined) container.style.right = `${slotPos.right}px`;
          }
          cleanups.push(() => slotCoordinator.unregister(p.id));

          try {
            const mod = { exports: {} };
            const fn = new Function('exports', 'module', 'document', 'window', p.rendererCode);
            fn(mod.exports, mod, doc, window);
            if (mod.exports && typeof mod.exports.mount === 'function') {
              const disposer = mod.exports.mount({
                pluginId: p.id,
                container,
                slotLayout: slotPos,
                settings: p.settings || {},
                logger: { info: () => {}, error: (m) => console.error(`[ag-hub:${p.id}]`, m) }
              });
              if (typeof disposer === 'function') cleanups.push(disposer);
            }
          } catch (err) {
            console.error(`[ag-hub] renderer mount failed for ${p.id}:`, err);
          }
        }
        mounted.set(p.id, { cleanups });
      }
    }

    for (const [id, info] of Array.from(mounted.entries())) {
      if (!enabledIds.has(id)) {
        for (const fn of info.cleanups) {
          try { fn(); } catch {}
        }
        mounted.delete(id);
      }
    }

    activeDomPatches = nextDomPatches;
    if (activeDomPatches.length > 0) {
      applyDomPatchesToRoot(doc.body, activeDomPatches);
    }
  }

  const initialBundle = fetchBundleSync();
  const attach = () => {
    const modal = buildManagerModalOverlay(document, initialBundle);
    if (modal) mountFloatingLauncher(document, modal.openModal);
    applyBundle(document, initialBundle);

    let timer = null;
    const observer = new MutationObserver(() => {
      if (timer || activeDomPatches.length === 0) return;
      timer = setTimeout(() => {
        timer = null;
        if (activeDomPatches.length > 0) {
          applyDomPatchesToRoot(document.body, activeDomPatches);
        }
      }, 120);
    });
    observer.observe(document.body, { childList: true, subtree: true });

    setInterval(async () => {
      const fresh = await fetchBundleAsync();
      if (fresh) applyBundle(document, fresh);
    }, 3000);
  };

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', attach, { once: true });
  } else {
    attach();
  }
})();
