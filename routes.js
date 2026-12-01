/**
 * 面板另外两条路由 —— 历史（/api/dsh-companion）和截图（/api/titanium-fisheye）。
 *
 * 为什么需要这个文件：设置面板是**一个** client.js 里三个页签，各请求各的
 * 前缀：
 *   /api/whale-pencil     「画板」+「依赖」页
 *   /api/dsh-companion    「历史」页
 *   /api/titanium-fisheye 「截图」页
 *
 * 只注册第一条时，后两页永远拿到 webServer 的纯文本 404，前端 JSON.parse
 * 一解析就炸 —— 用户看到的就是那句
 *   Unexpected token 'o', "not found" is not valid JSON
 *
 * ⚠ 两个 handler 都要**先剥前缀再匹配**（和 boardRoute 一样）。webServer 按
 *   最长前缀把整条请求交给 handler，req.url 仍带完整前缀。
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import { resolvePython } from './deps.js'

const HERE = dirname(fileURLToPath(import.meta.url))

/** 历史区：只放标注完成的结果图（与 draw.js 的 historyDir 同一个目录）。 */
function historyDir() {
  return join(HERE, 'data', 'history')
}

/** 读 PNG 头拿宽高。 */
function pngSize(bytes) {
  try {
    if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
      return { w: bytes.readUInt32BE(16), h: bytes.readUInt32BE(20) }
    }
  } catch { /* 不是 PNG */ }
  return null
}

/** 历史目录里的 PNG，按名字倒序（最新的在前）。 */
async function listHistory() {
  const dir = historyDir()
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const files = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.png')) continue
    const full = join(dir, entry.name)
    const info = await stat(full).catch(() => null)
    if (info === null) continue
    let dims = { w: 0, h: 0 }
    try { dims = pngSize(await readFile(full)) ?? dims } catch { /* 读不出来当 0 */ }
    files.push({ name: entry.name, width: dims.w, height: dims.h, bytes: info.size, mtime: info.mtimeMs })
  }
  files.sort((a, b) => (a.name < b.name ? 1 : -1))
  return { dir, files }
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** 去掉注册前缀后的路径。 */
function stripPrefix(url, prefix) {
  const raw = (url || '').split('?')[0]
  if (!raw.startsWith(prefix)) return { path: raw, query: '' }
  const rest = raw.slice(prefix.length)
  const q = (url || '').indexOf('?')
  return {
    path: rest.replace(/\/+$/u, '') || '/',
    query: q >= 0 ? (url || '').slice(q + 1) : '',
  }
}

// ── 历史：/api/dsh-companion ─────────────────────────────────────────────────

/**
 * 历史页。
 *   GET  /history                 列出归档结果
 *   POST /history                 { action: "clear" } 清空
 *   POST /history/remove          { name } 删一张
 *   GET  /history/file?name=xxx   取单张 PNG 给 <img>
 */
export async function historyRoute(req, res) {
  const { path, query } = stripPrefix(req.url, '/api/dsh-companion')
  const method = String(req.method ?? 'GET').toUpperCase()

  if (method === 'GET' && path === '/history') {
    const listed = await listHistory()
    sendJson(res, 200, { ok: true, ...listed })
    return true
  }

  if (method === 'GET' && path === '/history/file') {
    const params = new URLSearchParams(query)
    const name = String(params.get('name') ?? '')
    // 只接受目录里的裸文件名：挡掉 ../ 和绝对路径。
    if (name === '' || name.includes('/') || name.includes('\\') || name.includes('..')) {
      sendJson(res, 400, { error: 'bad name' })
      return true
    }
    if (!name.endsWith('.png')) {
      sendJson(res, 400, { error: 'not a png' })
      return true
    }
    const file = join(historyDir(), name)
    if (!existsSync(file)) {
      sendJson(res, 404, { error: 'not found' })
      return true
    }
    const bytes = await readFile(file)
    res.writeHead(200, {
      'content-type': 'image/png',
      'cache-control': 'no-store',
      'content-length': bytes.length,
    })
    res.end(bytes)
    return true
  }

  if (method === 'POST' && path === '/history') {
    const body = await readBody(req)
    if (body?.action === 'clear') {
      const dir = historyDir()
      const entries = await readdir(dir).catch(() => [])
      let cleared = 0
      for (const name of entries) {
        if (!name.endsWith('.png')) continue
        await rm(join(dir, name), { force: true }).catch(() => {})
        cleared += 1
      }
      sendJson(res, 200, { ok: true, cleared })
      return true
    }
    sendJson(res, 400, { error: 'unknown action' })
    return true
  }

  if (method === 'POST' && path === '/history/remove') {
    const body = await readBody(req)
    const name = String(body?.name ?? '')
    if (name === '' || name.includes('/') || name.includes('\\') || name.includes('..') || !name.endsWith('.png')) {
      sendJson(res, 400, { error: 'bad name' })
      return true
    }
    await rm(join(historyDir(), name), { force: true }).catch(() => {})
    sendJson(res, 200, { ok: true })
    return true
  }

  return false
}

// ── 截图：/api/titanium-fisheye ──────────────────────────────────────────────

/** 屏幕尺寸（物理像素）。 */
function probeScreenSize() {
  const py = resolvePython(false)
  const script = join(HERE, 'tools', 'screen.py')
  if (!existsSync(script)) return null
  try {
    const out = execFileSync(py, [script, '--mode', 'size'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    const line = out.trim().split(/\r?\n/u).filter((l) => l.trim() !== '').pop() ?? ''
    const m = /^(\d+)x(\d+)@(-?\d+),(-?\d+)$/u.exec(line)
    if (m === null) return null
    return { w: Number(m[1]), h: Number(m[2]), x: Number(m[3]), y: Number(m[4]) }
  } catch {
    return null
  }
}

/** 可见窗口列表（走 structure.py windows，坐标来自操作系统）。 */
function listWindows() {
  const py = resolvePython(false)
  const script = join(HERE, 'tools', 'structure.py')
  if (!existsSync(script)) return { windows: [], error: 'structure.py missing' }
  try {
    const out = execFileSync(py, [script, 'windows'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120000,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    const lines = out.split(/\r?\n/u).filter((l) => l.trim() !== '')
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const doc = JSON.parse(lines[i])
        if (doc?.ok === true) {
          return { windows: Array.isArray(doc.windows) ? doc.windows : [], screen: doc.screen }
        }
      } catch { /* 往上找 */ }
    }
    return { windows: [] }
  } catch (error) {
    return { windows: [], error: String(error?.message ?? error).slice(0, 200) }
  }
}

/** 截一张图，返回落盘路径。 */
async function capture(action) {
  const py = resolvePython(false)
  const script = join(HERE, 'tools', 'capture.py')
  if (!existsSync(script)) throw new Error('capture.py missing')
  const outDir = join(HERE, 'data', 'work', '_live')
  await mkdir(outDir, { recursive: true })
  const target = join(outDir, `${action === 'window' ? 'window' : action === 'desktop' ? 'desktop' : 'screen'}.png`)
  const mode = action === 'window' || action === 'desktop' ? action : 'screen'
  execFileSync(py, [script, '--mode', mode, '--out', target], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
  })
  if (!existsSync(target)) throw new Error('capture produced nothing')
  const bytes = await readFile(target)
  const size = pngSize(bytes)
  return { path: target, width: size?.w ?? 0, height: size?.h ?? 0 }
}

/**
 * 截图页。
 *   GET  /state                    屏幕尺寸 + 最近的截图
 *   POST /capture {action}         截图；action:"list" 返回窗口列表
 */
export async function eyeRoute(req, res) {
  const { path } = stripPrefix(req.url, '/api/titanium-fisheye')
  const method = String(req.method ?? 'GET').toUpperCase()

  if (method === 'GET' && path === '/state') {
    const screen = probeScreenSize()
    const recent = []
    const liveDir = join(HERE, 'data', 'work', '_live')
    const entries = await readdir(liveDir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.png')) continue
      const full = join(liveDir, entry.name)
      const info = await stat(full).catch(() => null)
      if (info === null) continue
      recent.push({ name: entry.name, bytes: info.size, mtime: info.mtimeMs })
    }
    sendJson(res, 200, { ok: true, screen, recent })
    return true
  }

  if (method === 'POST' && path === '/capture') {
    const body = await readBody(req)
    const action = String(body?.action ?? '')
    if (action === 'list') {
      const listed = listWindows()
      sendJson(res, 200, { ok: true, windows: listed.windows, screen: listed.screen ?? probeScreenSize() })
      return true
    }
    if (action !== 'screen' && action !== 'window' && action !== 'desktop') {
      sendJson(res, 400, { error: `unknown action ${JSON.stringify(action)}` })
      return true
    }
    try {
      const shot = await capture(action)
      sendJson(res, 200, { ok: true, ...shot })
    } catch (error) {
      sendJson(res, 500, { error: String(error?.message ?? error).slice(0, 300) })
    }
    return true
  }

  return false
}

/** 两条路由一起注册时用。 */
export const ROUTES = [
  { prefix: '/api/dsh-companion', handler: historyRoute },
  { prefix: '/api/titanium-fisheye', handler: eyeRoute },
]