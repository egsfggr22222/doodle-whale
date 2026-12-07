/**
 * look —— 看屏幕的工具（搬自 new1）。
 *
 * 设计：先读界面【结构】（Windows 无障碍树），读不到才截图。位置来自操作
 * 系统本身，所以窗口被别的窗口挡住也读得到，而且比截图省得多。
 *
 * 结构通道走 structure-host.js 的 runStructure（tools/structure.py）；
 * 像素通道走 tools/capture.py（截图引擎，支持整屏 / 单窗口 / 桌面）。
 */

import { execFileSync } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import { guardQuery } from './flow-guard.js'
import { runStructure } from './structure-host.js'
import { resolvePython } from './deps.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const CAPTURE_TIMEOUT_MS = 20000

/** 数据根目录：放在插件自己旁边，不是 ~/.dsh。 */
function rootDir() {
  return join(HERE, 'data')
}

function workDir(taskId) {
  return join(rootDir(), 'work', taskId)
}

/**
 * 屏幕截图的固定落点。
 *
 * ⚠ new1 上这里曾经每次 look 都新建 `<时间戳>-<序号>` 目录，截图堆在里面
 *   从不清理 —— 实测累积 20 个目录、20 张图、11MB。用户明确要求：截图只能
 *   更新，不能累加。所以固定写这一张，每次覆盖。
 */
function liveScreenPath() {
  return join(rootDir(), 'work', '_live', 'screen.png')
}

/** 解释器：统一由 deps.js 解析（插件自己的 runtime 优先）。 */
function pythonExe() {
  return resolvePython(false)
}

/** 读 PNG 头拿真实宽高（物理像素）。 */
function pngSize(bytes) {
  try {
    if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
      return { w: bytes.readUInt32BE(16), h: bytes.readUInt32BE(20) }
    }
  } catch { /* 不是 PNG */ }
  return null
}

/** 跑一次截图引擎，返回 { ok, frame, ... } 或 { ok:false, reason, detail }。 */
function runCapture(mode, options = {}) {
  const frame = join(tmpdir(), `companion-capture-${process.pid}-${Date.now()}.png`)
  const args = [
    join(HERE, 'tools', 'capture.py'),
    '--mode', mode,
    '--out', frame,
  ]
  if (options.hwnd !== undefined) args.push('--hwnd', String(options.hwnd))
  if (options.title !== undefined) args.push('--title', String(options.title))

  try {
    const out = execFileSync(pythonExe(), args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: CAPTURE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    const line = out.trim().split(/\r?\n/u).filter((l) => l.trim() !== '').pop() ?? ''
    return { ok: true, ...JSON.parse(line), frame }
  } catch (error) {
    const detail = String(error?.stderr ?? error?.message ?? error).slice(0, 400).trim()
    return { ok: false, reason: 'capture-failed', detail }
  }
}

const LOOK_DESCRIPTION = [
  '看屏幕 (look): 先读界面【结构】，读不到才截图。',
  '',
  '默认返回组件树，不是图片：每个组件带 role（它是什么）、name（它叫什么）、',
  'rect（精确矩形）。位置来自操作系统，不是从像素里认的，所以窗口被挡住也准，',
  '而且比截图省得多。',
  '',
  'Targets:',
  '  windows   这台电脑上有哪些窗口（含进程名）。先看这个，再决定读哪一个。',
  '  tree      某个窗口的组件树，默认全部节点、按屏幕位置排序。',
  '            **不要用 query 搜** —— 屏幕上真正可见的图标往往没有名字，',
  '            有名字的反而是隐藏层。靠「它跟谁并排、尺寸多大」来判断。',
  '  screen    截一张整屏（结构读不到时才用，例如自绘程序、真要看画面）。',
  '  window    截某个窗口的画面（同上）。',
  '  desktop   桌面壁纸和图标。',
  '  list      等同 windows。',
  '  info      屏幕真实尺寸。',
].join('\n')

/**
 * 注册 look 工具。
 * @param ctx - 调用方作用域。
 * @param registry - tools 注册表。
 */
export function registerLookTool(ctx, registry) {
  if (registry === undefined || typeof registry.register !== 'function') return
  ctx.effect(() => registry.register({
    name: 'look',
    description: LOOK_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['windows', 'tree', 'screen', 'window', 'desktop', 'list', 'info'],
          description: 'windows/tree 读结构（推荐）；screen/window/desktop 才截图。',
        },
        hwnd: { type: 'integer', description: 'window / tree 用：窗口句柄。' },
        title: { type: 'string', description: 'window / tree 用：窗口标题（精确优先，其次子串）。' },
        role: { type: 'string', description: 'tree 用：组件类型，如 Button / Image / Text / Hyperlink。' },
        bigOnly: { type: 'boolean', description: 'tree 用：只留像一块内容的组件（>=120x80）。注意：会把 38x38 这类图标滤掉。' },
        limit: { type: 'integer', description: 'tree 用：最多返回多少条。默认 0 = 全返回。' },
        task: { type: 'string', description: '截图时：继续已有的任务工作目录。' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          task: { type: 'string' },
          path: { type: 'string' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          screen: { type: 'object', additionalProperties: true },
          reason: { type: 'string' },
          detail: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value === undefined || value === null) return []
        if (value.ok === false) {
          return [{ type: 'text', text: `look: ${value.reason}${value.detail ? ` — ${value.detail}` : ''}` }]
        }

        if (value.structure === 'windows') {
          const wins = Array.isArray(value.windows) ? value.windows : []
          const lines = wins.map((w) => {
            const flag = w.iconic ? ' [最小化]' : ''
            const fg = w.foreground ? ' *前台' : ''
            const r = w.rect ? `(${w.rect.x},${w.rect.y}) ${w.rect.w}x${w.rect.h}` : '(no rect)'
            return `  #${w.hwnd}  ${w.process || '?'}  ${r}  ${String(w.title ?? '').slice(0, 38)}${fg}${flag}`
          })
          return [{
            type: 'text',
            text: `look: ${wins.length} 个窗口，屏幕 ${value.screen?.w}x${value.screen?.h}\n${lines.join('\n')}`,
          }]
        }

        if (value.structure === 'tree') {
          const nodes = Array.isArray(value.nodes) ? value.nodes : []
          const r2 = (n) => (n.rect ? `(${n.rect.x},${n.rect.y}) ${n.rect.w}x${n.rect.h}` : '(no rect)')
          const head = `look: 「${String(value.window?.title ?? '?').slice(0, 36)}」`
            + ` 共 ${value.total_nodes} 个组件，命中 ${value.matched}，返回 ${value.returned}`
            + (value.truncated ? '（已截断）' : '')
          const lines = nodes.map((n) => `  ${n.id}. ${String(n.role).padEnd(10)} ${r2(n)}  ${String(n.name ?? '').slice(0, 40)}`)
          return [{ type: 'text', text: `${head}\n${lines.join('\n')}` }]
        }

        if (value.path === undefined) {
          const screen = value.screen ?? {}
          return [{
            type: 'text',
            text: `look: screen ${screen.w ?? value.width ?? '?'}x${screen.h ?? value.height ?? '?'}`,
          }]
        }

        return [{
          type: 'text',
          text: `look: ${value.width}x${value.height} at ${value.path} (task ${value.task}). `
            + 'Open it with read_image, or pass it to mark.',
        }]
      },
    },
    async execute(args) {
      const action = String(args?.action ?? '')

      // 护栏只管「会不会多看界面」：windows / tree / screen / window / desktop 要过闸，
      // info（屏幕尺寸）与 task 无关，不拦。
      if (action !== 'info') {
        const gate = guardQuery('look', action)
        if (gate.ok !== true) throw new Error(`look ${action} 被拒绝：${gate.reason}`)
      }

      // 结构通道优先：windows / tree / list / info 直接读无障碍树，不产生图片。
      if (action === 'windows' || action === 'list') {
        const doc = runStructure(['windows'])
        if (doc.ok !== true) throw new Error(`look: ${doc.reason}`)
        return { ok: true, structure: 'windows', screen: doc.screen, windows: doc.windows }
      }

      if (action === 'info') {
        const doc = runStructure(['windows'])
        if (doc.ok !== true) throw new Error(`look: ${doc.reason}`)
        return { ok: true, screen: doc.screen, width: doc.screen?.w, height: doc.screen?.h }
      }

      if (action === 'tree') {
        const argv = ['tree']
        if (args?.hwnd !== undefined && Number.isFinite(args.hwnd)) {
          argv.push('--window', String(args.hwnd))
        } else if (typeof args?.title === 'string' && args.title.trim() !== '') {
          argv.push('--window', args.title.trim())
        }
        if (typeof args?.role === 'string' && args.role.trim() !== '') {
          argv.push('--role', args.role.trim())
        }
        if (args?.bigOnly === true) argv.push('--big-only')
        // 默认全返回，不设上限；只有显式给了正数才截断。
        const lim = Number.isFinite(args?.limit) && args.limit > 0
          ? Math.max(1, Math.floor(args.limit))
          : 0
        if (lim > 0) argv.push('--limit', String(lim))

        const doc = runStructure(argv)
        if (doc.ok !== true) throw new Error(`look: ${doc.reason}`)
        return { ok: true, structure: 'tree', ...doc }
      }

      // 像素通道：只有 screen / window / desktop，结构读不到时才用。
      const result = runCapture(action, { hwnd: args?.hwnd, title: args?.title })
      if (result.ok !== true) {
        throw new Error(`look: ${result.reason}${result.detail ? ` — ${result.detail}` : ''}`)
      }

      const bytes = await readFile(result.frame)
      await rm(result.frame, { force: true }).catch(() => {})
      const size = pngSize(bytes)
      if (size === null) throw new Error('look: the capture engine wrote something that is not a PNG')

      // 只更新，不累加：固定一张，每次覆盖。
      // 显式传了 task 的（其余工具的工作流）仍旧走任务目录，保持原行为。
      const explicitTask = typeof args?.task === 'string' && args.task.trim() !== ''
      let taskId
      let target
      if (explicitTask) {
        taskId = args.task.trim()
        await mkdir(workDir(taskId), { recursive: true })
        target = join(workDir(taskId), `${action}-${Date.now()}.png`)
      } else {
        taskId = '_live'
        target = liveScreenPath()
        await mkdir(dirname(target), { recursive: true })
      }
      await writeFile(target, bytes)

      const payload = { ok: true, task: taskId, path: target, width: size.w, height: size.h }
      if (result.screen !== undefined) payload.screen = result.screen
      return payload
    },
  }), 'dsh-companion: look tool')
}