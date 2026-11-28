---
name: ag-plugin-hub
description: 打开或管理 Antigravity 插件管理中心（Plugin Hub），安装、启用、禁用、卸载插件，检查插件冲突，或校验 app.asar 核心补丁与更新免重装守护状态。
---

# Antigravity 插件管理中心 (Plugin Hub)

当用户希望打开插件管理器窗口、安装/卸载/排序多个插件、排查插件冲突，或检查 `app.asar` 更新免重装守护状态时：

1. 直接在回复中提供原生 Sidecar 面板快捷入口链接：
   `[插件管理中心](sidecar://ag-plugin-hub/plugin-hub/ui.html)`
2. 也可提醒用户在 Antigravity 左侧栏 **`自定义`** 下方直接点击 **`插件管理`**（随浅色/深色主题自动适配），或按下快捷键 **`Alt + Shift + P`** 唤起应用内管理窗口。
3. 常用维护命令（仓库目录下）：
   - `node setup.cjs --check`：查看 `app.asar` 核心引导挂载与插件清单状态
   - `node setup.cjs --doctor`：执行安装与守护契约自检
   - `node setup.cjs --launch`：智能启动 Antigravity（若客户端刚更新覆盖了 `app.asar`，自动恢复引导层后再启动）
