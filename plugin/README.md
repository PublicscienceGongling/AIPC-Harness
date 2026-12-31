# AIPC Harness · 屏幕、UI 元素与键鼠控制插件

包名仍是 `dsh-screen-control`，对外品牌名是 AIPC Harness。当前版本 **2.0.0-beta.4（beta 2.0）**。

让 DeepSeek Harness（DSH）在 Windows 上「看得见、找得到、动得了」：截屏与 UI 元素/窗口读取、鼠标与键盘控制、剪贴板输入。操控期间在每个显示器四周画一圈细红框（截屏用灰框，且框不会出现在截图里）；每个新会话自动广播能力说明；按 **Ctrl+Alt+F12** 或在输入框工具行一键「AIPC 控制」可暂停/恢复；设置页在 **设置 → AIPC Harness**。

## 工具

| 工具 | 作用 |
| --- | --- |
| `screen_look` | 抓取桌面（全部/指定显示器/指定窗口/自定义矩形裁剪），返回 PNG、实际图片尺寸、`multiply_by`、`origin`、每屏矩形、光标、前台窗口。`wait_for_change_ms` + `min_changed_ratio` 只对足够大的变化返回；`wait_stable_ms` 等到画面稳定；`wait_for_title` 等标题出现。`grid=true` 画 0-1000 网格；`annotate="elements"` 用 UI 元素编号在图上标框。 |
| `ui_snapshot` | 通过 Windows UI Automation 列出当前窗口（或全部可见窗口）的可交互与文本元素：编号、类型、名称、物理像素矩形、是否可用；`mouse_control element=N` 可点其中心。 |
| `mouse_control` | `position / move / click / double_click / right_click / middle_click / drag / scroll`。坐标默认用上一张截图的图内像素（`space="image"`），也可 `normalized`（0-1000）或 `physical`。支持 `element`、`modifiers`（ctrl/shift/alt/win）、横向滚动、`activate_window`、`verify`、`after_screenshot`、自然平滑移动与悬停/按持时序。 |
| `keyboard_input` | `type`（`clear=true` 先全选清空、`submit=enter/tab`、`method=clipboard` 粘贴，长文本自动粘贴）、`press`、`hold`、`key_down`、`key_up`、`clipboard_get`、`clipboard_set`、`input_text`（可点击目标后清空输入并可选回车）。支持 `expect_title` / `expect_process` 校验前台。 |
| `list_windows` | 列出可见顶层窗口（hwnd、标题、进程、pid、矩形、前台、最小化）。 |
| `focus_window` | 按 hwnd/pid/标题/进程聚焦窗口（恢复最小化并确认前台）。 |

## 坐标

`screen_look` 返回示例：

```
size="2560x1600" image="1600x1000" origin="0,0" multiply_by=1.6
```

- 默认 `space="image"`：模型在图上量到的像素直接传给 `mouse_control`，宿主换算为物理坐标，无需心算。
- `space="normalized"`：0-1000，相对本次截取区域。
- `space="physical"`：虚拟屏幕物理像素（兼容旧用法）。
- 图片默认缩到长边 ≤ 1600px（`captureMaxEdge`），避免展示层再次缩放导致坐标不确定。

## 红/灰框与暂停

- 红框=正在控制输入；灰框=正在看屏幕；细边框 3px、常亮无闪烁、`lingerMs` 默认 1.2 秒。
- 框不会出现在截图里（`WDA_EXCLUDEFROMCAPTURE`，截屏时也会临时隐藏）。
- **Ctrl+Alt+F12**：切换暂停/恢复（由红框进程注册全局热键，写入暂停标记文件）。暂停时 `mouse_control` / `keyboard_input` 返回 `blocked: true, reason: "paused-by-user"`，不会发送任何输入。

## 模式（config.mode）

- `direct`：立即执行（原行为）。
- `assist`（默认）：动作前等待用户空闲 `userIdleMs`（默认 800ms，最多等 `userWaitMs`=2s）；用户仍在操作则返回 `blocked: true, reason: "user-active"`。
- `confirm`：每个动作先弹窗确认（默认 10 秒超时即拒绝）。

## 一键开关与设置页

- 输入框工具行有「AIPC 控制」胶囊：点一下暂停 AI 的键鼠控制，再点恢复（与 Ctrl+Alt+F12 同一状态）；暂停时 `mouse_control` / `keyboard_input` 返回 `blocked: true, reason: "paused-by-user"`。
- 侧栏新增「**AIPC Harness**」行（与「桌面控制」并列），点击直接打开设置页；也可在 **设置 → AIPC Harness** 找到。
- 设置页：选择模式（直控 / 协同 / 确认）、红框粗细与停留、协同模式的空闲阈值与等待上限、确认超时、截图长边、悬停/按持/键入节奏；可暂停/恢复；可「检查更新」（读取 GitHub Releases 并比较版本）。
- 设置保存在 `$DSH_HOME/aipc-harness.settings.json`（默认 `%USERPROFILE%\.dsh\aipc-harness.settings.json`），覆盖 `cordis.patch.yml` 的默认值；红框粗细修改后红框进程自动重启应用。
- 确认模式的确认窗不抢键盘焦点（`WS_EX_NOACTIVATE`）。

## 键入与输入法

`keyboard_input` / `input_text` 的 `type` 在 `method="auto"`（默认）下：纯中文短文本走 Unicode 模拟键入；含 ASCII 字符（字母、数字、URL 等）或超过粘贴阈值的文本自动走剪贴板粘贴，避免系统中文输入法把字母吃成候选词。`clear` 会先全选删除再输入。需要强制逐字键入时可传 `method="unicode"`（若系统在中文输入法状态，建议先自行切到英文）。

## 安装

**一键安装**：双击 [dist/setup.exe](../dist/setup.exe)（管理员 UAC），点「安装」，按提示重启 DSH。升级直接运行新版 setup.exe；卸载再运行点「卸载」。

- 手动安装：DSH 插件页 → 添加插件 → 选择本目录 → 启用 → 新开会话。
- 命令行：`setup.exe /silent /uninstall /force /profile <名字> /dsh <路径> /no-launch`。
- 装完必须完全退出并重启 DSH 才能加载新代码（脚本文件每次调用重新读取，但 `index.js` 只在启动时加载）。
- 不要在用 setup.exe 装好后再去插件页切换本插件（会与正式行重复挂载；插件有幂等保护但没必要触发）。

## 配置（cordis.patch.yml 的该行 config）

主要默认值：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `mode` | `assist` | `direct` / `assist` / `confirm` |
| `userIdleMs` / `userWaitMs` | 800 / 2000 | 协同模式等待用户空闲 |
| `confirmTimeoutMs` | 10000 | 确认模式超时 |
| `borderThickness` | 3 | 红/灰框粗细（1–40） |
| `pulseMs` | 0 | 0=常亮（推荐） |
| `lingerMs` | 1200 | 动作后红框停留 |
| `overlayLifetimeMs` | 14400000 | 隐藏红框进程存活时长（保持暂停热键可用） |
| `captureFrame` / `captureColor` / `captureFrameMs` | true / #8a8a8a / 900 | 截屏灰框 |
| `captureMaxEdge` | 1600 | 截图长边上限（0=不缩放） |
| `drawCursor` / `drawGrid` | true / false | 准星与 0-1000 网格 |
| `minChangedRatio` / `waitIntervalMs` | 0.02 / 150 | 变化检测阈值与采样间隔 |
| `hoverMs` / `pressMs` / `doubleClickGapMs` / `dragHoldMs` / `scrollStepMs` | 100 / 50 / 130 / 100 / 25 | 鼠标时序 |
| `typeMinMs` / `typeMaxMs` / `keyHoldMs` / `comboGapMs` | 25 / 70 / 35 / 20 | 键盘节奏 |
| `pasteThreshold` | 40 | 超过多少字符自动走剪贴板粘贴 |
| `announceNewSessions` | true | 新会话广播 |

## 输入手感

移动默认自然缓动（按距离 90–450ms、16ms 步进、每步前读取光标），点击前悬停、按下保持、抬起后落定；拖拽起落有停顿；滚轮逐 notch 发送并可横向；键入逐字随机延迟（25–70ms，空格/标点额外停顿）、组合键修饰键与主键有间隔与按持。`steps` 参数仍可指定旧的线性步进（1–60）。

## 已知边界

- 仅 Windows。UAC 安全桌面、锁屏界面、部分 Raw Input 游戏收不到合成输入。
- `ui_snapshot` 依赖目标程序的可访问性树；Chromium/Electron 在未开启无障碍时可能只暴露窗口外框，此时用 `screen_look` + 坐标。
- 高 DPI 多屏已按 per-monitor v2 处理；截图与鼠标均为物理像素。
- 剪贴板可能含密码等敏感内容：`clipboard_get` 只在显式调用时读取。
- 红/灰框在独占全屏（部分游戏/播放器）上可能被遮挡，但不会进入截图。
- 截图保存于 `%TEMP%\dsh-screen-control\shots`（2 小时、最多 120 张，自动清理）。

## 目录

```
index.js              宿主插件：6 个工具、Config、红框/暂停/广播
ui-routes.js          设置/暂停/检查更新的 HTTP 路由与设置持久化
lib/client.js         客户端半：输入框胶囊开关 + 设置页
lib/capture.ps1       截屏（缩放/裁剪/网格/编号/差异）
lib/pointer.ps1       鼠标动作（自然移动/悬停/修饰键/滚轮/暂停/空闲门控）
lib/keyboard.ps1      键盘、剪贴板、输入节奏、前台校验
lib/windows.ps1       窗口枚举/查找/聚焦/坐标处窗口
lib/ui.ps1            UI Automation 元素快照
lib/confirm.ps1       确认模式对话框
lib/overlay.ps1       细红/灰框（区域窗口）、全局暂停热键、不出现在截图
locale/*.json         插件页标题与描述
docs/                 详情页
```
