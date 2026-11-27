'use strict';

function createIpcGuard(electronMod, logger) {
  const owners = new Map(); // channel -> { ownerPluginId, type, wrapperFn }
  const collisions = [];
  const rawIpcMain = electronMod && electronMod.ipcMain ? electronMod.ipcMain : null;

  function logCollision(channel, ownerPluginId, contenderPluginId) {
    const entry = {
      ts: new Date().toISOString(),
      channel,
      ownerPluginId,
      contenderPluginId
    };
    collisions.push(entry);
    if (typeof logger === 'function') {
      logger(contenderPluginId, 'warn', `IPC 通道 "${channel}" 已被插件 "${ownerPluginId}" 占用，已拦截冲突注册`);
    }
  }

  function register(pluginId, type, channel, listener) {
    if (!rawIpcMain) return;
    if (typeof channel !== 'string' || !channel || typeof listener !== 'function') return;

    const existing = owners.get(channel);
    if (existing && existing.ownerPluginId !== pluginId) {
      logCollision(channel, existing.ownerPluginId, pluginId);
      return false;
    }

    // Same plugin re-registering: cleanly detach old handler first
    if (existing && existing.ownerPluginId === pluginId) {
      detach(channel, existing);
    }

    if (type === 'handle' && typeof rawIpcMain.handle === 'function') {
      rawIpcMain.handle(channel, listener);
    } else if (type === 'once' && typeof rawIpcMain.once === 'function') {
      const wrapped = (...args) => {
        owners.delete(channel);
        return listener(...args);
      };
      rawIpcMain.once(channel, wrapped);
      owners.set(channel, { ownerPluginId: pluginId, type, wrapperFn: wrapped });
      return true;
    } else if (typeof rawIpcMain.on === 'function') {
      rawIpcMain.on(channel, listener);
    }

    owners.set(channel, { ownerPluginId: pluginId, type, wrapperFn: listener });
    return true;
  }

  function detach(channel, rec) {
    if (!rawIpcMain || !rec) return;
    try {
      if (rec.type === 'handle' && typeof rawIpcMain.removeHandler === 'function') {
        rawIpcMain.removeHandler(channel);
      } else if (typeof rawIpcMain.removeListener === 'function') {
        rawIpcMain.removeListener(channel, rec.wrapperFn);
      }
    } catch {}
    owners.delete(channel);
  }

  function removeByPlugin(pluginId, channel) {
    const rec = owners.get(channel);
    if (rec && rec.ownerPluginId === pluginId) {
      detach(channel, rec);
      return true;
    }
    return false;
  }

  function cleanupPlugin(pluginId) {
    for (const [channel, rec] of Array.from(owners.entries())) {
      if (rec.ownerPluginId === pluginId) {
        detach(channel, rec);
      }
    }
  }

  function createPluginElectronProxy(pluginId) {
    if (!electronMod || typeof electronMod !== 'object') return electronMod;
    if (!rawIpcMain) return electronMod;

    const guardedIpcMain = new Proxy(rawIpcMain, {
      get(target, prop) {
        if (prop === 'handle') {
          return (ch, fn) => register(pluginId, 'handle', ch, fn);
        }
        if (prop === 'on') {
          return (ch, fn) => register(pluginId, 'on', ch, fn);
        }
        if (prop === 'once') {
          return (ch, fn) => register(pluginId, 'once', ch, fn);
        }
        if (prop === 'removeHandler') {
          return (ch) => removeByPlugin(pluginId, ch);
        }
        if (prop === 'removeListener') {
          return (ch) => removeByPlugin(pluginId, ch);
        }
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      }
    });

    return new Proxy(electronMod, {
      get(target, prop) {
        if (prop === 'ipcMain') return guardedIpcMain;
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      }
    });
  }

  function getSnapshot() {
    const channels = [];
    for (const [channel, rec] of owners.entries()) {
      channels.push({ channel, ownerPluginId: rec.ownerPluginId, type: rec.type });
    }
    return {
      channels,
      collisions: [...collisions]
    };
  }

  return {
    register,
    cleanupPlugin,
    createPluginElectronProxy,
    getSnapshot
  };
}

module.exports = {
  createIpcGuard
};
