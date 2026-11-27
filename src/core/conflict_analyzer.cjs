'use strict';

const fs = require('node:fs');
const { extractFile, normalizeRelPath } = require('./asar.cjs');

/**
 * Applies a single static patch rule cleanly to text content.
 * Returns { content, matchedCount } without mutating if no match was found.
 */
function applyStaticPatchRule(content, rule) {
  const text = String(content ?? '');
  if (!rule || !rule.match) {
    return { content: text, matchedCount: 0 };
  }
  if (rule.isRegex) {
    const flags = rule.flags && rule.flags.includes('g') ? rule.flags : `${rule.flags || ''}g`;
    const re = new RegExp(rule.match, flags);
    let matchedCount = 0;
    const next = text.replace(re, (...args) => {
      matchedCount++;
      if (rule.replace.includes('$')) {
        // Standard String.prototype.replace substitution on single match
        const singleRe = new RegExp(rule.match, flags.replace(/g/g, ''));
        return args[0].replace(singleRe, rule.replace);
      }
      return rule.replace;
    });
    return { content: next, matchedCount };
  }

  const parts = text.split(rule.match);
  const matchedCount = parts.length - 1;
  if (matchedCount === 0) {
    return { content: text, matchedCount: 0 };
  }
  return { content: parts.join(rule.replace), matchedCount };
}

function findMatchSpans(text, rule) {
  const spans = [];
  if (!rule || !rule.match) return spans;
  if (rule.isRegex) {
    const flags = rule.flags && rule.flags.includes('g') ? rule.flags : `${rule.flags || ''}g`;
    const re = new RegExp(rule.match, flags);
    let m;
    while ((m = re.exec(text)) !== null) {
      spans.push({ start: m.index, end: m.index + Math.max(1, m[0].length) });
      if (m[0].length === 0) re.lastIndex++;
    }
    return spans;
  }
  let idx = 0;
  while ((idx = text.indexOf(rule.match, idx)) !== -1) {
    spans.push({ start: idx, end: idx + rule.match.length });
    idx += Math.max(1, rule.match.length);
  }
  return spans;
}

function spansOverlap(a, b) {
  return a.start < b.end && b.start < a.end;
}

/**
 * Analyzes all enabled plugins (plus optional candidatePlugin) for 6 conflict classes.
 */
function analyzeConflicts(plugins, options = {}) {
  const list = Array.isArray(plugins) ? [...plugins] : [];
  if (options.candidatePlugin) {
    list.push(options.candidatePlugin);
  }

  const activeList = options.includeDisabled
    ? list
    : list.filter((p) => p && p.enabled !== false);

  const conflicts = [];

  // 1. ID collisions
  const idMap = new Map();
  for (const p of list) {
    if (!p || !p.id) continue;
    if (idMap.has(p.id)) {
      conflicts.push({
        type: 'id_collision',
        severity: 'error',
        pluginIds: [idMap.get(p.id).id, p.id],
        key: p.id,
        message: `存在重复的插件 ID "${p.id}"`,
        resolution: '卸载重复插件或更改插件清单中的 id 字段'
      });
    } else {
      idMap.set(p.id, p);
    }
  }

  // 2. IPC channel collisions
  const ipcOwners = new Map();
  for (const p of activeList) {
    for (const ch of (p.ipcChannels || [])) {
      if (!ipcOwners.has(ch)) {
        ipcOwners.set(ch, []);
      }
      ipcOwners.get(ch).push(p);
    }
  }
  for (const [channel, owners] of ipcOwners.entries()) {
    if (owners.length > 1) {
      const hasLegacy = owners.some((o) => String(o.type || '').startsWith('legacy'));
      conflicts.push({
        type: 'ipc_collision',
        severity: hasLegacy ? 'error' : 'warning',
        pluginIds: owners.map((o) => o.id),
        key: channel,
        message: `IPC 通道 "${channel}" 被多个插件同时注册（${owners.map((o) => o.id).join(', ')}）`,
        resolution: hasLegacy
          ? '运行时 IPC 保护层会保留高优先级插件并拦截后续冲突注册；建议仅启用其中一个或升级为 Hub 命名空间通道'
          : '可使用 Hub 隔离通道自动隔离'
      });
    }
  }

  // 3. Global variable / contextBridge collisions
  const globalOwners = new Map();
  for (const p of activeList) {
    for (const g of (p.globals || [])) {
      if (!globalOwners.has(g)) globalOwners.set(g, []);
      globalOwners.get(g).push(p);
    }
  }
  for (const [key, owners] of globalOwners.entries()) {
    if (owners.length > 1) {
      conflicts.push({
        type: 'global_collision',
        severity: 'error',
        pluginIds: owners.map((o) => o.id),
        key,
        message: `全局对象键 "${key}" 被多个插件声明占用（${owners.map((o) => o.id).join(', ')}）`,
        resolution: '禁用其中一个插件或修改全局导出键名以避免互相覆盖'
      });
    }
  }

  // 4. HUD Dock Slot overlap (auto-coordinated by SlotCoordinator -> warning)
  const slotMap = {};
  for (const p of activeList) {
    const slot = p.slot || 'none';
    if (slot === 'none') continue;
    if (!slotMap[slot]) slotMap[slot] = [];
    slotMap[slot].push(p.id);
  }
  for (const [slot, owners] of Object.entries(slotMap)) {
    if (owners.length > 1) {
      conflicts.push({
        type: 'slot_overlap',
        severity: 'warning',
        pluginIds: owners,
        key: slot,
        message: `多个插件请求同一界面停靠槽位 "${slot}"（${owners.join(', ')}）`,
        resolution: 'Hub 槽位协调器将自动错位排布避免遮挡，无需手动卸载'
      });
    }
  }

  // 5. Static ASAR patch collisions
  const filePatches = new Map();
  for (const p of activeList) {
    for (const rule of (p.staticPatches || [])) {
      const target = normalizeRelPath(rule.targetFile);
      if (!filePatches.has(target)) filePatches.set(target, []);
      filePatches.get(target).push({ pluginId: p.id, rule });
    }
  }
  for (const [targetFile, items] of filePatches.entries()) {
    if (items.length <= 1) continue;
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i];
        const b = items[j];
        if (a.pluginId === b.pluginId) continue;
        const exactSameAnchor = a.rule.match === b.rule.match && Boolean(a.rule.isRegex) === Boolean(b.rule.isRegex);
        conflicts.push({
          type: 'static_patch_collision',
          severity: exactSameAnchor ? 'error' : 'warning',
          pluginIds: [a.pluginId, b.pluginId],
          key: targetFile,
          message: exactSameAnchor
            ? `静态补丁严重冲突：${a.pluginId} 与 ${b.pluginId} 对 "${targetFile}" 使用了相同匹配锚点`
            : `静态补丁同文件叠加：${a.pluginId} 与 ${b.pluginId} 均修改 "${targetFile}"（将按优先级顺序依次合成）`,
          resolution: exactSameAnchor
            ? '这两个静态补丁不可同时生效，请禁用其中一个'
            : '请确认补丁顺序并执行干跑校验'
        });
      }
    }
  }

  // 6. Antigravity skill / sidecar folder name collisions
  const skillOwners = new Map();
  const sidecarOwners = new Map();
  for (const p of activeList) {
    for (const sk of (p.skills || [])) {
      if (!skillOwners.has(sk)) skillOwners.set(sk, []);
      skillOwners.get(sk).push(p.id);
    }
    for (const sc of (p.sidecars || [])) {
      if (!sidecarOwners.has(sc)) sidecarOwners.set(sc, []);
      sidecarOwners.get(sc).push(p.id);
    }
  }
  for (const [sk, owners] of skillOwners.entries()) {
    if (owners.length > 1) {
      conflicts.push({
        type: 'antigravity_asset_collision',
        severity: 'error',
        pluginIds: owners,
        key: `skills/${sk}`,
        message: `Skill 目录名 "${sk}" 在多个插件中重复（${owners.join(', ')}）`,
        resolution: '重命名或禁用重复提供该 Skill 的插件'
      });
    }
  }
  for (const [sc, owners] of sidecarOwners.entries()) {
    if (owners.length > 1) {
      conflicts.push({
        type: 'antigravity_asset_collision',
        severity: 'error',
        pluginIds: owners,
        key: `sidecars/${sc}`,
        message: `Sidecar 目录名 "${sc}" 在多个插件中重复（${owners.join(', ')}）`,
        resolution: '重命名或禁用重复提供该 Sidecar 的插件'
      });
    }
  }

  const errors = conflicts.filter((c) => c.severity === 'error');
  const warnings = conflicts.filter((c) => c.severity === 'warning');

  return {
    ok: errors.length === 0,
    errorCount: errors.length,
    warningCount: warnings.length,
    conflicts,
    slotMap
  };
}

/**
 * Dry-runs all enabled static patch plugins against an ASAR archive in memory.
 * Detects missing targets, unmatched anchors, and overlapping match spans.
 */
function dryRunStaticPatches(asarPath, enabledPatchPlugins) {
  if (!asarPath || !fs.existsSync(asarPath)) {
    return { ok: false, error: 'app.asar 不存在', transforms: new Map(), applied: [], issues: [] };
  }

  const plugins = (enabledPatchPlugins || []).filter(
    (p) => p && p.enabled !== false && Array.isArray(p.staticPatches) && p.staticPatches.length > 0
  );

  const fileBuffers = new Map();
  const initialSpansByFile = new Map();
  const applied = [];
  const issues = [];

  for (const plugin of plugins) {
    for (const rule of plugin.staticPatches) {
      const target = normalizeRelPath(rule.targetFile);
      if (!fileBuffers.has(target)) {
        const raw = extractFile(asarPath, target);
        if (!raw) {
          issues.push({
            severity: 'error',
            pluginId: plugin.id,
            targetFile: target,
            message: `目标文件 "${target}" 在 app.asar 中不存在`
          });
          continue;
        }
        const rawText = raw.toString('utf-8');
        fileBuffers.set(target, rawText);
        initialSpansByFile.set(target, []);
      }

      // Check span overlap against original file text for same-file rules from different plugins
      const origRaw = extractFile(asarPath, target).toString('utf-8');
      const spans = findMatchSpans(origRaw, rule);
      const existingSpans = initialSpansByFile.get(target);
      let overlappedWith = null;
      for (const s of spans) {
        for (const prev of existingSpans) {
          if (prev.pluginId !== plugin.id && spansOverlap(s, prev.span)) {
            overlappedWith = prev.pluginId;
            break;
          }
        }
        if (overlappedWith) break;
      }

      if (overlappedWith) {
        issues.push({
          severity: 'error',
          pluginId: plugin.id,
          targetFile: target,
          message: `静态补丁 "${plugin.id}" 与 "${overlappedWith}" 在 "${target}" 上的匹配区域重叠`
        });
        continue;
      }

      for (const s of spans) {
        existingSpans.push({ pluginId: plugin.id, span: s });
      }

      const curText = fileBuffers.get(target);
      const res = applyStaticPatchRule(curText, rule);
      if (res.matchedCount === 0) {
        issues.push({
          severity: 'warning',
          pluginId: plugin.id,
          targetFile: target,
          message: `补丁 "${plugin.id}" 在 "${target}" 中未匹配到目标片段`
        });
      } else {
        fileBuffers.set(target, res.content);
        applied.push({
          pluginId: plugin.id,
          targetFile: target,
          matchedCount: res.matchedCount
        });
      }
    }
  }

  const transforms = new Map();
  for (const [target, finalText] of fileBuffers.entries()) {
    transforms.set(target, () => Buffer.from(finalText, 'utf-8'));
  }

  return {
    ok: issues.every((i) => i.severity !== 'error'),
    transforms,
    applied,
    issues
  };
}

module.exports = {
  applyStaticPatchRule,
  analyzeConflicts,
  dryRunStaticPatches
};
