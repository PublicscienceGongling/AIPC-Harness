/**
 * 精确屏幕控制（Precise Screen Control）— runtime settings, pause flag and UI routes (GET/POST under /aipc-harness/*).
 * Kept separate from index.js so the UI surface is easy to audit.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { execFile } from 'node:child_process'

const RUNTIME_FIELD_SPECS = {
  mode: { type: 'enum', values: ['direct', 'assist', 'confirm'] },
  borderThickness: { type: 'int', min: 1, max: 40 },
  lingerMs: { type: 'int', min: 200, max: 60000 },
  pulseMs: { type: 'int', min: 0, max: 5000 },
  userIdleMs: { type: 'int', min: 0, max: 60000 },
  userWaitMs: { type: 'int', min: 0, max: 30000 },
  confirmTimeoutMs: { type: 'int', min: 1000, max: 60000 },
  captureMaxEdge: { type: 'int', min: 0, max: 4096 },
  hoverMs: { type: 'int', min: 0, max: 2000 },
  pressMs: { type: 'int', min: 10, max: 1000 },
  doubleClickGapMs: { type: 'int', min: 60, max: 1000 },
  dragHoldMs: { type: 'int', min: 0, max: 2000 },
  scrollStepMs: { type: 'int', min: 5, max: 500 },
  typeMinMs: { type: 'int', min: 0, max: 1000 },
  typeMaxMs: { type: 'int', min: 0, max: 2000 },
  keyHoldMs: { type: 'int', min: 10, max: 1000 },
  comboGapMs: { type: 'int', min: 5, max: 500 },
  pasteThreshold: { type: 'int', min: 1, max: 10000 },
  minChangedRatio: { type: 'float', min: 0, max: 1 },
}

export function normalizeRuntimeSettings(input) {
  const out = {}
  if (input === null || typeof input !== 'object') return out
  for (const [key, spec] of Object.entries(RUNTIME_FIELD_SPECS)) {
    if (!(key in input)) continue
    const value = input[key]
    if (spec.type === 'enum') {
      if (typeof value === 'string' && spec.values.includes(value)) out[key] = value
    } else if (spec.type === 'int') {
      const n = Number(value)
      if (Number.isFinite(n)) out[key] = Math.min(spec.max, Math.max(spec.min, Math.round(n)))
    } else if (spec.type === 'float') {
      const n = Number(value)
      if (Number.isFinite(n)) out[key] = Math.min(spec.max, Math.max(spec.min, n))
    }
  }
  return out
}

export function readRuntimeSettings(file) {
  try {
    return normalizeRuntimeSettings(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return {}
  }
}

export function writeRuntimeSettings(file, values) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, `${JSON.stringify(values, null, 2)}\n`, 'utf8')
    renameSync(temp, file)
    return true
  } catch {
    return false
  }
}

export function pickRuntimeSettings(config) {
  const out = {}
  for (const key of Object.keys(RUNTIME_FIELD_SPECS)) out[key] = config[key]
  return out
}

export function pluginVersion(here) {
  try {
    const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : 'unknown'
  } catch {
    return 'unknown'
  }
}

export function compareTagVersions(a, b) {
  const parse = (v) => {
    const text = String(v ?? '').replace(/^v/i, '')
    const [core, ...rest] = text.split('-')
    const nums = core.split('.').map((p) => Number.parseInt(p, 10) || 0)
    return { nums, pre: rest.length > 0 ? rest.join('-').split('.') : null }
  }
  const x = parse(a)
  const y = parse(b)
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i += 1) {
    const dx = x.nums[i] || 0
    const dy = y.nums[i] || 0
    if (dx !== dy) return dx < dy ? -1 : 1
  }
  if (x.pre === null && y.pre === null) return 0
  if (x.pre === null) return 1
  if (y.pre === null) return -1
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i += 1) {
    const px = x.pre[i]
    const py = y.pre[i]
    if (px === undefined) return -1
    if (py === undefined) return 1
    if (px === py) continue
    const nx = /^\d+$/.test(px) ? Number(px) : null
    const ny = /^\d+$/.test(py) ? Number(py) : null
    if (nx !== null && ny !== null) return nx < ny ? -1 : 1
    return px < py ? -1 : 1
  }
  return 0
}


const RELEASES_API = 'https://api.github.com/repos/PublicscienceGongling/AIPC-Harness/releases?per_page=10'

async function fetchReleases() {
  const response = await fetch(RELEASES_API, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'aipc-harness' },
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
}

function curlReleases() {
  return new Promise((resolve, reject) => {
    const exe = join(process.env.SystemRoot || 'C:/Windows', 'System32', 'curl.exe')
    execFile(exe, ['-sS', '--ssl-no-revoke', '-m', '10', '-H', 'accept: application/vnd.github+json', '-H', 'user-agent: aipc-harness', RELEASES_API], { windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
      if (error) { reject(error); return }
      try { resolve(JSON.parse(String(stdout || ''))) } catch (err) { reject(err) }
    })
  })
}

function respondJson(res, status, body) {
  try {
    const payload = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(payload),
    })
    res.end(payload)
  } catch { /* socket gone */ }
}

function readJsonBody(req, maxBytes = 16384) {
  return new Promise((resolve) => {
    let size = 0
    let tooLarge = false
    const chunks = []
    req.on('data', (chunk) => {
      if (tooLarge) return
      size += chunk.length
      if (size > maxBytes) {
        tooLarge = true
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) { resolve({ error: 'body too large' }); return }
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ json: text.trim() === '' ? {} : JSON.parse(text) })
      } catch {
        resolve({ error: 'invalid JSON body' })
      }
    })
    req.on('error', () => resolve({ error: 'request failed' }))
  })
}

function readPid(path) {
  try {
    const pid = Number.parseInt(readFileSync(path, 'utf8').trim(), 10)
    return Number.isInteger(pid) && pid > 0 ? pid : 0
  } catch {
    return 0
  }
}

function restartOverlay(paths) {
  try {
    const pid = readPid(paths.overlayPid)
    if (pid > 0) {
      try { process.kill(pid) } catch { /* already gone */ }
    }
    try { rmSync(paths.overlayPid, { force: true }) } catch { /* best effort */ }
  } catch { /* best effort */ }
}

/**
 * Register the UI routes on the shared web server. Never throws.
 */
export function registerUiRoutes(ctx, config, paths, settingsFile, here, logger) {
  if (typeof ctx?.inject !== 'function') return
  try {
    ctx.inject(['webServer'], (scoped) => {
      try {
        if (!scoped?.webServer || typeof scoped.webServer.register !== 'function') return
        const sameOrigin = (req) => {
          const origin = req.headers?.origin
          if (!origin) return true
          try { return new URL(origin).host === req.headers.host } catch { return false }
        }
        const stateBody = () => ({ ok: true, paused: existsSync(paths.pauseFile), version: pluginVersion(here) })

        const stateHandler = (req, res) => {
          if (!sameOrigin(req)) { respondJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
          if (req.method === 'GET') { respondJson(res, 200, stateBody()); return }
          if (req.method !== 'POST') { respondJson(res, 405, { ok: false, error: 'method not allowed' }); return }
          void readJsonBody(req).then(({ json, error }) => {
            if (error) { respondJson(res, 400, { ok: false, error }); return }
            let paused
            if (typeof json?.paused === 'boolean') paused = json.paused
            else if (json?.toggle === true) paused = !existsSync(paths.pauseFile)
            else { respondJson(res, 400, { ok: false, error: 'expected { paused: boolean } or { toggle: true }' }); return }
            try {
              if (paused) {
                writeFileSync(paths.pauseFile, JSON.stringify({ paused: true, at: Date.now(), source: 'ui' }), 'utf8')
              } else {
                rmSync(paths.pauseFile, { force: true })
              }
            } catch (err) {
              respondJson(res, 500, { ok: false, error: String(err?.message ?? err) })
              return
            }
            respondJson(res, 200, stateBody())
          })
        }

        const settingsHandler = (req, res) => {
          if (!sameOrigin(req)) { respondJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
          if (req.method === 'GET') {
            respondJson(res, 200, { ok: true, settings: pickRuntimeSettings(config), version: pluginVersion(here) })
            return
          }
          if (req.method !== 'POST') { respondJson(res, 405, { ok: false, error: 'method not allowed' }); return }
          void readJsonBody(req).then(({ json, error }) => {
            if (error) { respondJson(res, 400, { ok: false, error }); return }
            const incoming = json?.settings !== null && typeof json?.settings === 'object' ? json.settings : json
            const next = normalizeRuntimeSettings(incoming)
            const beforeThickness = config.borderThickness
            const beforePulse = config.pulseMs
            Object.assign(config, next)
            const merged = pickRuntimeSettings(config)
            const saved = writeRuntimeSettings(settingsFile, merged)
            if (beforeThickness !== config.borderThickness || beforePulse !== config.pulseMs) restartOverlay(paths)
            respondJson(res, 200, { ok: true, saved, settings: merged, version: pluginVersion(here) })
          })
        }

        const updateHandler = (req, res) => {
          if (req.method !== 'GET') { respondJson(res, 405, { ok: false, error: 'method not allowed' }); return }
          const current = pluginVersion(here)
          void (async () => {
            try {
              const releases = await fetchReleases().catch(() => curlReleases())
              if (!Array.isArray(releases)) throw new Error('no release list')
              const list = Array.isArray(releases) ? releases.filter((r) => r && r.draft !== true && typeof r.tag_name === 'string') : []
              list.sort((a, b) => compareTagVersions(b.tag_name, a.tag_name))
              const top = list[0] ?? null
              const latest = top ? top.tag_name.replace(/^v/i, '') : current
              respondJson(res, 200, {
                ok: true,
                current,
                latest,
                tag: top?.tag_name ?? '',
                url: top?.html_url ?? 'https://github.com/PublicscienceGongling/AIPC-Harness/releases',
                hasUpdate: top !== null && compareTagVersions(latest, current) > 0,
                error: '',
              })
            } catch (err) {
              respondJson(res, 200, {
                ok: false, current, latest: '', hasUpdate: false, error: String(err?.message ?? err),
                url: 'https://github.com/PublicscienceGongling/AIPC-Harness/releases',
              })
            }
          })()
        }

        const routes = [
          ['/aipc-harness/state', stateHandler],
          ['/aipc-harness/settings', settingsHandler],
          ['/aipc-harness/update', updateHandler],
        ]
        for (const [path, handler] of routes) {
          try {
            const register = () => scoped.webServer.register({ kind: 'exact', path, handler })
            if (typeof scoped.effect === 'function') scoped.effect(register, `aipc-harness: ${path}`)
            else register()
          } catch (err) {
            logger.warn(`screen-control: could not register ${path}: ${String(err)}`)
          }
        }
      } catch (err) {
        logger.warn(`screen-control: could not set up UI routes: ${String(err)}`)
      }
    })
  } catch (err) {
    logger.warn(`screen-control: could not inject webServer for UI routes: ${String(err)}`)
  }
}
