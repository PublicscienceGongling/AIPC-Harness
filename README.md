# AIPC Harness

让 DeepSeek Harness（DSH）在 Windows 上「看得见、动得了」：实时查看屏幕、操控鼠标、输入键盘，并在操作时用一圈边框提示用户。

> 红框＝DSH 正在接管鼠标/键盘，请不要动；灰框＝DSH 正在截屏。

本项目是 AIPC Harness 开源实现，同时以 DSH 插件（bundle）形式发布。

---

## 功能

| 能力 | 说明 |
| --- | --- |
| 看屏幕 | 截取整个桌面或指定显示器，返回画面、光标位置、前台窗口与显示器几何；支持「盯着看」——画面一变立即返回 |
| 操作鼠标 | 移动 / 单击 / 双击 / 右键 / 中键 / 拖拽 / 滚轮，坐标与截图一致（多显示器、缩放屏） |
| 输入键盘 | 输入任意文字（中文、emoji、全角标点，走 Unicode，不经输入法）、按组合键（Ctrl+S、Alt+Tab、F1–F12…）、长按某键 |
| 状态提示 | 红框：输入锁定；灰框：截屏中。点击穿透、不抢焦点、到时自动消失 |
| 新会话告知 | 每个新会话自动收到一条能力说明，DSH 一上来就知道能做什么 |

## 安装

1. 完全退出 DSH；
2. 双击 `setup.exe`（会请求管理员权限），点「安装」；
3. 按提示重启 DSH；
4. 新开一个会话，说「看看我的屏幕」。

卸载：再次双击 `setup.exe` → 「卸载」。

## 从源码构建

需要 Windows + .NET Framework 4（系统自带 `csc.exe`）。

```powershell
powershell -ExecutionPolicy Bypass -File installer\build.ps1
# 产物：dist\setup.exe
```

安装器会把 `plugin/` 目录的内容打进单个 exe，并调用 DSH 自带的插件通道完成登记。

## 目录

```
plugin/             DSH 插件（index.js + PowerShell 脚本 + 资源配置）
installer/          单文件安装器（Installer.cs / app.manifest / build.ps1）
publish.ps1         一键发布到 GitHub（登录、建仓、推送、发 Release）
```

## 作者

- **PublicscienceGongling** —— 需求、测试与产品设计
- **AIPC Harness** —— 实现（由 DeepSeek Harness 驱动）

## 许可证

[MIT](LICENSE)
