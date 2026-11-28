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

  function parseRgbColor(colorStr) {
    const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(String(colorStr || '').trim());
    if (!m) return null;
    const a = m[4] !== undefined ? parseFloat(m[4]) : 1;
    if (a === 0) return null;
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a };
  }

  function detectHostTheme(doc) {
    try {
      const root = doc && doc.documentElement;
      if (root) {
        const dt = (root.getAttribute('data-theme') || root.getAttribute('data-color-scheme') || '').toLowerCase();
        if (dt === 'light' || dt === 'dark') return dt;
        if (root.classList.contains('dark')) return 'dark';
        if (root.classList.contains('light')) return 'light';
        const cs = String(root.style && root.style.colorScheme || '').toLowerCase();
        if (cs === 'light' || cs === 'dark') return cs;
      }
      if (doc && doc.body && typeof window.getComputedStyle === 'function') {
        const candidates = [
          doc.getElementById('ag-hub-sidebar-item')?.parentElement,
          doc.body,
          root
        ].filter(Boolean);
        for (const el of candidates) {
          const rgb = parseRgbColor(window.getComputedStyle(el).backgroundColor);
          if (rgb) {
            const lum = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
            return lum > 0.5 ? 'light' : 'dark';
          }
        }
      }
      if (typeof window.matchMedia === 'function') {
        return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      }
    } catch {}
    return 'light';
  }

  function fetchBundleSync() {
    try {
      const res = ipcRenderer.sendSync('ag-hub:get-preload-bundle-sync');
      if (res && typeof res === 'object') return res;
    } catch {}
    return { safeMode: false, serverInfo: null, hasStagedPatch: false, errorCount: 0, plugins: [] };
  }

  async function fetchBundleAsync() {
    try {
      const res = await ipcRenderer.invoke('ag-hub:get-preload-bundle');
      if (res && typeof res === 'object') return res;
    } catch {}
    return null;
  }

  function ensureSidebarStyle(doc) {
    if (!doc || (!doc.head && !doc.body)) return;
    if (doc.getElementById('ag-hub-sidebar-style')) return;
    const style = doc.createElement('style');
    style.id = 'ag-hub-sidebar-style';
    style.textContent = `
      [data-ag-hub-sidebar-btn="1"] {
        font-family: inherit;
        cursor: pointer;
        border: 0;
        background: transparent;
        text-align: left;
        width: 100%;
        display: flex;
        align-items: center;
        gap: 8px;
        transition: background-color 0.14s ease, color 0.14s ease;
        user-select: none;
      }
      [data-ag-hub-sidebar-btn="1"][data-ag-theme="light"]:hover {
        background-color: rgba(15, 23, 42, 0.06);
      }
      [data-ag-hub-sidebar-btn="1"][data-ag-theme="dark"]:hover {
        background-color: rgba(255, 255, 255, 0.08);
      }
      [data-ag-hub-sidebar-btn="1"] .ag-hub-sb-dot {
        margin-left: auto;
        width: 6px;
        height: 6px;
        border-radius: 999px;
        flex-shrink: 0;
      }
    `;
    (doc.head || doc.body).appendChild(style);
  }

  function normalizeLabelText(el) {
    return String(el && el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function findCustomizationsAnchor(doc) {
    if (!doc || !doc.body) return null;
    const candidates = doc.querySelectorAll('button, a, [role="button"]');
    let fallback = null;
    for (const el of candidates) {
      if (!el || el.id === 'ag-hub-sidebar-item' || el.closest('#ag-hub-modal-backdrop')) continue;
      const text = normalizeLabelText(el).toLowerCase();
      if (text !== '自定义' && text !== 'customizations') continue;
      if (typeof el.getBoundingClientRect !== 'function') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 48 || rect.width > 360 || rect.height < 22 || rect.height > 56 || rect.left > 320) continue;

      const containerText = normalizeLabelText(el.parentElement && el.parentElement.parentElement).toLowerCase();
      if (containerText.includes('自动化') || containerText.includes('automations')) {
        return el;
      }
      if (!fallback) fallback = el;
    }
    return fallback;
  }

  function stripActiveClasses(className) {
    const activeRe = /^(?:bg-accent|bg-muted|bg-secondary|bg-primary|text-accent-foreground|aria-selected|active|selected)(?:\/.*)?$/;
    return String(className || '')
      .split(/\s+/)
      .filter((c) => c && !activeRe.test(c))
      .join(' ');
  }

  function buildSidebarButton(doc, anchorEl, openModal, theme) {
    const btn = doc.createElement('button');
    btn.id = 'ag-hub-sidebar-item';
    btn.type = 'button';
    btn.setAttribute('data-ag-hub-sidebar-btn', '1');
    btn.setAttribute('data-ag-theme', theme);
    btn.title = '插件管理 (Alt+Shift+P)';

    const cleanedClass = stripActiveClasses(anchorEl.className);
    if (cleanedClass) btn.className = cleanedClass;

    // Match computed visual metrics of the anchor item so spacing/typography stay identical across versions
    try {
      const cs = window.getComputedStyle(anchorEl);
      if (cs) {
        btn.style.fontSize = cs.fontSize || '13px';
        btn.style.fontWeight = cs.fontWeight || '400';
        btn.style.lineHeight = cs.lineHeight || '1.4';
        btn.style.color = cs.color || (theme === 'dark' ? '#e5e7eb' : '#374151');
        btn.style.padding = cs.padding || '6px 10px';
        btn.style.borderRadius = cs.borderRadius || '8px';
        btn.style.minHeight = cs.height && cs.height !== 'auto' ? cs.height : '32px';
        if (cs.gap && cs.gap !== 'normal') btn.style.gap = cs.gap;
      }
    } catch {}

    const anchorSvg = anchorEl.querySelector('svg');
    const iconSize = (anchorSvg && anchorSvg.getAttribute('width')) || '16';
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(svgNS, 'svg');
    svg.setAttribute('width', iconSize);
    svg.setAttribute('height', iconSize);
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.style.flexShrink = '0';
    svg.style.opacity = '0.88';
    if (anchorSvg && anchorSvg.getAttribute('class')) {
      svg.setAttribute('class', anchorSvg.getAttribute('class'));
    }

    const p1 = doc.createElementNS(svgNS, 'rect');
    p1.setAttribute('x', '3'); p1.setAttribute('y', '3'); p1.setAttribute('width', '7'); p1.setAttribute('height', '7'); p1.setAttribute('rx', '1.5');
    const p2 = doc.createElementNS(svgNS, 'rect');
    p2.setAttribute('x', '14'); p2.setAttribute('y', '3'); p2.setAttribute('width', '7'); p2.setAttribute('height', '7'); p2.setAttribute('rx', '1.5');
    const p3 = doc.createElementNS(svgNS, 'rect');
    p3.setAttribute('x', '14'); p3.setAttribute('y', '14'); p3.setAttribute('width', '7'); p3.setAttribute('height', '7'); p3.setAttribute('rx', '1.5');
    const p4 = doc.createElementNS(svgNS, 'rect');
    p4.setAttribute('x', '3'); p4.setAttribute('y', '14'); p4.setAttribute('width', '7'); p4.setAttribute('height', '7'); p4.setAttribute('rx', '1.5');
    svg.appendChild(p1); svg.appendChild(p2); svg.appendChild(p3); svg.appendChild(p4);

    const labelSpan = doc.createElement('span');
    labelSpan.textContent = '插件管理';
    const anchorSpan = anchorEl.querySelector('span');
    if (anchorSpan && anchorSpan.className) {
      labelSpan.className = anchorSpan.className;
    }

    const dot = doc.createElement('span');
    dot.className = 'ag-hub-sb-dot';
    dot.style.display = 'none';

    btn.appendChild(svg);
    btn.appendChild(labelSpan);
    btn.appendChild(dot);
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      void openModal();
    });
    return btn;
  }

  function updateSidebarButtonStatus(doc, bundle, theme) {
    const btn = doc.getElementById('ag-hub-sidebar-item');
    if (!btn) return;
    btn.setAttribute('data-ag-theme', theme);
    const anchorEl = findCustomizationsAnchor(doc);
    if (anchorEl) {
      try {
        const cs = window.getComputedStyle(anchorEl);
        if (cs && cs.color) btn.style.color = cs.color;
      } catch {}
    }
    const dot = btn.querySelector('.ag-hub-sb-dot');
    if (dot && bundle) {
      if (bundle.errorCount > 0) {
        dot.style.display = 'inline-block';
        dot.style.backgroundColor = '#dc2626';
        btn.title = '插件管理 · 有插件加载异常';
      } else if (bundle.hasStagedPatch) {
        dot.style.display = 'inline-block';
        dot.style.backgroundColor = '#d97706';
        btn.title = '插件管理 · 有待重启生效的更新补丁';
      } else {
        dot.style.display = 'none';
        btn.title = '插件管理 (Alt+Shift+P)';
      }
    }
  }

  function ensureSidebarItem(doc, openModal, bundle, theme) {
    if (!doc || !doc.body) return;
    // Remove legacy floating pill if present from older builds
    const legacyPill = doc.getElementById('ag-hub-launcher-pill');
    if (legacyPill) legacyPill.remove();

    ensureSidebarStyle(doc);

    const existing = doc.getElementById('ag-hub-sidebar-item');
    if (existing && existing.isConnected) {
      updateSidebarButtonStatus(doc, bundle, theme);
      return;
    }

    const anchorEl = findCustomizationsAnchor(doc);
    if (!anchorEl || !anchorEl.parentElement) return;

    const btn = buildSidebarButton(doc, anchorEl, openModal, theme);
    const parent = anchorEl.parentElement;
    // If anchorEl is wrapped inside a dedicated single-child row wrapper, clone the wrapper cleanly
    if (parent.children.length === 1 && parent.parentElement) {
      const rowWrap = doc.createElement(parent.tagName || 'div');
      rowWrap.id = 'ag-hub-sidebar-row';
      if (parent.className) rowWrap.className = parent.className;
      rowWrap.appendChild(btn);
      parent.insertAdjacentElement('afterend', rowWrap);
    } else {
      anchorEl.insertAdjacentElement('afterend', btn);
    }
    updateSidebarButtonStatus(doc, bundle, theme);
  }

  function buildManagerModalOverlay(doc, initialBundle) {
    if (!doc || !doc.body) return null;
    let backdrop = doc.getElementById('ag-hub-modal-backdrop');
    if (backdrop) return { backdrop, openModal: backdrop._openModal, applyModalTheme: backdrop._applyModalTheme };

    backdrop = doc.createElement('div');
    backdrop.id = 'ag-hub-modal-backdrop';
    backdrop.style.cssText = [
      'position:fixed',
      'inset:0',
      'z-index:2147483646',
      'background:rgba(15,23,42,0.42)',
      'backdrop-filter:blur(4px)',
      'display:none',
      'align-items:center',
      'justify-content:center'
    ].join(';');

    const card = doc.createElement('div');
    card.style.cssText = [
      'width:min(1020px,90vw)',
      'height:min(740px,86vh)',
      'border-radius:12px',
      'box-shadow:0 20px 60px rgba(0,0,0,0.28)',
      'display:flex',
      'flex-direction:column',
      'overflow:hidden',
      'transition:background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease'
    ].join(';');

    const topBar = doc.createElement('div');
    topBar.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:11px 16px;font-family:system-ui,-apple-system,sans-serif;font-size:13px;';
    const title = doc.createElement('span');
    title.textContent = '插件管理';
    title.style.fontWeight = '600';

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.title = '关闭 (Esc)';
    closeBtn.textContent = '✕';
    closeBtn.style.cssText = 'width:26px;height:26px;border-radius:6px;border:0;background:transparent;cursor:pointer;font-size:13px;display:inline-flex;align-items:center;justify-content:center;';
    closeBtn.onclick = () => { backdrop.style.display = 'none'; };

    topBar.appendChild(title);
    topBar.appendChild(closeBtn);

    const frame = doc.createElement('iframe');
    frame.id = 'ag-hub-modal-iframe';
    frame.style.cssText = 'flex:1;width:100%;border:0;';

    card.appendChild(topBar);
    card.appendChild(frame);
    backdrop.appendChild(card);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.style.display = 'none';
    });
    doc.body.appendChild(backdrop);

    function applyModalTheme(theme) {
      const isDark = theme === 'dark';
      backdrop.style.background = isDark ? 'rgba(0,0,0,0.62)' : 'rgba(15,23,42,0.36)';
      card.style.background = isDark ? '#14171f' : '#ffffff';
      card.style.color = isDark ? '#f3f4f6' : '#1f2937';
      card.style.border = isDark ? '1px solid rgba(255,255,255,0.12)' : '1px solid rgba(15,23,42,0.12)';
      topBar.style.background = isDark ? '#191d27' : '#f8f9fb';
      topBar.style.borderBottom = isDark ? '1px solid rgba(255,255,255,0.09)' : '1px solid #e5e7eb';
      closeBtn.style.color = isDark ? '#9ca3af' : '#6b7280';
      frame.style.background = isDark ? '#111318' : '#ffffff';
      try {
        if (frame.contentWindow) {
          frame.contentWindow.postMessage({ type: 'theme-change', payload: { theme } }, '*');
        }
      } catch {}
    }
    applyModalTheme(detectHostTheme(doc));
    backdrop._applyModalTheme = applyModalTheme;

    let latestBundle = initialBundle;
    async function openModal() {
      const fresh = await fetchBundleAsync();
      if (fresh) latestBundle = fresh;
      const theme = detectHostTheme(doc);
      applyModalTheme(theme);
      const serverInfo = latestBundle && latestBundle.serverInfo;
      if (serverInfo && serverInfo.port) {
        const tok = serverInfo.token
          ? `?token=${encodeURIComponent(serverInfo.token)}&embed=modal&theme=${theme}`
          : `?embed=modal&theme=${theme}`;
        frame.src = `http://${serverInfo.host || '127.0.0.1'}:${serverInfo.port}/ui.html${tok}`;
      } else {
        const fg = theme === 'dark' ? '#e5e7eb' : '#1f2937';
        const bg = theme === 'dark' ? '#111318' : '#ffffff';
        frame.srcdoc = `<div style="font-family:system-ui,sans-serif;color:${fg};background:${bg};padding:32px;height:100%"><h3>插件管理后台服务未连接</h3><p>请在右侧 Sidecar 面板点开一次「插件管理中心」，或刷新后再试。</p></div>`;
      }
      backdrop.style.display = 'flex';
    }
    backdrop._openModal = openModal;
    return { backdrop, openModal, applyModalTheme };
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

  let latestBundle = fetchBundleSync();
  const attach = () => {
    const modal = buildManagerModalOverlay(document, latestBundle);
    if (modal) {
      const curTheme = detectHostTheme(document);
      ensureSidebarItem(document, modal.openModal, latestBundle, curTheme);

      window.addEventListener('keydown', (ev) => {
        if (ev.altKey && ev.shiftKey && String(ev.key).toLowerCase() === 'p') {
          ev.preventDefault();
          void modal.openModal();
        } else if (ev.key === 'Escape' && modal.backdrop.style.display === 'flex') {
          modal.backdrop.style.display = 'none';
        }
      });

      const syncThemeAndSidebar = () => {
        const t = detectHostTheme(document);
        modal.applyModalTheme(t);
        ensureSidebarItem(document, modal.openModal, latestBundle, t);
      };

      if (typeof window.matchMedia === 'function') {
        const mq = window.matchMedia('(prefers-color-scheme: dark)');
        mq.addEventListener?.('change', syncThemeAndSidebar);
      }

      const rootObserver = new MutationObserver(() => syncThemeAndSidebar());
      if (document.documentElement) {
        rootObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme'] });
      }
    }

    applyBundle(document, latestBundle);

    let timer = null;
    const observer = new MutationObserver(() => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        if (modal) {
          ensureSidebarItem(document, modal.openModal, latestBundle, detectHostTheme(document));
        }
        if (activeDomPatches.length > 0) {
          applyDomPatchesToRoot(document.body, activeDomPatches);
        }
      }, 150);
    });
    observer.observe(document.body, { childList: true, subtree: true });

    setInterval(async () => {
      if (document.hidden) return;
      const fresh = await fetchBundleAsync();
      if (fresh) {
        latestBundle = fresh;
        applyBundle(document, fresh);
        if (modal) {
          ensureSidebarItem(document, modal.openModal, fresh, detectHostTheme(document));
        }
      }
    }, 3000);
  };

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', attach, { once: true });
  } else {
    attach();
  }
})();
