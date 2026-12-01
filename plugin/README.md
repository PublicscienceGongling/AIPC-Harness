# AIPC Harness · 屏幕与鼠标键盘插件

包名仍是 `dsh-screen-control`（profile 里已安装的标识），对外品牌名是 AIPC Harness。

让 DeepSeek Harness（DSH）在 Windows 上「看得见、动得了」：实时截屏查看桌面，直接操控鼠标，并向前台窗口输入文字或按键；操控期间在每个显示器四周画一圈红框，提醒用户「现在输入归 DSH，先别动」；每个新会话创建时自动向该会话的 DSH 广播这件事。

## 能力

| 工具 | 作用 |
| --- | --- |
| `screen_look` | 抓取当前桌面（`all` 全部显示器 / `primary` 主屏 / 显示器序号），返回 PNG 图像、图像原点、每台显示器的矩形、光标坐标、前台窗口标题与进程。`wait_for_change_ms` 让它变成「盯屏」：画面一变化立刻返回。 |
| `mouse_control` | `position` 只读光标；`move` / `click` / `double_click` / `right_click` / `middle_click` / `drag` / `scroll` 实际操控鼠标。坐标是与截图完全一致的虚拟屏幕物理像素。 |
| `keyboard_input` | `type` 输入文字（中文/emoji/全角标点都走 Unicode，不经输入法；`\n` 回车、`\t` Tab）；`press` 按组合键（`ctrl+shift+s`、`enter`、`alt+tab`…，可重复）；`hold` 长按某键。输入发给当前前台窗口。 |

红框（输入锁定提示）与灰框（截屏提示）：

- 任何真实的鼠标动作或键盘输入执行**之前**先亮起，动作结束后再保持 `lingerMs`（默认 6 秒）——用户看到红框就知道输入正在被 DSH 使用。
- 截屏（`screen_look`）用的是**灰框** `#8a8a8a`：抓图前亮起、抓完再停留 `captureFrameMs`（默认 0.9 秒），表示「DSH 正在看屏幕」，与「正在接管输入」的红框区分开。
- 红框和灰框是同一个独立的、点击穿透（`WS_EX_TRANSPARENT`）、不抢焦点（`WS_EX_NOACTIVATE`）的叠加窗口：四个细条贴在每台显示器四周，不遮挡内容，也不打断用户正在输入的文字。
- 宿主崩溃也不会留下红框：截止时间写在 `%TEMP%\dsh-screen-control\control.json` 里，红框进程到点自动隐藏，空闲超时后自行退出。

新会话广播：

- 插件在 `agent/created`（`startup` / `clear`）时，向该会话注入一条 `notice` 形式的能力说明，DSH 在第一次推理时就能看到；子代理会话不广播，避免噪音。
- 同时在系统提示里加了一段固定的使用说明，保证任何新会话都知道这两个工具与红框含义。

## 安装

**一键安装（推荐）**：双击 [dist/setup.exe](../dist/setup.exe)（会弹 UAC，需要管理员权限），点「安装」。它会把插件解压到 `%LOCALAPPDATA%\DSH Screen Control\plugin`，然后调用 DSH 自带的官方插件通道（`resources\app.asar\lib\desktop-cli.js` + 内置 pnpm）完成登记——包括写 `package.json`、更新锁文件、加入 bundle 列表和兼容性检查，所以不会手改你的 profile 配置。

- 建议先完全退出 DSH 再装；DSH 运行中也能装，**但必须重启 DSH 才生效**。
- 装完后**不要**再去插件页切换本插件：DSH 运行中的「热挂载」会和重启后的正式那一行重复，造成同一份插件被挂载两次。插件已对重复挂载做了幂等保护（见下），但没必要触发它。
- 升级：直接运行新版 `setup.exe`。同版本会跳过；新版本只做「登记 + 同步文件」，不再先卸载（`plugin remove` 在运行中的 desktop profile 上曾卡住过）。需要强制刷新时加 `/force`。
- 卸载：再双击同一个 `setup.exe`，点「卸载」。
- 命令行：`setup.exe /silent /uninstall`、`/profile <名字>`、`/dsh <DSH NEXT.exe 路径>`、`/no-launch`。
- 如果把它放在网盘/网络盘里双击没反应（.NET 不允许从网络位置启动），改双击 [dist/install.cmd](../dist/install.cmd)，它会先复制到本地再运行。

**手动安装**：

1. 打开 **插件** 页 → **添加插件**，选择本目录（或把本目录拖进去）。
2. 启用 `dsh-screen-control` 这一行。
3. 新开一个会话，说「看看我的屏幕」验证。

也可以让 DSH 自己安装：把目录交给 `plugin_manager` 的 `install_bundle`。

注意：按本地目录手动安装是**链接**安装，本目录就是插件本体——移动或删除它会让插件失效。`setup.exe` 会先复制一份到 `%LOCALAPPDATA%`，不受本目录移动影响。

## 验证

装好后在一个新会话里依次试：

1. 「看看我的屏幕」→ 应返回一张实时截图、光标位置与前台窗口；截图里有一个准星标着鼠标。
2. 「把鼠标移到屏幕正中间」→ 鼠标应移动到物理坐标 (1280, 800) 附近，屏幕上四周出现红框，约 6 秒后自动消失；红框显示期间点击、输入不受阻挡。
3. 「盯着屏幕，等画面变化再告诉我」→ 调用带 `wait_for_change_ms` 的 `screen_look`，你切个窗口它就会立刻返回。
4. 新建一个会话 → 第一条消息上方应出现 `screen-control` 的 notice：屏幕与鼠标能力已启用。

排查：

- 工具不出现 → 看 **插件** 页该行的激活结果与 DSH 日志里的加载错误。
- 有工具但红框不出现 → 看 `%TEMP%\dsh-screen-control\overlay.pid` 是否在 2 秒内被刷新；没有就是红框进程没起来，删掉该文件再试。
- 点偏 → 确认截图里 `origin` 与你用的坐标是同一坐标系（多屏时尤其注意负坐标）。

## 配置

在 `cordis.patch.yml` 的该行 `config` 下覆盖（都有默认值）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `borderThickness` | `6` | 红框粗细（像素）。 |
| `borderColor` | `#ff2d2d` | 红框颜色。 |
| `pulseMs` | `520` | 呼吸闪烁周期；`0` 为常亮。 |
| `captureColor` | `#8a8a8a` | 截屏时灰框的颜色。 |
| `captureFrame` | `true` | 截屏时是否显示灰框。 |
| `captureFrameMs` | `900` | 抓图后灰框继续停留的时长。 |
| `captureWarmupMs` | `180` | 抓图前等待灰框画出来的时间。 |
| `lingerMs` | `6000` | 最后一次鼠标动作后红框保留时长。 |
| `overlayLifetimeMs` | `60000` | 隐藏状态下红框进程存活时长，超时退出。 |
| `overlayWarmupMs` | `700` | 红框首次启动的等待，保证「先见红框、后动鼠标」。 |
| `captureSettleMs` | `60` | 默认截图前等待，让动画稳定。 |
| `drawCursor` | `true` | 在截图里画准星标出光标位置。 |
| `announceNewSessions` | `true` | 新会话自动广播能力说明。 |

## 键盘输入

- `type` 直接把字符作为 Unicode 键事件发给前台窗口，**不经过输入法**，所以中文、emoji、全角标点都能原样到达（在 DSH 输入框、记事本、浏览器里都可用）。
- `press` 支持字母/数字/`F1`–`F24`/`enter`/`tab`/`esc`/`space`/`backspace`/`delete`/`insert`/`home`/`end`/`pageup`/`pagedown`/方向键，修饰键 `ctrl`、`shift`、`alt`、`win` 用 `+` 连接，例如 `ctrl+shift+escape`。
- `hold` 适合「按住 Shift 再点选」这类场景（先 `hold` 需要配合并行调用，通常改为 `press` 组合键更稳）。
- 输入发给当前**前台窗口**：先 `mouse_control` 点一下目标再输入；UAC 安全桌面、锁屏、以及少数使用 Raw Input 的游戏收不到合成输入。
- 单次 `type` 上限 4000 字符；`repeat` 1–50；`hold` 10–5000 ms。

## 重复挂载保护

DSH 可能在同一个进程里把同一个包装载两次：profile 的 bundle 行一次，插件市场的热挂载再一次。工具名和提示段落名在作用域内唯一，第二次注册会抛 `already registered`，整行直接变成 failed（这正是首次装完没生效的原因）。

现在插件在模块级记录一个「所有者」：第二个挂载发现工具/提示已被占用就只记一条 warn、不再注册；注册调用本身也包了 try/catch，即使两个挂载来自不同的模块实例（路径不同）也不会让激活失败。新会话公告按 session id 去重，双挂载也只会注入一条。代价是：如果先挂载的那一份被卸载，工具会跟着消失，需要重启 DSH 恢复。

## 边界与注意事项

- 仅 Windows。macOS 上插件不注册任何工具并记一条警告。
- 「实时」是**按需实时**：每次 `screen_look` 都是当下新抓的一帧（约 0.3–0.9 秒），`wait_for_change_ms` 用变化检测把连续观察接起来；不持续录像，避免无谓的 CPU 与隐私成本。
- 坐标是**物理像素**：截屏、鼠标、红框三个脚本都以 per-monitor v2 DPI 感知运行，报告 `origin` 与每台显示器矩形；图像像素加 `origin` 就是鼠标坐标。缩放到 125%/200% 的屏幕也不会点偏。
- 截图里会带准星；红框正在显示时也会被截进去（它在最外层几个像素上），这是提示层，不是桌面内容。
- 截图像素尺寸受 DSH 附件服务限制；超限时工具仍返回几何信息与 PNG 路径，只是不附带图像块。
- 独占全屏（部分游戏/播放器）可能盖住 TopMost 的红框；普通窗口、浏览器、Office 均正常。
- 键盘输入是合成事件（`SendInput`）：依赖输入法的候选框、UAC 安全桌面、锁屏、部分全屏游戏收不到；需要输入法的场景请改用 `type` 直接发字符。
- 隐私：截屏包含屏幕上当前可见的一切内容，并以附件形式进入会话记录；PNG 同时落在 `%TEMP%\dsh-screen-control\shots`（保留 2 小时、最多 120 张，自动清理）。退出插件后红框立刻释放，已产生的截图不自动删除。
- 运行方式：宿主插件在 DSH 进程内，通过 PowerShell 调 user32/GDI 完成截屏与鼠标操作；红框是独立的点击穿透窗口进程，随截止时间自动隐藏、空闲超时自行退出。

## 目录

```
index.js            宿主插件：两个工具、红框管理、新会话广播、Config
lib/capture.ps1     截屏 + 显示器/光标/前台窗口几何
lib/pointer.ps1     鼠标动作（SetCursorPos + mouse_event）
lib/overlay.ps1     红框进程（4 条/显示器，只读控制文件）
locale/*.json       插件页标题与描述
docs/               详情页插图
```
