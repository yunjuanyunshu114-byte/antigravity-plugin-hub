# Antigravity 插件管理中心（Antigravity Plugin Hub）

[![version](https://img.shields.io/badge/version-v1.1.0-1a73e8.svg)](https://github.com/yunjuanyunshu114-byte/antigravity-plugin-hub/releases)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-10b981.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

一个专为 **Google Antigravity** 设计的**统一插件宿主、冲突隔离层、应用内管理窗口与客户端更新免重装守护器**。

- GitHub 仓库：`https://github.com/yunjuanyunshu114-byte/antigravity-plugin-hub`
- 下载发布包：前往 [Releases 页面](https://github.com/yunjuanyunshu114-byte/antigravity-plugin-hub/releases) 下载 `antigravity-plugin-hub-v1.1.0.zip`，或直接 `git clone https://github.com/yunjuanyunshu114-byte/antigravity-plugin-hub.git`

## 为什么需要 Plugin Hub？

Antigravity 社区扩展长期存在两个核心痛点：
1. **`app.asar` 单一入口冲突**：汉化包、桌面挂件、上下文观察窗等插件都要修改 `resources/app.asar` 的主进程与预加载入口，多个插件直接覆盖极易导致 IPC 通道冲突、DOM 互相遮挡或整体崩溃。
2. **官方客户端更新导致插件失效**：Antigravity 每次静默升级都会用新版本覆盖 `resources/app.asar`，用户不得不重新运行所有插件的安装脚本。

**Plugin Hub 的架构解法：**
```text
Antigravity resources/app.asar (仅注入 ~2KB 极简引导块)
        │
        ▼ 动态加载外部运行时（不受客户端升级覆盖）
~/.ag-plugin-hub/
  ├── runtime/       (IPC 隔离代理 · 槽位协调器 · 熔断安全模式)
  ├── plugins/       (所有第三方/原生插件本体)
  ├── data/          (每个插件的独立设置与持久化数据)
  ├── backups/       (自动留存每版原版 app.asar 备份)
  └── config.json    (启停状态 · 加载优先级 · 守护策略)
```

---

## 核心特性

- **单口引导 + 多插件隔离并发**：`app.asar` 仅保留 Hub 的极简引导块；所有插件存放在外部 `~/.ag-plugin-hub/plugins/`，支持任意数量插件同时加载。
- **IPC 通道防冲突保护 & 故障熔断**：每个插件通过独立 `ipc_guard` 代理注册 `ipcMain` 通道；出现重复注册或异常崩溃时自动拦截并记录冲突报告，不会拖垮整个 Antigravity；连续 3 次启动异常自动进入安全模式。
- **HUD 槽位自动错位协调**：多个挂件/状态栏同时申请 `bottom-right` 等同一角落时，由 `SlotCoordinator` 自动计算纵深偏移，避免重叠遮挡。
- **传统插件自动兼容适配**：
  - `hub-native`：使用 `ag-hub-plugin.json` 的现代插件（支持热开关与配置表生成）。
  - `legacy-hud`：自动识别包含 `hud/main_bridge.js`、`hud/preload_hud.js` 的传统 HUD 插件（如 `gemini-neko-cockpit`）。
  - `legacy-i18n`：自动识别 `locales/*.json` / `zh-cn.json` / `translations.json` 本地化词表，转换为统一节流 DOM 补丁。
  - `legacy-patch`：自动识别 `patches.json`，在合并前进行区间重叠干跑校验并由虚拟补丁层统一合成。
- **应用内管理窗口（双入口）**：
  - **左侧栏原生入口**：在左侧导航栏 **`自定义`（Customizations）** 下方新增 **`插件管理`** 一栏，样式与 Antigravity 统一并随浅色/深色模式实时切换（也可按 **`Alt + Shift + P`** 快捷键呼出）。
  - **官方 Sidecar 侧栏**：安装后可直接在 Antigravity 对话中使用 `[插件管理中心](sidecar://ag-plugin-hub/plugin-hub/ui.html)` 或从侧栏 `+` 菜单打开。
- **三层免重装更新守护**：
  1. **Sidecar 运行时守护**：在 Antigravity 运行期间每 60 秒巡检 `app.asar`；一旦发现被官方更新覆盖为原版，立即自动备份新版原包、构建并暂存带引导层的新包（`app.asar.hub-staged`），并拉起轻量退出监听进程，在用户关闭 Antigravity 的瞬间自动替换生效。
  2. **智能启动器（`启动Antigravity(自动守护).bat` / `node setup.cjs --launch`）**：启动前 150ms 内检测并在需要时无缝重挂载后打开客户端。
  3. **Windows 登录守护任务**：可选注册用户级计划任务（无需管理员权限）。

---

## 快速安装与卸载

### Windows 一键安装
1. 确保已安装 **Node.js 18+**。
2. 双击运行 **`双击安装插件管理器.bat`**（会自动关闭锁定文件的 Antigravity 进程、部署 Sidecar、挂载 `app.asar` 单口引导层、预装 2 个示例插件并重启 Antigravity）。

### 命令行安装与常用操作
```bash
# 标准安装（Windows 上若 Antigravity 正在运行，可加 --kill --relaunch）
node setup.cjs --with-examples

# 检查挂载与插件状态
node setup.cjs --check

# 执行全部健康自检
node setup.cjs --doctor

# 智能守护启动 Antigravity
node setup.cjs --launch

# 安全卸载（无损还原 app.asar，保留插件数据；加 --purge 可同时清空 ~/.ag-plugin-hub）
node setup.cjs --uninstall
```

---

## 开发规范（`ag-hub-plugin.json`）

```json
{
  "id": "my-awesome-plugin",
  "displayName": "我的插件",
  "version": "1.0.0",
  "description": "插件功能简介",
  "main": "main.js",
  "renderer": "renderer.js",
  "styles": "styles.css",
  "slot": "bottom-right",
  "settingsSchema": [
    { "key": "enabledFeature", "label": "开启增强", "type": "boolean", "default": true }
  ],
  "defaultSettings": {
    "enabledFeature": true
  }
}
```

- **主进程 (`main.js`)**：导出 `exports.activate = function(ctx) { ... }`，可通过 `ctx.ipc.handle(...)`、`ctx.getSettings()`、`ctx.saveSettings(...)`、`ctx.logger`、`ctx.events` 与宿主安全交互。
- **渲染层 (`renderer.js`)**：导出 `exports.mount = function(ctx) { ... return () => cleanup(); }`，挂载到隔离容器 `ctx.container` 并获得 `ctx.slotLayout` 自动防重叠坐标。

---

## 运行测试

```bash
npm test
```
所有测试均在隔离临时目录中运行，不会触碰宿主真实安装的 Antigravity `app.asar` 与用户配置。
