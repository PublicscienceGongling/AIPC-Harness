# 精确屏幕控制（Precise Screen Control）

> **更名说明**：本产品原名 **AIPC Harness**，自 **2.0.0-beta.6** 起更名为 **精确屏幕控制（Precise Screen Control）**。npm 包名 `dsh-screen-control`、插件 id、设置页路由 `/aipc-harness/*`、设置文件 `aipc-harness.settings.json` 及 GitHub 仓库地址均保持不变，已有安装无需迁移。

让 DeepSeek Harness（DSH）在 Windows 上「看得见、找得到、动得了」：截屏、读取 UI 元素与窗口、控制鼠标与键盘、读写剪贴板。

> 红框＝DSH 正在控制输入；灰框＝DSH 正在看屏幕。框很细、不闪烁、不抢焦点，也不会出现在截图里。按 Ctrl+Alt+F12 或在输入框工具行一键「精确屏幕控制」可暂停/恢复；左侧栏有「精确屏幕控制」行（也可在 设置 → 精确屏幕控制 找到设置页）。

当前版本：**2.0.0-beta.6（beta 2.0）**。本项目是「精确屏幕控制」（Precise Screen Control）的开源实现（插件包名 `dsh-screen-control`），以 DSH 插件（bundle）形式发布。

## 功能

| 能力 | 说明 |
| --- | --- |
| 看屏幕 | 抓取全部/指定显示器、窗口或矩形区域；返回图片尺寸、`multiply_by`、`origin`，鼠标坐标可直接用截图内像素。支持网格、元素编号、变化阈值、稳定等待、标题等待 |
| UI 元素 | `ui_snapshot` 用 UI Automation 列出可交互/文本元素（编号+物理像素矩形），可按编号点击 |
| 窗口 | `list_windows` 列出窗口，`focus_window` 按标题/进程/句柄聚焦；键盘支持 `expect_title/expect_process` 校验前台 |
| 鼠标 | 移动/点击/双击/右键/中键/拖拽/滚轮；自然平滑移动、悬停与按持、修饰键组合、横向滚动、自然滚轮、坐标空间 image/normalized/physical |
| 键盘 | Unicode 文字输入、组合键、长按、key_down/up；`clear` 清空、`submit` 提交、剪贴板粘贴、`input_text` 原子输入 |
| 剪贴板 | `clipboard_get` / `clipboard_set`，粘贴后可恢复原内容 |
| 反馈 | 动作返回前后前台窗口、光标、耗时；可选 `verify` 画面差异、`after_screenshot` 截图 |
| 控制 | 三种模式：`direct`（直控）/ `assist`（协同，默认，检测用户操作并等待/中止）/ `confirm`（每次确认）；Ctrl+Alt+F12 暂停 |
| 状态提示 | 3px 细红/灰框、常亮无闪烁、截屏不入镜；新会话自动收到能力说明 |
| 界面 | 输入框「精确屏幕控制」一键暂停/恢复胶囊；设置页可切换模式、调红框与手感参数、检查 GitHub Releases 更新；确认窗不抢焦点 |

## 安装

### 方式一：DSH 插件管理器（无需管理员）

在 DSH 的 **插件** 页选择 **添加插件**，填入预构建包地址：

```
https://github.com/PublicscienceGongling/AIPC-Harness/releases/download/v2.0.0-beta.6/dsh-screen-control-2.0.0-beta.6.tgz
```

确认安装并在插件页启用，然后完全退出并重启 DSH。包名 `dsh-screen-control`，要求 DSH `^0.4.0-rc.1`（已在 0.4.0-rc.1 实测）。发布页同时提供 `setup.exe` 与 `.tgz`。

社区插件市场：已向 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 提交收录申请，审核合并后可在市集/「发现」中搜索「精确屏幕控制」一键安装。

### 方式二：setup.exe 安装包

1. 完全退出 DSH；
2. 双击 `setup.exe`（管理员 UAC），点「安装」；
3. 按提示重启 DSH；
4. 新开一个会话，说「看看我的屏幕」。

卸载：再次双击 `setup.exe` → 「卸载」。升级直接运行新版 setup.exe；命令行支持 `/silent /uninstall /force /profile <名字> /dsh <路径> /no-launch`。

手动安装（本地目录）：DSH 插件页 → 添加插件 → 选择本仓库根目录（或把目录拖进去）→ 启用 → 新开会话。

## 从源码构建

需要 Windows + .NET Framework 4（系统自带 `csc.exe`）。

```powershell
powershell -ExecutionPolicy Bypass -File installer\build.ps1
# 产物：dist\setup.exe
```

安装器会把本仓库根目录的插件文件（`package.json`、`index.js`、`lib/` 等）打进单个 exe，并调用 DSH 自带的插件通道完成登记。

## 目录

```
package.json        DSH 插件包清单（dsh.bundle + dsh.client + engines.dsh）
index.js / lib/     宿主插件与 6 个工具（index.js、ui-routes.js、7 个 PowerShell 脚本、客户端 client.js）
installer/          单文件安装器（Installer.cs / app.manifest / build.ps1）
publish.ps1         一键发布到 GitHub（登录、建仓、推送、发 Release）
```

## 作者

- **PublicscienceGongling** —— 需求、测试与产品设计
- **精确屏幕控制** —— 实现（由 DeepSeek Harness 驱动）

## 许可证

[MIT](LICENSE)
