/**
 * Screen viewing and pointer control for DSH on Windows.
 *
 * Two model-facing tools plus a pointer-lock frame:
 *
 * - `screen_look` captures the desktop (or one monitor) to a PNG, admits it as
 *   an attachment, and returns the image with geometry, cursor and foreground
 *   window facts. `wait_for_change_ms` turns it into a live watch that returns
 *   as soon as the pixels change.
 * - `mouse_control` moves/clicks/drags/scrolls in the same virtual-screen pixel
 *   space the capture reports.
 * - Every pointer action arms a red frame around each monitor for
 *   `lingerMs`, so the user can see that DSH owns the pointer and keep their
 *   hands off. The frame is a separate click-through process that hides itself
 *   when the deadline passes and exits when it has been idle long enough, so a
 *   crashed host leaves nothing on screen.
 *
 * The capture, pointer and overlay PowerShell scripts live in `lib/`; this
 * module only orchestrates them.
 * @module dsh-screen-control
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const OVERLAY_SCRIPT = join(HERE, 'lib', 'overlay.ps1')
const CAPTURE_SCRIPT = join(HERE, 'lib', 'capture.ps1')
const POINTER_SCRIPT = join(HERE, 'lib', 'pointer.ps1')
const KEYBOARD_SCRIPT = join(HERE, 'lib', 'keyboard.ps1')

const IS_WINDOWS = process.platform === 'win32'
const PS_EXE = process.env.SystemRoot
  ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe'

const SHOT_RETENTION_MS = 2 * 60 * 60 * 1000
const MAX_SHOTS = 120

const ANNOUNCE_TEXT = [
  'AIPC Harness：屏幕实况、鼠标与键盘操控已在本会话启用。',
  '- screen_look：实时抓取屏幕（全部显示器或指定显示器），返回截图、光标坐标、前台窗口和显示器几何；需要盯住变化时用 wait_for_change_ms，画面一变就返回。',
  '- mouse_control：移动 / 单击 / 双击 / 右键 / 中键 / 拖拽 / 滚轮。坐标是与截图一致的虚拟屏幕物理像素；截图内像素加上返回的 origin 即为该坐标。',
  '- keyboard_input：向前台窗口输入文字（中文/emoji 走 Unicode，不经输入法）、按组合键（如 ctrl+shift+s）或长按某个键。',
  '当 DSH 操控鼠标或键盘时，屏幕四周会出现红框（输入锁定提示），表示正在由 DSH 操作输入，用户此时不要动鼠标、也不要打字；红框是叠加层，不是桌面内容。截屏时会出现灰色框，表示 DSH 正在看屏幕。',
].join('\n')

const PROMPT_SECTION = [
  'AIPC Harness provides screen, pointer and keyboard access on this Windows host.',
  'Use `screen_look` to see the desktop; it returns a live screenshot plus cursor position, foreground window, monitor geometry and the image origin.',
  'Use `mouse_control` to move or click the pointer in those same physical pixel coordinates.',
  'Use `keyboard_input` to type literal text, press a key or a combo such as ctrl+shift+s, or hold a key. Keyboard input goes to the foreground window, so focus the target with a click first; typed text is sent as Unicode characters and does not use the IME.',
  'While DSH controls input a red frame is drawn around every monitor, and while it captures the screen the frame is gray: both are overlays, not desktop content, and a red frame means the user must not touch the mouse or the keyboard. Prefer small steps, look after each action, and never type or click before you have seen the current screen.',
].join(' ')

/**
 * Process-wide state shared by every mount of this module.
 *
 * DSH can load one package twice in one process — the profile's bundle row and
 * the plugin market's hot mount import the same file, so they share one module
 * instance. Tool names and prompt section names are unique per scope, so the
 * second mount must not register again; the first owner keeps serving.
 */
const processState = {
  instances: 0,
  toolOwner: 0,
  promptOwner: 0,
  announced: new Set(),
}

/** Whether an error is DSH's unique-name clash from another mount. */
function isDuplicateRegistration(error) {
  return /already registered/i.test(String(error?.message ?? error))
}

export const name = 'dsh-screen-control'
export const inject = ['tools']

export const Config = z.object({
  borderThickness: z.natural().min(2).max(40).default(6)
    .description('Red frame thickness in pixels.'),
  borderColor: z.string().pattern(/^#[0-9a-fA-F]{6}$/).default('#ff2d2d')
    .description('Red frame color as #rrggbb.'),
  pulseMs: z.natural().min(0).max(5000).default(520)
    .description('Frame pulse period in milliseconds; 0 keeps it steady.'),
  captureColor: z.string().pattern(/^#[0-9a-fA-F]{6}$/).default('#8a8a8a')
    .description('Frame color shown while a screenshot is taken; red stays reserved for input control.'),
  captureFrame: z.boolean().default(true)
    .description('Show the gray frame around the screen while screen_look captures.'),
  captureFrameMs: z.natural().min(200).max(10000).default(900)
    .description('How long the gray capture frame stays after the shot.'),
  captureWarmupMs: z.natural().min(0).max(2000).default(180)
    .description('Wait for the gray frame to be painted before capturing.'),
  lingerMs: z.natural().min(500).max(60000).default(6000)
    .description('How long the frame stays up after the last pointer action.'),
  overlayLifetimeMs: z.natural().min(5000).max(600000).default(60000)
    .description('How long the hidden frame process survives before it exits.'),
  overlayWarmupMs: z.natural().min(0).max(5000).default(700)
    .description('Wait for a freshly started frame before the first pointer action.'),
  captureSettleMs: z.natural().min(0).max(3000).default(60)
    .description('Default delay before each capture, so animations settle.'),
  drawCursor: z.boolean().default(true)
    .description('Draw a crosshair at the pointer position into the capture.'),
  announceNewSessions: z.boolean().default(true)
    .description('Inject a capability notice into every newly created session.'),
})

/* -------------------------------------------------------------------------- */
/* PowerShell plumbing                                                        */
/* -------------------------------------------------------------------------- */

/** Run a bundled PowerShell script and return its last JSON line. */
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
  const n = Number.isFinite(value) ? Math.round(value) : fallback
  return Math.min(max, Math.max(min, n))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/* -------------------------------------------------------------------------- */
/* Pointer-lock frame                                                         */
/* -------------------------------------------------------------------------- */

function resolveStateDir() {
  const dir = join(tmpdir(), 'dsh-screen-control')
  mkdirSync(dir, { recursive: true })
  const shots = join(dir, 'shots')
  mkdirSync(shots, { recursive: true })
  return {
    dir,
    shots,
    control: join(dir, 'control.json'),
    overlayPid: join(dir, 'overlay.pid'),
  }
}

function writeControlFile(path, expiresAt, color) {
  const body = JSON.stringify({ expiresAt, color, pid: process.pid, updatedAt: Date.now() })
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

/** The frame rewrites its pid file every couple of seconds, so its mtime is a liveness heartbeat. */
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

/**
 * Owns the red frame: writes the deadline the overlay process polls, and starts
 * that process when it is not running. The frame itself never enters this
 * process, so a slow capture can never delay it.
 */
function createPointerLock(config, paths, logger) {
  let lastSpawn = 0

  const alive = () => overlayHeartbeatFresh(paths.overlayPid) && processAlive(overlayPid(paths.overlayPid))

  const readStatus = () => {
    try {
      const state = JSON.parse(readFileSync(paths.control, 'utf8'))
      const expiresAt = Number(state.expiresAt)
      return {
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0,
        color: typeof state.color === 'string' ? state.color : '',
      }
    } catch {
      return null
    }
  }

  const spawnOverlay = () => {
    lastSpawn = Date.now()
    try {
      // Not `detached`: on this Windows host a detached PowerShell starts and
      // exits immediately, so the frame never appears. A plain hidden child
      // outlives the host anyway, and `unref()` lets the host exit freely.
      const child = spawn(PS_EXE, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', OVERLAY_SCRIPT,
        '-ControlFile', paths.control,
        '-PidFile', paths.overlayPid,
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

  return {
    alive,
    /** Whether the frame is up right now (the published deadline is in the future). */
    active() {
      const state = readStatus()
      return state !== null && state.expiresAt > Date.now()
    },
    /** The published lock state, or null when the control file is missing or unreadable. */
    status() {
      return readStatus()
    },
    /** Publish a new deadline and color; a running frame picks them up within ~100 ms. */
    arm(color, lingerMs = config.lingerMs) {
      try {
        const expiresAt = Date.now() + lingerMs
        writeControlFile(paths.control, expiresAt, color)
        return expiresAt
      } catch (error) {
        logger.warn(`screen-control: could not publish the pointer-lock deadline: ${String(error)}`)
        return 0
      }
    },
    /** Make sure a frame process is running; waits out the first start only. */
    async ensure() {
      if (alive()) return true
      // A just-spawned frame that has not written its pid yet is not restarted.
      if (Date.now() - lastSpawn < 8000) return false
      if (!spawnOverlay()) return false
      await sleep(config.overlayWarmupMs)
      return alive()
    },
    release() {
      try { writeControlFile(paths.control, 0, config.borderColor) } catch { /* the frame expires on its own */ }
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

async function captureOnce(config, paths, mode, settleMs) {
  const args = [
    '-OutDir', paths.shots,
    '-Mode', mode.kind,
    '-SettleMs', String(settleMs),
    '-DigestBorder', String(config.borderThickness),
  ]
  if (mode.kind === 'monitor') args.push('-MonitorIndex', String(mode.index))
  if (config.drawCursor) args.push('-DrawCursor')
  const result = await runScript(CAPTURE_SCRIPT, args, { timeoutMs: 20000 })
  const bytes = await readFile(result.path)
  return {
    path: result.path,
    // Prefer the script's hash of the monitor interiors: it excludes the border
    // band where this plugin's own overlay frame is drawn, so its pulse or
    // expiry can never be mistaken for a desktop change.
    digest: typeof result.digest === 'string' && result.digest.length > 0
      ? result.digest
      : createHash('sha1').update(bytes).digest('hex'),
    bytes: bytes.byteLength,
    width: result.width,
    height: result.height,
    originX: result.originX,
    originY: result.originY,
    mode: result.mode,
    capturedAt: result.capturedAt,
    cursorX: result.cursorX,
    cursorY: result.cursorY,
    cursorMarked: result.cursorMarked === true,
    monitors: result.monitors ?? [],
    foreground: result.foreground ?? { available: false },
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

function screenEnvelope(value, pointerLockActive) {
  const monitors = value.monitors
    .map((m) => `  [${m.index}]${m.primary ? ' primary' : ''} ${m.width}x${m.height} at (${m.x},${m.y}) ${m.name}`)
    .join('\n')
  const foreground = value.foregroundTitle === ''
    ? '<foreground available="false"/>'
    : `<foreground title=${JSON.stringify(value.foregroundTitle)} process=${JSON.stringify(value.foregroundProcess)}`
      + ` rect="${value.foregroundX},${value.foregroundY},${value.foregroundWidth},${value.foregroundHeight}"/>`
  const lines = [
    `<screen mode=${JSON.stringify(value.mode)} captured="${localStamp(value.capturedAt)}"`
      + ` size="${value.width}x${value.height}" origin="${value.originX},${value.originY}"`
      + ` changed="${value.changed}" waited="${value.waitedMs}ms"/>`,
    `<pointer position="${value.cursorX},${value.cursorY}"/>`,
    foreground,
    '<monitors>',
    monitors,
    '</monitors>',
  ]
  if (value.image.attachmentId !== '') {
    lines.push(`<image ${value.image.width}x${value.image.height} px, ${value.image.bytes} bytes, saved at ${value.path}/>`)
  } else {
    lines.push(`<image unavailable="${value.imageError || 'no attachment service'}" saved at ${value.path}/>`)
  }
  const mark = value.cursorMarked ? ' The crosshair in the image marks the pointer.' : ''
  lines.push(`<coordinates>Image pixel (x,y) is virtual-screen (x + originX, y + originY); mouse_control uses those virtual-screen pixels.${mark} A gray frame at the screen edge marks a capture in progress; a red frame marks DSH input control.</coordinates>`)
  if (pointerLockActive) {
    lines.push('<pointer-lock>A red frame around the screen edge is the DSH pointer-lock overlay, not desktop content. The user must not move the mouse while it is visible.</pointer-lock>')
  }
  return lines.join('\n')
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
  const lock = createPointerLock(config, paths, ctx.logger)

  // Pointer actions are serialized inside this process so two parallel tool
  // calls cannot interleave button state.
  let pointerQueue = Promise.resolve()
  const serialized = (task) => {
    const run = pointerQueue.then(task, task)
    pointerQueue = run.then(() => undefined, () => undefined)
    return run
  }

  const attachmentsOf = () => ctx.get('attachments')

  const screenLook = defineTool({
    name: 'screen_look',
    description: 'Look at the Windows desktop right now and return a screenshot of it. '
      + 'Reports the image origin, every monitor rectangle, the pointer position and the foreground window, '
      + 'so coordinates seen in the image can be clicked with mouse_control. '
      + 'With wait_for_change_ms the call watches the screen and returns as soon as the pixels change.',
    parameters: {
      monitor: {
        type: 'string',
        description: 'Which display to capture: "all" (default), "primary", or a monitor index reported by an earlier capture.',
      },
      settle_ms: {
        type: 'integer',
        description: 'Delay before capturing, to let animations settle. Defaults to the plugin setting (60 ms); 0..3000.',
      },
      wait_for_change_ms: {
        type: 'integer',
        description: 'Watch the screen and return as soon as it changes, giving up after this many milliseconds (0..15000). Defaults to 0, one immediate capture.',
      },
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
          originX: { type: 'integer', required: true },
          originY: { type: 'integer', required: true },
          capturedAt: { type: 'integer', required: true },
          cursorX: { type: 'integer', required: true },
          cursorY: { type: 'integer', required: true },
          cursorMarked: { type: 'boolean', required: true },
          changed: { type: 'boolean', required: true },
          waitedMs: { type: 'integer', required: true },
          pointerLockActive: { type: 'boolean', required: true },
          monitors: { type: 'array', items: MONITOR_VALUE_SCHEMA, required: true },
          foregroundTitle: { type: 'string', required: true },
          foregroundProcess: { type: 'string', required: true },
          foregroundX: { type: 'integer', required: true },
          foregroundY: { type: 'integer', required: true },
          foregroundWidth: { type: 'integer', required: true },
          foregroundHeight: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => {
        const blocks = [{ type: 'text', text: screenEnvelope(value, value.pointerLockActive) }]
        if (value.image.attachmentId !== '') {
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
    timeoutMs: 40000,
    async execute(args, exec) {
      const mode = parseMode(args.monitor)
      const settle = clampInt(args.settle_ms, 0, 3000, config.captureSettleMs)
      const waitMs = clampInt(args.wait_for_change_ms, 0, 15000, 0)

      // A gray frame marks a capture in progress; red stays reserved for input control.
      const ownFrame = config.captureFrame && !lock.active()
      const captureColor = String(config.captureColor).toLowerCase()
      // Never recolor or shorten a red input-lock frame that another tool armed
      // while this capture was running.
      const armCaptureFrame = (lingerMs) => {
        if (!ownFrame) return
        const state = lock.status()
        if (state !== null && state.expiresAt > Date.now() && String(state.color).toLowerCase() !== captureColor) return
        lock.arm(config.captureColor, lingerMs)
      }
      if (ownFrame) {
        armCaptureFrame(config.captureWarmupMs + config.captureFrameMs)
        await lock.ensure()
        await sleep(config.captureWarmupMs)
      }

      const startedAt = Date.now()
      let frame = await captureOnce(config, paths, mode, settle)
      let changed = false
      const deadline = startedAt + waitMs
      while (waitMs > 0 && Date.now() < deadline && !changed) {
        exec.signal.throwIfAborted()
        await sleep(160)
        const next = await captureOnce(config, paths, mode, 0)
        if (next.digest !== frame.digest) {
          // Only the newest frame matters; drop the superseded screenshot now
          // instead of leaving every poll in the shots folder.
          try { rmSync(frame.path, { force: true }) } catch { /* best effort */ }
          frame = next
          changed = true
        } else {
          try { rmSync(next.path, { force: true }) } catch { /* best effort */ }
        }
      }
      armCaptureFrame(config.captureFrameMs)
      pruneShots(paths.shots)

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

      const foreground = frame.foreground
      return {
        image,
        imageError,
        path: frame.path,
        mode: frame.mode,
        width: frame.width,
        height: frame.height,
        originX: frame.originX,
        originY: frame.originY,
        capturedAt: frame.capturedAt,
        cursorX: frame.cursorX,
        cursorY: frame.cursorY,
        cursorMarked: frame.cursorMarked,
        changed,
        waitedMs: Date.now() - startedAt,
        pointerLockActive: lock.active(),
        monitors: frame.monitors,
        foregroundTitle: foreground.title ?? '',
        foregroundProcess: foreground.process ?? '',
        foregroundX: foreground.x ?? 0,
        foregroundY: foreground.y ?? 0,
        foregroundWidth: foreground.width ?? 0,
        foregroundHeight: foreground.height ?? 0,
      }
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: args.wait_for_change_ms ? 'Watch the screen' : 'Look at the screen',
        kind: 'read',
      }
    },
  })

  const mouseControl = defineTool({
    name: 'mouse_control',
    description: 'Move the Windows pointer and click, drag or scroll. Coordinates are virtual-screen physical pixels, '
      + 'the same space screen_look reports. While DSH controls the pointer a red frame appears around every monitor; '
      + 'it is a pointer-lock notice for the user, not desktop content.',
    parameters: {
      action: {
        type: 'string',
        enum: ['position', 'move', 'click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll'],
        required: true,
        description: 'What to do. "position" only reads the pointer; it never moves it or shows the lock frame.',
      },
      x: { type: 'integer', description: 'Target horizontal virtual-screen pixel. Required by move, click, double_click, right_click, middle_click and drag.' },
      y: { type: 'integer', description: 'Target vertical virtual-screen pixel. Required by move, click, double_click, right_click, middle_click and drag.' },
      to_x: { type: 'integer', description: 'Drag end horizontal pixel. Required by drag.' },
      to_y: { type: 'integer', description: 'Drag end vertical pixel. Required by drag.' },
      steps: { type: 'integer', description: 'Interpolation steps for move and drag (1..60, default 1). More steps give a human-like movement that hovers over controls first.' },
      hold_ms: { type: 'integer', description: 'Hold the button down this long before releasing (0..5000, default 0).' },
      wheel: { type: 'integer', description: 'Scroll notches; positive scrolls up/away, negative down/toward. Default -1.' },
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
          foregroundTitle: { type: 'string', required: true },
          foregroundProcess: { type: 'string', required: true },
          elapsedMs: { type: 'integer', required: true },
          lockExpiresAt: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => {
        const lockUntil = value.lockExpiresAt > 0
          ? new Date(value.lockExpiresAt).toTimeString().slice(0, 8)
          : ''
        const lines = [
          `<pointer action=${JSON.stringify(value.action)} dispatched="${value.dispatched}" moved="${value.moved}" position="${value.cursorX},${value.cursorY}" elapsed="${value.elapsedMs}ms"/>`,
          value.detail === '' ? '' : `<detail>${value.detail}</detail>`,
          value.foregroundTitle === ''
            ? '<foreground available="false"/>'
            : `<foreground title=${JSON.stringify(value.foregroundTitle)} process=${JSON.stringify(value.foregroundProcess)}/>`,
        ]
        if (lockUntil !== '') {
          lines.push(`<pointer-lock>A red frame is on screen until ${lockUntil} local time: DSH owns the pointer, the user must not move the mouse.</pointer-lock>`)
        }
        return [{ type: 'text', text: lines.filter(Boolean).join('\n') }]
      },
    },
    timeoutMs: 30000,
    async execute(args) {
      const action = args.action
      const needsPoint = action !== 'position' && action !== 'scroll'
      if (needsPoint && (!Number.isInteger(args.x) || !Number.isInteger(args.y))) {
        throw new Error(`${action} needs integer x and y in virtual-screen pixels; take them from a screen_look image plus its origin`)
      }
      if (action === 'drag' && (!Number.isInteger(args.to_x) || !Number.isInteger(args.to_y))) {
        throw new Error('drag needs integer to_x and to_y')
      }

      const steps = clampInt(args.steps, 1, 60, 1)
      const holdMs = clampInt(args.hold_ms, 0, 5000, 0)
      const wheel = clampInt(args.wheel, -50, 50, -1)

      if (action === 'position') {
        const result = await serialized(() => runScript(POINTER_SCRIPT, ['-Action', 'position'], { timeoutMs: 15000 }))
        return {
          action,
          detail: result.detail ?? '',
          cursorX: result.cursorX,
          cursorY: result.cursorY,
          dispatched: result.dispatched === true,
          moved: result.moved === true,
          foregroundTitle: result.foregroundTitle ?? '',
          foregroundProcess: result.foregroundProcess ?? '',
          elapsedMs: result.elapsedMs ?? 0,
          lockExpiresAt: 0,
        }
      }

      // Frame first, pointer second: the user must see the lock before the
      // pointer starts moving.
      const expiresAt = lock.arm(config.borderColor)
      await lock.ensure()

      const scriptArgs = ['-Action', action]
      if (Number.isInteger(args.x) && Number.isInteger(args.y)) {
        scriptArgs.push('-X', String(args.x), '-Y', String(args.y), '-HasPoint')
      }
      if (Number.isInteger(args.to_x) && Number.isInteger(args.to_y)) {
        scriptArgs.push('-ToX', String(args.to_x), '-ToY', String(args.to_y), '-HasTarget')
      }
      scriptArgs.push('-Steps', String(steps), '-HoldMs', String(holdMs), '-Wheel', String(wheel))

      try {
        const result = await serialized(() => runScript(POINTER_SCRIPT, scriptArgs, { timeoutMs: 25000 }))
        const extended = lock.arm()
        return {
          action,
          detail: result.detail ?? '',
          cursorX: result.cursorX,
          cursorY: result.cursorY,
          dispatched: result.dispatched === true,
          moved: result.moved === true,
          foregroundTitle: result.foregroundTitle ?? '',
          foregroundProcess: result.foregroundProcess ?? '',
          elapsedMs: result.elapsedMs ?? 0,
          lockExpiresAt: extended || expiresAt,
        }
      } catch (error) {
        // Keep the frame up briefly so the user sees that control was attempted.
        lock.arm()
        throw error
      }
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: `Pointer ${args.action}`,
        kind: 'execute',
      }
    },
  })

  const keyboardInput = defineTool({
    name: 'keyboard_input',
    description: 'Send keyboard input to the foreground window: type literal text, press a key or a combo such as "ctrl+shift+s", '
      + 'or hold a key down. Focus the target with mouse_control first. While DSH sends input a red frame appears around every monitor; '
      + 'it is an input-lock notice for the user, not desktop content.',
    parameters: {
      action: {
        type: 'string',
        enum: ['type', 'press', 'hold'],
        required: true,
        description: 'type: literal text. press: a key or combo, once or repeated. hold: keep one key down for duration_ms.',
      },
      text: {
        type: 'string',
        description: 'Text for action "type". "\n" presses Enter and "\t" presses Tab; Chinese, emoji and punctuation are sent as Unicode characters, so no IME is involved. Max 4000 characters per call.',
      },
      keys: {
        type: 'string',
        description: 'Key or combo for "press"/"hold": a letter, digit, F1-F24, enter/tab/esc/space/backspace/delete/insert/home/end/pageup/pagedown, an arrow key, or modifiers joined by "+", such as "ctrl+s" or "ctrl+shift+escape".',
      },
      duration_ms: {
        type: 'integer',
        description: 'hold only: how long to keep the key down, 10..5000 ms. Defaults to 120.',
      },
      repeat: {
        type: 'integer',
        description: 'press only: how many times to send the combo, 1..50. Defaults to 1.',
      },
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
          foregroundTitle: { type: 'string', required: true },
          foregroundProcess: { type: 'string', required: true },
          elapsedMs: { type: 'integer', required: true },
          lockExpiresAt: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => {
        const lockUntil = value.lockExpiresAt > 0
          ? new Date(value.lockExpiresAt).toTimeString().slice(0, 8)
          : ''
        const lines = [
          `<keyboard action=${JSON.stringify(value.action)} dispatched="${value.dispatched}" chars="${value.charsTyped}" elapsed="${value.elapsedMs}ms"/>`,
          value.detail === '' ? '' : `<detail>${value.detail}</detail>`,
          value.foregroundTitle === ''
            ? '<foreground available="false"/>'
            : `<foreground title=${JSON.stringify(value.foregroundTitle)} process=${JSON.stringify(value.foregroundProcess)}/>`,
        ]
        if (lockUntil !== '') {
          lines.push(`<input-lock>A red frame is on screen until ${lockUntil} local time: DSH is sending input, the user must not type or touch the mouse.</input-lock>`)
        }
        return [{ type: 'text', text: lines.filter(Boolean).join('\n') }]
      },
    },
    timeoutMs: 60000,
    async execute(args) {
      const action = args.action
      let scriptArgs
      if (action === 'type') {
        const text = args.text ?? ''
        if (text.length === 0) throw new Error('type needs non-empty text; use press with "enter" to only press Enter')
        if (text.length > 4000) throw new Error('text is capped at 4000 characters per call; split it into several calls')
        scriptArgs = ['-Action', 'type', '-Text', text]
      } else if (action === 'press') {
        const keys = (args.keys ?? '').trim()
        if (keys === '') throw new Error('press needs keys, for example "ctrl+s" or "enter"')
        scriptArgs = ['-Action', 'press', '-Keys', keys, '-Repeat', String(clampInt(args.repeat, 1, 50, 1))]
      } else {
        const keys = (args.keys ?? '').trim()
        if (keys === '') throw new Error('hold needs a key name, for example "shift" or "space"')
        scriptArgs = ['-Action', 'hold', '-Keys', keys, '-DurationMs', String(clampInt(args.duration_ms, 10, 5000, 120))]
      }

      // Same input-lock frame as the pointer: the user must not type while DSH does.
      const expiresAt = lock.arm(config.borderColor)
      await lock.ensure()

      try {
        const result = await serialized(() => runScript(KEYBOARD_SCRIPT, scriptArgs, { timeoutMs: 60000 }))
        const extended = lock.arm()
        return {
          action,
          detail: result.detail ?? '',
          dispatched: result.dispatched === true,
          charsTyped: result.charsTyped ?? 0,
          foregroundTitle: result.foregroundTitle ?? '',
          foregroundProcess: result.foregroundProcess ?? '',
          elapsedMs: result.elapsedMs ?? 0,
          lockExpiresAt: extended || expiresAt,
        }
      } catch (error) {
        lock.arm()
        throw error
      }
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: `Keyboard ${args.action}`,
        kind: 'execute',
      }
    },
  })

  // DSH can mount this module twice in one process: the profile's bundle row and
  // the plugin market's hot mount both import the same file. Global tool names
  // and the prompt section name are unique per scope, so a second registration
  // would throw and fail the whole row. The module instance is shared by both
  // mounts, so one process-wide owner is enough to keep exactly one registration.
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
      for (const tool of [screenLook, mouseControl, keyboardInput]) disposers.push(ctx.tools.register(tool))
    } catch (error) {
      // Undo whatever this half-finished registration managed to add.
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

  // Prompt text is additive guidance; the tool schemas themselves are the
  // contract and already flow into prompt assembly.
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
      // Two mounts would both announce; one notice per session is enough.
      const sessionId = String(agent.session.id)
      if (processState.announced.has(sessionId)) return
      processState.announced.add(sessionId)
      if (processState.announced.size > 256) {
        // Bounded: drop the oldest keys the Set still holds.
        for (const key of processState.announced) {
          processState.announced.delete(key)
          if (processState.announced.size <= 192) break
        }
      }
      try {
        agent.inject(createUserMessage({
          content: [{ type: 'text', text: ANNOUNCE_TEXT }],
          source: { kind: 'screen-control', form: 'notice', summary: 'Screen viewing and pointer control are ready' },
        }))
      } catch (error) {
        processState.announced.delete(sessionId)
        ctx.logger.warn(`screen-control: could not announce to the new session: ${String(error)}`)
      }
    }), 'screen-control.announce')
  }

  // Release the frame when the plugin unloads; the overlay hides itself and
  // exits on its own timeout if this process dies without the chance.
  ctx.effect(() => () => {
    lock.release()
    ctx.logger.info('screen-control: pointer lock released on unload')
  }, 'screen-control.release')
}
