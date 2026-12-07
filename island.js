/**
 * 灵动岛 —— agent 正在干什么，显示在屏幕顶部那个小胶囊上（搬自 new1）。
 *
 * 三件事，全部集中在这一个文件里，其它模块不用改：
 *   1. 拉起 / 看住 tools/island.py 这个独立进程
 *   2. 订阅 agent 事件，把「谁在跑、在调哪个工具、跑了多久」写成 status.json
 *   3. 消费胶囊上那颗红色停止按钮写的 stop.txt → 取消正在跑的 turn
 *
 * 为什么是独立进程：胶囊是一个置顶、半透明、要接收点击的小窗；画板是全屏
 * 点击穿透的覆盖层，像素由 UpdateLayeredWindow 贴上去。把胶囊画进画板里，
 * 要么看不见、要么点不动。所以它自己一个程序，任一方出故障也拖不死另一方。
 *
 * 状态文件与画板共用 ~/.dsh/whale-pencil/：
 *   status.json  宿主写、胶囊读 —— 胶囊看不到 busy=true 就自己隐藏
 *   stop.txt     胶囊写、宿主读 —— 用户按了红色停止按钮
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rm, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { resolvePython } from './deps.js'

const HERE = dirname(fileURLToPath(import.meta.url))

// ── 路径 ──────────────────────────────────────────────────────────────────────

function homePath(...parts) {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), ...parts)
}

const dir = () => homePath('whale-pencil')
const statusFile = () => join(dir(), 'status.json')
const stopFile = () => join(dir(), 'stop.txt')
const labelsFile = () => join(dir(), 'labels.json')
const islandLogFile = () => join(dir(), 'island.log')
const aliveFile = () => join(dir(), 'alive.txt')

async function readFileOrNull(file) {
  try {
    return await readFile(file, 'utf8')
  } catch {
    return null
  }
}

async function writeAtomic(file, body) {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, body, 'utf8')
  await rename(temp, file)
}

/** 开窗用无控制台解释器；统一由 deps.js 解析（插件自己的 runtime 优先）。 */
function pythonwExe() {
  const resolved = resolvePython(true)
  return resolved === '' ? undefined : resolved
}

// ── 胶囊显示的状态 ────────────────────────────────────────────────────────────

/**
 * status.json 的内容。
 *
 *   busy          有没有 agent 在跑 —— 胶囊靠它决定显示还是隐藏
 *   phase         idle / thinking / tool / read
 *   tool          正在调用的工具名（胶囊上显示「调用 pencil」）
 *   since         这次工作开始的时刻，胶囊用它算「已跑多久」
 *   conversation  会话名，胶囊首次弹出时会显示一下
 */
let islandStatus = {
  busy: false,
  phase: 'idle',
  tool: '',
  detail: '',
  since: 0,
  updated: 0,
  conversation: '',
}

/**
 * 操控转移覆盖层开着的时候，灵动岛要藏起来。
 *
 * ★ 为什么不是「关掉灵动岛」：
 *   关掉要停进程、清状态，退出再起来 —— 有一次失败就永久不见了。
 *   这里只让它的状态恒为 busy=false，胶囊自己会隐藏；退出时放开，
 *   下一次刷新就把它按真实状态显示回来。
 *
 * ⚠ 声明必须放在 publishStatus 之前：
 *   它是 let，没有变量提升。publishStatus 里要读它，
 *   放到文件后面会在模块初始化阶段抛 ReferenceError。
 */
let islandSuppressed = false

/** 合并写入，一簇事件只落一次盘。 */
let statusWrite = null

function publishStatus(patch) {
  // ★ 抑制状态下强制 busy=false —— 这里是最后的出口，
  //   所有路径（含 refreshStatus 之外直接调 publishStatus 的地方）都会经过。
  //
  //   之前只在 refreshStatus 入口拦，实测漏了：agent 真跑起来后，
  //   performStop / 工具回调里的 publishStatus({busy:true}) 绕过入口直接写盘，
  //   灵动岛就冒出来了（status.json 里看到 busy=True）。
  //   在出口拦才是真正的「一处封死」。
  //
  // ⚠ 抑制时不看 patch 传了什么，直接把整份状态压成 idle：
  //   有些调用只传 phase（busy 沿用旧值），只判 patch.busy 会漏。
  //   conversation 留着 —— 它只是胶囊上显示的名字，不影响显隐。
  const effective = islandSuppressed
    ? {
        ...(patch?.conversation !== undefined ? { conversation: patch.conversation } : {}),
        busy: false, phase: 'idle', tool: '', detail: '', since: 0,
      }
    : patch

  islandStatus = {
    ...islandStatus,
    ...effective,
    updated: Date.now(),
  }
  if (statusWrite !== null) return
  // 合并：事件常常一起到，而窗口本来就在轮询。
  statusWrite = setTimeout(() => {
    statusWrite = null
    const body = JSON.stringify(islandStatus)
    void writeAtomic(statusFile(), body).catch(() => {})
  }, 60)
  if (typeof statusWrite.unref === 'function') statusWrite.unref()
}

// ── 跟踪 agent ────────────────────────────────────────────────────────────────

/**
 * 哪些工具算「读」而不是「做」。
 *
 * 这个区分对瞄一眼胶囊的人有用：「读取」表示 agent 正在看东西、下一步就是
 * 答案；其它调用表示它正在改或正在产出。
 */
const READ_TOOL_PATTERNS = [
  /^read$/iu,
  /^read_/iu,
  /_read$/iu,
  /^eye$/iu,
  /^glob$/iu,
  /^grep$/iu,
  /^search/iu,
  /^web_fetch$/iu,
  /^web_search$/iu,
  /^list_/iu,
  /_list$/iu,
  /^session_search$/iu,
  /^session_event_search$/iu,
  /^session_trace$/iu,
  /^inspect/iu,
  /^look$/iu,
  /^structure$/iu,
  /^find$/iu,
  /^history$/iu,
  /^now-image$/iu,
  /^image-save$/iu,
]

function isReadTool(name) {
  if (typeof name !== 'string') return false
  return READ_TOOL_PATTERNS.some((pattern) => pattern.test(name))
}

/** 工具名裁剪，空的不显示。 */
function toolLabel(name) {
  if (typeof name !== 'string') return ''
  const clean = name.trim()
  if (clean === '') return ''
  return clean.length > 40 ? `${clean.slice(0, 40)}…` : clean
}

/**
 * 同时可能有好几个 agent 在跑，所以状态是从集合推出来的，不是一个变量：
 * 一个会话的工具结束不能把另一个会话还在工作的胶囊清掉。
 */
const runningAgents = new Set()
/**
 * 按启动先后排的会话 id。
 *
 * 停止按钮需要一个会话去取消，而胶囊只显示名字，所以光有集合不够。
 * 最先跑的是胶囊正在描述的那个，也就是停止该作用的那个。
 */
const runningOrder = []
/** 在飞的工具，按 agent id 索引。 */
const activeTools = new Map()
/** 一个工具超过这么久没有完成回执就当作过期，避免胶囊卡在它上面。 */
const STALE_TOOL_MS = 10 * 60 * 1000

/** 延迟注入的服务。 */
let controllerOf = () => undefined
/** 最近一次已经消费过的停止 tick，防止旧文件重复触发。 */
let lastStop = 0

// ── 会话名 ────────────────────────────────────────────────────────────────────

/**
 * 会话名，按会话缓存。
 *
 * ⚠ 这条注释值是保留的：new1 上这里曾经是一个只有查到名字才写入的单个字符串，
 *   空结果什么都没缓存，于是下一个 agent 事件又重跑一次查找 —— 而查找会
 *   **同步**解压会话日志，在有 57 个会话的机器上实测阻塞事件循环 1089ms，
 *   每次工具调用都来一次。心跳是 setInterval，事件循环一卡心跳就停，画板判
 *   心跳过期退出，鲸鱼跟着退出 —— 用户看到的是「一看图鲸鱼就消失」。
 *
 *   所以：每种结果都缓存，包括「没有名字」。
 */
const conversationCache = new Map()

/** 会话标题，从 sessions 服务的快照里读（byId 是字典不是数组）。 */
let sessionsOf = () => undefined

function sessionTitleOf(sessionId) {
  try {
    const snap = sessionsOf()?.list?.getSnapshot?.()
    const row = snap?.byId?.[sessionId]
    const title = typeof row?.title === 'string' ? row.title.trim() : ''
    return title
  } catch {
    return ''
  }
}

function conversationNow() {
  const id = lastCaller
  if (id === '') return ''
  const cached = conversationCache.get(id)
  if (cached !== undefined) return cached
  const title = sessionTitleOf(id)
  conversationCache.set(id, title)
  return title
}

/** 最近调用了工具的那个会话，胶囊首次弹出时要显示它的名字。 */
let lastCaller = ''

// ── 状态计算 ──────────────────────────────────────────────────────────────────

// ⚠ islandSuppressed 的声明在文件上方（publishStatus 之前）——
//   它是 let，没有提升，必须在使用它的函数定义之前初始化。

export function setIslandSuppressed(on) {
  const next = on === true
  if (islandSuppressed === next) return
  islandSuppressed = next
  if (islandSuppressed) {
    // 立刻把胶囊收掉，不等下一次事件
    publishStatus({ busy: false, phase: 'idle', tool: '', detail: '', since: 0 })
  } else {
    // 放开：按真实状态重新算一次，该显示的立刻显示
    refreshStatus()
  }
}

export function islandSuppressedNow() {
  return islandSuppressed
}

function refreshStatus() {
  // 操控转移开着 → 一律当作空闲，胶囊隐藏。
  // ⚠ 真正的保护在 publishStatus 出口（那里强制 busy=false），
  //   这里只是提前短路、省掉无谓计算。
  //   也不能直接 return 就不管：万一之前写过 busy=true，胶囊会一直挂着，
  //   所以这里要确保写一次 busy=false 把它收掉。
  if (islandSuppressed) {
    if (islandStatus.busy) {
      publishStatus({ busy: false, phase: 'idle', tool: '', detail: '', since: 0 })
    }
    return
  }

  const conversation = conversationNow()
  if (runningAgents.size === 0) {
    if (islandStatus.busy) {
      publishStatus({ busy: false, phase: 'idle', tool: '', detail: '', since: 0, conversation })
    }
    return
  }

  // 完成回执丢了的工具会把胶囊永久钉在它上面。显示一个十分钟前就结束的工具
  // 比显示「思考中」更糟。
  if (activeTools.size > 0) {
    const now = Date.now()
    for (const [key, entry] of [...activeTools]) {
      if (Number.isFinite(entry.at) && now - entry.at > STALE_TOOL_MS) activeTools.delete(key)
    }
  }

  if (activeTools.size > 0) {
    const entry = [...activeTools.values()][0]
    const phase = entry.read === true ? 'read' : 'tool'
    if (islandStatus.phase !== phase || islandStatus.tool !== entry.label
        || islandStatus.conversation !== conversation) {
      publishStatus({ busy: true, phase, tool: entry.label, detail: '', since: entry.at ?? Date.now(), conversation })
    }
    return
  }

  if (islandStatus.phase !== 'thinking' || islandStatus.conversation !== conversation) {
    publishStatus({ busy: true, phase: 'thinking', tool: '', detail: '', since: Date.now(), conversation })
  }
}

// ── 停止 ──────────────────────────────────────────────────────────────────────

/**
 * 取消所有正在跑的 turn。
 *
 * 状态立刻清空，而不是等 cancel 收尾之后：用户按了停止，按钮还在屏幕上赖着
 * 会让人觉得坏了。
 */
function performStop() {
  const controller = controllerOf()
  const targets = [...runningOrder]
  const result = { ok: true, stopped: 0, failures: [] }

  if (targets.length > 0 && (controller === undefined || typeof controller.cancel !== 'function')) {
    result.ok = false
    result.failures.push('no-session-controller')
  } else {
    for (const target of targets) {
      try {
        controller.cancel({ sessionId: target })
        result.stopped += 1
      } catch (error) {
        result.failures.push(String(error?.message ?? error).slice(0, 120))
      }
    }
  }

  runningAgents.clear()
  runningOrder.length = 0
  activeTools.clear()
  publishStatus({ busy: false, phase: 'idle', tool: '', detail: '', since: 0 })
  return result
}

// ── 胶囊进程 ──────────────────────────────────────────────────────────────────

let islandStarted = false
/** 用户按了停止按钮后置 true，看门狗要尊重它，否则按钮看起来没作用。 */
let islandStopped = false
let islandWatchdog = null
let islandFailures = 0
let islandLastTry = 0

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

/** 胶囊自己发布的 pid（island.lock），是「现在有没有胶囊」的唯一可信答案。 */
async function islandPid() {
  const raw = await readFileOrNull(join(dir(), 'island.lock'))
  if (raw === null) return 0
  const pid = Number.parseInt(raw.trim().split(',')[0], 10)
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

/** 拉起胶囊。已经是活的就不重复拉。 */
function startIsland() {
  if (islandStarted) return
  const script = join(HERE, 'tools', 'island.py')
  if (!existsSync(script)) return
  const pythonw = pythonwExe()
  if (pythonw === undefined) return

  islandStarted = true
  try {
    void writeAtomic(labelsFile(), JSON.stringify(boardLabels(), null, 2)).catch(() => {})
    const child = spawn(pythonw, [
      script,
      '--status', statusFile(),
      '--stop-signal', stopFile(),
      '--labels', labelsFile(),
      '--log', islandLogFile(),
    ], { windowsHide: true, stdio: 'ignore', detached: true })
    child.once('error', () => { islandStarted = false })
    child.unref()
    // 从现在开始看着它：胶囊是独立进程，没人要求它也会死。
    islandStopped = false
    startIslandWatchdog()
  } catch {
    islandStarted = false
  }
}

function startIslandWatchdog() {
  if (islandWatchdog !== null) return
  islandWatchdog = setInterval(() => { void islandWatchdogTick() }, 5000)
  if (typeof islandWatchdog.unref === 'function') islandWatchdog.unref()
}

function stopIslandWatchdog() {
  if (islandWatchdog === null) return
  clearInterval(islandWatchdog)
  islandWatchdog = null
}

async function islandWatchdogTick() {
  if (islandStopped) return 'stopped'
  const pid = await islandPid()
  if (pid > 0 && alivePid(pid)) {
    islandFailures = 0
    return 'healthy'
  }
  // 连续失败要退避：环境坏了不能每五秒重试一次直到永远。
  const wait = Math.min(60, 5 * (islandFailures + 1))
  if (islandFailures > 0 && Date.now() - islandLastTry < wait * 1000) return 'backoff'
  islandFailures += 1
  islandLastTry = Date.now()
  islandStarted = false
  startIsland()
  return 'restarted'
}

// ── 对外入口 ──────────────────────────────────────────────────────────────────

/**
 * 启动灵动岛模块。
 *
 * 做三件事：订阅 agent 事件、轮询停止按钮、拉起胶囊进程。
 * 其它模块不需要任何改动 —— 这是它「可以单独移植」的意义。
 *
 * @param ctx - 插件宿主上下文。
 */
export function applyIsland(ctx) {
  // 延迟注入：这三个服务不一定在 apply 时就绪。
  ctx.inject(['sessionController'], (scoped) => {
    controllerOf = () => (typeof scoped.get === 'function' ? scoped.get('sessionController') : scoped.sessionController)
  })
  ctx.inject(['sessions'], (scoped) => {
    sessionsOf = () => (typeof scoped.get === 'function' ? scoped.get('sessions') : scoped.sessions)
  })

  ctx.effect(() => {
    const onStatus = ({ agent, status } = {}) => {
      const id = typeof agent?.id === 'string' ? agent.id : ''
      if (id === '') return
      lastCaller = id
      if (status === 'running') {
        runningAgents.add(id)
        if (!runningOrder.includes(id)) runningOrder.push(id)
      } else {
        runningAgents.delete(id)
        const at = runningOrder.indexOf(id)
        if (at >= 0) runningOrder.splice(at, 1)
        // 空闲的 agent 不可能还有工具在飞。这里也清一次，连同 post-execute
        // 一起，是为了让丢掉的完成回执不会把胶囊钉住。
        activeTools.delete(id)
      }
      refreshStatus()
    }

    const onPreTool = (exec, next) => {
      const id = typeof exec?.agent?.id === 'string' ? exec.agent.id : ''
      const label = toolLabel(exec?.name)
      if (id !== '' && label !== '') {
        lastCaller = id
        activeTools.set(id, { label, read: isReadTool(exec?.name), at: Date.now() })
        refreshStatus()
      }
      // 这是一个 waterfall：不调 next() 会把工具堵住。
      return next()
    }

    const onPostTool = (exec, result, next) => {
      const id = typeof exec?.agent?.id === 'string' ? exec.agent.id : ''
      if (id !== '') {
        activeTools.delete(id)
        refreshStatus()
      }
      return next()
    }

    const disposers = [
      ctx.on('agent/status', onStatus),
      ctx.on('tools/pre-execute', onPreTool),
      ctx.on('tools/post-execute', onPostTool),
    ]

    // 事件流的看门狗。漏掉一个 idle（重载时监听器被中途重新绑定、会话消失但
    // 没有收尾）会让胶囊一直亮着 —— 卡住的读数比没有读数更糟。
    const watchdog = setInterval(() => {
      if (runningAgents.size === 0 && islandStatus.busy) {
        publishStatus({ busy: false, phase: 'idle', tool: '', detail: '', since: 0 })
      }
    }, 2000)
    if (typeof watchdog.unref === 'function') watchdog.unref()

    // 红色停止按钮写一个 tick 到这里。轮询而不是监听，可移植且每次只是一次
    // stat；和 lastStop 比较是为了让残留文件无害。
    const stopWatch = setInterval(() => {
      void (async () => {
        const raw = await readFileOrNull(stopFile())
        if (raw === null) return
        const tick = Number.parseInt(raw.trim(), 10)
        if (!Number.isInteger(tick) || tick <= lastStop) return
        lastStop = tick
        // 用户按了停止：别让看门狗立刻把它拉回来，否则按钮看起来是坏的。
        islandStopped = true
        performStop()
      })().catch(() => {})
    }, 400)
    if (typeof stopWatch.unref === 'function') stopWatch.unref()

    return () => {
      clearInterval(watchdog)
      clearInterval(stopWatch)
      for (const dispose of disposers) {
        try { dispose() } catch { /* 已经没了 */ }
      }
      runningAgents.clear()
      runningOrder.length = 0
      activeTools.clear()
      publishStatus({ busy: false, phase: 'idle', tool: '', detail: '', since: 0 })
    }
  }, 'whale-electron: island status')

  // 启动前吃掉磁盘上残留的停止请求，和 summon 一样：没投递出去的就是过期了。
  try {
    const raw = readFileSync(stopFile(), 'utf8')
    const tick = Number.parseInt(raw.trim(), 10)
    if (Number.isInteger(tick)) lastStop = tick
  } catch { /* 还没有文件 */ }

  // 心跳：胶囊靠 alive.txt 判断宿主还在（>15 秒没刷新就自己退出）。
  // 这个文件和画板共用一个，内容都是时间戳，两边都写不冲突。
  startIslandHeartbeat()
  startIsland()
}

let islandHeartbeat = null

function startIslandHeartbeat() {
  if (islandHeartbeat !== null) return
  const beat = () => { void writeAtomic(aliveFile(), String(Date.now())).catch(() => {}) }
  beat()
  islandHeartbeat = setInterval(beat, 1000)
  if (typeof islandHeartbeat.unref === 'function') islandHeartbeat.unref()
}

/** 卸载时收尾：必须真的杀掉胶囊进程，不能只写状态让它"隐藏"。 */
export function stopIsland() {
  stopIslandWatchdog()
  if (islandHeartbeat !== null) {
    clearInterval(islandHeartbeat)
    islandHeartbeat = null
  }
  if (statusWrite !== null) {
    clearTimeout(statusWrite)
    statusWrite = null
  }
  islandStopped = true

  // ⚠ 根因修复：以前这里只写 status 让胶囊"看不到 busy 就隐藏"，
  //   但进程（pythonw）还活着 —— 用户卸载插件后它继续占用插件目录，
  //   导致连文件夹都删不掉。现在直接按 island.lock 里的 pid 杀掉进程。
  //   island.lock 是胶囊自己写的、里面就一个 pid（见 island.py _claim_single_instance）。
  try {
    const raw = readFileSync(join(dir(), 'island.lock'), 'utf8')
    const pid = Number.parseInt(raw.trim().split(',')[0], 10)
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 'SIGKILL') } catch { /* 已经退了 */ }
    }
  } catch { /* 没有 lock 文件就算了 */ }
  // 删掉 lock，避免下次启动时误判"已有胶囊在跑"。
  void rm(join(dir(), 'island.lock'), { force: true }).catch(() => {})

  // 清掉状态，界面立刻收起。
  islandStatus = { ...islandStatus, busy: false, phase: 'idle', tool: '', since: 0 }
  void writeAtomic(statusFile(), JSON.stringify(islandStatus)).catch(() => {})
}

/** 供诊断：胶囊当前状态。 */
export function islandStatusOf() {
  return { ...islandStatus, started: islandStarted, stopped: islandStopped }
}
