/**
 * 标注工具族 —— 「写代码画图」的完整循环（搬自 new1）。
 *
 *    sentmark  交一份画图代码（SVG 源码 或 JSON 形状表，整份替换）
 *    runmark   把代码跑在带坐标网格的图上，看图对位置，可以跑任意多次
 *    final     把同一份代码跑在原图上，出干净的交付图
 *    finish    把 final 归档进 history/，清掉中间产物，整个任务只调一次
 *    history   列出 / 清空归档结果
 *
 * 为什么是「写代码画图」：new1 的结论是没有 OCR、没有检测模型 —— 位置只能靠
 * 网格图自己读。模型写描述（代码）、插件渲染、模型再看图判断，循环收敛。
 *
 * 与 look.js 共用同一套 data/ 目录约定（rootDir / workDir / historyDir）。
 */

import { execFileSync } from 'node:child_process'
import { mkdir, readdir, readFile, rm, stat, writeFile, copyFile } from 'node:fs/promises'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import { closeFlow, commitMark, guardMark, guardQuery } from './flow-guard.js'
import { resolvePython } from './deps.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const MARK_TIMEOUT_MS = 30000

// ── 目录 ──────────────────────────────────────────────────────────────────────

/** 数据根目录：放在插件自己旁边，不是 ~/.dsh（DSH 的图片预览只认工作区内路径）。 */
function rootDir() {
  return join(HERE, 'data')
}

/** 一次任务的工作区：中间图放这里，任务结束整个删掉。 */
function workDir(taskId) {
  return join(rootDir(), 'work', taskId)
}

/** 历史区：只放标注完成的结果图。 */
function historyDir() {
  return join(rootDir(), 'history')
}

function gridPathOf(taskId) {
  return join(workDir(taskId), 'find', 'grid.png')
}

/** 解释器：统一由 deps.js 解析（插件自己的 runtime 优先）。 */
function pythonExe() {
  return resolvePython(false)
}

/** 列出历史目录里的 PNG，附带尺寸。 */
async function listHistoryEntries(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const files = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.png')) continue
    const full = join(dir, entry.name)
    const info = await stat(full).catch(() => null)
    if (info === null) continue
    let dims = { w: 0, h: 0 }
    try {
      dims = pngSize(await readFile(full)) ?? dims
    } catch { /* 读不出来就当 0 */ }
    files.push({ name: entry.name, path: full, width: dims.w, height: dims.h, bytes: info.size })
  }
  files.sort((a, b) => (a.name < b.name ? 1 : -1))
  return files
}

/** 读 PNG 头拿真实宽高。 */
function pngSize(bytes) {
  try {
    if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
      return { w: bytes.readUInt32BE(16), h: bytes.readUInt32BE(20) }
    }
  } catch { /* 不是 PNG */ }
  return null
}

// ── 任务状态 ──────────────────────────────────────────────────────────────────

let taskSeq = 0
const aliveTasks = new Set()

/**
 * 每个任务的画图状态。
 *
 *   - sentmark 交一份代码，存成 code + shapes（整份替换）。含 <svg> 自动走
 *     Chrome 渲染；否则按 JSON 形状表走 Pillow。
 *   - runmark 跑在带网格的图上 → preview-grid.png，对位置，可跑任意多次
 *   - final   跑在原图上 → final.png，交付物，没有刻度线
 *   - finish  归档 final.png，清中间产物
 *
 * 结构：{ source, label, shapes, code, mode, rounds, finalPath, color }
 */
const taskMarks = new Map()

function markOf(taskId) {
  if (!taskMarks.has(taskId)) {
    taskMarks.set(taskId, {
      source: '', label: '', shapes: [], code: '', mode: 'shapes', rounds: 0, finalPath: '', color: '',
      // 空画布任务（从零画一张图）。有 source 时忽略这两个值。
      width: 0, height: 0,
    })
  }
  return taskMarks.get(taskId)
}

/** 开一个任务工作区，返回 id。 */
export async function openTask() {
  taskSeq += 1
  const id = `${Date.now()}-${taskSeq}`
  await mkdir(workDir(id), { recursive: true })
  aliveTasks.add(id)
  return id
}

/** 关掉一个任务，删掉它的全部中间图。 */
export async function closeTask(taskId) {
  if (!taskId) return
  aliveTasks.delete(taskId)
  await rm(workDir(taskId), { recursive: true, force: true }).catch(() => {})
}

/** 把一张标注完成的图存进历史，返回历史里的路径。 */
export async function archiveResult(file, label) {
  await mkdir(historyDir(), { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-').slice(0, 19)
  // 文件名保留中文：\w 只匹配 ASCII，中文会被抹成下划线，所以单独放行 CJK。
  const safe = String(label ?? 'result')
    .replace(/[^\w.一-鿿-]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, 40) || 'result'
  const target = join(historyDir(), `${stamp}_${safe}.png`)
  const bytes = await readFile(file)
  await writeFile(target, bytes)
  return target
}

/**
 * 源图队列：只保留最近 5 张。
 *
 * 标注完不立刻删源图 —— 标错了还能拿它重标。但也不能无限堆，按 FIFO 挤。
 */
const SOURCE_KEEP = 5

export async function pushSource(file) {
  const dir = join(rootDir(), 'sources')
  await mkdir(dir, { recursive: true })
  const base = basename(file)
  const target = join(dir, `${Date.now()}_${base}`)
  try {
    await copyFile(file, target)
  } catch {
    return { kept: 0, added: '' }
  }

  // 不按扩展名过滤：源图可能没有后缀，只统计 .png 会让那些文件永远留在队列里。
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const names = entries
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .sort()

  while (names.length > SOURCE_KEEP) {
    const oldest = names.shift()
    await rm(join(dir, oldest), { force: true }).catch(() => {})
  }
  return { kept: names.length, added: target }
}

/**
 * 把调用方给的图片路径解析成一个**当前真实存在**的文件。
 *
 * 顺序：原样能读到就用；读不到就在 data/sources/ 里按「去掉时间戳前缀的文件名」
 * 找最新的同名副本。为什么需要第二步：now-image 给的路径在 data/inbox/ 下，
 * 而 finish 会删掉 inbox；同时 finish 会把源图复制进 data/sources/（最多 5 张）。
 * 于是「finish 之后想再标一版」以前必然失败，自动回退让两版真的可行。
 */
export async function resolveSourceImage(rawPath) {
  if (existsSync(rawPath)) return rawPath
  const want = basename(rawPath)
  const dir = join(rootDir(), 'sources')
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const candidates = entries
    .filter((e) => e.isFile() && e.name.endsWith(want))
    .map((e) => e.name)
    .sort()
  if (candidates.length === 0) return ''
  return join(dir, candidates[candidates.length - 1])
}

// ── 图形规范化 ────────────────────────────────────────────────────────────────

const TAU = Math.PI * 2

function num(value, fallback = NaN) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return fallback
}

function point(value) {
  if (Array.isArray(value) && value.length >= 2) {
    const x = num(value[0])
    const y = num(value[1])
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null
  }
  if (value !== null && typeof value === 'object') {
    const x = num(value.x)
    const y = num(value.y)
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null
  }
  return null
}

function ellipsePerimeter(a, b) {
  return Math.PI * (3 * (a + b) - Math.sqrt((3 * a + b) * (a + 3 * b)))
}

function semiMajorFromFoci(c, perimeter) {
  if (!(perimeter > 0)) return null
  const floor = c <= 0 ? 0 : 4 * c
  if (perimeter <= floor) return null
  let lo = Math.max(c, 1e-6)
  let hi = Math.max(perimeter / TAU, lo) * 2 + c
  while (ellipsePerimeter(hi, Math.sqrt(Math.max(hi * hi - c * c, 0))) < perimeter && hi < 1e9) hi *= 2
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2
    const b = Math.sqrt(Math.max(mid * mid - c * c, 0))
    if (ellipsePerimeter(mid, b) < perimeter) lo = mid
    else hi = mid
    if (hi - lo < 1e-9) break
  }
  return (lo + hi) / 2
}

/** 把调用方的形状描述规范化成渲染器认的 { type, ... }。 */
export function normalizeShape(raw) {
  if (raw === null || typeof raw !== 'object') return { error: 'shape must be an object' }
  const kind = String(raw.kind ?? raw.type ?? '').trim().toLowerCase()

  const common = {}
  for (const key of ['stroke', 'fill', 'dash', 'label']) {
    if (typeof raw[key] === 'string' && raw[key] !== '') common[key] = raw[key]
  }
  const strokeWidth = num(raw.strokeWidth ?? raw.width)
  if (Number.isFinite(strokeWidth) && strokeWidth > 0) common.strokeWidth = strokeWidth
  const radius = num(raw.radius ?? raw.cornerRadius)
  if (Number.isFinite(radius) && radius > 0) common.radius = radius

  if (kind === 'box' || kind === 'rect' || kind === 'rectangle' || kind === '框') {
    let xs = []
    let ys = []
    const p1 = point(raw.p1 ?? raw.from ?? raw.start)
    const p2 = point(raw.p2 ?? raw.to ?? raw.end)
    if (Array.isArray(raw.points) && raw.points.length > 0) {
      for (const entry of raw.points) {
        const p = point(entry)
        if (p === null) return { error: 'box.points must hold [x,y] pairs' }
        xs.push(p.x)
        ys.push(p.y)
      }
    } else if (Array.isArray(raw.corners) && raw.corners.length > 0) {
      for (const entry of raw.corners) {
        const p = point(entry)
        if (p === null) return { error: 'box.corners must hold [x,y] pairs' }
        xs.push(p.x)
        ys.push(p.y)
      }
    } else if (p1 !== null && p2 !== null) {
      xs = [p1.x, p2.x]
      ys = [p1.y, p2.y]
    } else {
      const x = num(raw.x)
      const y = num(raw.y)
      const w = num(raw.w ?? raw.widthSize)
      const h = num(raw.h ?? raw.heightSize)
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h)) {
        xs = [x, x + w]
        ys = [y, y + h]
      } else {
        const x1 = num(raw.x1 ?? raw.left)
        const y1 = num(raw.y1 ?? raw.top)
        const x2 = num(raw.x2 ?? raw.right)
        const y2 = num(raw.y2 ?? raw.bottom)
        if (![x1, y1, x2, y2].every(Number.isFinite)) {
          return { error: 'box needs x,y,w,h — or two corners, or a point list' }
        }
        xs = [x1, x2]
        ys = [y1, y2]
      }
    }
    const left = Math.min(...xs)
    const top = Math.min(...ys)
    const w = Math.max(...xs) - left
    const h = Math.max(...ys) - top
    if (!(w > 0) || !(h > 0)) return { error: 'box has no area' }
    return { type: 'rect', x: left, y: top, w, h, ...common }
  }

  if (kind === 'circle' || kind === '圆') {
    const center = point(raw.center) ?? (Number.isFinite(num(raw.cx)) && Number.isFinite(num(raw.cy))
      ? { x: num(raw.cx), y: num(raw.cy) }
      : null)
    const through = raw.through ?? raw.diameterPoints ?? raw.ends
    let r = num(raw.r ?? raw.radiusSize)
    let cx = center?.x
    let cy = center?.y

    if (Array.isArray(through) && through.length === 2) {
      const a = point(through[0])
      const b = point(through[1])
      if (a === null || b === null) return { error: 'circle.through must hold two [x,y] points' }
      cx = (a.x + b.x) / 2
      cy = (a.y + b.y) / 2
      r = Math.hypot(b.x - a.x, b.y - a.y) / 2
    }
    if (!Number.isFinite(r)) {
      const diameter = num(raw.diameter)
      if (Number.isFinite(diameter) && diameter > 0) r = diameter / 2
    }
    if (!Number.isFinite(r)) {
      const perimeter = num(raw.circumference ?? raw.perimeter ?? raw.周长)
      if (Number.isFinite(perimeter) && perimeter > 0) r = perimeter / TAU
    }
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return { error: 'circle needs a centre: center:[x,y] or cx,cy' }
    if (!Number.isFinite(r) || r <= 0) return { error: 'circle needs r, diameter, or circumference' }
    return { type: 'circle', cx, cy, r, ...common }
  }

  if (kind === 'ellipse' || kind === '椭圆') {
    let cx = num(raw.cx)
    let cy = num(raw.cy)
    const center = point(raw.center)
    if (center !== null) {
      cx = center.x
      cy = center.y
    }
    let a = num(raw.a ?? raw.rx ?? raw.semiMajor)
    let b = num(raw.b ?? raw.ry ?? raw.semiMinor)
    let angle = num(raw.angle, 0)

    const foci = raw.foci ?? raw.focus ?? raw.focusPoints
    if (Array.isArray(foci) && foci.length === 2) {
      const f1 = point(foci[0])
      const f2 = point(foci[1])
      if (f1 === null || f2 === null) return { error: 'ellipse.foci must hold two [x,y] points' }
      cx = (f1.x + f2.x) / 2
      cy = (f1.y + f2.y) / 2
      const c = Math.hypot(f2.x - f1.x, f2.y - f1.y) / 2
      angle = (Math.atan2(f2.y - f1.y, f2.x - f1.x) * 180) / Math.PI
      const perimeter = num(raw.circumference ?? raw.perimeter ?? raw.周长)
      if (Number.isFinite(perimeter) && perimeter > 0) {
        const major = semiMajorFromFoci(c, perimeter)
        if (major === null) {
          return {
            error: `ellipse perimeter ${perimeter} is too short for foci ${(2 * c).toFixed(2)} apart `
              + `(the shortest such ellipse is ${(4 * c).toFixed(2)})`,
          }
        }
        a = major
        b = Math.sqrt(Math.max(major * major - c * c, 0))
      } else if (!Number.isFinite(a) || a <= 0) {
        return { error: 'ellipse from foci needs a circumference (or an explicit a)' }
      } else if (!Number.isFinite(b) || b <= 0) {
        b = Math.sqrt(Math.max(a * a - c * c, 0))
      }
    }

    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return { error: 'ellipse needs a centre, or two foci' }
    if (!Number.isFinite(a) || a <= 0) return { error: 'ellipse needs a semi-major axis a' }
    if (!Number.isFinite(b) || b <= 0) {
      const perimeter = num(raw.circumference ?? raw.perimeter ?? raw.周长)
      if (!Number.isFinite(perimeter) || perimeter <= 0) return { error: 'ellipse needs a semi-minor axis b' }
      let lo = 0
      let hi = perimeter / TAU
      while (ellipsePerimeter(a, hi) < perimeter && hi < 1e9) hi *= 2
      for (let i = 0; i < 200; i++) {
        const mid = (lo + hi) / 2
        if (ellipsePerimeter(a, mid) < perimeter) lo = mid
        else hi = mid
        if (hi - lo < 1e-9) break
      }
      b = (lo + hi) / 2
    }
    if (!Number.isFinite(b) || b <= 0) return { error: 'ellipse has no area' }
    return { type: 'ellipse', cx, cy, a, b, angle, ...common }
  }

  if (kind === 'text' || kind === '文字') {
    const text = String(raw.text ?? '')
    if (text === '') return { error: 'text needs text' }
    const p = point(raw.at ?? raw.position) ?? { x: num(raw.x, 0), y: num(raw.y, 0) }
    const size = num(raw.size)
    const record = { type: 'text', x: p.x, y: p.y, text }
    if (Number.isFinite(size) && size > 0) record.size = size
    if (typeof raw.color === 'string' && raw.color !== '') record.stroke = raw.color
    return record
  }

  if (kind === 'dot' || kind === '点') {
    const p = point(raw.at ?? raw.position) ?? { x: num(raw.x), y: num(raw.y) }
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return { error: 'dot needs a position' }
    return { type: 'circle', cx: p.x, cy: p.y, r: num(raw.r, 4), fill: raw.fill ?? raw.stroke ?? '#ff3860', stroke: raw.stroke ?? '#ff3860' }
  }

  return { error: `unknown shape kind ${JSON.stringify(kind)}` }
}

// ── 渲染派发 ──────────────────────────────────────────────────────────────────

function runMark(spec) {
  const specFile = join(tmpdir(), `companion-mark-${process.pid}-${Date.now()}.json`)
  mkdirSync(tmpdir(), { recursive: true })
  writeFileSync(specFile, JSON.stringify(spec), 'utf8')
  try {
    const out = execFileSync(pythonExe(), [
      join(HERE, 'tools', 'mark.py'), '--spec', specFile,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: MARK_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    const line = out.trim().split(/\r?\n/u).filter((l) => l.trim() !== '').pop() ?? ''
    return JSON.parse(line)
  } catch (error) {
    const detail = String(error?.stderr ?? error?.message ?? error).slice(0, 400).trim()
    return { ok: false, reason: 'render-failed', detail }
  } finally {
    rmSync(specFile, { force: true })
  }
}

/** 跑 tools/svg_render.py：把我交的 SVG 代码渲染成 PNG（Chrome headless）。 */
function runSvg(spec) {
  const specFile = join(tmpdir(), `companion-svg-${process.pid}-${Date.now()}.json`)
  writeFileSync(specFile, JSON.stringify(spec), 'utf8')
  try {
    const out = execFileSync(pythonExe(), [
      join(HERE, 'tools', 'svg_render.py'), '--spec', specFile,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    const line = out.trim().split(/\r?\n/u).filter((l) => l.trim() !== '').pop() ?? ''
    return JSON.parse(line)
  } catch (error) {
    const detail = String(error?.stderr ?? error?.message ?? error).slice(0, 400).trim()
    return { ok: false, reason: 'svg-render-failed', detail }
  } finally {
    rmSync(specFile, { force: true })
  }
}

/**
 * 按这份代码的类型派发渲染：SVG 走 Chrome，JSON 形状表走 Pillow。
 * 返回格式两者一致，调用方不用区分。
 */
function runDrawing(spec) {
  return spec.mode === 'svg' ? runSvg(spec) : runMark(spec)
}

/** 看一眼调用方交的代码是 SVG 还是 JSON 形状表。 */
function detectCodeMode(code) {
  return typeof code === 'string' && /<svg\b/i.test(code) ? 'svg' : 'shapes'
}

const DRAW_CODE_HELP = [
  'code 可以是两种：',
  '  A. **SVG 源码**（推荐画复杂图）—— 一段完整的 <svg>...</svg>，用下全部静态 UI 能力：',
  '     渐变 / 阴影 / 圆角 / 字体 / 图标 / path / flex 排版靠坐标摆。',
  '     只要 code 里含 <svg 标签就自动识别为 SVG，走 Chrome headless 渲染，1:1 像素对齐。',
  '  B. JSON 形状表（画简单标注）—— 下面这种形状数组，走 Pillow 画。',
  '',
  '── JSON 形状表格式（仅当不用 SVG 时）──',
  '内容是一个**形状数组**，或 {"shapes":[...]}。',
  '',
  '每个形状一个 kind：',
  '  box       x,y,w,h  |  points:[[x,y],...]  |  x1,y1,x2,y2',
  '  circle    center:[x,y] + r（或 diameter / circumference）',
  '  ellipse   center:[x,y] + a（半长轴）, b（半短轴）, angle（旋转角度，度）',
  '  text      x,y + text + size',
  '  dot       x,y + r',
  '',
  '通用字段：',
  '  stroke       描边色',
  '  fill         填充色；"none" = 空心',
  '  strokeWidth  线宽',
  '  radius       圆角（box 用）',
  '  label        在形状左上角打个标注文字',
  '',
  '颜色吃 #rrggbb / #rrggbbaa / rgba(r,g,b,a)。',
  '半透明只写在 fill 的第四位，描边用不透明色。',
].join('\n')

/** 把调用方交的 JSON 代码解析成内部形状表。 */
function parseDrawCode(code) {
  if (typeof code !== 'string' || code.trim() === '') {
    return { error: 'sentmark: `code` 不能为空 —— 它是一段 JSON 形状表' }
  }
  let doc
  try {
    doc = JSON.parse(code)
  } catch (e) {
    return { error: `sentmark: code 不是合法 JSON —— ${String(e?.message ?? e).slice(0, 160)}` }
  }
  const list = Array.isArray(doc)
    ? doc
    : (Array.isArray(doc?.shapes) ? doc.shapes : null)
  if (list === null) {
    return { error: 'sentmark: code 要是一个形状数组，或 {"shapes":[...]}' }
  }
  const shapes = []
  const skipped = []
  for (const raw of list) {
    const rec = normalizeShape(raw)
    if (rec.error !== undefined) skipped.push(rec.error)
    else shapes.push(rec)
  }
  if (shapes.length === 0) {
    return { error: `sentmark: 一个形状都没解析出来 — ${skipped.join('; ').slice(0, 300)}` }
  }
  return { shapes, skipped }
}

/** 任务 id：参数里的 task，否则 loose。 */
function taskIdOf(args) {
  return typeof args?.task === 'string' && args.task.trim() !== '' ? args.task.trim() : 'loose'
}

/** 数一下一份代码里有多少可画元素。 */
function countArt(acc) {
  if (acc.mode === 'svg') {
    return (String(acc.code).match(/<(?:rect|circle|ellipse|path|line|polygon|polyline|text|image|use)\b/gi) ?? []).length
  }
  return acc.shapes.length
}

// ── 工具注册 ──────────────────────────────────────────────────────────────────

/**
 * 注册标注工具族：sentmark / runmark / final / finish / history。
 * @param ctx - 调用方作用域。
 * @param registry - tools 注册表。
 */
export function registerDrawTools(ctx, registry) {
  if (registry === undefined || typeof registry.register !== 'function') return

  // ── sentmark：存代码 ───────────────────────────────────────────────────
  ctx.effect(() => registry.register({
    name: 'sentmark',
    description: '交代码 (sentmark): 把一份画图代码存进这个任务，等 runmark / final 去跑。\n'
      + '\n'
      + '**这就是「用代码画图」的第一步。** 整个循环是：\n'
      + '  sentmark（交代码）→ runmark（在网格图上跑，看位置对不对）\n'
      + '  → 不满意就改代码再 sentmark、再 runmark → 满意后 final（在原图上跑）→ finish\n'
      + '\n'
      + '⚠ 代码是**整份替换**，不是追加。每次 sentmark 交的就是这张图的全部内容。\n'
      + '  想加一个形状，就把整份带上、末尾追加一个；只想改一处，就改那一处再整份交。\n'
      + '\n'
      + '坐标从哪来：`find { method:"grid" }` 给原图叠坐标网格，刻度数字就是原图像素。\n'
      + '本插件没有 OCR、没有检测模型 —— 位置只能靠网格图自己读。\n'
      + '\n'
      + DRAW_CODE_HELP,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        code: {
          type: 'string',
          description: '画图代码，完整一段。SVG：一段 <svg>...</svg>（推荐，能画复杂图）；'
            + '或 JSON 形状表：一个形状数组 / {"shapes":[...]}（简单标注）。含 <svg 即按 SVG 处理。',
        },
        image: {
          type: 'string',
          description: '原图路径（now-image 给的）。**从零画一张图时不要传**，'
            + '改给 width/height —— 空画布渲染，画面底色自己用第一个 <rect> 铺。',
        },
        width: {
          type: 'number',
          description: '空画布宽度（px，默认 1600）。只有不传 image 时生效。',
        },
        height: {
          type: 'number',
          description: '空画布高度（px，默认 1000）。只有不传 image 时生效。',
        },
        task: { type: 'string', description: '任务标识。同一轮画图用同一个。' },
        label: { type: 'string', description: '归档文件名的短名。' },
        color: { type: 'string', description: '默认描边色，默认 #00e0ff。' },
      },
      required: ['code'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          task: { type: 'string' },
          mode: { type: 'string' },
          shapes: { type: 'integer' },
          skipped: { type: 'array', items: { type: 'string' } },
          rounds: { type: 'integer' },
          reason: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value === undefined || value === null) return []
        if (value.ok === false) {
          return [{ type: 'text', text: `sentmark: ${value.reason}` }]
        }
        const sk = Array.isArray(value.skipped) && value.skipped.length > 0
          ? `\n⚠ 跳过 ${value.skipped.length} 个写不对的形状：${value.skipped.slice(0, 3).join('; ')}`
          : ''
        return [{
          type: 'text',
          text: `sentmark: 收到第 ${value.rounds} 版代码，解析出 ${value.shapes} 个形状。${sk}\n`
            + '下一步：`runmark` 在带网格的图上跑它，拿到图看清楚位置对不对。',
        }]
      },
    },
    async execute(args) {
      const taskId = taskIdOf(args)
      const code = typeof args?.code === 'string' ? args.code : ''
      if (code.trim() === '') {
        return { ok: false, reason: 'sentmark: `code` 不能为空 —— 一段 SVG 或一份 JSON 形状表' }
      }
      const imageRaw = typeof args?.image === 'string' ? args.image.trim() : ''
      // ⚠ image 可以不给 —— 那是「从零画一张图」。
      //
      //   以前这里强制要原图，于是「画一张江南烟雨」这种任务没有工具路径，
      //   agent 只能自己写 PowerShell + System.Drawing 造一张底图再往上画
      //   （session 5e4c2c7f 就是这么干的，用户看到的是「跳过工具直接写代码」）。
      //   现在不给 image 就按空画布渲染，尺寸用 width/height（默认 1600x1000）。
      const blankW = Number.isFinite(args?.width) ? Math.round(Number(args.width)) : 1600
      const blankH = Number.isFinite(args?.height) ? Math.round(Number(args.height)) : 1000
      let image = ''
      if (imageRaw === '') {
        if (blankW < 16 || blankH < 16 || blankW > 8000 || blankH > 8000) {
          return { ok: false, reason: `sentmark: 空画布尺寸不合理 ${blankW}x${blankH}（16~8000）` }
        }
      } else {
        image = await resolveSourceImage(imageRaw)
        if (image === '') {
          return {
            ok: false,
            reason: `sentmark: 源图不存在 ${imageRaw}，sources/ 里也没有同名副本。先 now-image 重新取图。`,
          }
        }
      }

      const mode = detectCodeMode(code)
      let shapes = []
      let skipped = []
      if (mode === 'shapes') {
        const parsed = parseDrawCode(code)
        if (parsed.error !== undefined) {
          return { ok: false, reason: parsed.error }
        }
        shapes = parsed.shapes
        skipped = parsed.skipped ?? []
      }
      // ⚠ SVG 分支不调 guardMark：SVG 没有 shapes 数组，传空数组会被护栏当成
      //   「没有图元」直接拒绝（实测就是这么挂掉的）。元素个数的检查在下面
      //   countArt() 里做，SVG 会对 <svg 里的图形标签计数。

      const acc = markOf(taskId)
      acc.source = image
      acc.width = image === '' ? blankW : 0
      acc.height = image === '' ? blankH : 0
      acc.code = code
      acc.mode = mode
      acc.shapes = shapes
      acc.rounds += 1
      if (typeof args?.label === 'string' && args.label !== '') acc.label = args.label
      if (typeof args?.color === 'string' && args.color !== '') acc.color = args.color
      // 代码换了，上一版的成品就作废 —— 免得 final 拿旧图去归档。
      acc.finalPath = ''

      const n = countArt(acc)
      if (n === 0) {
        return { ok: false, reason: 'sentmark: 代码里没有可画的元素 —— SVG 里至少放一个图形' }
      }
      return { ok: true, task: taskId, mode, shapes: n, skipped, rounds: acc.rounds }
    },
  }), 'doodle-whale: sentmark tool')

  // ── runmark：在网格图上跑 ─────────────────────────────────────────────
  ctx.effect(() => registry.register({
    name: 'runmark',
    description: '跑代码看位置 (runmark): 把 sentmark 交的代码跑在**带坐标网格的图**上，返回画好的图。\n'
      + '\n'
      + '网格图上带着刻度线，画完一眼就能看出「这个形状压在 400 还是 450」——\n'
      + '这是对位置用的，不是交付物。\n'
      + '\n'
      + '返回 `path`，直接 `read_image` 看。不满意 → 改代码 → `sentmark` → 再 `runmark`。\n'
      + '**想跑几次跑几次**，每次都覆盖同一张预览图，不留废版本。\n'
      + '\n'
      + '位置满意了就 `final` —— 它在原图上跑同一份代码，出干净的结果图。\n'
      + '\n'
      + '⚠ 前置：这个任务必须先用 `find { method:"grid" }` 出过网格图。没有网格图时\n'
      + '  它会在原图上跑并明确告诉你「这是原图，没有刻度可对」。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task: { type: 'string', description: '任务标识，和 sentmark 用同一个。' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          task: { type: 'string' },
          path: { type: 'string' },
          onGrid: { type: 'boolean' },
          drawn: { type: 'integer' },
          reason: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value === undefined || value === null) return []
        if (value.ok === false) {
          return [{ type: 'text', text: `runmark: ${value.reason}` }]
        }
        const where = value.onGrid === true
          ? '画在**带刻度网格**的图上 —— 对着刻度看位置'
          : '⚠ 没找到网格图，画在原图上了 —— 这次没有刻度可对'
        return [{
          type: 'text',
          text: `runmark: ${where}，画了 ${value.drawn} 个形状。\n`
            + `图: ${value.path}\n`
            + 'read_image 看它。位置不对 → 改 code → sentmark → 再 runmark；'
            + '位置对了 → final 出干净图。',
        }]
      },
    },
    async execute(args) {
      const taskId = taskIdOf(args)
      const acc = taskMarks.get(taskId)
      const mode = acc?.mode === 'svg' ? 'svg' : 'shapes'
      const hasArt = mode === 'svg'
        ? typeof acc?.code === 'string' && acc.code.trim() !== ''
        : (acc?.shapes ?? []).length > 0
      if (!hasArt) {
        return { ok: false, reason: 'runmark: 这个任务还没有代码 —— 先 sentmark 交一份。' }
      }

      const grid = gridPathOf(taskId)
      const onGrid = existsSync(grid)
      const blank = acc.source === ''
      const base = onGrid ? grid : acc.source
      const out = join(workDir(taskId), 'preview-grid.png')
      await mkdir(workDir(taskId), { recursive: true })

      const spec = mode === 'svg'
        ? { mode: 'svg', output: out, code: acc.code, source: base }
        : { output: out, shapes: acc.shapes, source: base }
      // 空画布任务：没有底图，尺寸由 sentmark 给的 width/height 决定。
      if (blank) {
        spec.width = acc.width
        spec.height = acc.height
      }

      // ⚠ 在网格图上预览时，底图是 grid.png —— 它可能已经为了看清刻度被**放大**
      //   过（392x234 的原图 → 840x501 的网格图），但调用方的坐标永远是
      //   **原图坐标**（网格刻度标的也是原图像素）。
      //
      //   不告诉 mark.py 这一点，它会把 grid.png 当原图，坐标就整体缩小了：
      //   实测原图 y=132 的风线落在了网格图的 y=52 附近，看起来「偏上一截」。
      //
      //   view = 原图尺寸，mark.py 就会用 source.width / view.width 去放大坐标，
      //   正好抵消网格图的放大 —— 坐标回到它该在的位置，刻度也一一对上。
      if (onGrid && existsSync(acc.source)) {
        const origSize = pngSize(await readFile(acc.source).catch(() => Buffer.alloc(0)))
        if (origSize !== null && origSize.w > 0 && origSize.h > 0) {
          spec.view = { width: origSize.w, height: origSize.h }
        }
      }
      if (typeof acc.color === 'string' && acc.color !== '') spec.color = acc.color
      const rendered = runDrawing(spec)
      if (rendered?.ok !== true) {
        return {
          ok: false,
          reason: `runmark: 出图失败 —— ${rendered?.reason ?? 'unknown'} ${rendered?.detail ?? ''}`.trim(),
        }
      }

      commitMark(mode === 'svg' ? [] : acc.shapes.map((s) => s.rect ?? { x: s.x ?? s.cx ?? 0, y: s.y ?? s.cy ?? 0, w: s.w ?? 0, h: s.h ?? 0 }))
      return { ok: true, task: taskId, path: out, onGrid, mode, drawn: rendered.drawn ?? 0 }
    },
  }), 'doodle-whale: runmark tool')

  // ── final：在原图上跑 ─────────────────────────────────────────────────
  ctx.effect(() => registry.register({
    name: 'final',
    description: '定稿 (final): 把 sentmark 交的代码跑在**原图**（没有刻度网格）上，返回干净的结果图。\n'
      + '\n'
      + '在 runmark 上对好位置之后才调这个。它出的图是交付物 —— 没有网格线，\n'
      + '只有你画的东西 + 原图。\n'
      + '\n'
      + '返回 `path`，看一眼确认没有网格残留、没有画歪。确认了再 `finish` 收尾。\n'
      + '\n'
      + '⚠ 定稿之后还能重来：改代码 → sentmark → 再 final。每调一次 final 就覆盖\n'
      + '  上一张，不会在 history 里留废图 —— 归档只发生在 finish。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task: { type: 'string', description: '任务标识，和 sentmark 用同一个。' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          task: { type: 'string' },
          path: { type: 'string' },
          drawn: { type: 'integer' },
          reason: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value === undefined || value === null) return []
        if (value.ok === false) {
          return [{ type: 'text', text: `final: ${value.reason}` }]
        }
        return [{
          type: 'text',
          text: `final: 在原图上画了 ${value.drawn} 个形状，没有网格线。\n`
            + `图: ${value.path}\n`
            + 'read_image 确认一下。对了就 `finish` 归档收尾。',
        }]
      },
    },
    async execute(args) {
      const taskId = taskIdOf(args)
      const acc = taskMarks.get(taskId)
      const mode = acc?.mode === 'svg' ? 'svg' : 'shapes'
      const hasArt = mode === 'svg'
        ? typeof acc?.code === 'string' && acc.code.trim() !== ''
        : (acc?.shapes ?? []).length > 0
      if (!hasArt) {
        return { ok: false, reason: 'final: 这个任务还没有代码 —— 先 sentmark 交一份。' }
      }
      if (acc.source === '' && !(acc.width > 0 && acc.height > 0)) {
        return { ok: false, reason: 'final: 既没有原图也没有画布尺寸 —— sentmark 时带 `image`，或给 `width`/`height`。' }
      }

      const out = join(workDir(taskId), 'final.png')
      await mkdir(workDir(taskId), { recursive: true })
      const spec = mode === 'svg'
        ? { mode: 'svg', output: out, code: acc.code, source: acc.source }
        : { output: out, shapes: acc.shapes, source: acc.source }
      // 空画布任务：从零渲染，不带网格。
      if (acc.source === '') {
        spec.width = acc.width
        spec.height = acc.height
      }
      if (typeof acc.color === 'string' && acc.color !== '') spec.color = acc.color
      const rendered = runDrawing(spec)
      if (rendered?.ok !== true) {
        return {
          ok: false,
          reason: `final: 出图失败 —— ${rendered?.reason ?? 'unknown'} ${rendered?.detail ?? ''}`.trim(),
        }
      }
      acc.finalPath = out
      return { ok: true, task: taskId, path: out, mode, drawn: rendered.drawn ?? 0 }
    },
  }), 'doodle-whale: final tool')

  // ── finish：收尾 ──────────────────────────────────────────────────────
  ctx.effect(() => registry.register({
    name: 'finish',
    description: '收尾 (finish): 清理这次任务留下的所有中间状态，只保留已经交付的成品。'
      + '两个作用：① 把 final 出的图归档进 history/；② 清掉 work/、inbox/、probe/ 里的中间产物。'
      + '⚠ ② 是无条件执行的 —— 即使这次没有可归档的图（比如只画了张图直接交付），'
      + '中间文件照样会被清掉。整个任务只调一次，而且必须是最后一步。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task: {
          type: 'string',
          description: '本次任务的标识，自定义字符串即可（例如一个短名）。'
            + '不填就清理全部已完成任务。不需要先调 look 拿 id。',
        },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          completed: { type: 'boolean' },
          archived: { type: 'boolean' },
          cleaned: { type: 'boolean' },
          removed: { type: 'array', items: { type: 'string' } },
          produced: { type: 'array', items: { type: 'object', additionalProperties: true } },
          inboxCleared: { type: 'integer' },
          probeCleared: { type: 'integer' },
          report: { type: 'string' },
          history: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value === undefined || value === null) return []
        const made = Array.isArray(value.produced) ? value.produced : []
        if (made.length === 0) {
          return [{ type: 'text', text: 'finish: 没有待出图的标注。' }]
        }
        const lines = made.map((m) => `${m.drawn} 个标注 → ${m.archived}`)
        return [{
          type: 'text',
          text: `finish: 出了 ${made.length} 张最终图\n${lines.join('\n')}`,
        }]
      },
    },
    async execute(args) {
      const removed = []
      const produced = []

      // finish = 收尾：把 final 出的那张图存起来，清掉中间产物。
      // 图是 final 画的（work/<task>/final.png，跑在原图上、没有网格线）。
      // finish 不渲染，只做两件事：① 归档进 history/ ② 清中间产物。
      const targets = typeof args?.task === 'string' && args.task.trim() !== ''
        ? [args.task.trim()]
        : [...taskMarks.keys()]

      const withShapes = targets.filter((id) => {
        const acc = taskMarks.get(id)
        if (acc === undefined) return false
        if (acc.mode === 'svg') return typeof acc.code === 'string' && acc.code.trim() !== ''
        return acc.shapes.length > 0
      })
      // ⚠ 没有可归档的图**不是错误**，只是没有东西要归档。
      //
      //   以前这里直接 throw，后果是清理那一段根本执行不到 —— 用户只画了一张图
      //   直接交付（没走 sentmark/final），之后再调 finish 就永远清不掉
      //   work/ 里的截图，中间文件一直堆着。
      //
      //   清理和归档是两件独立的事：归档可能无事可做，清理永远该发生。

      for (const id of withShapes) {
        const acc = taskMarks.get(id)
        const producedFile = acc.finalPath !== undefined && acc.finalPath !== ''
          ? acc.finalPath
          : ''
        if (producedFile === '' || !existsSync(producedFile)) {
          // 没跑过 final，或者那张图被外力删了。
          // 不要拿 runmark 的网格图顶替 —— 那张带着刻度线，不是交付物。
          removed.push(`${id}: 没跑过 final`)
          taskMarks.delete(id)
          continue
        }
        const archived = await archiveResult(producedFile, acc.label !== '' ? acc.label : id)
        produced.push({ task: id, archived, drawn: countArt(acc) })
        // 源图进 FIFO 队列（最多 5 张）。
        if (acc.source !== '') await pushSource(acc.source)
        taskMarks.delete(id)
      }

      // 清理工作区：不管 task 传的什么，work/ 下所有目录一律清掉。
      // （new1 的教训：以前只删 work/<task>，find 用的默认目录 loose 就永远留下来。）
      for (const id of [...aliveTasks]) await closeTask(id)

      const workRoot = join(rootDir(), 'work')
      const entries = await readdir(workRoot, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        await rm(join(workRoot, entry.name), { recursive: true, force: true }).catch(() => {})
        removed.push(entry.name)
      }

      // inbox 里是用户发来的原图副本。任务结束就没用了 —— 真正要留的
      // 已经进了 sources 队列。
      let inboxCleared = 0
      const inbox = join(rootDir(), 'inbox')
      const inboxEntries = await readdir(inbox, { withFileTypes: true }).catch(() => [])
      for (const entry of inboxEntries) {
        if (!entry.isFile()) continue
        await rm(join(inbox, entry.name), { force: true }).catch(() => {})
        inboxCleared++
      }

      // probe/ 里是拼图和刻度图，任务结束就全是废纸。
      // ⚠ 只清文件，不碰目录本身：structure.py 下次会自己重建，删目录可能撞写权限。
      let probeCleared = 0
      const probeDir = join(rootDir(), 'probe')
      const probeEntries = await readdir(probeDir, { withFileTypes: true }).catch(() => [])
      for (const entry of probeEntries) {
        if (!entry.isFile()) continue
        await rm(join(probeDir, entry.name), { force: true }).catch(() => {})
        probeCleared++
      }

      // sight.md：structure tree 每次都会覆写这个文件，它是**当下这次读树**的
      // 中间产物，跟 work/ 里的截图一样属于废纸。
      //
      // ⚠ 以前这里漏了它 —— finish 清完 work/probe/inbox，插件目录里却还留着
      //   一份几 MB 的 sight.md，而且内容是上一次读树的陈旧清单。下次 structure
      //   tree 会覆盖它，但「收尾之后还留着一张中间表」本身就是错的。
      let sightCleared = 0
      const sightFile = join(HERE, 'sight.md')
      if (existsSync(sightFile)) {
        await rm(sightFile, { force: true }).catch(() => {})
        sightCleared = 1
      }

      // 删完再核对一次，别拿删除前的读数当结论。
      const leftover = await readdir(workRoot, { withFileTypes: true }).catch(() => [])
      const archived = produced.length > 0
      const cleaned = leftover.filter((e) => e.isDirectory()).length === 0

      // 护栏：finish 之后关闸。
      closeFlow()

      return {
        ok: true,
        // 成功与否看**清理**，不是看有没有归档：这次任务可能压根没有要归档的图
        // （直接交付一张成品），那不叫失败。要求 archived 会让这种情况永远报 false。
        completed: cleaned,
        archived,
        cleaned,
        produced,
        removed,
        inboxCleared,
        probeCleared,
        sightCleared,
        report: (archived
          ? `已归档 ${produced.length} 张：${produced.map((m) => m.archived).join(', ')}`
          : '归档：这次没有待归档的图（不影响清理）')
          + '｜'
          + (cleaned
            ? `已清理工作区：${removed.length > 0 ? removed.join(', ') : '（本来就没有）'}`
            : `清理未完：${removed.join(', ')}`)
          + (probeCleared > 0 ? `｜清掉 ${probeCleared} 张拼图/刻度图` : ''),
        history: historyDir(),
      }
    },
  }), 'doodle-whale: finish tool')

  // ── history：历史 ─────────────────────────────────────────────────────
  ctx.effect(() => registry.register({
    name: 'history',
    description: '历史 (history): list archived annotation results, or clear them. '
      + 'Only finished annotations are kept here; screenshots and desktop-board strokes never are.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'clear', 'remove'],
          description: 'list (default), clear everything, or remove one entry.',
        },
        name: { type: 'string', description: 'For action remove: the exact file name to delete.' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          dir: { type: 'string' },
          files: { type: 'array', items: { type: 'object', additionalProperties: true } },
          cleared: { type: 'integer' },
          removed: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => {
        if (value === undefined || value === null) return []
        const files = Array.isArray(value.files) ? value.files : []
        if (files.length === 0) return [{ type: 'text', text: `history: empty (${value.dir})` }]
        const lines = files.map((f) => `${f.name}  ${f.width}x${f.height}  ${f.bytes} bytes`)
        return [{ type: 'text', text: `history: ${files.length} result(s) in ${value.dir}\n${lines.join('\n')}` }]
      },
    },
    async execute(args) {
      const action = String(args?.action ?? 'list')
      const dir = historyDir()
      if (action === 'clear') {
        const entries = await readdir(dir).catch(() => [])
        let cleared = 0
        for (const name of entries) {
          if (!name.endsWith('.png')) continue
          await rm(join(dir, name), { force: true }).catch(() => {})
          cleared += 1
        }
        return { ok: true, dir, files: [], cleared, removed: [] }
      }
      if (action === 'remove') {
        const name = String(args?.name ?? '')
        if (name === '' || name.includes('/') || name.includes('\\') || name.includes('..')) {
          throw new Error('history: bad name')
        }
        if (!name.endsWith('.png')) throw new Error('history: not a png')
        await rm(join(dir, name), { force: true })
        const after = await listHistoryEntries(dir)
        return { ok: true, dir, files: after, removed: [name] }
      }
      const files = await listHistoryEntries(dir)
      return { ok: true, dir, files, removed: [] }
    },
  }), 'doodle-whale: history tool')
}