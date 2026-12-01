/**
 * DSH 涂鸦肥鱼 — 定位与历史工具。
 *
 *   find    读界面结构 / 裁拼图 / 给图叠坐标网格
 *   history  列出 / 删除单张 / 清空归档结果
 *
 * ⚠ 这里曾经挂着 OCR、YOLO 物体检测、UI 检测、差分分块四套像素通道，
 *   连同 tools/weights 里 1.9GB 权重。它们各自要一套互相冲突的环境
 *   （paddle 要 numpy<2、ultralytics 要新 torch），在这台机器上一次都没
 *   真正跑成过：OCR 报 np.sctypes 不存在、UI 检测报 c10.dll 初始化失败。
 *   全部删除。坐标只有两个来源：操作系统无障碍树，和带刻度的网格图。
 */
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runStructure } from './structure-host.js'
import { guardQuery } from './flow-guard.js'
import { resolvePython } from './deps.js'

// 模块目录：用 fileURLToPath，否则中文目录名会停在 %XX 编码态，
// 拼出来的 python.exe 路径根本不存在。
const HERE = dirname(fileURLToPath(import.meta.url))
const TOOLS_DIR = join(HERE, 'tools')

/**
 * 解释器解析 —— 统一由 deps.js 负责。
 * 顺序：只用插件自己的 runtime/python（解释器经 deps.js resolvePython；第三方库经 tools/loader.py 从 runtime/vendor 加载），绝不碰外部。
 */
const OCR_PY = resolvePython(false)

/** 数据根目录：与 index.js 保持一致，放在插件目录下的 data/。 */
function rootDir() {
  return join(HERE, 'data')
}

export function historyDir() {
  return join(rootDir(), 'history')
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

function runPython(script, args, timeoutMs = 180000) {
  // 一切跑在插件自带的解释器上，不碰机器上装了什么。
  const exe = OCR_PY
  return execFileSync(exe, [join(TOOLS_DIR, script), ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}


// ── find 工具 ───────────────────────────────────────────────────────────────
//
// 两条通道，都不跑检测模型：
//   window  读无障碍树，位置来自操作系统
//   tile    按编号裁拼图，认内容
//   grid    带四边刻度的图，读坐标
//
// ⚠ OCR / YOLO / 差分分块已经整个删掉（连同 tools/weights 里 1.9GB 权重）。
//   理由：它们各自要一套环境（paddle 要 numpy<2、ultralytics 要新 torch），
//   在这台机器上一直互相打架 —— OCR 报 np.sctypes 不存在、UI 检测报
//   c10.dll 初始化失败，一次都没真正跑成过。留着只是每次让我多绕一步。

const FIND_DESCRIPTION = [
  'DSH 涂鸦肥鱼 — 找 (find): 读界面结构，或者给图加坐标网格。没有 OCR、没有检测模型。',
  '',
  '本工具属于 **dsh-doodle-ufish** 插件（用户口中的「那个插件 / 涂鸦插件 / 肥鱼」）。',
  '同插件：structure（读树/裁拼图/刻度图）、mark（标注）、pencil（屏幕上画）。',
  '`tile` 就是本插件的拼图能力，不要为此另写脚本或去找别的插件。',
  '',
  'Methods:',
  '  window   【默认】读一个窗口的组件树，返回每个组件的位置和名字。不截图。',
  '           可按 query（名字含什么）/ role（Button、Image…）/ box（尺寸区间）筛。',
  '  tile     把上一步 tree 的若干编号裁成一张带编号的拼图，用来看内容是啥。',
  '  grid     给任意一张图叠坐标网格，刻度数字就是那张图自己的像素。',
  '',
  '为什么用 window：位置直接来自操作系统，精确到像素，窗口被挡住也准，',
  '而且只回文字坐标，比截图省得多。',
  '',
  '⚠ 结构只知道「这里有个 257x145 的框」，不知道框里画的是什么。',
  '   要辨认内容就用 tile 拼图看，然后回答「几号」—— 编号和坐标已经绑好。',
  '',
  '⚠ 窗口最小化时坐标不可用（系统不计算布局），会明确回报，先还原窗口。',
  '⚠ 树是现场读的：刚切到前台的窗口可能要等一两秒才建好，读到「只有十几个',
  '   组件、全是标题栏按钮」就是没建好，隔一下重读，不要据此断定「读不到」。',
].join('\n')

export function registerFindTool(ctx, registry) {
  ctx.effect(() => registry.register({
    name: 'find',
    description: FIND_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        method: {
          type: 'string',
          enum: ['window', 'tile', 'grid'],
          description: 'window = 读界面结构（默认，不截图）；tile = 把结构里的编号裁成拼图看；'
            + 'grid = 给一张图叠坐标网格。',
        },
        image: {
          type: 'string',
          description: 'grid 要的图片路径（用户发来的图，或 look 截的图）。'
            + 'window 和 tile 不需要图片。',
        },
        window: {
          type: 'string',
          description: 'window 用：窗口句柄或标题子串。留空取前台窗口。',
        },
        role: {
          type: 'string',
          description: 'window 用：组件类型过滤，如 Button / Image / Text / Hyperlink / Group。',
        },
        box: {
          type: 'string',
          description: 'window 用：尺寸区间 "minW,minH,maxW,maxH"，如 "200,100,300,200"。'
            + '同一版面卡片尺寸一致时，用它能一次滤掉导航栏和整页容器。',
        },
        bigOnly: {
          type: 'boolean',
          description: 'window 用：只留像一块内容的组件（>=120x80），滤掉图标和装饰。',
        },
        visibleOnly: {
          type: 'boolean',
          description: 'window 用：只留当前真正可见的组件（去掉后台标签页里的）。',
        },
        ids: {
          type: 'string',
          description: 'tile 用：上一步 window 结果的组件编号，逗号分隔，如 "1,3,5,11"。',
        },
        limit: {
          type: 'integer',
          description: 'window 用：最多返回多少条，默认 40。',
        },
        task: { type: 'string', description: 'Task workspace to write scratch output into.' },
        gridSize: { type: 'number', description: 'grid: 网格间距，单位是原图像素。默认 75。' },
      },
      required: ['method'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          method: { type: 'string' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          count: { type: 'integer' },
          matches: { type: 'array', items: { type: 'object', additionalProperties: true } },
          reason: { type: 'string' },
          detail: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value === undefined || value === null) return []
        if (value.ok === false) {
          return [{ type: 'text', text: `find: ${value.reason}${value.detail ? ` — ${value.detail}` : ''}` }]
        }

        // 结构通道：组件树。位置来自系统本身，不需要看图。
        if (value.method === 'window') {
          const rows = Array.isArray(value.matches) ? value.matches : []
          const head = `find(window): 「${String(value.window?.title ?? '?').slice(0, 36)}」`
            + ` 共 ${value.total ?? '?'} 个组件，命中 ${value.count}，返回 ${value.returned ?? rows.length}`
            + (value.truncated ? '（已截断）' : '')
          const lines = rows.map((m) => {
            const nm = m.text ? `  ${String(m.text).slice(0, 40)}` : ''
            return `  ${m.id}. ${String(m.label ?? '').padEnd(10)} (${m.x},${m.y})-(${m.x2},${m.y2})  ${m.w}x${m.h}${nm}`
          })
          return [{ type: 'text', text: `${head}\n${lines.join('\n')}` }]
        }

        // 结构通道：拼图。看完回答「几号」即可，编号和坐标已经绑好。
        if (value.method === 'tile') {
          return [{
            type: 'text',
            text: `find(tile): ${value.count} 格，${value.width}x${value.height}\n图: ${value.path}\n`
              + '用 read_image 看它，然后说出编号 —— 编号对应的矩形就是上一步 window 里那一行。',
          }]
        }

        // 坐标网格：给的是带刻度的图，刻度就是原图像素。
        if (value.method === 'grid') {
          const lines = [
            `find(grid): 原图 ${value.width}x${value.height}`,
            `网格间距 ${value.step} 原图像素`,
            `图: ${value.path}`,
            '四边刻度上的数字就是原图像素，直接读，不用换算。',
          ]
          return [{ type: 'text', text: lines.join('\n') }]
        }

        return [{ type: 'text', text: `find(${value.method}): 未知方法` }]
      },
    },
    async execute(args) {
      const method = String(args?.method ?? '')

      // ── 护栏：find 和 structure 是同一批查询通道的两扇门，必须一起拦 ──
      // 只拦 structure 不拦 find，模型发现 structure 被拒就会改走 find act，
      // 一步从「找结构」跳到全屏 OCR —— 闸门等于没关。
      const gate = guardQuery('find', method)
      if (gate.ok !== true) throw new Error(`find ${method} 被拒绝：${gate.reason}`)

      // ── 结构通道：不截图、不 OCR、不跑模型 ──
      // 位置直接来自操作系统无障碍树，精确到像素；只回文字坐标，很省。
      if (method === 'window') {
        const argv = ['tree']
        if (typeof args?.window === 'string' && args.window.trim() !== '') {
          argv.push('--window', args.window.trim())
        }
        const q = String(args?.query ?? '').trim()
        if (q !== '') argv.push('--query', q)
        if (typeof args?.role === 'string' && args.role.trim() !== '') {
          argv.push('--role', args.role.trim())
        }
        if (typeof args?.box === 'string' && args.box.trim() !== '') {
          argv.push('--box', args.box.trim())
        }
        if (args?.bigOnly === true) argv.push('--big-only')
        if (args?.visibleOnly === true) argv.push('--visible-only')
        const lim = Number.isFinite(args?.limit) ? Math.max(1, Math.min(400, args.limit)) : 40
        argv.push('--limit', String(lim))

        const doc = runStructure(argv)
        if (doc.ok !== true) throw new Error(`find window: ${doc.reason}`)
        return {
          ok: true,
          method,
          width: doc.window?.rect?.w ?? 0,
          height: doc.window?.rect?.h ?? 0,
          count: doc.matched ?? 0,
          matches: (doc.nodes ?? []).map((n) => ({
            id: n.id, x: n.rect.x, y: n.rect.y, w: n.rect.w, h: n.rect.h,
            x2: n.rect.x + n.rect.w, y2: n.rect.y + n.rect.h,
            label: n.role, text: n.name,
          })),
          window: doc.window,
          total: doc.total_nodes,
          returned: doc.returned,
          truncated: doc.truncated,
        }
      }

      if (method === 'tile') {
        const ids = String(args?.ids ?? '').trim()
        if (ids === '') throw new Error('find tile: 需要 ids，例如 "1,3,11"')
        const doc = runStructure(['tile', '--ids', ids], 180000)
        if (doc.ok !== true) throw new Error(`find tile: ${doc.reason}`)
        // structure.py 返回的是 `sheets`（数组），不是 `path` / `cells`。
        // 以前这里读 doc.path / doc.cells，两个都是 undefined，
        // 返回值里带 undefined 就无法序列化成 JSON ——
        // 工具报 `value is not lossless JSON`，整个 tile 通道不可用。
        const sheets = Array.isArray(doc.sheets) ? doc.sheets : []
        const first = sheets[0] ?? {}
        return {
          ok: true,
          method,
          width: first.width,
          height: first.height,
          count: sheets.reduce((n, s) => n + (Number(s?.cells) || 0), 0),
          matches: [],
          path: first.path,
          sheets: sheets.map((s) => ({
            path: s.path, width: s.width, height: s.height,
            cells: s.cells, ids: s.ids, index: s.index,
          })),
        }
      }

      const image = typeof args?.image === 'string' && args.image.trim() !== '' ? args.image.trim() : ''
      if (image === '') throw new Error('find grid: pass `image`')
      // ⚠ gridSize 不再给 75 这个默认值。
      //
      //   以前无论图多大都按 75px 铺 —— 1920 的图是 25 格（还行），
      //   392 的缩略图只有 5 格（用户原话：「格子太大，根本没法定位」）。
      //
      //   现在只有**显式给了正数**才固定像素格距；否则交给 grid_zoom.py
      //   按「显示像素恒定」自适应，任何图铺出来一格都是 56 屏幕像素。
      const gridSize = Number.isFinite(args?.gridSize) && Number(args.gridSize) > 0
        ? Number(args.gridSize)
        : null

      let bytes
      try {
        bytes = await readFile(image)
      } catch (error) {
        throw new Error(`find: cannot read ${image} — ${String(error?.message ?? error).slice(0, 160)}`)
      }
      const size = pngSize(bytes)
      if (size === null) throw new Error('find: only PNG pictures are supported here')

      if (method !== 'grid') {
        throw new Error(`find: unknown method ${JSON.stringify(method)}`)
      }

      const scratch = join(rootDir(), 'work', args?.task ?? 'loose', 'find')
      await mkdir(scratch, { recursive: true })
      const outPng = join(scratch, 'grid.png')
      // --exact：只禁**缩小**。runmark 要在这张图上按原图坐标画东西，
      // 底图被缩过就整体偏（1920→1600 是偏 17%，肉眼还看不出来）。
      // 但小图需要**放大**才看得清格线与刻度 —— grid_zoom.py 里
      // --exact 现在只拦缩小、放开放大，坐标仍按原图标。
      const gridArgs = ['grid', image, outPng, '--exact']
      if (gridSize !== null) gridArgs.push('--grid', String(gridSize))
      const out = runPython('grid_zoom.py', gridArgs, 240000)
      const scaled = /SCALE ([\d.]+)\s+STEP ([\d.]+)/u.exec(out)
      const crop = /CROP (\d+) (\d+) (\d+) (\d+)/u.exec(out)
      return {
        ok: true,
        method,
        width: size.w,
        height: size.h,
        path: outPng,
        crop: crop === null ? null : {
          x: Number(crop[1]), y: Number(crop[2]),
          w: Number(crop[3]), h: Number(crop[4]),
        },
        scale: scaled === null ? null : Number(scaled[1]),
        step: scaled === null ? null : Number(scaled[2]),
        count: 0,
        matches: [],
      }
    },
  }), 'dsh-companion: find tool')
}

// ── history 工具（列出 / 删单张 / 清空） ────────────────────────────────────

export async function listHistory() {
  const dir = historyDir()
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
  return { ok: true, dir, files }
}

export async function removeHistoryEntry(name) {
  const safe = String(name ?? '')
  if (safe === '' || safe.includes('/') || safe.includes(String.fromCharCode(92)) || safe.includes('..')) {
    throw new Error('history: bad name')
  }
  if (!safe.endsWith('.png')) throw new Error('history: not a png')
  await rm(join(historyDir(), safe), { force: true })
  return { ok: true, removed: safe }
}

export async function clearHistory() {
  const dir = historyDir()
  const entries = await readdir(dir).catch(() => [])
  let cleared = 0
  for (const name of entries) {
    if (!name.endsWith('.png')) continue
    await rm(join(dir, name), { force: true }).catch(() => {})
    cleared += 1
  }
  return { ok: true, cleared }
}
