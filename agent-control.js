/**
 * agent-control.js —— Agent 操控计算机的工具（宿主侧）
 *
 * 独立模块，不碰画板 / 覆盖层 / 桥接。它只做四件事：
 *   1. 拉起并托管守门人 modules/control-transfer/agent-control.py（无驱动，纯系统注入）
 *   2. 注册 agent_control 工具给 AI：鼠标（移动/左右键/双击/拖动/滚轮）+ 键盘（按键/组合/文本）
 *   3. 读当前会话权限（只有 danger-full-access 放行）
 *   4. 任务结束/停止（agent/status idle）自动释放独占
 *
 * 设计边界：
 *   - AI 侧工具只是「客户」：全部请求发给守门人的 HTTP，守门人说了算。
 *   - 守门人以 AIControl.exe 进程为准：进入操控转移放行，退出立刻切断（操控夺回）。
 *   - 通道走 SetCursorPos + SendInput 系统注入，不碰物理鼠标 / 驱动。
 */

import { spawn, execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import http from 'node:http'

const HERE = dirname(fileURLToPath(import.meta.url))
const GATE_PY = join(HERE, 'modules', 'control-transfer', 'agent-control.py')
const RUNTIME_PY = join(HERE, 'runtime', 'python', 'pythonw.exe')
const RUNTIME_PY_FALLBACK = join(HERE, 'runtime', 'python', 'python.exe')

const BOARD_DIR = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'whale-pencil')
const GATE_FILE = join(BOARD_DIR, 'agent-control-gate.json')
const STATE_FILE = join(BOARD_DIR, 'agent-control-state.json')

let gateProc = null
let gateOrigin = ''
let controller = null
let logger = null

const GATE_WAIT_MS = 8000

function log(msg) {
  try { logger?.info?.(`[agent-control] ${msg}`) } catch {}
}

function resolvePython() {
  if (existsSync(RUNTIME_PY)) return RUNTIME_PY
  if (existsSync(RUNTIME_PY_FALLBACK)) return RUNTIME_PY_FALLBACK
  return ''
}

async function pingOrigin(origin) {
  if (!origin) return false
  const url = new URL(`${origin.replace(/\/+$/, '')}/status`)
  return await new Promise((resolve) => {
    const req = http.request({
      hostname: url.hostname, port: url.port, path: url.pathname,
      method: 'GET', timeout: 1200,
    }, (res) => {
      let t = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { t += c })
      res.on('end', () => { try { resolve(JSON.parse(t).ok === true) } catch { resolve(false) } })
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(false))
    req.end()
  })
}

async function ensureGate() {
  // 先看 gate 文件里有没有别的会话已经起的、还活着的守门人，有就复用，
  // 避免多实例互相覆盖 gate 文件、状态乱跳。
  if (gateOrigin === '') {
    try {
      const doc = JSON.parse(await readFile(GATE_FILE, 'utf8'))
      if (typeof doc.origin === 'string' && await pingOrigin(doc.origin)) {
        gateOrigin = doc.origin.replace(/\/+$/, '')
        return true
      }
    } catch {}
  }
  // 不能只看 gateProc.exitCode：守门人被 stopAgentControl(taskkill) 杀掉后，
  // 本进程持有的子进程句柄可能仍是 null，会误判"还活着"。用 HTTP ping 确认真身。
  if (gateOrigin !== '') {
    const ping = await Promise.race([
      callGate('/status'),
      new Promise((r) => setTimeout(() => r({ ok: false }), 1200)),
    ]).catch(() => ({ ok: false }))
    if (ping && ping.ok === true) return true
    // ping 不通：清掉旧地址，下面重新拉起。
    gateOrigin = ''
    gateProc = null
  }
  const py = resolvePython()
  if (py === '') { log('python runtime missing'); return false }
  if (!existsSync(GATE_PY)) { log(`gate script missing: ${GATE_PY}`); return false }
  await rm(GATE_FILE, { force: true }).catch(() => {})
  let spawnedPid = 0
  try {
    gateProc = spawn(py, [GATE_PY], {
      cwd: dirname(GATE_PY),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env },
    })
    spawnedPid = gateProc.pid || 0
    gateProc.once('error', (e) => log(`gate error: ${e?.message ?? e}`))
    gateProc.unref?.()
  } catch (e) {
    log(`gate spawn failed: ${e?.message ?? e}`)
    return false
  }
  const deadline = Date.now() + GATE_WAIT_MS
  while (Date.now() < deadline) {
    try {
      const doc = JSON.parse(await readFile(GATE_FILE, 'utf8'))
      if (typeof doc.origin === 'string' && doc.origin !== ''
          && (spawnedPid === 0 || doc.pid === spawnedPid)) {
        gateOrigin = doc.origin.replace(/\/+$/, '')
        log(`gate ready at ${gateOrigin}`)
        return true
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 150))
  }
  log('gate did not publish origin in time')
  return false
}

async function readState() {
  try { return JSON.parse(await readFile(STATE_FILE, 'utf8')) } catch { return null }
}

/** 用 node:http 直连，避免 DSH 注入的 fetch dispatcher 连 127.0.0.1 失败。 */
function callGate(path, body) {
  if (!gateOrigin) return Promise.resolve({ ok: false, error: 'gate-unavailable' })
  const url = new URL(`${gateOrigin}${path}`)
  const payload = body === undefined ? null : JSON.stringify(body)
  return new Promise((resolve) => {
    const req = http.request({
      hostname: url.hostname, port: url.port,
      path: url.pathname + url.search,
      method: body === undefined ? 'GET' : 'POST',
      headers: payload === null ? {} : {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
      timeout: 5000,
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { text += c })
      res.on('end', () => {
        try { resolve(JSON.parse(text)) }
        catch { resolve({ ok: false, error: 'bad-gate-response' }) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', (e) => resolve({ ok: false, error: String(e?.message ?? e) }))
    if (payload !== null) req.write(payload)
    req.end()
  })
}

async function permissionOf(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return ''
  if (typeof controller?.projections !== 'function') return ''
  try {
    const p = await controller.projections({ sessionId }, new AbortController().signal)
    const values = p?.values ?? p
    const v = values?.permissions?.currentValue
    return typeof v === 'string' ? v : ''
  } catch { return '' }
}

const DESCRIPTION = [
  '操控计算机（agent_control）：用系统光标 / 键盘操作屏幕。走 Windows 系统注入（SetCursorPos + SendInput），',
  '不碰物理鼠标、不需要驱动 —— 驱动在设备栈底层吞物理事件，但看不见系统注入事件，两者不是一条路。',
  '进入操控转移（AIControl.exe 在跑）才放行；用户一退出操控转移，通道立刻切断（操控夺回），指令会被拒绝。',
  '',
  'action:',
  '  status              查状态（control-transfer=操控转移中 / user=已夺回；gate=running/cut）',
  '  move                x,y 移动光标',
  '  click               x,y 左键单击',
  '  right               x,y 右键单击',
  '  middle              x,y 中键单击',
  '  double              x,y 双击',
  '  down / up           左键按下 / 抬起（组合拖动用）',
  '  rightdown/rightup   右键按下 / 抬起',
  '  drag                x1,y1 -> x2,y2 长按拖动，steps 可选（默认16）',
  '  wheel               x,y + delta（正=上滚，负=下滚，一格约120）',
  '  key                 vk=虚拟键码 或 vks=[修饰键,键...] 或 text=字符串（Unicode 输入）',
  '  stop                硬切断（=用户夺回）',
  '',
  '典型流程：先 status 确认 control=control-transfer、gate=running 再操作。',
  '坐标用 UIA / structure 量准；React 受控输入框要用 key 的 text 方式输入（触发 onChange），不是 SetValue。',
  '权限：只有 danger-full-access 能用。',
].join('\n')

export function registerAgentControlTool(ctx, registry) {
  if (registry === undefined || typeof registry.register !== 'function') return

  ctx.inject(['sessionController'], (scoped) => {
    controller = typeof scoped.get === 'function'
      ? scoped.get('sessionController') : scoped.sessionController
    log('sessionController ready')
  })

  // 不再监听 agent/status idle 去 /stop：那会让 agent 每轮回答完就切断通道，
  // 状态乱跳成「用户已夺回」。通道只由 AIControl 进程是否存在决定（守门人 monitor_loop）。

  ctx.effect(() => registry.register({
    name: 'agent_control',
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'move', 'click', 'right', 'middle', 'double', 'down', 'up',
                 'rightdown', 'rightup', 'drag', 'wheel', 'key', 'stop'],
          description: '要执行的动作。',
        },
        x: { type: 'integer' }, y: { type: 'integer' },
        x1: { type: 'integer' }, y1: { type: 'integer' },
        x2: { type: 'integer' }, y2: { type: 'integer' },
        steps: { type: 'integer', description: 'drag 的步数，默认 16。' },
        delta: { type: 'integer', description: 'wheel 的滚动量，正上负下，一格约 120。' },
        vk: { type: 'integer', description: 'key 用：单个虚拟键码，如 13=回车。' },
        vks: { type: 'array', items: { type: 'integer' }, description: 'key 用：组合键虚拟键码数组，如 [17,65]=Ctrl+A。' },
        text: { type: 'string', description: 'key 用：直接输入字符串（Unicode，支持中文）。' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: true,
        properties: {
          ok: { type: 'boolean' }, control: { type: 'string' }, gate: { type: 'string' },
          error: { type: 'string' }, message: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `agent_control: ${JSON.stringify(value)}`,
      }],
    },
    async execute(args, exec) {
      const action = typeof args?.action === 'string' ? args.action : ''
      const sessionId = typeof exec?.agent?.id === 'string' ? exec.agent.id : ''

      // status 也要先确保守门人活着：守门人可能被插件重载/会话结束 kill 掉，
      // 那时状态文件停在旧的 cut/user，覆盖层明明开着却报「用户已夺回」。
      // 拉起后它会立刻按 AIControl 进程是否存在刷新状态。
      if (action === 'status') {
        await ensureGate()
        const st = await readState()
        if (st === null) return { ok: false, error: 'gate-not-ready', message: '守门人尚未启动' }
        // 状态文件可能是死进程留下的陈旧值：若 gate 文件指向的 pid 已不在，
        // 且状态是 cut，就明确提示这是陈旧状态（ensureGate 已尝试重拉）。
        return {
          ok: true, control: st.control, gate: st.gate,
          reason: st.reason, ownerSessionId: st.ownerSessionId,
          updatedAt: st.updatedAt,
          note: st.control === 'control-transfer'
            ? '操控转移中：放行系统光标 / 键盘注入。'
            : '操控已夺回：通道切断，指令会被拒绝。',
        }
      }

      // 其余动作先确保守门人活着。
      if (!(await ensureGate())) {
        return { ok: false, error: 'gate-unavailable', message: '守门人不可用' }
      }
      // 权限门：只有 danger-full-access 能用。
      const perm = await permissionOf(sessionId)
      if (perm !== 'danger-full-access') {
        return { ok: false, error: 'permission-denied', permission: perm,
                 message: '权限不足：只有 danger-full-access 能操控计算机。' }
      }

      if (action === 'stop') {
        const r = await callGate('/stop', { sessionId })
        return { ...r, message: r.ok ? '已切断，操控夺回。' : (r.error || '切断失败') }
      }

      let path = '/mouse'
      let body = { sessionId }
      if (action === 'key') {
        path = '/key'
        if (typeof args?.text === 'string') body.text = args.text
        else if (Array.isArray(args?.vks)) body.vks = args.vks
        else if (args?.vk !== undefined) body.vk = args.vk
        else return { ok: false, error: 'no-key', message: 'key 需要 text / vks / vk 之一' }
      } else {
        body.action = action
        const num = (v) => (Number.isFinite(v) ? Math.round(v) : undefined)
        for (const k of ['x', 'y', 'x1', 'y1', 'x2', 'y2', 'steps', 'delta']) {
          const v = num(args?.[k])
          if (v !== undefined) body[k] = v
        }
      }
      const r = await callGate(path, body)
      return {
        ...r,
        message: r.ok ? `已执行 ${action}。` : (r.message || r.error || '执行失败'),
      }
    },
  }))
}

export function setAgentControlLogger(log_) {
  logger = log_ ?? null
}

/** 插件启动时拉起守门人（幂等：已有活实例就复用）。 */
export function startAgentControl() {
  void ensureGate()
}

/** 按命令行精确清理守门人进程。 */
function killStaleGates() {
  try {
    const text = execFileSync('wmic', [
      'process', 'where', "(name='python.exe' or name='pythonw.exe')",
      'get', 'ProcessId,CommandLine', '/format:list',
    ], { encoding: 'utf8', windowsHide: true, timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] })
    const blocks = String(text).split(/\r?\n\r?\n/)
    for (const block of blocks) {
      if (!/agent-control\.py/i.test(block)) continue
      const m = /ProcessId=(\d+)/.exec(block)
      if (!m) continue
      const pid = Number.parseInt(m[1], 10)
      if (!Number.isInteger(pid) || pid <= 0) continue
      try {
        execFileSync('taskkill', ['/PID', String(pid), '/F'], {
          windowsHide: true, timeout: 8000, stdio: 'ignore',
        })
      } catch {}
    }
  } catch {}
}

export function stopAgentControl() {
  if (gateProc && gateProc.exitCode === null) {
    try { gateProc.kill() } catch {}
  }
  killStaleGates()
  gateProc = null
  gateOrigin = ''
}
