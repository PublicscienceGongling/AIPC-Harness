/**
 * AIPC Harness — screen viewing, UI/window inspection and pointer/keyboard control for DSH on Windows.
 *
 * Tools: screen_look, ui_snapshot, mouse_control, keyboard_input, list_windows, focus_window.
 * Every real input action shows a thin red frame around every monitor; a capture shows a gray frame.
 * The user can pause control at any time with Ctrl+Alt+F12 (the overlay process toggles a flag file).
 * @module dsh-screen-control
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { registerUiRoutes, readRuntimeSettings } from './ui-routes.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const OVERLAY_SCRIPT = join(HERE, 'lib', 'overlay.ps1')
const CAPTURE_SCRIPT = join(HERE, 'lib', 'capture.ps1')
const POINTER_SCRIPT = join(HERE, 'lib', 'pointer.ps1')
const KEYBOARD_SCRIPT = join(HERE, 'lib', 'keyboard.ps1')
const WINDOWS_SCRIPT = join(HERE, 'lib', 'windows.ps1')
const UI_SCRIPT = join(HERE, 'lib', 'ui.ps1')
const CONFIRM_SCRIPT = join(HERE, 'lib', 'confirm.ps1')

const IS_WINDOWS = process.platform === 'win32'
const PS_EXE = process.env.SystemRoot
  ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe'

const SHOT_RETENTION_MS = 2 * 60 * 60 * 1000
const MAX_SHOTS = 120
const MAX_CLIPBOARD = 20000

const ANNOUNCE_TEXT = [
  'AIPC Harness 已启用：屏幕查看、UI 元素与窗口、键鼠控制工具可用。',
  '- screen_look：抓屏并返回图片、实际图片尺寸 image_width×image_height、multiply_by 与 origin。鼠标坐标可直接用图内像素（默认 space="image"），不需求换算；也可用 space="normalized"（0-1000）或 "physical"。',
  '- ui_snapshot：列出当前窗口（或全部可见窗口）的可交互元素（编号、类型、名称、物理像素矩形）；mouse_control element=N 直接点该元素中心。screen_look annotate="elements" 可在截图上标出编号。',
  '- list_windows / focus_window：列出窗口、按标题/进程/句柄聚焦；keyboard_input 支持 expect_title / expect_process 校验前台窗口。',
  '- screen_look：wait_for_change_ms 配合 min_changed_ratio（默认忽略小变化）、wait_stable_ms 等到画面稳定、wait_for_title 等标题出现。',
  '- keyboard_input：clear=true 先全选清空，submit=enter/tab 提交，method="clipboard" 用剪贴板粘贴（长文本与运行框优先）；clipboard_get / clipboard_set / input_text 也可用。',
  '- mouse_control：modifiers 支持 ctrl/shift/alt 组合，horizontal 横向滚动；动作返回前后前台窗口，verify=true 额外返回画面差异；after_screenshot=true 返回操作后截图。',
  '- 红框=正在控制输入，灰框=正在看屏幕（框不会出现在截图里）。按 Ctrl+Alt+F12 可随时暂停/恢复 AI 控制；暂停或协同模式下被用户占用时，工具会返回 blocked。',
].join('\n')

const PROMPT_SECTION = [
  'AIPC Harness provides screen, UI element, window, pointer and keyboard tools on this Windows host.',
  'Use screen_look first, then act in small steps. Mouse coordinates default to pixels of the last screenshot (space="image") using the returned multiply_by/origin; space="normalized" is 0-1000 over the captured region, "physical" is virtual-screen pixels.',
  'Use ui_snapshot (or screen_look annotate="elements") to read numbered UI elements, then mouse_control element=<id> to click them. Use list_windows/focus_window to change windows and keyboard_input expect_title/expect_process to avoid typing into the wrong window.',
  'For reliable waits use wait_stable_ms or wait_for_change_ms with min_changed_ratio, or wait_for_title. Prefer keyboard_input clear=true with submit or method="clipboard" for text fields. The user can pause control with Ctrl+Alt+F12; paused or user-busy actions return blocked.',
  'A red frame marks active input control and a gray frame marks a capture; both are overlays, not desktop content.',
].join(' ')

const processState = {
  instances: 0,
  toolOwner: 0,
  promptOwner: 0,
  announced: new Set(),
}

function isDuplicateRegistration(error) {
  return /already registered/i.test(String(error?.message ?? error))
}

export const name = 'dsh-screen-control'
export const inject = ['tools']

export const Config = z.object({
  borderThickness: z.natural().min(1).max(40).default(3)
    .description('Red/gray frame thickness in pixels.'),
  borderColor: z.string().pattern(/^#[0-9a-fA-F]{6}$/).default('#ff2d2d')
    .description('Input-frame color as #rrggbb.'),
  pulseMs: z.natural().min(0).max(5000).default(0)
    .description('Frame pulse period in ms; 0 keeps it steady (recommended).'),
  captureColor: z.string().pattern(/^#[0-9a-fA-F]{6}$/).default('#8a8a8a')
    .description('Frame color shown while a screenshot is taken.'),
  captureFrame: z.boolean().default(true)
    .description('Show the gray frame while screen_look captures.'),
  captureFrameMs: z.natural().min(200).max(10000).default(900)
    .description('How long the gray frame stays after the shot.'),
  captureWarmupMs: z.natural().min(0).max(2000).default(180)
    .description('Wait for the gray frame to be painted before capturing.'),
  lingerMs: z.natural().min(200).max(60000).default(1200)
    .description('How long the red frame stays after the last input action.'),
  overlayLifetimeMs: z.natural().min(5000).max(86400000).default(14400000)
    .description('How long the hidden frame process survives before exiting.'),
  overlayWarmupMs: z.natural().min(0).max(5000).default(400)
    .description('Wait for a freshly started frame before the first action.'),
  captureSettleMs: z.natural().min(0).max(3000).default(60)
    .description('Default delay before each capture.'),
  captureMaxEdge: z.natural().min(0).max(4096).default(1600)
    .description('Downscale screenshots so the longest edge is at most this many pixels (0 = no downscale). Keeps coordinates predictable.'),
  drawCursor: z.boolean().default(true)
    .description('Draw a crosshair at the pointer position into captures.'),
  drawGrid: z.boolean().default(false)
    .description('Draw a 10x10 normalized (0-1000) grid on screenshots.'),
  minChangedRatio: z.number().min(0).max(1).default(0.02)
    .description('Default minimum fraction of changed pixels for wait_for_change_ms.'),
  waitIntervalMs: z.natural().min(50).max(2000).default(150)
    .description('Polling interval for change/stable waits.'),
  mode: z.string().pattern(/^(direct|assist|confirm)$/).default('assist')
    .description('direct: act immediately; assist: wait for the user to be idle and abort on user input; confirm: ask before every action.'),
  userIdleMs: z.natural().min(0).max(60000).default(800)
    .description('assist mode: required idle time of the user before acting.'),
  userWaitMs: z.natural().min(0).max(30000).default(2000)
    .description('assist mode: how long to wait for the user to become idle before blocking.'),
  confirmTimeoutMs: z.natural().min(1000).max(60000).default(10000)
    .description('confirm mode: dialog timeout before denying the action.'),
  pasteThreshold: z.natural().min(1).max(10000).default(40)
    .description('Use clipboard paste automatically for type when text is longer than this.'),
  hoverMs: z.natural().min(0).max(2000).default(100)
    .description('Pause before pressing the mouse after moving to the target.'),
  pressMs: z.natural().min(10).max(1000).default(50)
    .description('How long a mouse button stays down.'),
  doubleClickGapMs: z.natural().min(60).max(1000).default(130)
    .description('Gap between the two clicks of a double click.'),
  dragHoldMs: z.natural().min(0).max(2000).default(100)
    .description('Pause after pressing and before releasing during a drag.'),
  scrollStepMs: z.natural().min(5).max(500).default(25)
    .description('Delay between wheel notches.'),
  typeMinMs: z.natural().min(0).max(1000).default(25)
    .description('Minimum per-character typing delay.'),
  typeMaxMs: z.natural().min(0).max(2000).default(70)
    .description('Maximum per-character typing delay.'),
  keyHoldMs: z.natural().min(10).max(1000).default(35)
    .description('How long a key stays down.'),
  comboGapMs: z.natural().min(5).max(500).default(20)
    .description('Gap between keys of a key combination.'),
  announceNewSessions: z.boolean().default(true)
    .description('Inject a capability notice into every newly created session.'),
})

/* -------------------------------------------------------------------------- */
/* PowerShell plumbing                                                        */
/* -------------------------------------------------------------------------- */

function runScript(script, args, options = {}) {
  const { signal, timeoutMs = 30000 } = options
  return new Promise((resolve, reject) => {
    const child = spawn(PS_EXE, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })

    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(new Error(`${scriptName(script)} timed out after ${timeoutMs} ms`))
    }, timeoutMs)
    const onAbort = () => {
      child.kill()
      finish(new Error(`${scriptName(script)} aborted`))
    }
    if (signal?.aborted) { onAbort(); return }
    signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => finish(new Error(`${scriptName(script)} could not start: ${error.message}`)))
    child.on('close', (code) => {
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop()
      if (line === undefined) {
        finish(new Error(`${scriptName(script)} failed (exit ${code}): ${stderr.trim() || 'no output'}`))
        return
      }
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch {
        finish(new Error(`${scriptName(script)} returned non-JSON output: ${line.slice(0, 400)}`))
        return
      }
      if (parsed.ok !== true) {
        finish(new Error(`${scriptName(script)}: ${parsed.error ?? 'the operation failed'}`))
        return
      }
      finish(undefined, parsed)
    })
  })
}

function scriptName(script) {
  return script.split(/[\\/]/).pop()
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function clampNum(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/* -------------------------------------------------------------------------- */
/* Pointer-lock / capture frame                                              */
/* -------------------------------------------------------------------------- */

function resolveStateDir() {
  const dir = join(tmpdir(), 'dsh-screen-control')
  mkdirSync(dir, { recursive: true })
  const shots = join(dir, 'shots')
  mkdirSync(shots, { recursive: true })
  return {
    dir,
    shots,
    control: join(dir, 'control-v2.json'),
    overlayPid: join(dir, 'overlay-v2.pid'),
    pauseFile: join(dir, 'paused.flag'),
  }
}

function writeControlFile(path, expiresAt, color, hidden) {
  const body = JSON.stringify({ expiresAt, color, hidden: hidden === true, pid: process.pid, updatedAt: Date.now() })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, body)
  renameSync(temp, path)
}

function overlayPid(path) {
  try {
    const pid = Number.parseInt(readFileSync(path, 'utf8').trim(), 10)
    return Number.isInteger(pid) && pid > 0 ? pid : 0
  } catch {
    return 0
  }
}

function overlayHeartbeatFresh(path, windowMs = 10000) {
  try {
    return Date.now() - statSync(path).mtimeMs < windowMs
  } catch {
    return false
  }
}

function processAlive(pid) {
  if (pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function createPointerLock(config, paths, logger) {
  let lastSpawn = 0

  const alive = () => overlayHeartbeatFresh(paths.overlayPid) && processAlive(overlayPid(paths.overlayPid))

  const spawnOverlay = () => {
    lastSpawn = Date.now()
    try {
      const child = spawn(PS_EXE, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', OVERLAY_SCRIPT,
        '-ControlFile', paths.control,
        '-PidFile', paths.overlayPid,
        '-PauseFile', paths.pauseFile,
        '-Thickness', String(config.borderThickness),
        '-Color', config.borderColor,
        '-PulseMs', String(config.pulseMs),
        '-LifetimeMs', String(config.overlayLifetimeMs),
      ], { stdio: 'ignore', windowsHide: true })
      child.unref()
      return true
    } catch (error) {
      logger.warn(`screen-control: could not start the pointer-lock frame: ${String(error)}`)
      return false
    }
  }

  const read = () => {
    try {
      const value = JSON.parse(readFileSync(paths.control, 'utf8'))
      return value !== null && typeof value === 'object' ? value : null
    } catch {
      return null
    }
  }

  return {
    alive,
    read,
    active() {
      const value = read()
      return value !== null && Number.isFinite(value.expiresAt) && value.expiresAt > Date.now()
    },
    arm(color, lingerMs = config.lingerMs, hidden = false) {
      try {
        const expiresAt = Date.now() + lingerMs
        writeControlFile(paths.control, expiresAt, color, hidden)
        return expiresAt
      } catch (error) {
        logger.warn(`screen-control: could not publish the pointer-lock deadline: ${String(error)}`)
        return 0
      }
    },
    setHidden(hidden) {
      const value = read()
      if (value === null) return
      try {
        writeControlFile(paths.control, Number.isFinite(value.expiresAt) ? value.expiresAt : 0,
          typeof value.color === 'string' ? value.color : config.borderColor, hidden)
      } catch { /* best effort */ }
    },
    restore(value) {
      if (value === null) return
      try {
        writeControlFile(paths.control, Number.isFinite(value.expiresAt) ? value.expiresAt : 0,
          typeof value.color === 'string' ? value.color : config.borderColor, value.hidden === true)
      } catch { /* best effort */ }
    },
    async ensure() {
      if (alive()) return true
      if (Date.now() - lastSpawn < 8000) return false
      if (!spawnOverlay()) return false
      await sleep(config.overlayWarmupMs)
      return alive()
    },
    release() {
      try { writeControlFile(paths.control, 0, config.borderColor, false) } catch { /* expires on its own */ }
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Capture                                                                    */
/* -------------------------------------------------------------------------- */

function pruneShots(dir) {
  try {
    const now = Date.now()
    const entries = readdirSync(dir)
      .filter((entry) => entry.endsWith('.png'))
      .map((entry) => {
        const path = join(dir, entry)
        try { return { path, at: statSync(path).mtimeMs } } catch { return undefined }
      })
      .filter(Boolean)
      .sort((a, b) => b.at - a.at)
    entries.forEach((entry, index) => {
      if (index >= MAX_SHOTS || now - entry.at > SHOT_RETENTION_MS) {
        try { rmSync(entry.path, { force: true }) } catch { /* best effort */ }
      }
    })
  } catch {
    /* pruning must never fail a capture */
  }
}

async function captureOnce(config, paths, opts = {}) {
  const args = [
    '-OutDir', paths.shots,
    '-SettleMs', String(opts.settleMs ?? 0),
    '-MaxEdge', String(Math.round(config.captureMaxEdge)),
  ]
  if (opts.crop !== undefined && opts.crop !== null) {
    args.push('-CropX', String(opts.crop.x), '-CropY', String(opts.crop.y),
      '-CropW', String(opts.crop.width), '-CropH', String(opts.crop.height))
  } else {
    const mode = opts.mode ?? { kind: 'all', index: 0 }
    args.push('-Mode', mode.kind)
    if (mode.kind === 'monitor') args.push('-MonitorIndex', String(mode.index))
  }
  if (opts.drawCursor) args.push('-DrawCursor')
  if (opts.grid) args.push('-Grid')
  if (opts.annotateJson) args.push('-AnnotateJson', opts.annotateJson)
  if (opts.rawPath) args.push('-RawPath', opts.rawPath)
  if (opts.compareBase) args.push('-CompareBase', opts.compareBase)
  const result = await runScript(CAPTURE_SCRIPT, args, { timeoutMs: 25000 })
  const bytes = await readFile(result.path)
  return {
    path: result.path,
    digest: createHash('sha1').update(bytes).digest('hex'),
    bytes: bytes.byteLength,
    width: result.width,
    height: result.height,
    imageWidth: result.imageWidth,
    imageHeight: result.imageHeight,
    multiplyBy: result.multiplyBy,
    multiplyByY: result.multiplyByY,
    originX: result.originX,
    originY: result.originY,
    mode: opts.modeLabel ?? result.mode,
    capturedAt: result.capturedAt,
    cursorX: result.cursorX,
    cursorY: result.cursorY,
    monitors: result.monitors ?? [],
    foreground: result.foreground ?? { available: false },
    diffRatio: typeof result.rawDiffRatio === 'number' ? result.rawDiffRatio : null,
    grid: result.grid === true,
    annotated: result.annotated ?? 0,
    dpi: result.dpi ?? '',
  }
}

function parseMode(raw) {
  const value = (raw ?? 'all').trim().toLowerCase()
  if (value === 'all' || value === '') return { kind: 'all', index: 0 }
  if (value === 'primary') return { kind: 'primary', index: 0 }
  const index = Number.parseInt(value, 10)
  if (!Number.isFinite(index) || index < 0 || String(index) !== value) {
    throw new Error(`monitor must be "all", "primary" or a monitor index from a previous capture; got ${JSON.stringify(raw)}`)
  }
  return { kind: 'monitor', index }
}

const IMAGE_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
  },
}

const MONITOR_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    index: { type: 'integer', required: true },
    name: { type: 'string', required: true },
    primary: { type: 'boolean', required: true },
    x: { type: 'integer', required: true },
    y: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
  },
}

const ELEMENT_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'integer', required: true },
    name: { type: 'string', required: true },
    type: { type: 'string', required: true },
    x: { type: 'integer', required: true },
    y: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    enabled: { type: 'boolean', required: true },
    interactive: { type: 'boolean', required: true },
    window: { type: 'string', required: true },
  },
}

const WINDOW_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    hwnd: { type: 'integer', required: true },
    title: { type: 'string', required: true },
    process: { type: 'string', required: true },
    pid: { type: 'integer', required: true },
    x: { type: 'integer', required: true },
    y: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    foreground: { type: 'boolean', required: true },
    minimized: { type: 'boolean', required: true },
    className: { type: 'string', required: true },
  },
}

function localStamp(ts) {
  const date = new Date(ts)
  const pad = (value) => String(value).padStart(2, '0')
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMinutes)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

function foregroundLine(value) {
  return value.foregroundTitle === ''
    ? '<foreground available="false"/>'
    : `<foreground title=${JSON.stringify(value.foregroundTitle)} process=${JSON.stringify(value.foregroundProcess)}`
      + ` rect="${value.foregroundX},${value.foregroundY},${value.foregroundWidth},${value.foregroundHeight}"/>`
}

function screenEnvelope(value) {
  const monitors = value.monitors
    .map((m) => `  [${m.index}]${m.primary ? ' primary' : ''} ${m.width}x${m.height} at (${m.x},${m.y}) ${m.name}`)
    .join('\n')
  const lines = [
    `<screen mode=${JSON.stringify(value.mode)} captured="${localStamp(value.capturedAt)}"`
      + ` size="${value.width}x${value.height}" image="${value.imageWidth}x${value.imageHeight}"`
      + ` origin="${value.originX},${value.originY}" multiply_by=${value.multiplyBy}`
      + ` changed="${value.changed}" stable="${value.stable}" waited="${value.waitedMs}ms" reason="${value.waitReason}"/>`,
    `<pointer position="${value.cursorX},${value.cursorY}"/>`,
    foregroundLine(value),
    '<monitors>',
    monitors,
    '</monitors>',
    `<coords>mouse_control space="image" (default): physical = origin + image_pixel * multiply_by.`
      + ` space="normalized": 0-1000 over the captured region. space="physical": virtual-screen pixels.`
      + ` ui_snapshot gives element ids for mouse_control element=N.${value.cursorMarked ? ' Crosshair marks the pointer.' : ''}</coords>`,
  ]
  if (value.image.attachmentId !== '') {
    lines.push(`<image ${value.image.width}x${value.image.height} px, ${value.image.bytes} bytes, saved at ${value.path}/>`)
  } else {
    lines.push(`<image unavailable="${value.imageError || 'no attachment service'}" saved at ${value.path}/>`)
  }
  if (value.pointerLockActive) {
    lines.push('<pointer-lock>red frame active: DSH controls input until it expires.</pointer-lock>')
  }
  return lines.join('\n')
}

function blockedMouseResult(action, reason, extra = {}) {
  return {
    action,
    detail: `blocked: ${reason}`,
    cursorX: extra.cursorX ?? 0,
    cursorY: extra.cursorY ?? 0,
    dispatched: false,
    moved: false,
    blocked: true,
    reason,
    waitedMs: extra.waitedMs ?? 0,
    foregroundTitle: extra.foregroundTitle ?? '',
    foregroundProcess: extra.foregroundProcess ?? '',
    foregroundBeforeTitle: extra.foregroundBeforeTitle ?? '',
    foregroundBeforeProcess: extra.foregroundBeforeProcess ?? '',
    elapsedMs: extra.elapsedMs ?? 0,
    lockExpiresAt: 0,
    changed: false,
    diffRatio: 0,
    verified: false,
    imageError: '',
  }
}

function blockedKeyboardResult(action, reason, extra = {}) {
  return {
    action,
    detail: `blocked: ${reason}`,
    dispatched: false,
    charsTyped: 0,
    method: 'auto',
    clipboardText: '',
    blocked: true,
    reason,
    waitedMs: extra.waitedMs ?? 0,
    foregroundTitle: extra.foregroundTitle ?? '',
    foregroundProcess: extra.foregroundProcess ?? '',
    foregroundBeforeTitle: extra.foregroundBeforeTitle ?? '',
    foregroundBeforeProcess: extra.foregroundBeforeProcess ?? '',
    elapsedMs: extra.elapsedMs ?? 0,
    lockExpiresAt: 0,
    changed: false,
    diffRatio: 0,
    verified: false,
    imageError: '',
  }
}

/* -------------------------------------------------------------------------- */
/* Plugin                                                                     */
/* -------------------------------------------------------------------------- */

export function apply(ctx, config) {
  if (!IS_WINDOWS) {
    ctx.logger.warn('screen-control: this plugin provides tools only on Windows; nothing was registered')
    return
  }

  const paths = resolveStateDir()
  const settingsHome = String(process.env.DSH_HOME ?? '').trim() === '' ? join(homedir(), '.dsh') : String(process.env.DSH_HOME).trim()
  const settingsFile = join(settingsHome, 'aipc-harness.settings.json')
  Object.assign(config, readRuntimeSettings(settingsFile))
  const lock = createPointerLock(config, paths, ctx.logger)
  // Warm the overlay (hidden) so the first action does not wait for PowerShell, and so the pause hotkey works.
  void lock.ensure().catch(() => {})

  let pointerQueue = Promise.resolve()
  const serialized = (task) => {
    const run = pointerQueue.then(task, task)
    pointerQueue = run.then(() => undefined, () => undefined)
    return run
  }

  const attachmentsOf = () => ctx.get('attachments')

  /** Metadata of the last screenshot, for coordinate conversion. */
  let lastView = null
  /** Last numbered UI elements (from ui_snapshot or screen_look annotate). */
  let lastElements = new Map()
  let snapshotToken = 0
  let rawCounter = 0

  const isPaused = () => existsSync(paths.pauseFile)

  function storeElements(elements) {
    const map = new Map()
    for (const element of Array.isArray(elements) ? elements : []) {
      if (element !== null && typeof element === 'object' && Number.isInteger(element.id)) {
        map.set(element.id, {
          id: element.id,
          name: String(element.name ?? ''),
          type: String(element.type ?? ''),
          x: Math.round(Number(element.x) || 0),
          y: Math.round(Number(element.y) || 0),
          width: Math.round(Number(element.width) || 0),
          height: Math.round(Number(element.height) || 0),
        })
      }
    }
    lastElements = map
    snapshotToken += 1
    return snapshotToken
  }

  function resolvePoint(args, { elementKey = 'element', xKey = 'x', yKey = 'y', spaceKey = 'space' } = {}) {
    const elementId = args?.[elementKey]
    if (Number.isInteger(elementId)) {
      const found = lastElements.get(elementId)
      if (found === undefined) throw new Error(`unknown element ${elementId}; call ui_snapshot (or screen_look annotate="elements") first`)
      return { x: Math.round(found.x + found.width / 2), y: Math.round(found.y + found.height / 2), point: found }
    }
    const rawX = args?.[xKey]
    const rawY = args?.[yKey]
    if (typeof rawX !== 'number' || typeof rawY !== 'number' || !Number.isFinite(rawX) || !Number.isFinite(rawY)) return null
    const space = typeof args?.[spaceKey] === 'string' ? args[spaceKey] : 'image'
    if (space === 'physical') return { x: Math.round(rawX), y: Math.round(rawY), point: null }
    if (lastView === null) {
      throw new Error('no screenshot metadata yet: call screen_look first, or pass space="physical" with virtual-screen pixels')
    }
    if (space === 'normalized') {
      return {
        x: Math.round(lastView.originX + (rawX / 1000) * lastView.width),
        y: Math.round(lastView.originY + (rawY / 1000) * lastView.height),
        point: null,
      }
    }
    if (space === 'image') {
      return {
        x: Math.round(lastView.originX + rawX * lastView.multiplyBy),
        y: Math.round(lastView.originY + rawY * lastView.multiplyByY),
        point: null,
      }
    }
    throw new Error(`unknown coordinate space ${JSON.stringify(space)}; use "image", "normalized" or "physical"`)
  }

  function viewOf(frame) {
    return {
      originX: frame.originX,
      originY: frame.originY,
      width: frame.width,
      height: frame.height,
      imageWidth: frame.imageWidth,
      imageHeight: frame.imageHeight,
      multiplyBy: frame.multiplyBy,
      multiplyByY: frame.multiplyByY,
      mode: frame.mode,
      capturedAt: frame.capturedAt,
    }
  }

  async function saveImageBlock(frame) {
    const image = { attachmentId: '', mediaType: 'image/png', bytes: 0, width: 0, height: 0 }
    let imageError = ''
    const attachments = attachmentsOf()
    if (attachments === undefined) {
      imageError = 'no attachment service is mounted'
    } else {
      try {
        const ref = await attachments.saveImage({
          data: await readFile(frame.path),
          mediaType: 'image/png',
          name: frame.path.split(/[\\/]/).pop(),
        })
        image.attachmentId = ref.attachmentId
        image.mediaType = ref.mediaType
        image.bytes = ref.bytes
        image.width = ref.width
        image.height = ref.height
      } catch (error) {
        imageError = String(error?.message ?? error)
        ctx.logger.warn(`screen-control: could not admit the screenshot: ${imageError}`)
      }
    }
    return { image, imageError }
  }

  async function runConfirm(label) {
    try {
      const result = await runScript(CONFIRM_SCRIPT, ['-Label', label, '-TimeoutMs', String(config.confirmTimeoutMs)], { timeoutMs: config.confirmTimeoutMs + 5000 })
      return { allowed: result.allowed === true, reason: result.allowed === true ? 'allowed' : String(result.reason ?? 'timeout') }
    } catch {
      return { allowed: false, reason: 'confirm-error' }
    }
  }

  async function windowQuery(args) {
    const scriptArgs = ['-Action', args.action ?? 'list']
    if (typeof args.title === 'string' && args.title !== '') scriptArgs.push('-Title', args.title)
    if (typeof args.process === 'string' && args.process !== '') scriptArgs.push('-Process', args.process)
    if (Number.isInteger(args.pid)) scriptArgs.push('-ProcessId', String(args.pid))
    if (Number.isInteger(args.hwnd)) scriptArgs.push('-Hwnd', String(args.hwnd))
    if (Number.isInteger(args.x)) scriptArgs.push('-X', String(args.x))
    if (Number.isInteger(args.y)) scriptArgs.push('-Y', String(args.y))
    if (args.includeMinimized === true) scriptArgs.push('-IncludeMinimized')
    if (Number.isInteger(args.max)) scriptArgs.push('-Max', String(args.max))
    if (Number.isInteger(args.timeoutMs)) scriptArgs.push('-TimeoutMs', String(args.timeoutMs))
    return runScript(WINDOWS_SCRIPT, scriptArgs, { timeoutMs: 15000 })
  }

  /* ------------------------------------------------------------------ */
  /* screen_look                                                        */
  /* ------------------------------------------------------------------ */

  const screenLook = defineTool({
    name: 'screen_look',
    description: 'Capture the Windows desktop (all monitors, one monitor, a window or a crop) and return the image with geometry. '
      + 'Reports the image pixel size, multiply_by and origin so mouse_control can take pixels measured on the image directly (space="image" is the default). '
      + 'Also returns cursor position, foreground window and monitor rectangles. '
      + 'Waits: wait_for_change_ms (with min_changed_ratio), wait_stable_ms (until the screen is stable for that long), wait_for_title (until a foreground or matching window title appears). '
      + 'annotate="elements" draws numbered boxes from UI Automation (same ids as ui_snapshot).',
    parameters: {
      monitor: { type: 'string', description: 'Which display to capture: "all" (default), "primary", or a monitor index from an earlier capture.' },
      window: { type: 'string', description: 'Capture only the first top-level window whose title contains this text.' },
      crop: {
        type: 'object',
        additionalProperties: false,
        description: 'Capture a physical-pixel region: {x, y, width, height} in virtual-screen pixels.',
        properties: {
          x: { type: 'integer' },
          y: { type: 'integer' },
          width: { type: 'integer' },
          height: { type: 'integer' },
        },
      },
      settle_ms: { type: 'integer', description: 'Delay before capturing (0..3000). Defaults to the plugin setting.' },
      wait_for_change_ms: { type: 'integer', description: 'Watch until enough pixels change (min_changed_ratio) and return; 0..15000. 0 = one immediate capture.' },
      wait_stable_ms: { type: 'integer', description: 'Wait until the screen has not changed for this many ms (0..10000) and return; uses wait_timeout_ms as the overall cap.' },
      wait_timeout_ms: { type: 'integer', description: 'Overall timeout for wait_stable_ms / wait_for_title (0..20000). Default 5000.' },
      min_changed_ratio: { type: 'number', description: 'Fraction of pixels that must change to count as a change (0..1). Defaults to the plugin setting (0.02).' },
      wait_for_title: { type: 'string', description: 'Wait until the foreground window title contains this text, then capture.' },
      grid: { type: 'boolean', description: 'Draw a 10x10 grid labeled 0-1000 (normalized coordinates) on the image.' },
      annotate: { type: 'string', description: '"elements" runs a UI Automation snapshot first and draws numbered boxes; the ids can be used with mouse_control element=N.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          image: IMAGE_VALUE_SCHEMA,
          imageError: { type: 'string' },
          path: { type: 'string', required: true },
          mode: { type: 'string', required: true },
          width: { type: 'integer', required: true },
          height: { type: 'integer', required: true },
          imageWidth: { type: 'integer', required: true },
          imageHeight: { type: 'integer', required: true },
          multiplyBy: { type: 'number', required: true },
          multiplyByY: { type: 'number', required: true },
          originX: { type: 'integer', required: true },
          originY: { type: 'integer', required: true },
          capturedAt: { type: 'integer', required: true },
          cursorX: { type: 'integer', required: true },
          cursorY: { type: 'integer', required: true },
          cursorMarked: { type: 'boolean', required: true },
          changed: { type: 'boolean', required: true },
          stable: { type: 'boolean', required: true },
          waitReason: { type: 'string', required: true },
          diffRatio: { type: 'number', required: true },
          waitedMs: { type: 'integer', required: true },
          pointerLockActive: { type: 'boolean', required: true },
          monitors: { type: 'array', items: MONITOR_VALUE_SCHEMA, required: true },
          foregroundTitle: { type: 'string', required: true },
          foregroundProcess: { type: 'string', required: true },
          foregroundX: { type: 'integer', required: true },
          foregroundY: { type: 'integer', required: true },
          foregroundWidth: { type: 'integer', required: true },
          foregroundHeight: { type: 'integer', required: true },
          grid: { type: 'boolean', required: true },
          annotated: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => {
        const blocks = [{ type: 'text', text: screenEnvelope(value) }]
        if (value.image && value.image.attachmentId !== '') {
          blocks.push({
            type: 'image',
            attachment: {
              attachmentId: AttachmentId(value.image.attachmentId),
              mediaType: value.image.mediaType,
              bytes: value.image.bytes,
              width: value.image.width,
              height: value.image.height,
            },
          })
        }
        return blocks
      },
      presentationMeta: (_args, value) => ({ path: value.path }),
    },
    isConcurrencySafe: () => true,
    timeoutMs: 45000,
    async execute(args, exec) {
      const mode = parseMode(args.monitor)
      const settle = clampInt(args.settle_ms, 0, 3000, config.captureSettleMs)
      const waitChangeMs = clampInt(args.wait_for_change_ms, 0, 15000, 0)
      const waitStableMs = clampInt(args.wait_stable_ms, 0, 10000, 0)
      const waitTimeoutMs = clampInt(args.wait_timeout_ms, 0, 20000, 5000)
      const minRatio = clampNum(args.min_changed_ratio, 0, 1, config.minChangedRatio)
      const titleWait = typeof args.wait_for_title === 'string' ? args.wait_for_title.trim() : ''
      const interval = clampInt(config.waitIntervalMs, 50, 2000, 150)

      let crop = null
      let modeLabel = mode.kind
      if (args.crop !== null && typeof args.crop === 'object') {
        const cw = Math.round(Number(args.crop.width))
        const ch = Math.round(Number(args.crop.height))
        if (Number.isFinite(cw) && Number.isFinite(ch) && cw > 0 && ch > 0) {
          crop = { x: Math.round(Number(args.crop.x) || 0), y: Math.round(Number(args.crop.y) || 0), width: cw, height: ch }
          modeLabel = 'crop'
        }
      }
      if (crop === null && typeof args.window === 'string' && args.window.trim() !== '') {
        const found = await windowQuery({ action: 'find', title: args.window.trim() })
        if (found.found !== true || !found.window) throw new Error(`no visible window title contains ${JSON.stringify(args.window)}`)
        const w = found.window
        if (w.width < 2 || w.height < 2) throw new Error('the matched window has no usable area')
        crop = { x: w.x, y: w.y, width: w.width, height: w.height }
        modeLabel = 'window'
      }

      const startedAt = Date.now()
      let waitReason = 'none'
      let stable = false
      let changed = false
      let diffRatio = 0

      const waitTitle = async () => {
        if (titleWait === '') return true
        const deadline = Date.now() + waitTimeoutMs
        while (Date.now() < deadline) {
          exec.signal?.throwIfAborted?.()
          const fg = await windowQuery({ action: 'foreground' })
          const title = fg.window?.title ?? ''
          if (title.toLowerCase().includes(titleWait.toLowerCase())) return true
          await sleep(interval)
        }
        return false
      }

      const titleMatched = await waitTitle()
      if (titleWait !== '' && !titleMatched) waitReason = 'timeout'
      else if (titleWait !== '') waitReason = 'title'

      let ownFrame = false
      let prevControl = null
      let frame = null
      const rawFile = join(paths.dir, `raw-${process.pid}-${Date.now()}-${rawCounter++}.png`)
      const annotateFile = join(paths.dir, `annotate-${process.pid}-${Date.now()}-${rawCounter++}.json`)
      let annotateJson = ''

      try {
        if (typeof args.annotate === 'string' && args.annotate === 'elements') {
          const ui = await runScript(UI_SCRIPT, ['-Scope', 'foreground', '-Max', '80', '-TimeoutMs', '900'], { timeoutMs: 15000 })
          storeElements(ui.elements)
          const boxes = (Array.isArray(ui.elements) ? ui.elements : []).map((e) => ({
            label: String(e.id), x: e.x, y: e.y, width: e.width, height: e.height,
          }))
          writeFileSync(annotateFile, JSON.stringify(boxes), 'utf8')
          annotateJson = annotateFile
        }

        const wantGray = config.captureFrame && !lock.active()
        if (wantGray) {
          lock.arm(config.captureColor, config.captureWarmupMs + config.captureFrameMs)
          await lock.ensure()
          await sleep(config.captureWarmupMs)
          ownFrame = true
        }
        prevControl = lock.read()
        lock.setHidden(true)

        const baseOpts = { settleMs: settle, crop, mode, drawCursor: config.drawCursor, grid: args.grid === true, annotateJson }
        const labelOpts = { ...baseOpts, modeLabel }

        const needWait = waitChangeMs > 0 || waitStableMs > 0
        if (needWait) {
          frame = await captureOnce(config, paths, { ...labelOpts, rawPath: rawFile })
          let lastChangeAt = Date.now()
          const deadline = startedAt + (waitStableMs > 0 ? waitTimeoutMs : waitChangeMs)
          while (Date.now() < deadline) {
            exec?.signal?.throwIfAborted?.()
            await sleep(interval)
            const next = await captureOnce(config, paths, { ...labelOpts, compareBase: rawFile, rawPath: rawFile, drawCursor: false })
            const ratio = typeof next.diffRatio === 'number' && next.diffRatio >= 0 ? next.diffRatio : 1
            diffRatio = ratio
            if (ratio > minRatio) {
              frame = next
              changed = true
              lastChangeAt = Date.now()
              waitReason = 'changed'
              if (waitStableMs <= 0) break
            } else if (waitStableMs > 0 && Date.now() - lastChangeAt >= waitStableMs) {
              const finalFrame = await captureOnce(config, paths, labelOpts)
              frame = finalFrame
              stable = true
              waitReason = 'stable'
              break
            }
          }
          if (waitStableMs > 0 && !stable && waitReason !== 'title') waitReason = 'timeout'
          if (waitStableMs <= 0 && !changed && waitReason !== 'title') waitReason = 'timeout'
        } else {
          frame = await captureOnce(config, paths, labelOpts)
        }
      } finally {
        if (ownFrame) {
          lock.arm(config.captureColor, config.captureFrameMs)
        } else if (prevControl !== null) {
          lock.restore({ ...prevControl, hidden: false })
        } else {
          lock.restore({ expiresAt: 0, color: config.borderColor, hidden: false })
        }
        try { rmSync(rawFile, { force: true }) } catch { /* best effort */ }
        if (annotateJson !== '') { try { rmSync(annotateJson, { force: true }) } catch { /* best effort */ } }
      }

      if (frame === null) throw new Error('capture produced no frame')
      if (waitReason === 'none') waitReason = 'none'
      if (waitStableMs <= 0 && waitChangeMs > 0 && changed) { /* changed already */ }

      lastView = viewOf(frame)
      pruneShots(paths.shots)

      const { image, imageError } = await saveImageBlock(frame)
      const foreground = frame.foreground
      return {
        image,
        imageError,
        path: frame.path,
        mode: frame.mode,
        width: frame.width,
        height: frame.height,
        imageWidth: frame.imageWidth,
        imageHeight: frame.imageHeight,
        multiplyBy: frame.multiplyBy,
        multiplyByY: frame.multiplyByY,
        originX: frame.originX,
        originY: frame.originY,
        capturedAt: frame.capturedAt,
        cursorX: frame.cursorX,
        cursorY: frame.cursorY,
        cursorMarked: config.drawCursor,
        changed,
        stable,
        waitReason,
        diffRatio,
        waitedMs: Date.now() - startedAt,
        pointerLockActive: lock.active(),
        monitors: frame.monitors,
        foregroundTitle: foreground.title ?? '',
        foregroundProcess: foreground.process ?? '',
        foregroundX: foreground.x ?? 0,
        foregroundY: foreground.y ?? 0,
        foregroundWidth: foreground.width ?? 0,
        foregroundHeight: foreground.height ?? 0,
        grid: frame.grid,
        annotated: frame.annotated,
      }
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: args.wait_for_change_ms || args.wait_stable_ms || args.wait_for_title ? 'Watch the screen' : 'Look at the screen',
        kind: 'read',
      }
    },
  })

  /* ------------------------------------------------------------------ */
  /* mouse_control                                                      */
  /* ------------------------------------------------------------------ */

  const mouseControl = defineTool({
    name: 'mouse_control',
    description: 'Move the mouse, click, drag or scroll. Coordinates default to pixels of the last screen_look image (space="image"); '
      + 'space="normalized" uses 0-1000 over the captured region; space="physical" uses virtual-screen pixels. element=N clicks the center of a numbered UI element from ui_snapshot or screen_look annotate="elements". '
      + 'Supports modifiers (ctrl/shift/alt) combos, horizontal scroll, hover/press timing, optional window activation, and verify/after_screenshot feedback. A red frame marks input control.',
    parameters: {
      action: {
        type: 'string',
        enum: ['position', 'move', 'click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll'],
        required: true,
        description: '"position" only reads the pointer.',
      },
      x: { type: 'number', description: 'Target x in the chosen space (or omit when using element).' },
      y: { type: 'number', description: 'Target y in the chosen space (or omit when using element).' },
      space: { type: 'string', description: '"image" (default, pixels of the last screenshot), "normalized" (0-1000), or "physical".' },
      element: { type: 'integer', description: 'Element id from the last ui_snapshot / screen_look annotate="elements"; clicks its center.' },
      to_x: { type: 'number', description: 'Drag end x (same space).' },
      to_y: { type: 'number', description: 'Drag end y (same space).' },
      steps: { type: 'integer', description: 'Legacy linear interpolation steps (1..60). Omit for smooth natural movement.' },
      duration_ms: { type: 'integer', description: 'Movement duration in ms (-1 = automatic, 0 = instant, 1..5000).' },
      hold_ms: { type: 'integer', description: 'Extra hold time for a mouse press (0..5000).' },
      wheel: { type: 'integer', description: 'Scroll notches, positive up/away (negative down). Default -1.' },
      horizontal: { type: 'boolean', description: 'Scroll horizontally instead of vertically.' },
      modifiers: { type: 'array', items: { type: 'string' }, description: 'Keys held during the action: ctrl, shift, alt, win.' },
      activate_window: { type: 'boolean', description: 'Bring the window under the target point to the foreground before acting.' },
      verify: { type: 'boolean', description: 'Capture before/after around the target and return changed/diffRatio.' },
      after_screenshot: { type: 'boolean', description: 'Capture the screen after the action and attach it as an image.' },
      settle_ms: { type: 'integer', description: 'Wait before verify/after_screenshot captures (0..3000).' },
      hover_ms: { type: 'integer', description: 'Pause between moving and clicking (default from settings).' },
      press_ms: { type: 'integer', description: 'Mouse button hold time.' },
      double_click_gap_ms: { type: 'integer', description: 'Gap between the two clicks.' },
      scroll_step_ms: { type: 'integer', description: 'Delay between wheel notches.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', required: true },
          detail: { type: 'string', required: true },
          cursorX: { type: 'integer', required: true },
          cursorY: { type: 'integer', required: true },
          dispatched: { type: 'boolean', required: true },
          moved: { type: 'boolean', required: true },
          blocked: { type: 'boolean', required: true },
          reason: { type: 'string', required: true },
          waitedMs: { type: 'integer', required: true },
          foregroundTitle: { type: 'string', required: true },
          foregroundProcess: { type: 'string', required: true },
          foregroundBeforeTitle: { type: 'string', required: true },
          foregroundBeforeProcess: { type: 'string', required: true },
          elapsedMs: { type: 'integer', required: true },
          lockExpiresAt: { type: 'integer', required: true },
          changed: { type: 'boolean', required: true },
          diffRatio: { type: 'number', required: true },
          verified: { type: 'boolean', required: true },
          image: IMAGE_VALUE_SCHEMA,
          imageError: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const lines = [
          `<pointer action=${JSON.stringify(value.action)} dispatched="${value.dispatched}" moved="${value.moved}" blocked="${value.blocked}"`
            + `${value.reason ? ` reason="${value.reason}"` : ''} position="${value.cursorX},${value.cursorY}" elapsed="${value.elapsedMs}ms"/>`,
          value.detail === '' ? '' : `<detail>${value.detail}</detail>`,
          value.foregroundBeforeTitle && value.foregroundBeforeTitle !== value.foregroundTitle
            ? `<foreground before=${JSON.stringify(value.foregroundBeforeTitle)} now=${JSON.stringify(value.foregroundTitle)} process=${JSON.stringify(value.foregroundProcess)}/>`
            : (value.foregroundTitle === ''
              ? '<foreground available="false"/>'
              : `<foreground title=${JSON.stringify(value.foregroundTitle)} process=${JSON.stringify(value.foregroundProcess)}/>`),
        ]
        if (value.verified === true) {
          lines.push(`<verify changed="${value.changed}" diff_ratio="${value.diffRatio}"/>`)
        } else {
          lines.push(`<verify skipped="true"/>`)
        }
        const blocks = [{ type: 'text', text: lines.filter(Boolean).join('\n') }]
        if (value.image && value.image.attachmentId !== '') {
          blocks.push({
            type: 'image',
            attachment: {
              attachmentId: AttachmentId(value.image.attachmentId),
              mediaType: value.image.mediaType,
              bytes: value.image.bytes,
              width: value.image.width,
              height: value.image.height,
            },
          })
        }
        return blocks
      },
    },
    timeoutMs: 60000,
    async execute(args, exec) {
      const action = args.action
      const verify = args.verify === true
      const afterScreenshot = args.after_screenshot === true
      const settle = clampInt(args.settle_ms, 0, 3000, 150)

      if (isPaused()) {
        return blockedMouseResult(action, 'paused-by-user')
      }

      const needsPoint = action !== 'position' && action !== 'scroll'
      let target = null
      if (needsPoint || Number.isInteger(args.element)) {
        target = resolvePoint(args)
        if (target === null) {
          throw new Error(`${action} needs x and y (or element); x/y are numbers in space "image" by default; call screen_look first`)
        }
      }
      let dragTarget = null
      if (action === 'drag') {
        dragTarget = resolvePoint(args, { elementKey: 'to_element', xKey: 'to_x', yKey: 'to_y' })
        if (dragTarget === null) throw new Error('drag needs to_x and to_y')
      }

      if (action === 'position') {
        const result = await serialized(() => runScript(POINTER_SCRIPT, ['-Action', 'position'], { timeoutMs: 15000 }))
        return {
          action,
          detail: result.detail ?? '',
          cursorX: result.cursorX,
          cursorY: result.cursorY,
          dispatched: result.dispatched === true,
          moved: result.moved === true,
          blocked: false,
          reason: '',
          waitedMs: 0,
          foregroundTitle: result.foregroundTitle ?? '',
          foregroundProcess: result.foregroundProcess ?? '',
          foregroundBeforeTitle: result.foregroundBeforeTitle ?? result.foregroundTitle ?? '',
          foregroundBeforeProcess: result.foregroundBeforeProcess ?? result.foregroundProcess ?? '',
          elapsedMs: result.elapsedMs ?? 0,
          lockExpiresAt: 0,
          changed: false,
          diffRatio: 0,
          verified: false,
          imageError: '',
        }
      }

      if (config.mode === 'confirm') {
        const answer = await runConfirm(`AIPC Harness: allow mouse action "${action}"?`)
        if (!answer.allowed) return blockedMouseResult(action, answer.reason === 'denied' ? 'user-denied' : answer.reason)
      }

      const expiresAt = lock.arm(config.borderColor)
      await lock.ensure()

      if (args.activate_window === true && target !== null) {
        try {
          const pointResult = await windowQuery({ action: 'point', x: target.x, y: target.y })
          const window = pointResult.window
          if (window && window.foreground !== true) {
            await windowQuery({ action: 'focus', hwnd: window.hwnd, timeoutMs: 350 })
            await sleep(100)
          }
        } catch { /* activation is best effort */ }
      }

      let beforeRaw = ''
      if (verify && target !== null) {
        try {
          lock.setHidden(true)
          const half = 120
          const crop = { x: target.x - half, y: target.y - half, width: half * 2, height: half * 2 }
          beforeRaw = join(paths.dir, `verify-${process.pid}-${Date.now()}-${rawCounter++}.png`)
          await captureOnce(config, paths, { crop, settleMs: 0, rawPath: beforeRaw, drawCursor: false })
        } catch { beforeRaw = '' } finally { lock.restore(lock.read() ? { ...lock.read(), hidden: false } : null) }
      }

      const stepsExplicit = Number.isInteger(args.steps) ? clampInt(args.steps, 1, 60, 0) : 0
      const duration = args.duration_ms === undefined ? -1 : clampInt(args.duration_ms, -1, 5000, -1)
      const hover = clampInt(args.hover_ms, 0, 2000, config.hoverMs)
      const press = clampInt(args.press_ms, 10, 1000, config.pressMs)
      const gap = clampInt(args.double_click_gap_ms, 60, 1000, config.doubleClickGapMs)
      const scrollStep = clampInt(args.scroll_step_ms, 5, 500, config.scrollStepMs)
      const modifiers = Array.isArray(args.modifiers)
        ? args.modifiers.map((m) => String(m).trim().toLowerCase()).filter((m) => ['ctrl', 'shift', 'alt', 'win'].includes(m))
        : []

      const scriptArgs = ['-Action', action, '-HoldMs', String(clampInt(args.hold_ms, 0, 5000, 0)),
        '-Wheel', String(clampInt(args.wheel, -50, 50, -1)), '-Steps', String(stepsExplicit), '-DurationMs', String(duration),
        '-HoverMs', String(hover), '-PressMs', String(press), '-DoubleClickGapMs', String(gap),
        '-DragHoldMs', String(config.dragHoldMs), '-ScrollStepMs', String(scrollStep),
        '-PauseFile', paths.pauseFile]
      if (target !== null) scriptArgs.push('-X', String(target.x), '-Y', String(target.y), '-HasPoint')
      if (dragTarget !== null) scriptArgs.push('-ToX', String(dragTarget.x), '-ToY', String(dragTarget.y), '-HasTarget')
      if (args.horizontal === true) scriptArgs.push('-Horizontal')
      if (modifiers.length > 0) scriptArgs.push('-Modifiers', modifiers.join(','))
      if (config.mode === 'assist') scriptArgs.push('-UserIdleMs', String(config.userIdleMs), '-UserWaitMs', String(config.userWaitMs))

      let result
      try {
        result = await serialized(() => runScript(POINTER_SCRIPT, scriptArgs, { timeoutMs: 30000 }))
      } catch (error) {
        lock.arm(config.borderColor, 300)
        throw error
      }

      if (result.blocked === true) {
        lock.arm(config.borderColor, 200)
        if (beforeRaw !== '') { try { rmSync(beforeRaw, { force: true }) } catch { /* best effort */ } }
        return blockedMouseResult(action, String(result.reason ?? 'blocked'), {
          cursorX: result.cursorX, cursorY: result.cursorY,
          foregroundTitle: result.foregroundTitle, foregroundProcess: result.foregroundProcess,
          foregroundBeforeTitle: result.foregroundBeforeTitle, foregroundBeforeProcess: result.foregroundBeforeProcess,
          waitedMs: result.waitedMs ?? 0, elapsedMs: result.elapsedMs ?? 0,
        })
      }

      const extended = lock.arm(config.borderColor)

      let changed = false
      let diffRatio = 0
      let verified = false
      if (beforeRaw !== '' && target !== null) {
        try {
          await sleep(settle)
          lock.setHidden(true)
          const half = 120
          const crop = { x: target.x - half, y: target.y - half, width: half * 2, height: half * 2 }
          const after = await captureOnce(config, paths, { crop, settleMs: 0, compareBase: beforeRaw, drawCursor: false })
          const ratio = typeof after.diffRatio === 'number' && after.diffRatio >= 0 ? after.diffRatio : 1
          diffRatio = ratio
          changed = ratio > 0.004
          verified = true
        } catch { verified = false } finally {
          const current = lock.read()
          lock.restore({ expiresAt: current?.expiresAt ?? 0, color: current?.color ?? config.borderColor, hidden: false })
          try { if (beforeRaw !== '') rmSync(beforeRaw, { force: true }) } catch { /* best effort */ }
        }
      }

      let image = { attachmentId: '', mediaType: 'image/png', bytes: 0, width: 0, height: 0 }
      let imageError = ''
      if (afterScreenshot) {
        try {
          await sleep(settle)
          lock.setHidden(true)
          const frame = await captureOnce(config, paths, {
            mode: { kind: 'all', index: 0 }, settleMs: 0, drawCursor: config.drawCursor, grid: false,
          })
          const saved = await saveImageBlock(frame)
          image = saved.image
          imageError = saved.imageError
        } catch (error) {
          imageError = String(error?.message ?? error)
        } finally {
          const current = lock.read()
          lock.restore({ expiresAt: current?.expiresAt ?? 0, color: current?.color ?? config.borderColor, hidden: false })
        }
      }

      return {
        action,
        detail: result.detail ?? '',
        cursorX: result.cursorX,
        cursorY: result.cursorY,
        dispatched: result.dispatched === true,
        moved: result.moved === true,
        blocked: false,
        reason: '',
        waitedMs: result.waitedMs ?? 0,
        foregroundTitle: result.foregroundTitle ?? '',
        foregroundProcess: result.foregroundProcess ?? '',
        foregroundBeforeTitle: result.foregroundBeforeTitle ?? result.foregroundTitle ?? '',
        foregroundBeforeProcess: result.foregroundBeforeProcess ?? result.foregroundProcess ?? '',
        elapsedMs: result.elapsedMs ?? 0,
        lockExpiresAt: extended || expiresAt,
        changed,
        diffRatio,
        verified,
        imageError,
        ...(image.attachmentId !== '' ? { image } : {}),
      }
    },
    presentCall(args) {
      return { card: 'generic', title: `Pointer ${args.action}`, kind: 'execute' }
    },
  })

  /* ------------------------------------------------------------------ */
  /* keyboard_input                                                     */
  /* ------------------------------------------------------------------ */

  const keyboardInput = defineTool({
    name: 'keyboard_input',
    description: 'Send text or keys to the foreground window. type supports clear (select-all + delete), submit (enter/tab) and method="clipboard" paste for long text or autocomplete-hostile fields; press sends a combo with key hold and gaps; hold keeps a key down; key_down/key_up latch a key; clipboard_get/clipboard_set read or write the clipboard; '
      + 'input_text clicks an optional target (x/y or element), clears and types text atomically. expect_title/expect_process refuse to send if the foreground window does not match. A red frame marks input control.',
    parameters: {
      action: {
        type: 'string',
        enum: ['type', 'press', 'hold', 'key_down', 'key_up', 'clipboard_get', 'clipboard_set', 'input_text'],
        required: true,
        description: 'Input action.',
      },
      text: { type: 'string', description: 'Text for type / input_text / clipboard_set.' },
      keys: { type: 'string', description: 'Key or combo for press/hold/key_down/key_up, e.g. "ctrl+s", "enter".' },
      duration_ms: { type: 'integer', description: 'hold: how long to keep the key down (10..5000).' },
      repeat: { type: 'integer', description: 'press: how many times (1..50).' },
      clear: { type: 'boolean', description: 'type/input_text: select-all (Ctrl+A) and delete before typing.' },
      submit: { type: 'string', description: 'type/input_text: press "enter" or "tab" after the text.' },
      method: { type: 'string', description: 'type/input_text: "auto" (clipboard when longer than the threshold), "unicode" or "clipboard".' },
      restore_clipboard: { type: 'boolean', description: 'Restore the previous clipboard text after a clipboard paste.' },
      expect_title: { type: 'string', description: 'Refuse to send input unless the foreground window title contains this text.' },
      expect_process: { type: 'string', description: 'Refuse unless the foreground process matches (e.g. "notepad.exe").' },
      x: { type: 'number', description: 'input_text: optional click target x (default space image).' },
      y: { type: 'number', description: 'input_text: optional click target y.' },
      space: { type: 'string', description: 'Coordinate space for input_text x/y.' },
      element: { type: 'integer', description: 'input_text: optional UI element id to click before typing.' },
      verify: { type: 'boolean', description: 'Capture before/after the whole screen and return changed/diffRatio.' },
      after_screenshot: { type: 'boolean', description: 'Capture the screen after input and attach it.' },
      settle_ms: { type: 'integer', description: 'Wait before verify/after_screenshot captures.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', required: true },
          detail: { type: 'string', required: true },
          dispatched: { type: 'boolean', required: true },
          charsTyped: { type: 'integer', required: true },
          method: { type: 'string', required: true },
          clipboardText: { type: 'string', required: true },
          blocked: { type: 'boolean', required: true },
          reason: { type: 'string', required: true },
          waitedMs: { type: 'integer', required: true },
          foregroundTitle: { type: 'string', required: true },
          foregroundProcess: { type: 'string', required: true },
          foregroundBeforeTitle: { type: 'string', required: true },
          foregroundBeforeProcess: { type: 'string', required: true },
          elapsedMs: { type: 'integer', required: true },
          lockExpiresAt: { type: 'integer', required: true },
          changed: { type: 'boolean', required: true },
          diffRatio: { type: 'number', required: true },
          verified: { type: 'boolean', required: true },
          image: IMAGE_VALUE_SCHEMA,
          imageError: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const lines = [
          `<keyboard action=${JSON.stringify(value.action)} dispatched="${value.dispatched}" chars="${value.charsTyped}"`
            + `${value.blocked ? ` blocked="true" reason="${value.reason}"` : ''} elapsed="${value.elapsedMs}ms"/>`,
          value.detail === '' ? '' : `<detail>${value.detail}</detail>`,
          value.foregroundBeforeTitle && value.foregroundBeforeTitle !== value.foregroundTitle
            ? `<foreground before=${JSON.stringify(value.foregroundBeforeTitle)} now=${JSON.stringify(value.foregroundTitle)} process=${JSON.stringify(value.foregroundProcess)}/>`
            : (value.foregroundTitle === ''
              ? '<foreground available="false"/>'
              : `<foreground title=${JSON.stringify(value.foregroundTitle)} process=${JSON.stringify(value.foregroundProcess)}/>`),
        ]
        if (value.action === 'clipboard_get') {
          const text = value.clipboardText ?? ''
          lines.push(`<clipboard chars="${text.length}">${text.length > 4000 ? `${text.slice(0, 4000)}\n...[truncated]` : text}</clipboard>`)
        }
        if (value.verified === true) lines.push(`<verify changed="${value.changed}" diff_ratio="${value.diffRatio}"/>`)
        else lines.push('<verify skipped="true"/>')
        const blocks = [{ type: 'text', text: lines.filter(Boolean).join('\n') }]
        if (value.image && value.image.attachmentId !== '') {
          blocks.push({
            type: 'image',
            attachment: {
              attachmentId: AttachmentId(value.image.attachmentId),
              mediaType: value.image.mediaType,
              bytes: value.image.bytes,
              width: value.image.width,
              height: value.image.height,
            },
          })
        }
        return blocks
      },
    },
    timeoutMs: 90000,
    async execute(args, exec) {
      const action = args.action
      const verify = args.verify === true
      const afterScreenshot = args.after_screenshot === true
      const settle = clampInt(args.settle_ms, 0, 3000, 150)
      const inputActions = ['type', 'press', 'hold', 'key_down', 'key_up', 'input_text', 'clipboard_set']

      if (isPaused() && inputActions.includes(action)) {
        return blockedKeyboardResult(action, 'paused-by-user')
      }
      if (config.mode === 'confirm' && inputActions.includes(action)) {
        const answer = await runConfirm(`AIPC Harness: allow keyboard action "${action}"?`)
        if (!answer.allowed) return blockedKeyboardResult(action, answer.reason === 'denied' ? 'user-denied' : answer.reason)
      }

      const expiresAt = lock.arm(config.borderColor)
      await lock.ensure()

      const expectTitle = typeof args.expect_title === 'string' ? args.expect_title : ''
      const expectProcess = typeof args.expect_process === 'string' ? args.expect_process : ''

      let beforeRaw = ''
      if (verify) {
        try {
          lock.setHidden(true)
          beforeRaw = join(paths.dir, `kbverify-${process.pid}-${Date.now()}-${rawCounter++}.png`)
          await captureOnce(config, paths, { mode: { kind: 'all', index: 0 }, settleMs: 0, rawPath: beforeRaw, drawCursor: false })
        } catch { beforeRaw = '' } finally {
          const current = lock.read()
          lock.restore({ expiresAt: current?.expiresAt ?? 0, color: current?.color ?? config.borderColor, hidden: false })
        }
      }

      let clickPoint = null
      if (action === 'input_text' && (Number.isInteger(args.element) || (typeof args.x === 'number' && typeof args.y === 'number'))) {
        clickPoint = resolvePoint(args)
        if (clickPoint !== null) {
          const clickArgs = ['-Action', 'click', '-X', String(clickPoint.x), '-Y', String(clickPoint.y), '-HasPoint',
            '-HoverMs', String(config.hoverMs), '-PressMs', String(config.pressMs), '-PauseFile', paths.pauseFile]
          if (config.mode === 'assist') clickArgs.push('-UserIdleMs', String(config.userIdleMs), '-UserWaitMs', String(config.userWaitMs))
          await serialized(() => runScript(POINTER_SCRIPT, clickArgs, { timeoutMs: 30000 }))
          await sleep(60)
        }
      }

      let scriptArgs
      if (action === 'type' || action === 'input_text') {
        const text = args.text ?? ''
        if (text.length === 0) throw new Error(`${action} needs non-empty text`)
        if (text.length > 4000) throw new Error('text is capped at 4000 characters per call; split it into several calls')
        const method = typeof args.method === 'string' && ['auto', 'unicode', 'clipboard'].includes(args.method) ? args.method : 'auto'
        const submit = action === 'input_text'
          ? (typeof args.submit === 'string' && ['enter', 'tab'].includes(args.submit) ? args.submit : 'enter')
          : (typeof args.submit === 'string' && ['enter', 'tab'].includes(args.submit) ? args.submit : 'none')
        scriptArgs = ['-Action', 'type', '-Text', text, '-Method', method, '-Submit', submit,
          '-MinDelayMs', String(config.typeMinMs), '-MaxDelayMs', String(config.typeMaxMs),
          '-KeyHoldMs', String(config.keyHoldMs), '-ComboGapMs', String(config.comboGapMs),
          '-PasteThreshold', String(config.pasteThreshold)]
        if (action === 'input_text' || args.clear === true) scriptArgs.push('-Clear')
        if (args.restore_clipboard === true) scriptArgs.push('-RestoreClipboard')
      } else if (action === 'press') {
        const keys = (args.keys ?? '').trim()
        if (keys === '') throw new Error('press needs keys, for example "ctrl+s" or "enter"')
        scriptArgs = ['-Action', 'press', '-Keys', keys, '-Repeat', String(clampInt(args.repeat, 1, 50, 1)),
          '-KeyHoldMs', String(config.keyHoldMs), '-ComboGapMs', String(config.comboGapMs)]
      } else if (action === 'hold') {
        const keys = (args.keys ?? '').trim()
        if (keys === '') throw new Error('hold needs a key name')
        scriptArgs = ['-Action', 'hold', '-Keys', keys, '-DurationMs', String(clampInt(args.duration_ms, 10, 5000, 120))]
      } else if (action === 'key_down' || action === 'key_up') {
        const keys = (args.keys ?? '').trim()
        if (keys === '') throw new Error(`${action} needs a key name`)
        scriptArgs = ['-Action', action, '-Keys', keys]
      } else if (action === 'clipboard_set') {
        scriptArgs = ['-Action', 'clipboard_set', '-Text', String(args.text ?? '')]
      } else if (action === 'clipboard_get') {
        scriptArgs = ['-Action', 'clipboard_get']
      } else {
        throw new Error(`unsupported action ${JSON.stringify(action)}`)
      }

      scriptArgs.push('-PauseFile', paths.pauseFile)
      if (expectTitle !== '') scriptArgs.push('-ExpectTitle', expectTitle)
      if (expectProcess !== '') scriptArgs.push('-ExpectProcess', expectProcess)
      if (config.mode === 'assist' && inputActions.includes(action)) {
        scriptArgs.push('-UserIdleMs', String(config.userIdleMs), '-UserWaitMs', String(config.userWaitMs))
      }

      let result
      try {
        result = await serialized(() => runScript(KEYBOARD_SCRIPT, scriptArgs, { timeoutMs: 90000 }))
      } catch (error) {
        lock.arm(config.borderColor, 300)
        throw error
      }

      if (result.blocked === true) {
        lock.arm(config.borderColor, 200)
        if (beforeRaw !== '') { try { rmSync(beforeRaw, { force: true }) } catch { /* best effort */ } }
        return blockedKeyboardResult(action, String(result.reason ?? 'blocked'), {
          foregroundTitle: result.foregroundTitle, foregroundProcess: result.foregroundProcess,
          foregroundBeforeTitle: result.foregroundBeforeTitle, foregroundBeforeProcess: result.foregroundBeforeProcess,
          waitedMs: result.waitedMs ?? 0, elapsedMs: result.elapsedMs ?? 0,
        })
      }

      const extended = lock.arm(config.borderColor)

      let changed = false
      let diffRatio = 0
      let verified = false
      if (beforeRaw !== '') {
        try {
          await sleep(settle)
          lock.setHidden(true)
          const after = await captureOnce(config, paths, {
            mode: { kind: 'all', index: 0 }, settleMs: 0, compareBase: beforeRaw, drawCursor: false,
          })
          const ratio = typeof after.diffRatio === 'number' && after.diffRatio >= 0 ? after.diffRatio : 1
          diffRatio = ratio
          changed = ratio > 0.004
          verified = true
        } catch { verified = false } finally {
          const current = lock.read()
          lock.restore({ expiresAt: current?.expiresAt ?? 0, color: current?.color ?? config.borderColor, hidden: false })
          try { rmSync(beforeRaw, { force: true }) } catch { /* best effort */ }
        }
      }

      let image = { attachmentId: '', mediaType: 'image/png', bytes: 0, width: 0, height: 0 }
      let imageError = ''
      if (afterScreenshot) {
        try {
          await sleep(settle)
          lock.setHidden(true)
          const frame = await captureOnce(config, paths, {
            mode: { kind: 'all', index: 0 }, settleMs: 0, drawCursor: config.drawCursor, grid: false,
          })
          const saved = await saveImageBlock(frame)
          image = saved.image
          imageError = saved.imageError
        } catch (error) {
          imageError = String(error?.message ?? error)
        } finally {
          const current = lock.read()
          lock.restore({ expiresAt: current?.expiresAt ?? 0, color: current?.color ?? config.borderColor, hidden: false })
        }
      }

      const clipboardText = action === 'clipboard_get'
        ? String(result.clipboardText ?? '').slice(0, MAX_CLIPBOARD)
        : ''

      return {
        action,
        detail: result.detail ?? '',
        dispatched: result.dispatched === true,
        charsTyped: result.charsTyped ?? 0,
        method: result.method ?? 'auto',
        clipboardText,
        blocked: false,
        reason: '',
        waitedMs: result.waitedMs ?? 0,
        foregroundTitle: result.foregroundTitle ?? '',
        foregroundProcess: result.foregroundProcess ?? '',
        foregroundBeforeTitle: result.foregroundBeforeTitle ?? result.foregroundTitle ?? '',
        foregroundBeforeProcess: result.foregroundBeforeProcess ?? result.foregroundProcess ?? '',
        elapsedMs: result.elapsedMs ?? 0,
        lockExpiresAt: extended || expiresAt,
        changed,
        diffRatio,
        verified,
        imageError,
        ...(image.attachmentId !== '' ? { image } : {}),
      }
    },
    presentCall(args) {
      return { card: 'generic', title: `Keyboard ${args.action}`, kind: 'execute' }
    },
  })

  /* ------------------------------------------------------------------ */
  /* ui_snapshot                                                        */
  /* ------------------------------------------------------------------ */

  const uiSnapshot = defineTool({
    name: 'ui_snapshot',
    description: 'List interactive/text UI elements through Windows UI Automation, with physical-pixel rectangles and session-scoped ids. '
      + 'Use the ids with mouse_control element=N. Default scope is the foreground window; scope="all" walks all visible top-level windows. '
      + 'When the app exposes no accessibility tree, elements is empty (use screen_look + pixel/grid instead).',
    parameters: {
      scope: { type: 'string', description: '"foreground" (default) or "all" visible windows.' },
      max: { type: 'integer', description: 'Maximum elements to return (1..300, default 120).' },
      timeout_ms: { type: 'integer', description: 'Time budget in ms (200..5000, default 900).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: { type: 'string', required: true },
          count: { type: 'integer', required: true },
          truncated: { type: 'boolean', required: true },
          elapsedMs: { type: 'integer', required: true },
          snapshotToken: { type: 'integer', required: true },
          foregroundTitle: { type: 'string', required: true },
          foregroundProcess: { type: 'string', required: true },
          foregroundPid: { type: 'integer', required: true },
          foregroundHwnd: { type: 'integer', required: true },
          elements: { type: 'array', items: ELEMENT_VALUE_SCHEMA, required: true },
        },
      },
      render: (_args, value) => {
        const lines = [
          `<ui scope=${JSON.stringify(value.scope)} count="${value.count}" truncated="${value.truncated}" snapshot="${value.snapshotToken}" elapsed="${value.elapsedMs}ms"/>`,
          `<foreground title=${JSON.stringify(value.foregroundTitle)} process=${JSON.stringify(value.foregroundProcess)} pid="${value.foregroundPid}"/>`,
        ]
        for (const element of value.elements) {
          lines.push(`[${element.id}] ${element.type} "${element.name}" rect=${element.x},${element.y},${element.width},${element.height}`
            + `${element.enabled ? '' : ' disabled'}${element.interactive ? '' : ' (text)'}`)
        }
        if (value.elements.length === 0) lines.push('(no accessible elements)')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: 20000,
    async execute(args) {
      const scope = args.scope === 'all' ? 'all' : 'foreground'
      const max = clampInt(args.max, 1, 300, 120)
      const timeoutMs = clampInt(args.timeout_ms, 200, 5000, 900)
      const result = await runScript(UI_SCRIPT, ['-Scope', scope, '-Max', String(max), '-TimeoutMs', String(timeoutMs)], { timeoutMs: 20000 })
      const token = storeElements(result.elements)
      const fg = result.foreground ?? {}
      return {
        scope: result.scope ?? scope,
        count: Array.isArray(result.elements) ? result.elements.length : 0,
        truncated: result.truncated === true,
        elapsedMs: result.elapsedMs ?? 0,
        snapshotToken: token,
        foregroundTitle: fg.title ?? '',
        foregroundProcess: fg.process ?? '',
        foregroundPid: Number.isInteger(fg.pid) ? fg.pid : 0,
        foregroundHwnd: Number.isInteger(fg.hwnd) ? fg.hwnd : 0,
        elements: (Array.isArray(result.elements) ? result.elements : []).map((e) => ({
          id: e.id,
          name: String(e.name ?? ''),
          type: String(e.type ?? ''),
          x: Math.round(Number(e.x) || 0),
          y: Math.round(Number(e.y) || 0),
          width: Math.round(Number(e.width) || 0),
          height: Math.round(Number(e.height) || 0),
          enabled: e.enabled === true,
          interactive: e.interactive === true,
          window: String(e.window ?? ''),
        })),
      }
    },
    presentCall() {
      return { card: 'generic', title: 'UI snapshot', kind: 'read' }
    },
  })

  /* ------------------------------------------------------------------ */
  /* list_windows / focus_window                                        */
  /* ------------------------------------------------------------------ */

  const listWindows = defineTool({
    name: 'list_windows',
    description: 'List visible top-level windows with hwnd, title, process, pid, physical-pixel rectangle and foreground flag, in z-order. '
      + 'Use focus_window to bring one to the front before clicking or typing.',
    parameters: {
      title: { type: 'string', description: 'Only windows whose title contains this text.' },
      process: { type: 'string', description: 'Only windows of this process, e.g. "notepad.exe".' },
      include_minimized: { type: 'boolean', description: 'Include minimized windows.' },
      max: { type: 'integer', description: 'Maximum windows to return (1..100, default 30).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          count: { type: 'integer', required: true },
          foregroundTitle: { type: 'string', required: true },
          foregroundProcess: { type: 'string', required: true },
          foregroundHwnd: { type: 'integer', required: true },
          windows: { type: 'array', items: WINDOW_VALUE_SCHEMA, required: true },
        },
      },
      render: (_args, value) => {
        const lines = [
          `<windows count="${value.count}" foreground=${JSON.stringify(value.foregroundTitle)} process=${JSON.stringify(value.foregroundProcess)} hwnd="${value.foregroundHwnd}"/>`,
        ]
        for (const w of value.windows) {
          lines.push(`hwnd=${w.hwnd} pid=${w.pid} ${w.process} "${w.title}" rect=${w.x},${w.y},${w.width},${w.height}${w.foreground ? ' [foreground]' : ''}${w.minimized ? ' [minimized]' : ''}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: 20000,
    async execute(args) {
      const found = await windowQuery({
        action: 'list',
        title: typeof args.title === 'string' ? args.title : '',
        process: typeof args.process === 'string' ? args.process : '',
        includeMinimized: args.include_minimized === true,
        max: clampInt(args.max, 1, 100, 30),
      })
      const fg = found.foreground ?? {}
      return {
        count: Array.isArray(found.windows) ? found.windows.length : 0,
        foregroundTitle: fg.title ?? '',
        foregroundProcess: fg.process ?? '',
        foregroundHwnd: Number.isInteger(fg.hwnd) ? fg.hwnd : 0,
        windows: (Array.isArray(found.windows) ? found.windows : []).map((w) => ({
          hwnd: Number.isFinite(w.hwnd) ? w.hwnd : 0,
          title: String(w.title ?? ''),
          process: String(w.process ?? ''),
          pid: Number.isInteger(w.pid) ? w.pid : 0,
          x: Math.round(Number(w.x) || 0),
          y: Math.round(Number(w.y) || 0),
          width: Math.round(Number(w.width) || 0),
          height: Math.round(Number(w.height) || 0),
          foreground: w.foreground === true,
          minimized: w.minimized === true,
          className: String(w.className ?? ''),
        })),
      }
    },
    presentCall() {
      return { card: 'generic', title: 'List windows', kind: 'read' }
    },
  })

  const focusWindow = defineTool({
    name: 'focus_window',
    description: 'Bring a window to the foreground by hwnd, pid, title substring or process name. Restores minimized windows, waits for the focus to actually move, and reports the actual foreground window.',
    parameters: {
      hwnd: { type: 'integer', description: 'Window handle from list_windows.' },
      pid: { type: 'integer', description: 'Process id.' },
      title: { type: 'string', description: 'Title substring.' },
      process: { type: 'string', description: 'Process name, e.g. "notepad.exe".' },
      timeout_ms: { type: 'integer', description: 'How long to wait for the foreground change (100..3000).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          focused: { type: 'boolean', required: true },
          error: { type: 'string', required: true },
          foregroundTitle: { type: 'string', required: true },
          foregroundProcess: { type: 'string', required: true },
          foregroundHwnd: { type: 'integer', required: true },
          window: WINDOW_VALUE_SCHEMA,
        },
      },
      render: (_args, value) => {
        const lines = [
          `<focus focused="${value.focused}" foreground=${JSON.stringify(value.foregroundTitle)} process=${JSON.stringify(value.foregroundProcess)} hwnd="${value.foregroundHwnd}"/>`,
        ]
        if (value.error !== '') lines.push(`<error>${value.error}</error>`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: 20000,
    async execute(args) {
      const timeoutMs = clampInt(args.timeout_ms, 100, 3000, 500)
      const result = await windowQuery({
        action: 'focus',
        hwnd: Number.isInteger(args.hwnd) ? args.hwnd : undefined,
        pid: Number.isInteger(args.pid) ? args.pid : undefined,
        title: typeof args.title === 'string' ? args.title : '',
        process: typeof args.process === 'string' ? args.process : '',
        timeoutMs,
      })
      const fg = result.foreground ?? {}
      const window = result.window ?? null
      return {
        focused: result.focused === true,
        error: typeof result.error === 'string' ? result.error : '',
        foregroundTitle: fg.title ?? '',
        foregroundProcess: fg.process ?? '',
        foregroundHwnd: Number.isInteger(fg.hwnd) ? fg.hwnd : 0,
        ...(window ? {
          window: {
            hwnd: Number.isFinite(window.hwnd) ? window.hwnd : 0,
            title: String(window.title ?? ''),
            process: String(window.process ?? ''),
            pid: Number.isInteger(window.pid) ? window.pid : 0,
            x: Math.round(Number(window.x) || 0),
            y: Math.round(Number(window.y) || 0),
            width: Math.round(Number(window.width) || 0),
            height: Math.round(Number(window.height) || 0),
            foreground: window.foreground === true,
            minimized: window.minimized === true,
            className: String(window.className ?? ''),
          },
        } : {}),
      }
    },
    presentCall(args) {
      return { card: 'generic', title: `Focus window ${args.title ?? args.process ?? args.hwnd ?? ''}`, kind: 'execute' }
    },
  })

  /* ------------------------------------------------------------------ */
  /* registration                                                       */
  /* ------------------------------------------------------------------ */

  const instance = { id: ++processState.instances }
  const release = () => {
    if (processState.toolOwner === instance.id) processState.toolOwner = 0
    if (processState.promptOwner === instance.id) processState.promptOwner = 0
  }

  ctx.effect(() => {
    if (processState.toolOwner !== 0) {
      ctx.logger.warn('screen-control: tools are already registered by another mount of this plugin; this mount serves nothing')
      return release
    }
    const disposers = []
    try {
      for (const tool of [screenLook, mouseControl, keyboardInput, uiSnapshot, listWindows, focusWindow]) {
        disposers.push(ctx.tools.register(tool))
      }
    } catch (error) {
      for (const dispose of disposers) {
        try { dispose() } catch { /* already gone */ }
      }
      if (!isDuplicateRegistration(error)) throw error
      ctx.logger.warn(`screen-control: another mount already owns the tools (${String(error)}); this mount serves nothing`)
      return release
    }
    processState.toolOwner = instance.id
    return () => {
      for (const dispose of disposers) dispose()
      release()
    }
  }, 'screen-control.tools')

  registerUiRoutes(ctx, config, paths, settingsFile, HERE, ctx.logger)

  ctx.inject(['systemPrompt'], (promptCtx) => {
    if (processState.promptOwner !== 0) return
    try {
      promptCtx.systemPrompt.section({ name: 'screen-control:usage', order: 320, text: PROMPT_SECTION })
      processState.promptOwner = instance.id
    } catch (error) {
      if (!isDuplicateRegistration(error)) throw error
      ctx.logger.warn(`screen-control: the prompt section is already registered (${String(error)})`)
    }
  })

  if (config.announceNewSessions) {
    ctx.effect(() => ctx.on('agent/created', ({ agent, source }) => {
      if (source !== 'startup' && source !== 'clear') return
      if (agent.session.header?.origin === 'subagent') return
      const sessionId = String(agent.session.id)
      if (processState.announced.has(sessionId)) return
      processState.announced.add(sessionId)
      if (processState.announced.size > 256) {
        for (const key of processState.announced) {
          processState.announced.delete(key)
          if (processState.announced.size <= 192) break
        }
      }
      try {
        agent.inject(createUserMessage({
          content: [{ type: 'text', text: ANNOUNCE_TEXT }],
          source: { kind: 'screen-control', form: 'notice', summary: 'Screen, UI, window and input control are ready' },
        }))
      } catch (error) {
        processState.announced.delete(sessionId)
        ctx.logger.warn(`screen-control: could not announce to the new session: ${String(error)}`)
      }
    }), 'screen-control.announce')
  }

  ctx.effect(() => () => {
    try { writeControlFile(paths.control, 0, config.borderColor, false) } catch { /* best effort */ }
    ctx.logger.info('screen-control: pointer lock released on unload')
  }, 'screen-control.release')
}
