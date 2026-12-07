/**
 * Agent 桌面绘制 —— 从 new1（dsh-doodle-ufish）搬来的 pencil 工具族。
 *
 * 职责：让 agent 能把图形画到桌面那块透明画板上（tools/board.py）、读回画板
 * 现状、擦除、以及在图片上标注。
 *
 * 为什么单独一个文件：bef 的 index.js 承担鲸鱼宿主逻辑（summon 投递、心跳、
 * 会话判定），那部分已经验证稳定。pencil 是一整套独立状态机（scene / overlay /
 * 心跳 / 擦除监视），塞进同一个文件会让两边的变量和生命周期互相污染。分开之后
 * bef 出问题不会波及画板，画板出问题也不影响鲸鱼。
 *
 * 与 new1 的差异（都是「不重复造」的减法，逻辑本身逐字保留）：
 *   · python 解释器：只用插件内部 runtime/python（预配置下载），第三方库由
 *     tools/loader.py 从 runtime/vendor 加载 —— 绝不碰外部/其它插件的环境。
 *   · 不启动 island（那个悬浮胶囊属于 new1 的界面形态，bef 用鲸鱼自己）。
 *   · 不启动 deskpet（bef 的 Electron 鲸鱼替代了它）。
 */

import { execFileSync, spawn } from 'node:child_process'
import { mkdir, readFile, rm, rename, stat, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync, appendFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { resolvePython } from './deps.js'

// ── 解释器 ────────────────────────────────────────────────────────────────────

const HERE = dirname(fileURLToPath(import.meta.url))

/** 控制台解释器：要读 stdout 的场合（screen.py / annotate.py）。 */
function pythonExe() {
  // 统一由 deps.js 解析：只用插件内部解释器。见 deps.js 的 resolvePython。
  return resolvePython(false)
}

/** 窗口解释器：开窗的场合（board.py），避免多出一个控制台窗口。 */
function pythonwExe() {
  return resolvePython(true)
}

// ── 坐标与图形规范化 ──────────────────────────────────────────────────────────

/** 把一个数夹到 [min, max]，不是有限数字就返回 undefined。 */
function bnum(value, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.min(max, Math.max(min, value))
}

/** 一个我们愿意画上去的 CSS 颜色。 */
function color(value, fallback) {
  if (typeof value !== 'string') return fallback
  const text = value.trim()
  if (text === '' || text.length > 64) return fallback
  if (/^#[0-9a-fA-F]{3,8}$/u.test(text)) return text
  if (/^rgba?\([\d\s.,%]+\)$/u.test(text)) return text
  if (/^[a-zA-Z]+$/u.test(text)) return text
  return fallback
}

/** 点列表，长度夹到合理范围。 */
function points(value) {
  if (!Array.isArray(value)) return null
  const out = []
  for (const entry of value.slice(0, 8000)) {
    const x = bnum(entry?.x ?? entry?.[0], -1e6, 1e6)
    const y = bnum(entry?.y ?? entry?.[1], -1e6, 1e6)
    if (x === undefined || y === undefined) continue
    out.push([Math.round(x * 100) / 100, Math.round(y * 100) / 100])
  }
  return out.length === 0 ? null : out
}

/** 一个图元的稳定 id，擦除时靠它精确指名。 */
function makeId(value, index) {
  if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(value)) return value
  return `a${revision}-${index}`
}

/** 一个图元，或者当它没有任何可画内容时返回 null。 */
function sanitizeItem(value, index = 0) {
  if (value === null || typeof value !== 'object') return null
  const type = typeof value.type === 'string' ? value.type : ''
  const id = makeId(value.id, index)
  switch (type) {
    case 'rect': {
      const x = bnum(value.x, -1e6, 1e6)
      const y = bnum(value.y, -1e6, 1e6)
      const w = bnum(value.w ?? value.width, -1e6, 1e6)
      const h = bnum(value.h ?? value.height, -1e6, 1e6)
      if ([x, y, w, h].some((part) => part === undefined)) return null
      return {
        id, type, x, y, w, h,
        stroke: color(value.stroke, '#FFFFFF'),
        fill: color(value.fill, 'none'),
        width: bnum(value.width ?? 3, 0, 64) ?? 3,
        radius: bnum(value.radius, 0, 400) ?? 8,
      }
    }
    case 'ellipse': {
      // ⚠ ellipse 必须同时接受两种坐标写法：
      //   ① 左上角 + 宽高： x,y,w,h
      //   ② 圆心 + 半径：   center:[cx,cy] + r / diameter / circumference
      //                     或 cx,cy + rx,ry / a,b
      //
      // 实测问题：以前只认 ①，于是 `{type:"ellipse", center:[960,540], r:200}`
      // 被 sanitize 直接丢掉，draw 报「needs at least one drawable primitive」——
      // 模型照着文档里「圆 = ellipse(w==h)」的心智去写圆心坐标，永远画不出来。
      // 标注工具（draw.js 的 normalizeShape）本来就支持 ②，两套工具语法不一致，
      // 这里补齐，让 pencil 和标注用同一套圆的写法。
      const cx = bnum(value.cx ?? (Array.isArray(value.center) ? value.center[0] : value.center?.x), -1e6, 1e6)
      const cy = bnum(value.cy ?? (Array.isArray(value.center) ? value.center[1] : value.center?.y), -1e6, 1e6)
      const radius = bnum(value.r ?? value.radius, 0, 1e6)
      const diameter = bnum(value.diameter, 0, 1e6)
      const circumference = bnum(value.circumference ?? value.perimeter, 0, 1e6)
      const rx = bnum(value.rx ?? value.a, 0, 1e6)
      const ry = bnum(value.ry ?? value.b, 0, 1e6)

      let x = bnum(value.x, -1e6, 1e6)
      let y = bnum(value.y, -1e6, 1e6)
      let w = bnum(value.w ?? value.width, -1e6, 1e6)
      let h = bnum(value.h ?? value.height, -1e6, 1e6)

      // 圆心写法 → 换算成左上角 + 宽高
      if (w === undefined || h === undefined) {
        let halfW
        let halfH
        if (rx !== undefined && rx > 0) { halfW = rx; halfH = ry !== undefined && ry > 0 ? ry : rx }
        else if (radius !== undefined && radius > 0) { halfW = radius; halfH = radius }
        else if (diameter !== undefined && diameter > 0) { halfW = diameter / 2; halfH = diameter / 2 }
        else if (circumference !== undefined && circumference > 0) {
          const rr = circumference / (2 * Math.PI)
          halfW = rr; halfH = rr
        }
        if (halfW !== undefined && cx !== undefined && cy !== undefined) {
          x = cx - halfW
          y = cy - halfH
          w = halfW * 2
          h = halfH * 2
        }
      }

      if ([x, y, w, h].some((part) => part === undefined)) return null
      return {
        id, type, x, y, w, h,
        stroke: color(value.stroke, '#FFFFFF'),
        fill: color(value.fill, 'none'),
        width: bnum(value.width ?? value.strokeWidth ?? 3, 0, 64) ?? 3,
      }
    }
    case 'circle': {
      // circle 是 ellipse 的简写：圆心 + 半径，宽高相等。
      // 以前这里没有 case，circle 直接落进 default 被丢掉，这是
      // 「所有 circle 写法都报 needs at least one drawable primitive」的根因。
      const asEllipse = sanitizeItem({ ...value, type: 'ellipse' }, index)
      if (asEllipse === null) return null
      return { ...asEllipse, type: 'ellipse' }
    }
    case 'path': {
      const list = points(value.points)
      if (list === null) return null
      // ⚠ fill 必须保留。以前这里只有 stroke/width，于是 path 画三角形
      //   传 fill:"#8a2be2" 永远是空心 —— sanitizeItem 直接把 fill 丢了，
      //   后面画板再怎么想填也没有可填的值。用户连着报了三次「填充失效」，
      //   根子在这行。
      return {
        id, type, points: list,
        stroke: color(value.stroke, '#FFFFFF'),
        fill: color(value.fill, 'none'),
        width: bnum(value.width ?? value.strokeWidth ?? 4, 0.5, 64) ?? 4,
      }
    }
    case 'arrow': {
      const x1 = bnum(value.x1, -1e6, 1e6)
      const y1 = bnum(value.y1, -1e6, 1e6)
      const x2 = bnum(value.x2, -1e6, 1e6)
      const y2 = bnum(value.y2, -1e6, 1e6)
      if ([x1, y1, x2, y2].some((part) => part === undefined)) return null
      return {
        id, type, x1, y1, x2, y2,
        stroke: color(value.stroke, '#FFFFFF'),
        width: bnum(value.width ?? 4, 0.5, 64) ?? 4,
        head: bnum(value.head ?? 18, 2, 200) ?? 18,
      }
    }
    case 'text': {
      const x = bnum(value.x, -1e6, 1e6)
      const y = bnum(value.y, -1e6, 1e6)
      if (x === undefined || y === undefined) return null
      const text = typeof value.text === 'string' ? value.text.slice(0, 4000) : ''
      if (text === '') return null
      return {
        id, type, x, y, text,
        size: bnum(value.size ?? 18, 6, 400) ?? 18,
        color: color(value.color, '#FFFFFF'),
        align: value.align === 'center' || value.align === 'right' ? value.align : 'left',
        weight: value.weight === 'bold' ? 'bold' : 'normal',
      }
    }
    case 'image': {
      const src = typeof value.src === 'string' ? value.src : ''
      if (!src.startsWith('data:image/') || src.length > 20 * 1024 * 1024) return null
      return {
        id, type,
        x: bnum(value.x ?? 0, -1e6, 1e6) ?? 0,
        y: bnum(value.y ?? 0, -1e6, 1e6) ?? 0,
        w: bnum(value.w ?? value.width, 0, 1e6) ?? 0,
        h: bnum(value.h ?? value.height, 0, 1e6) ?? 0,
        src,
        alpha: bnum(value.alpha ?? 1, 0, 1) ?? 1,
      }
    }
    case 'pixels': {
      const data = typeof value.data === 'string' ? value.data : ''
      const w = bnum(value.w, 1, 4096)
      const h = bnum(value.h, 1, 4096)
      if (data === '' || w === undefined || h === undefined) return null
      if (data.length > 16 * 1024 * 1024) return null
      return {
        id, type,
        x: bnum(value.x ?? 0, -1e6, 1e6) ?? 0,
        y: bnum(value.y ?? 0, -1e6, 1e6) ?? 0,
        w: Math.round(w), h: Math.round(h), data,
      }
    }
    default:
      return null
  }
}

/** 一个图元的包围盒，矩形擦除要用。 */
function boxOf(item) {
  switch (item.type) {
    case 'rect':
    case 'ellipse':
    case 'image':
    case 'pixels':
      return { x: item.x, y: item.y, w: item.w, h: item.h }
    case 'text':
      return { x: item.x, y: item.y, w: Math.max(120, item.text.length * item.size * 0.7), h: item.size * 1.6 }
    case 'arrow':
      return {
        x: Math.min(item.x1, item.x2),
        y: Math.min(item.y1, item.y2),
        w: Math.abs(item.x2 - item.x1),
        h: Math.abs(item.y2 - item.y1),
      }
    case 'path': {
      const xs = item.points.map((p) => p[0])
      const ys = item.points.map((p) => p[1])
      const x = Math.min(...xs)
      const y = Math.min(...ys)
      return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }
    }
    default:
      return null
  }
}

/** 图元的包围盒与一个擦除矩形是否相交（图元级擦除用它挑目标）。 */
function toLosslessJson(value) {
  // 工具返回值必须能无损过一遍 JSON：undefined / NaN / Infinity 都会让
  // 上层报 "value is not lossless JSON"，整次调用失败。
  // 走一趟 stringify/parse：undefined 键被丢掉，NaN/Infinity 变 null。
  return JSON.parse(JSON.stringify(value ?? null))
}

function overlapsBox(box, rect) {
  if (box === null || box === undefined) return false
  return !(
    box.x + box.w < rect.x
    || box.x > rect.x + rect.w
    || box.y + box.h < rect.y
    || box.y > rect.y + rect.h
  )
}

// ── 状态目录 ──────────────────────────────────────────────────────────────────

/** DSH_HOME 延迟读取，晚到的环境变量也能落到正确位置。 */
function homePath(...parts) {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), ...parts)
}

/** 组成画板的那些文件（与 bef index.js / main.js 共用同一个目录）。 */
const dir = () => homePath('whale-pencil')
const sceneFile = () => join(dir(), 'scene.json')
const userFile = () => join(dir(), 'user.json')
const aliveFile = () => join(dir(), 'alive.txt')
const windowFile = () => join(dir(), 'window.txt')
const commandsFile = () => join(dir(), 'commands.json')
const clearFile = () => join(dir(), 'clear.txt')
const labelsFile = () => join(dir(), 'labels.json')
const boardLogFile = () => join(dir(), 'board.log')
const statusFile = () => join(dir(), 'status.json')
const stopFile = () => join(dir(), 'stop.txt')

/** 标注产物的固定目录名。 */
const OUTPUT_DIR_NAME = 'Processed image'

/** 产物目录，在插件旁边，按需创建。 */
function outputDir() {
  return join(HERE, OUTPUT_DIR_NAME)
}

/**
 * 选一个标注图的输出路径。
 *
 * 显式 output 永远优先；否则按源文件名命名、放进产物目录，绝不写在原图旁边。
 */
function resolveOutputPath(source, explicit) {
  if (typeof explicit === 'string' && explicit !== '') return explicit
  const stem = basename(source).replace(/\.[A-Za-z0-9]+$/u, '')
  const stamp = new Date().toISOString().replace(/[-:T]/gu, '').slice(0, 14)
  return join(outputDir(), `${stem}-pencil-${stamp}.png`)
}

// ── 原子写 ────────────────────────────────────────────────────────────────────

async function writeAtomic(file, body) {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, body, 'utf8')
  await rename(temp, file)
}

async function readFileOrNull(file) {
  try {
    return await readFile(file, 'utf8')
  } catch {
    return null
  }
}

/** 文件不存在或读不到时返回 null，否则返回 stat 结果（含 mtimeMs）。 */
async function statFileOrNull(file) {
  try {
    return await stat(file)
  } catch {
    return null
  }
}

// ── scene ─────────────────────────────────────────────────────────────────────

const EMPTY_SCENE = Object.freeze({ enabled: false, unit: 'screen', layers: [] })

let scene = structuredClone(EMPTY_SCENE)
let revision = 0
/** 命令序号：用时间戳保证跨进程也单调递增，画板不会把旧命令当新命令重放。 */
let lastRev = 0
/** 最后一次看到的清除 tick，避免重启后又清一次。 */
let lastClear = 0
let ready = Promise.resolve()
let writing = Promise.resolve()
let overlay = { status: 'stopped', pid: 0, error: '' }
let overlayWork = Promise.resolve()
/**
 * 画板是否「应该」在跑。
 *
 * 启动时与每次拉起都为 true；只有用户从面板上主动停掉才置 false。
 * 看门狗读它 —— 这个标志就是「画板自己死了，拉回来」和「用户放下了笔，别管」
 * 的全部区别。
 */
let overlayWanted = true
/** 连续失败几次，用于退避。 */
let overlayFailures = 0
let overlayWatchdog = null
let heartbeat = null
let watcher = null
/** 监视用户的擦除记录，让宿主侧的 scene 也把擦掉的图元去掉。 */
let eraseWatcher = null
/** 最近一次用铅笔的会话，呼唤时至少有个去处。 */
let sessionId = ''

/** 持久化 agent 的 scene，并把同样的字节交给窗口。 */
function saveScene() {
  // ⚠ clearTick 必须随 scene 一起落盘，作为「清除世代」。
  //
  //   mtime 不可信：旧副本把旧 scene 写回时，mtime 是新的，看上去比
  //   clear.txt 还新，用它判断会把旧图当新图渲染 —— 实测 14:38 清除后
  //   14:55 旧图带着新 mtime 复活。
  //
  //   clearTick 是内容的一部分，写回旧 scene 时它会一起被写回旧值，
  //   画板只要比较 scene.clearTick < clear.txt 就能识别陈旧内容，
  //   无条件当空画布渲染。这是「清除不可逆」在文件层的落地。
  const body = JSON.stringify({ ...scene, revision, clearTick: lastClear }, null, 2) + '\n'
  writing = writing.then(() => writeAtomic(sceneFile(), body)).catch(() => {})
  return writing
}

/** 窗口那边已经知道用户画了什么。 */
async function readUser() {
  const empty = { revision: 0, strokes: [], texts: [], hidden: [], erasedBoxes: [] }
  const raw = await readFileOrNull(userFile())
  if (raw === null) return empty
  try {
    const parsed = JSON.parse(raw)
    return {
      revision: Number.isFinite(parsed?.revision) ? parsed.revision : 0,
      strokes: Array.isArray(parsed?.strokes) ? parsed.strokes : [],
      texts: Array.isArray(parsed?.texts) ? parsed.texts : [],
      hidden: Array.isArray(parsed?.hidden) ? parsed.hidden : [],
      // 橡皮擦扫过的矩形 [x0,y0,x1,y1]。见 pruneByErase 的说明。
      erasedBoxes: Array.isArray(parsed?.erasedBoxes) ? parsed.erasedBoxes : [],
    }
  } catch {
    return empty
  }
}

/**
 * 给画板发一条命令，并等它回执。
 *
 * 命令格式：{ rev, draw?: items[], erase?: {rects}, mode? }
 * 画板做完会写回 { done: {rev, drew, wiped, pid} }。
 *
 * ⚠ 必须等回执：不等就只能拿「我发了什么」当结果报给调用方，
 *   那正是之前「返回 wiped 1、画面没变」的假成功。
 *   等不到就如实说「已发送，画板未确认」，不要假装成功。
 */
async function sendCommand(payload, timeoutMs = 1200) {
  lastRev = Math.max(Date.now(), lastRev + 1)
  const rev = lastRev
  const body = JSON.stringify({ rev, ...payload }, null, 2) + '\n'
  try {
    await writeAtomic(commandsFile(), body)
  } catch {
    return { ok: false, reason: 'write-failed' }
  }

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 60))
    const raw = await readFileOrNull(commandsFile())
    if (raw === null) continue
    try {
      const doc = JSON.parse(raw)
      if (doc?.done?.rev === rev) return { ok: true, ...doc.done }
    } catch { /* 正在被画板重写，下一轮再读 */ }
  }
  return { ok: false, reason: 'no-receipt' }
}

/**
 * 把用户擦掉的图元从宿主自己的 scene 里删掉。
 *
 * 窗口只是在自己的列表里隐藏，那份列表随进程消失：关掉画板再开，
 * 被擦掉的标记会因为 scene.json 还在而全部复活。所以宿主在启动窗口之前
 * 先把用户的 hidden id 折进 scene，标记才算真的没了。
 */
async function pruneErased() {
  const user = await readUser()
  if (user.hidden.length === 0) return
  const hidden = new Set(user.hidden)
  const kept = scene.layers.filter((item) => !hidden.has(item.id))
  if (kept.length === scene.layers.length) return
  scene = { ...scene, layers: kept }
  revision += 1
  await saveScene()
}

/**
 * 用户用橡皮擦擦掉的区域，要把相交的 agent 图元也从 scene 里删掉。
 *
 * ⚠ 这是「橡皮擦擦了、agent 下次一画旧痕迹又出现」的根因。
 *
 *   橡皮擦是纯像素操作（board.py 的 on_erase）：它把指针底下的像素刷成
 *   背景色，擦完就结束了。它不知道底下压着哪个图元，也不碰 hidden。
 *   于是屏幕上是擦干净了，可 scene.json 里那些图元一个没少 ——
 *   agent 下次 draw 时 saveScene() 把整份 scene 写回去，画板重新渲染，
 *   被擦掉的痕迹就整批复活。
 *
 *   修法：橡皮擦把自己扫过的矩形写进 user.json 的 erasedBoxes，
 *   宿主在这里按「区域相交」删掉对应的图元。用相交判而不是 id：
 *   橡皮擦本来就不知道 id，只知道自己擦过哪块地方。
 */
async function pruneByErase() {
  const user = await readUser()
  if (user.erasedBoxes.length === 0) return

  const boxes = user.erasedBoxes
    .filter((b) => Array.isArray(b) && b.length >= 4)
    .map((b) => [Number(b[0]), Number(b[1]), Number(b[2]), Number(b[3])])
    .filter((b) => b.every((v) => Number.isFinite(v)))
  if (boxes.length === 0) return

  let touched = 0
  const doomed = new Set()
  for (const [x0, y0, x1, y1] of boxes) {
    // ⚠ 一个擦除框只删**一笔**，而且是「被压得最实在」的那一笔。
    //
    //   以前是「所有相交的都删」。agent 画的东西通常聚在同一片区域
    //   （一个三角形 + 几条标注 + 箭头），橡皮擦扫一下就全命中 ——
    //   用户看到的是「一擦，agent 画的全都消失」，实测一次擦除能让
    //   scene 从 N 层直接掉到 0 层。
    //
    //   现在按包围盒面积挑最小的命中项：小标注优先于大图形，擦一下
    //   最多去掉一笔，符合「橡皮擦碰到什么就擦掉什么」的直觉。
    const hits = scene.layers
      .filter((item) => !doomed.has(item.id) && itemHitsBox(item, x0, y0, x1, y1))
      .map((item) => ({ item, area: boxAreaOf(item) }))
      .sort((a, b) => a.area - b.area)
    if (hits.length > 0) {
      doomed.add(hits[0].item.id)
      touched += 1
    }
  }
  if (touched === 0) {
    // 没擦到任何 agent 图元（多半擦的是自己的笔迹），清掉这批记录即可。
    await clearErasedBoxes()
    return
  }
  const kept = scene.layers.filter((item) => !doomed.has(item.id))
  scene = { ...scene, layers: kept }
  revision += 1
  await saveScene()
  await clearErasedBoxes()
}

/** 图元包围盒的面积，用来在多个命中项里挑「最具体」的那个。 */
function boxAreaOf(item) {
  const box = boxOf(item)
  if (box === null) return Number.MAX_SAFE_INTEGER
  const w = Math.max(0, Number(box.w) || 0)
  const h = Math.max(0, Number(box.h) || 0)
  return w * h
}

/** 图元是否与某个屏幕矩形相交。 */
function itemHitsBox(item, x0, y0, x1, y1) {
  const l = Math.min(x0, x1)
  const r = Math.max(x0, x1)
  const t = Math.min(y0, y1)
  const b = Math.max(y0, y1)

  // path：任一顶点落在框内，或线段的包围盒与之相交
  if (Array.isArray(item.points) && item.points.length > 0) {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const p of item.points) {
      const px = Number(Array.isArray(p) ? p[0] : p?.x)
      const py = Number(Array.isArray(p) ? p[1] : p?.y)
      if (!Number.isFinite(px) || !Number.isFinite(py)) continue
      if (px < minX) minX = px
      if (py < minY) minY = py
      if (px > maxX) maxX = px
      if (py > maxY) maxY = py
    }
    if (!Number.isFinite(minX)) return false
    return minX <= r && maxX >= l && minY <= b && maxY >= t
  }

  // arrow：x1,y1 → x2,y2
  if (Number.isFinite(item.x1) && Number.isFinite(item.y1)
      && Number.isFinite(item.x2) && Number.isFinite(item.y2)) {
    const minX = Math.min(item.x1, item.x2)
    const maxX = Math.max(item.x1, item.x2)
    const minY = Math.min(item.y1, item.y2)
    const maxY = Math.max(item.y1, item.y2)
    return minX <= r && maxX >= l && minY <= b && maxY >= t
  }

  // rect / ellipse / text / image：x,y,w,h
  const ix = Number(item.x)
  const iy = Number(item.y)
  const iw = Number(item.w)
  const ih = Number(item.h)
  if ([ix, iy, iw, ih].every((v) => Number.isFinite(v))) {
    return ix <= r && ix + iw >= l && iy <= b && iy + ih >= t
  }

  // 拿不到几何信息：保守地不删，宁可留着也别误伤。
  return false
}

/** 消费掉 erasedBoxes，免得同一批记录反复删。 */
async function clearErasedBoxes() {
  const raw = await readFileOrNull(userFile())
  if (raw === null) return
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed?.erasedBoxes) || parsed.erasedBoxes.length === 0) return
    parsed.erasedBoxes = []
    await writeAtomic(userFile(), JSON.stringify(parsed, null, 2) + '\n')
  } catch { /* 读坏了就不动它 */ }
}

// ── 心跳与监视器 ──────────────────────────────────────────────────────────────

const HEARTBEAT_MS = 1000

/**
 * 心跳：画板靠 alive.txt 判断宿主还活着。
 *
 * ⚠ 必须**持续**写。画板里 ALIVE_STALE_MS = 15000，15 秒没刷新就判定宿主没了
 * 并自杀。注意与 bef index.js 里 startHostHeartbeat 写的是同一个文件 ——
 * 两边都在写，内容都是时间戳，画板只关心「新鲜」，不冲突。
 */
function startHeartbeat() {
  if (heartbeat !== null) return
  const beat = () => { void writeAtomic(aliveFile(), String(Date.now())).catch(() => {}) }
  beat()
  heartbeat = setInterval(beat, HEARTBEAT_MS)
  if (typeof heartbeat.unref === 'function') heartbeat.unref()
}

function stopHeartbeat() {
  if (heartbeat === null) return
  clearInterval(heartbeat)
  heartbeat = null
}

/**
 * 用户的「一键清除」也必须清掉 agent 的标记，而 agent 的标记归宿主所有：
 * 窗口只能通知事情发生了。
 */
function startClearWatcher() {
  if (watcher !== null) return
  watcher = setInterval(async () => {
    const raw = await readFileOrNull(clearFile())
    if (raw === null) return
    const tick = Number.parseInt(raw.trim(), 10)
    if (!Number.isInteger(tick) || tick <= lastClear) return
    lastClear = tick
    scene = { ...scene, layers: [] }
    revision += 1
    await saveScene()
    // 窗口已经丢掉了它自己的标记；把它的记录也清掉，免得之后擦除去删不存在的 id。
    await rm(userFile(), { force: true }).catch(() => {})
  }, 700)
  if (typeof watcher.unref === 'function') watcher.unref()
}

function stopClearWatcher() {
  if (watcher === null) return
  clearInterval(watcher)
  watcher = null
}

/**
 * 让宿主的 scene 持续剔除用户擦掉的标记。
 *
 * pruneErased 只在每次启动前跑，长期开着的画板会把擦掉的标记一直留在
 * scene.json 里直到下次重启。这里盯窗口自己的记录，让文件和用户看到的一致，
 * agent 读 scene 时也不会拿到已经不存在的标记。
 */
function startEraseWatcher() {
  if (eraseWatcher !== null) return
  let lastHidden = ''
  eraseWatcher = setInterval(async () => {
    const user = await readUser()

    // ① 用户删掉的图元（按 id）—— 老的 hidden 通道。
    const key = user.hidden.join(',')
    if (key !== lastHidden) {
      lastHidden = key
      if (user.hidden.length > 0) await pruneErased()
    }

    // ② 像素落笔之后，用户擦除**不需要同步**。
    //
    //   橡皮擦直接把 ink_layer 上那块像素刷成透明（board.py 的 erase_pixels
    //   写的就是 ink_draw），擦完就是擦完，宿主这里没有列表要跟着改。
    //   以前这里要 pruneByErase 去删「相交的图元」，那是图元模型才有的问题；
    //   而且它按包围盒判，一擦就删一串 —— 正是「一擦全没」的来源。
  }, 900)
  if (typeof eraseWatcher.unref === 'function') eraseWatcher.unref()
}

function stopEraseWatcher() {
  if (eraseWatcher === null) return
  clearInterval(eraseWatcher)
  eraseWatcher = null
}

// ── 窗口存在性 ────────────────────────────────────────────────────────────────

async function publishedPid() {
  const raw = await readFileOrNull(windowFile())
  if (raw === null) return 0
  const pid = Number.parseInt(raw.trim(), 10)
  return Number.isInteger(pid) && pid > 0 ? pid : 0
}

function alivePid(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * 画板是否真的在屏幕上。
 *
 * 只看内存里的 status 不算证据：窗口可能在两次 tick 之间死掉（重载、崩溃、
 * 一次失效的启动），留下 status: 'running' 指向空气 —— 读起来像「画好了」，
 * 桌面却是空的。所以窗口自己发布的 pid 文件才是权威，pid 一死就带走陈旧状态。
 */
async function overlayRunning() {
  const pid = await publishedPid()
  if (pid <= 0) {
    if (overlay.status === 'running') overlay = { status: 'stopped', pid: 0, error: '' }
    return false
  }
  if (!alivePid(pid)) {
    await rm(windowFile(), { force: true }).catch(() => {})
    overlay = { status: 'stopped', pid: 0, error: '' }
    return false
  }
  if (overlay.status !== 'running' || overlay.pid !== pid) overlay = { status: 'running', pid, error: '' }
  return true
}

/**
 * 确保画板存在，没有就拉起来。
 *
 * 每条碰 scene 的路径都先调它：画进一个没人监看的文件看起来像成功，
 * 用户却什么也看不到。
 */
async function ensureOverlay() {
  if (await overlayRunning()) return true
  await startOverlay()
  return await overlayRunning()
}

// ── 启动 / 停止画板 ───────────────────────────────────────────────────────────

const START_MS = 20000
const START_POLL_MS = 200

/**
 * 一次看门狗检查：该跑却没跑就拉回来。
 *
 * 从 interval 里拆出来是为了能直接调用 —— 值得验证的是这个决策本身，
 * 而 interval 回调没法直接调。
 */
async function overlayWatchdogTick() {
  if (!overlayWanted) return 'not-wanted'
  if (overlay.status === 'starting') return 'starting'
  if (await overlayRunning()) {
    overlayFailures = 0
    return 'healthy'
  }
  const wait = Math.min(60, 5 * (overlayFailures + 1))
  if (overlayFailures > 0 && Date.now() - (overlay.lastTryAt ?? 0) < wait * 1000) {
    return 'backoff'
  }
  overlayFailures += 1
  const now = Date.now()
  overlay = { ...overlay, lastTryAt: now }
  try {
    await startOverlay()
  } catch { /* 通过 overlay.status 上报 */ }
  return 'restarted'
}

function startOverlayWatchdog() {
  if (overlayWatchdog !== null) return
  overlayWatchdog = setInterval(() => { void overlayWatchdogTick() }, 5000)
  if (typeof overlayWatchdog.unref === 'function') overlayWatchdog.unref()
}

function stopOverlayWatchdog() {
  if (overlayWatchdog === null) return
  clearInterval(overlayWatchdog)
  overlayWatchdog = null
}

/** 画窗口吐给界面的标签，和 main.js 的 boardLabelsFile 是同一份。 */
function boardLabels() {
  return {
    pencil: '拿铅笔',
    call: '呼唤 agent',
    clear: '一键清除',
    exitDraw: '退出作画',
    quit: '退出',
    trayTitle: "User's Pencil",
    widthSuffix: 'px',
    islandThinking: '思考中',
    islandTool: '调用',
    islandRead: '读取',
    islandStop: '停止 agent',
    ball: '神笔鲸良：左键开始绘制，右键菜单',
    textBox: '文本框',
    selectText: '选择文字',
    editText: '编辑文字',
    deleteText: '删除',
  }
}

/** 拉画画板窗口（tools/board.py），串行化，避免并发拉起两个。 */
function startOverlay() {
  overlayWork = overlayWork.then(async () => {
    if (await overlayRunning()) return
    if (process.platform !== 'win32') {
      overlay = { status: 'error', pid: 0, error: 'unsupported-platform' }
      return
    }
    overlay = { status: 'starting', pid: 0, error: '' }
    await mkdir(dir(), { recursive: true })
    // 像素模型：画布就是 ink.png 快照，重开画板时由画板自己读回来。
    // 宿主这边没有「擦除记录要补删」这回事了。

    // 画板脚本在插件里，缺了就是安装坏了 —— 别花 20 秒等超时。
    const boardScript = join(HERE, 'tools', 'board.py')
    if (!existsSync(boardScript)) {
      overlay = { status: 'error', pid: 0, error: 'tools/board.py missing' }
      return
    }
    const pythonw = pythonwExe()
    if (pythonw === undefined) {
      // 不当作失败：插件只带代码，Python 环境要装。说「出错」会让用户以为坏了。
      overlay = {
        status: 'error',
        pid: 0,
        error: 'deps-missing',
        hint: '需要一个带 tkinter 的 Python：设置 BEF_PYTHON / BEF_PYTHONW',
      }
      return
    }

    await writeAtomic(labelsFile(), JSON.stringify(boardLabels(), null, 2))
    // 拉起画板时写入的 scene 也必须带 clearTick，否则画板会把它当「无清除记录的旧内容」，
    // 在 clear 已发生的情况下判为陈旧而清空。
    await writeAtomic(sceneFile(), JSON.stringify({ ...scene, revision, clearTick: lastClear }, null, 2) + '\n')
    await rm(windowFile(), { force: true }).catch(() => {})
    startHeartbeat()
    startClearWatcher()
    startEraseWatcher()

    // ⚠ pythonw.exe，不是 python.exe：python.exe 是控制台子程序，Windows 会给它
    //   一个控制台窗口，任务栏上就多一个按钮。pythonw 完全没有控制台。
    const launcher = spawn(pythonw, [
      boardScript,
      '--scene', sceneFile(),
      '--users', userFile(),
      '--alive', aliveFile(),
      '--window', windowFile(),
      '--commands', commandsFile(),
      '--clear-signal', clearFile(),
      '--labels', labelsFile(),
      '--status', statusFile(),
      '--stop-signal', stopFile(),
      '--log', boardLogFile(),
    ], { windowsHide: true, stdio: 'ignore', detached: true })
    launcher.once('error', (error) => {
      stopHeartbeat()
      overlay = { status: 'error', pid: 0, error: String(error?.message ?? error) }
    })
    launcher.unref()

    const deadline = Date.now() + START_MS
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, START_POLL_MS))
      const pid = await publishedPid()
      if (pid > 0) {
        // 等了一轮才拿到 pid，但要求进程真的活着
        await new Promise((resolve) => setTimeout(resolve, 200))
        if (alivePid(pid)) {
          overlay = { status: 'running', pid, error: '' }
          overlayWanted = true
          overlayFailures = 0
          return
        }
      }
    }
    stopHeartbeat()
    overlay = { status: 'error', pid: 0, error: 'start-timeout' }
  }).catch((error) => {
    stopHeartbeat()
    overlay = { status: 'error', pid: 0, error: String(error?.message ?? error) }
  })
  return overlayWork.then(() => overlay)
}

function stopOverlay() {
  // 用户主动要求。看门狗不许撤销它。
  overlayWanted = false
  overlayFailures = 0
  overlayWork = overlayWork.then(async () => {
    stopHeartbeat()
    stopClearWatcher()
    stopEraseWatcher()
    const pid = overlay.pid > 0 ? overlay.pid : await publishedPid()
    const deadline = Date.now() + 4000
    while (Date.now() < deadline) {
      if (pid <= 0 || !alivePid(pid)) break
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    if (pid > 0 && alivePid(pid)) {
      try { process.kill(pid) } catch { /* 已经不在了 */ }
    }
    overlay = { status: 'stopped', pid: 0, error: '' }
    await rm(aliveFile(), { force: true }).catch(() => {})
    await rm(windowFile(), { force: true }).catch(() => {})
  }).catch(() => {})
  return overlayWork.then(() => overlay)
}

function overlayView() {
  return { status: overlay.status, error: overlay.error, pid: overlay.pid, revision }
}

// ── 屏幕尺寸 ──────────────────────────────────────────────────────────────────

/**
 * 桌面尺寸与截屏，都由 tools/screen.py 量出。
 *
 * 它在读任何东西之前先声明 DPI 感知。非感知进程在 125% 缩放的 1920x1080 屏上
 * 会看到 1536x864 的桌面，从那里得到的每个坐标都差一个缩放系数。问 OS
 * 才能在任何显示器任何缩放下都正确，而不是假设某台机器的数字。
 */
function screenScript() {
  return join(HERE, 'tools', 'screen.py')
}

/** 桌面的物理像素：{w,h,x,y}，读不到就 null。 */
function probeScreen() {
  try {
    const out = execFileSync(pythonExe(), [
      screenScript(), '--mode', 'size',
    ], { encoding: 'utf8', windowsHide: true, timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] })
    const line = out.trim().split(/\r?\n/u).filter((l) => l.trim() !== '').pop() ?? ''
    const match = /^(\d+)x(\d+)@(-?\d+),(-?\d+)$/u.exec(line)
    if (match === null) return null
    const w = Number(match[1])
    const h = Number(match[2])
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
    return { w, h, x: Number(match[3]), y: Number(match[4]) }
  } catch {
    return null
  }
}

/**
 * 缓存的桌面尺寸。
 *
 * 探测要起一个进程，所以答案保留到插件结束。失败的探测不缓存：
 * 下次调用重试，而不是报一个从没发生过的永久失败。
 */
let screenCache = null
function screenSize() {
  if (screenCache !== null) return screenCache
  screenCache = probeScreen()
  return screenCache
}

// ── annotate ──────────────────────────────────────────────────────────────────

/**
 * 把标记合成到一张图上，写出新的 PNG。
 *
 * 由 tools/annotate.py 干活（Pillow），源文件永远不动。规格走文件而不是
 * stdin，因为管道是非 ASCII 文本的错误通道。
 */
async function annotate(source, items, output, unit) {
  const spec = JSON.stringify({ source, output, unit: unit === 'window' ? 'window' : 'screen', items }, null, 2)
  const specFile = join(dir(), `annotate-${process.pid}-${Date.now()}.json`)
  await writeAtomic(specFile, spec)
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(pythonExe(), [
        join(HERE, 'tools', 'annotate.py'), '--spec', specFile,
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* 已经没了 */ }
        reject(new Error('annotate timed out'))
      }, 60000)
      child.stdout.on('data', (d) => { out += d })
      child.stderr.on('data', (d) => { err += d })
      child.once('error', (error) => { clearTimeout(timer); reject(error) })
      child.once('exit', (code) => {
        clearTimeout(timer)
        if (code === 0) resolve(out.trim())
        else reject(new Error((err || out || `annotate exited ${code}`).slice(0, 600)))
      })
    })
  } finally {
    await rm(specFile, { force: true }).catch(() => {})
  }
}

// ── 用户画板上的文字 ──────────────────────────────────────────────────────────

function userTextBoxes(board) {
  const texts = Array.isArray(board?.texts) ? board.texts : []
  const boxes = []
  for (const entry of texts) {
    const text = typeof entry?.text === 'string' ? entry.text.trim() : ''
    if (text === '') continue
    boxes.push({
      id: typeof entry?.id === 'string' ? entry.id : '',
      text,
      x: Number.isFinite(entry?.x) ? entry.x : 0,
      y: Number.isFinite(entry?.y) ? entry.y : 0,
    })
  }
  return boxes.map((box, index) => ({ ...box, seq: index + 1 }))
}

// ── 工具定义 ──────────────────────────────────────────────────────────────────

const TOOL_DESCRIPTION = [
  '在桌面那块透明画板上画东西。action: draw 追加图形、erase 擦掉、scene 读现状、',
  'annotate 在图片上标注。',
  '',
  '⚠ 画板是常驻的交互画布，由用户在设置面板里开关。你没有关闭画板的操作 ——',
  '  画完就留着，桌面上的内容是交互的成果之一，不要擦掉、更不要关闭窗口。',
  '  erase 只在你自己刚画的这版确实画不下、需要腾地方时才用，不要清掉用户或上一轮的图。',
  '',
  '坐标单位默认 screen（桌面物理像素），与截图上量到的一致；不做任何缩放换算。',
  '图形类型：rect/ellipse/path/arrow/text/image/pixels，各自的坐标字段见 items。',
].join('')

/**
 * 注册 pencil 工具。
 * @param ctx - 调用方的作用域（含 tools 服务）。
 * @param registry - tools 注册表。
 */
export function registerPencilTool(ctx, registry) {
  if (registry === undefined || typeof registry.register !== 'function') return

  ctx.effect(() => registry.register({
    name: 'pencil',
    description: TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['draw', 'erase', 'scene', 'annotate'],
          description: 'draw 追加图形 / erase 擦掉 / scene 读现状 / annotate 在图片上标注。'
            + '没有 overlay —— 画板的开关由用户在设置面板控制，不开放给 agent。',
        },
        items: {
          type: 'array',
          description: 'Primitives to append (draw) or to stamp onto an image (annotate).',
          items: { type: 'object', additionalProperties: true },
        },
        ids: {
          type: 'array',
          description: '按图元擦：这些 id 对应的整笔会被去掉（你知道要删哪一个时用它）。',
          items: { type: 'string' },
        },
        rects: {
          type: 'array',
          description: '按像素擦（橡皮擦）：只刷掉这些屏幕矩形盖住的那块像素，'
            + '不删图元。想擦掉一个圆的右半边，就传盖住右半边的矩形，左半边会留着。'
            + '格式 [{x,y,w,h}]。',
          items: { type: 'object', additionalProperties: true },
        },
        unit: {
          type: 'string',
          enum: ['screen', 'window'],
          description: 'Coordinate unit. Defaults to screen (desktop pixels).',
        },
        source: {
          type: 'string',
          description: 'For annotate: the image file to draw on.',
        },
        output: {
          type: 'string',
          description: 'For annotate: exact path to write. Defaults to the plugin\'s "Processed image" folder.',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          revision: { type: 'integer' },
          agentMarks: { type: 'integer' },
          userStrokes: { type: 'integer' },
          userTexts: { type: 'integer' },
          output: { type: 'string' },
          layers: { type: 'array', items: { type: 'object', additionalProperties: true } },
          strokes: { type: 'array', items: { type: 'object', additionalProperties: true } },
          texts: { type: 'array', items: { type: 'object', additionalProperties: true } },
          hidden: { type: 'array', items: { type: 'string' } },
          drawn: { type: 'array', items: { type: 'string' } },
          drawnCount: { type: 'integer' },
          dropped: { type: 'integer' },
          bounds: { type: 'array', items: { type: 'object', additionalProperties: true } },
          erased: { type: 'array', items: { type: 'string' } },
          erasedCount: { type: 'integer' },
          requested: { type: 'object', additionalProperties: true },
        },
      },
      render: (_args, value) => {
        if (value.output !== undefined && value.output !== '') {
          return [{ type: 'text', text: `pencil: wrote ${value.output}` }]
        }
        // 屏幕尺寸和实际落点必须进可读文本：只看到个数的模型发现不了自己的标记
        // 落到了错地方 —— 坐标错误就是这么活下来的。
        // 不提「窗口」「画板开关」这类概念：对 agent 来说只有「屏幕」和「画上去的内容」。
        const parts = [
          'pixel canvas',
          `${value.userStrokes} user stroke(s)`,
          `${value.userTexts ?? 0} user text(s)`,
        ]
        if (value.screen !== undefined && value.screen !== null) {
          parts.push(`screen ${value.screen.w}x${value.screen.h}`)
        }
        if (value.drawnCount !== undefined) {
          parts.push(`drew ${value.drawnCount}: ${(value.drawn ?? []).join(', ')}${value.dropped > 0 ? ` (${value.dropped} dropped)` : ''}`)
        }
        if (Array.isArray(value.bounds) && value.bounds.length > 0) {
          const boxes = value.bounds
            .slice(0, 8)
            .map((b) => `${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.w)}x${Math.round(b.h)}`)
          parts.push(`landed at ${boxes.join(' | ')}${value.bounds.length > 8 ? ` (+${value.bounds.length - 8} more)` : ''}`)
        }
        // erasedCount 是**真的**删掉了几个图元（scene.layers 实际少了几个）。
        // 不再有 pixelsCount —— 那个数原来只是「你传了几个矩形」，
        // 画板收没收到、擦没擦成一概不知，于是永远报成功。
        // 测试报告 BUG-15 的「假成功」就是它造成的，已经拆掉。
        if (value.erasedCount !== undefined) {
          parts.push(`erased ${value.erasedCount}${value.erasedCount > 0 ? `: ${(value.erased ?? []).join(', ')}` : ''}`)
        }
        return [{ type: 'text', text: `pencil: ${parts.join('; ')}.` }]
      },
    },
    async execute(args, exec) {
      await ready
      // 记住是谁调用的，托盘呼唤时就有个明确的目标会话。
      const caller = exec?.agent?.id
      if (typeof caller === 'string' && caller !== '') sessionId = caller
      const action = typeof args?.action === 'string' ? args.action : ''
      const summary = async () => {
        const user = await readUser()
        return {
          revision,
          agentMarks: scene.layers.length,
          userStrokes: user.strokes.length,
          userTexts: user.texts.length,
          // 每个 unit: "screen" 的坐标所处的坐标系。从 OS 读，换台显示器、
          // 换个缩放比例它自己会给出对应的答案。
          screen: screenSize(),
        }
      }

      if (action === 'scene') {
        const user = await readUser()
        return {
          ...(await summary()),
          unit: scene.unit,
          layers: scene.layers,
          // 用户画的和写的，与 scene 同一套单位。
          strokes: user.strokes.map((s) => ({ id: s.id, width: s.width, points: s.points })),
          // 按阅读顺序编号，和呼唤消息里用的是同一批编号。
          texts: userTextBoxes(user),
          hidden: user.hidden,
        }
      }

      // ⚠ overlay 早已从对外 schema 移除。这里保留分支只是防御：
      //   即便有人绕过 schema 硬传 action:"overlay"，也直接拒绝。
      //   画板的开关属于用户（设置面板），不是 agent 的能力。
      if (action === 'overlay') {
        throw new Error('pencil: 没有 overlay 操作；画板由用户在设置面板开关，agent 不需要也不能关闭它。')
      }

      if (action === 'annotate') {
        const source = typeof args?.source === 'string' ? args.source : ''
        if (source === '') throw new Error('annotate needs `source` (an image file path)')
        // 坐标原样使用，不做任何缩放（理由同 draw）。
        const items = (Array.isArray(args?.items) ? args.items : [])
          .map(sanitizeItem)
          .filter(Boolean)
        if (items.length === 0) throw new Error('annotate needs at least one drawable primitive in `items`')
        const output = resolveOutputPath(source, args?.output)
        const written = await annotate(source, items, output, args?.unit)
        return { ...(await summary()), output: written }
      }

      if (action === 'erase') {
        const ids = Array.isArray(args?.ids) ? args.ids.map(String) : []
        const rects = (Array.isArray(args?.rects) ? args.rects : [])
          .map((r) => ({
            x: bnum(r?.x, -1e6, 1e6),
            y: bnum(r?.y, -1e6, 1e6),
            w: bnum(r?.w ?? r?.width, 0, 1e6),
            h: bnum(r?.h ?? r?.height, 0, 1e6),
          }))
          .filter((r) => r.x !== undefined && r.y !== undefined && r.w !== undefined && r.h !== undefined)
        if (ids.length === 0 && rects.length === 0) throw new Error('erase needs `ids` or `rects`')

        // 像素擦除：rects 就是「把这块地方的像素刷掉」。
        //
        // ⚠ ids 不再支持。像素没有身份，画板不知道哪几个像素属于哪一笔，
        //   所以「按 id 擦一笔」在像素模型里没有意义。想知道该擦哪块，
        //   用 look screen 看一眼再给矩形。
        if (rects.length === 0) {
          throw new Error('erase 需要 rects（屏幕坐标矩形）。像素落笔后没有「按 id 擦一笔」，'
            + '请用 rects 指定要擦掉的区域。')
        }

        const res = await sendCommand({ erase: { rects } })
        if (!res.ok) {
          return toLosslessJson({
            ...(await summary()),
            erasedCount: 0,
            applied: false,
            reason: res.reason === 'no-receipt'
              ? '命令已写到 commands.json，但画板没有回执 —— 画板可能没在运行。去看一眼屏幕再决定。'
              : '写命令失败。',
          })
        }
        return toLosslessJson({
          ...(await summary()),
          erasedCount: Number(res.wiped) || 0,
          applied: true,
          requested: { rects },
        })
      }

      if (action !== 'draw') throw new Error(`unknown pencil action ${JSON.stringify(action)}`)

      const raw = Array.isArray(args?.items) ? args.items : []
      // 坐标一律**不缩放**，原样交给画板。
      //
      // ⚠ new1 上这里曾经有一套换算：调用方申报「我那张图多大」，程序按真实
      //   屏幕比例乘系数。那是在猜别人的压缩比。网格是拿原图像素画的，
      //   读到的数字就是真实屏幕坐标，再乘一次只会让它偏掉 ——
      //   读数 1225 乘 1.25 变 1531，整体偏 25%，正是用户反复看到的
      //   「标了但位置不对」。拿到什么坐标就画什么坐标。
      const added = raw.map(sanitizeItem).filter((item) => item !== null)
      if (added.length === 0) throw new Error('draw needs at least one drawable primitive in `items`')

      // 先把画板拉起来，再下笔 —— 没有活着的窗口，画了也看不见。
      await ensureOverlay()

      // ⚠ 像素落笔：把这一批图元发给画板，让它直接画进画布像素。
      //
      //   不在宿主这边累积 scene.layers。以前存着列表，就是为了「重呈时
      //   按列表重画」；像素模型不需要重画 —— 画布自己就是真相，
      //   快照存 ink.png。少一份列表，就少一类「擦掉了又被重画回来」的 bug。
      const res = await sendCommand({ draw: added, unit: args?.unit })
      const ok = res.ok === true
      const drewCount = ok ? (Number(res.drew) || 0) : 0

      // scene.json 只留元信息，layers 永远为空：它不再是绘制依据。
      // 保留这个文件是因为 /state、scene 动作、外部脚本还在读它。
      scene = { ...scene, enabled: true, layers: [], unit: scene.unit }
      revision += 1
      await saveScene()

      const bounds = added.map((item) => boxOf(item)).filter((b) => b !== null)
      const result = {
        ...(await summary()),
        drawn: ok ? added.map((item) => item.id) : [],
        drawnCount: drewCount,
        dropped: ok ? added.length - drewCount : added.length,
        applied: ok,
        bounds,
      }
      if (!ok) {
        result.reason = res.reason === 'no-receipt'
          ? '命令已写出，但画板没有回执（画板可能没在运行）'
          : '写命令失败'
      }
      // ⚠ 必须往返一次 JSON。
      //
      //   工具返回值要能「无损」过一遍 JSON：带 undefined、NaN、Infinity
      //   都会让上层报 `returned invalid output: value is not lossless JSON`，
      //   整个调用直接失败。上一版这里写了 `reason: ok ? undefined : ...`，
      //   于是**每一次 draw 都失败**（session 4ff42eba 里连续 8 次），
      //   agent 连一个圆都画不出来，最后跑去翻插件源码。
      return toLosslessJson(result)
    },
  }), 'whale-pencil: pencil tool')
}

// ── 生命周期 ──────────────────────────────────────────────────────────────────

/**
 * 启动画板侧：读回 scene、挂上看门狗。
 *
 * 注意这里**不**自动拉起画板窗口 —— bef 的画板由 Electron 菜单 / 设置面板
 * 决定何时要，pencil 的 draw 也会按需拉起（ensureOverlay）。
 */
export function applyPencil(_ctx) {
  ready = (async () => {
    const clearRaw = await readFileOrNull(clearFile())
    let clearTick = 0
    if (clearRaw !== null) {
      const tick = Number.parseInt(clearRaw.trim(), 10)
      if (Number.isInteger(tick)) clearTick = tick
    }
    // ⚠ lastClear 必须先赋值。下面判陈旧若命中会调 saveScene()，
    //   而 saveScene 写的是 `clearTick: lastClear` —— 顺序反了会把旧世代
    //   又写回去，等于修了个寂寞。
    if (clearTick > 0) lastClear = clearTick

    const raw = await readFileOrNull(sceneFile())
    if (raw !== null) {
      try {
        // ⚠ 清除之后的旧 scene 必须丢弃，不能读回来 —— 这是「用户清了屏，
        //   下一轮 agent 一画，旧图瞬间全跳出来」的根因。
        //
        //   ⚠⚠ 判据必须是 scene 内容里的 clearTick（清除世代），不能用 mtime。
        //   实测两次踩同一个坑：
        //     · 第一次用 mtime：旧副本写回旧图时 mtime 被刷成新时间，
        //       比 clear.txt 还新，旧图被当成新图渲染。
        //     · 这次也是 mtime：用户 11/20 01:47 清除，而 scene.json 因为
        //       后续 draw 被写到 01:52（mtime 更新），里面却还压着 11/19 的
        //       旧图元 a1/a2 —— mtime 比 clear 新，判不出来。
        //
        //   clearTick 存在于 scene 内容里，写回旧 scene 时会带旧值，
        //   只要它的世代码旧于 clear.txt，这份 scene 一定是清除前留下的。
        const parsed = JSON.parse(raw)
        const sceneTick = Number(parsed?.clearTick ?? 0)
        const sceneIsStale = clearTick > 0 && sceneTick < clearTick

        if (sceneIsStale) {
          scene = structuredClone(EMPTY_SCENE)
          revision = 1
          // 直接把清理落盘（带新的 clearTick），免得每次启动都要再判断一遍。
          await saveScene()
        } else {
          scene = {
            enabled: parsed?.enabled === true,
            unit: parsed?.unit === 'window' ? 'window' : 'screen',
            layers: Array.isArray(parsed?.layers)
              ? parsed.layers.map((item, index) => sanitizeItem(item, index)).filter(Boolean)
              : [],
          }
          revision = Number.isFinite(parsed?.revision) ? parsed.revision : 1
        }
      } catch {
        scene = structuredClone(EMPTY_SCENE)
      }
    }
    // 本进程启动之前发生过的清除不能重放。（lastClear 已在上面赋值）
  })()
  startOverlayWatchdog()
}

/**
 * 插件卸载 / DSH 关闭时收尾：**把画板进程也一起结束掉**。
 *
 * 画板跨对话存活是对的（它是常驻画布），但 DSH / 插件关闭时必须跟着关。
 * 以前这里只停定时器不杀进程，于是 DSH 关了画板还压在桌面上。
 */
export async function stopPencil() {
  stopOverlayWatchdog()
  stopHeartbeat()
  stopClearWatcher()
  stopEraseWatcher()
  // 真的把画板窗口收掉（stopOverlay 会 kill 进程、删 alive/window 信号文件）
  try { await stopOverlay() } catch { /* 已经没了就算了 */ }
}

/**
 * 供面板 / 其它模块查询画板状态。
 *
 * ⚠ 必须 async 且先刷新一次存活状态。
 *
 *   以前这里是同步返回内存里的 overlayView()，于是两个进程看到的不一样：
 *   画板是 A 进程（DSH 宿主）拉起来的，B 进程（比如测试脚本、或宿主重启后
 *   的新实例）读到的 overlay.status 还是初始的 'stopped'，可 window.txt
 *   里明明写着一个活着的 pid。面板就显示「已停止」，而桌面上画板好端端开着。
 *
 *   overlayRunning() 本来就是拿 window.txt 的 pid 去验活的，让它先跑一遍，
 *   状态就与磁盘事实一致了。
 */
export async function pencilStatus() {
  const running = await overlayRunning()
  return {
    ...overlayView(),
    // overlayRunning() 已经把 running/stopped 落进 overlay，这里再兜一次底。
    status: running ? 'running' : overlay.status,
    wanted: overlayWanted,
    agentMarks: scene.layers.length,
    unit: scene.unit,
    lastCaller: sessionId,
  }
}

/**
 * 面板上那个开关：拉起 / 收掉画板窗口。
 *
 * 每次调用都先刷新一次真实存活状态再动手，因为面板每 1.5 秒轮询 /state，
 * 而画板可能自己死了 —— 拿内存里的旧 status 去判断「该开还是该关」会
 * 在「显示运行中、实际已死」时按错方向。
 */
export async function setOverlayWanted(want) {
  await overlayRunning()
  if (want) {
    overlayWanted = true
    await startOverlay()
  } else {
    overlayWanted = false   // 用户主动关画板：鲸鱼看门狗据此不复活
    // stopOverlay 用 overlay.pid 或 window.txt 的 pid 去 kill；先刷新一次，
    // 免得它拿着一份自己不认识的 pid 空转。
    await overlayRunning()
    await stopOverlay()
  }
  return await pencilStatus()
}

/** 把用户文字折成 [涂鸦] 块，供 summon 投递复用。 */
export function userTextOfBoard(board) {
  const boxes = userTextBoxes(board)
  // ⚠ 没有文本框也必须带上 [涂鸦]：呼唤本身就是请求，字有没有写是次要的。
  if (boxes.length === 0) return '[涂鸦]'
  return `[涂鸦]\n${boxes.map((box) => box.text).join('\n')}`
}

/** 追加一行呼唤决策留痕（供排查「为什么发到这个会话」）。 */
export function writeTrace(trace) {
  try {
    appendFileSync(join(dir(), 'summon-trace.log'), JSON.stringify(trace) + '\n', 'utf8')
  } catch { /* 留痕失败不能影响投递 */ }
}