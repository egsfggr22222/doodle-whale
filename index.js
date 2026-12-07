/**
 * 插件入口（在 DSH 宿主进程里跑）。
 *
 * 职责只有一件：把宿主服务接过来，让 Electron 那只鲸鱼能用。
 *
 * 为什么需要它：鲸鱼的窗口、画板、托盘都在 Electron / Python 那边，
 * 但「唤起 agent」必须调用 DSH 的 sessionController.prompt() —— 那是
 * 宿主服务，独立进程拿不到。所以：
 *
 *   本进程（有 sessionController）  ←→  Electron（有鲸鱼窗口）
 *                ↑  通过 summon.json / summon-ack.json 交接
 *                └ 画板写 summon.json 请求，这里读走后投递
 *
 * 这条通道和插件 index.js 的 startSummonWatcher → deliverSummon 是同一个，
 * 只是把「谁来信」换成了文件，界面换成了 Electron。
 */
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
// Agent 桌面绘制（搬自 new1 的 pencil 工具族）。单独一个模块：
// 画板有自己的 scene / 窗口 / 心跳状态机，和鲸鱼的 summon 投递互不相干，
// 分开之后一边出问题不会波及另一边。
import { applyPencil, registerPencilTool, stopPencil, pencilStatus, setOverlayWanted } from './pencil.js'
// 看屏幕：先读无障碍结构，读不到才截图。
import { registerLookTool } from './look.js'
// 标注工具族：写代码画图 → 跑在网格图上对位置 → 定稿 → 归档。
import { registerDrawTools, openTask } from './draw.js'
// 用户发来的图片：读会话记录拿附件 id，直接定位到原图。
import { registerImageTools } from './images.js'
// 场景探测：无障碍树（structure）+ 找东西（find，网格与候选拼图）。
import { registerProbeTools } from './probe.js'
// Agent 操控计算机：系统光标 / 键盘注入（无驱动），带守门人。
import { registerAgentControlTool, stopAgentControl, setAgentControlLogger, startAgentControl } from './agent-control.js'
// 技能：告诉 agent 什么时候用哪个工具、按什么顺序用。
import { registerSkills } from './skills.js'
// 灵动岛：屏幕顶部的状态胶囊 + 红色停止按钮。独立模块，自行订阅事件。
import { applyIsland, stopIsland, setIslandSuppressed } from './island.js'
// 依赖：下载并安装插件自己的 Python 环境（Pillow / numpy）。
import { depsRoute, depsInstalled, resolvePython } from './deps.js'
// 面板另外两个页签的路由：历史与截图。
import { historyRoute, eyeRoute } from './routes.js'
// 操控转移 ⇄ DSH 的消息通道（状态查询 + 发送 + 停止 + 插话）
import { bridgeRoute, configureBridge, installQuestionHook } from './bridge.js'
// 鲸鱼的启停（面板开关要同时管画板和鲸鱼）。
import { startWhale, stopWhale, stopWhaleAll, whaleRunning, whalePid, findAllWhalePids } from './whale.js'
// 卸载/关闭时按命令行兜底强扫所有本插件进程，确保不留残留占用目录。
import { killAllOwnedProcesses } from './kill-all.js'

// 插件目录：用 import.meta.url 定位（和原版 new1/index.js 的 HERE 一样）。
// 不要依赖 ctx.pluginDir —— 那不是所有 profile 都有的服务，取不到时
// process.cwd() 是 DSH 的工作目录，根本不是 bef，Electron 会找不到 runtime。
const HERE = dirname(fileURLToPath(import.meta.url))

const POLL_MS = 800
// 和画板、Electron 侧共用同一个状态目录
const BOARD_DIR = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'whale-pencil')
const summonFile = () => join(BOARD_DIR, 'summon.json')
const ackFile = () => join(BOARD_DIR, 'summon-ack.json')
const aliveFile = () => join(BOARD_DIR, 'alive.txt')

// ── 心跳（照搬原版 index.js:2647 的 beat） ──────────────────────────────
// alive.txt 的含义是「DSH 插件 Host 还活着」，画板读它：>15 秒没刷新就
// 认定 Host 没了 → 自己退出并通知鲸鱼隐藏。必须由**插件宿主**写 ——
// 之前让 Electron 写，DSH 关了心跳还在，鲸鱼永远不退出。
let aliveTimer = null

function startHostHeartbeat() {
  if (aliveTimer) return
  const beat = () => { void writeFile(aliveFile(), String(Date.now()), 'utf8').catch(() => {}) }
  beat()
  aliveTimer = setInterval(beat, 1000)
  if (typeof aliveTimer.unref === 'function') aliveTimer.unref()
}

function stopHostHeartbeat() {
  if (aliveTimer !== null) clearInterval(aliveTimer)
  aliveTimer = null
}

// ── 鲸鱼看门狗：插件活着期间，鲸鱼意外死了就复活 ─────────────────────────
// 退出操控转移等操作偶尔会把鲸鱼（Electron）连带弄死：托盘、悬浮球都没了。
// 只要 DSH 插件还在（本定时器在跑就证明），且用户没主动关画板，就定时检查：
// 真实进程（按命令行匹配，不靠内存句柄）没了 → 重新起一只。
let whaleWatchTimer = null
const WHALE_WATCH_MS = 3000

function startWhaleWatchdog(ctx) {
  if (whaleWatchTimer) return
  let checking = false
  const check = async () => {
    if (checking) return
    checking = true
    try {
      // 命令行扫描真实存活；whaleRunning() 只看内存句柄，句柄丢了会误判。
      const pids = findAllWhalePids()
      if (pids.length > 0) return
      // 用户主动关了画板/鲸鱼就不复活（wanted=false）。
      let wanted = true
      try {
        const st = await pencilStatus()
        if (st && st.wanted === false) wanted = false
      } catch {}
      if (!wanted) return
      // 再确认一次：status 查询期间可能刚好起来了，避免重复起。
      if (findAllWhalePids().length > 0) return
      ctx?.logger?.info?.('[whale-watchdog] 鲸鱼意外退出，复活中')
      startWhale(ctx)
    } catch (e) {
      ctx?.logger?.warn?.(`[whale-watchdog] check failed: ${e?.message ?? e}`)
    } finally {
      checking = false
    }
  }
  whaleWatchTimer = setInterval(check, WHALE_WATCH_MS)
  if (typeof whaleWatchTimer.unref === 'function') whaleWatchTimer.unref()
}

function stopWhaleWatchdog() {
  if (whaleWatchTimer !== null) clearInterval(whaleWatchTimer)
  whaleWatchTimer = null
}

/** 上次投递过的 summon 时间戳，避免同一请求重复投。 */
let lastSummonAt = 0
let timer = null
let electronProc = null
/** 插件上下文，供 boardRoute 里调用的模块写日志（apply 时填入）。 */
let pluginCtx = null
// 诊断用：client 半的加载时间戳（boardRoute 的 /client-loaded 里写）
let clientLoadedAt = 0
let sessionsService = undefined
// agent preset 注册表：把自定义模式 id 解析成名字给覆盖层显示。
let agentPresetService = undefined
let diagTimer = null

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

async function writeJson(file, value) {
  try {
    await mkdir(BOARD_DIR, { recursive: true })
    await writeFile(file, JSON.stringify(value, null, 2), 'utf8')
  } catch {}
}

// ── 当前会话（原版 pickSummonTarget 的地基） ────────────────────────────
// 从涂鸦肥鱼逐字搬来的机制：Client 侧的 SessionFocus 挂在 session-scoped
// 槽位里，它挂载期间定时 POST /active-session 把「用户正在看的会话」报上来。
// 呼唤就发到这个会话 —— 不是猜「最新的会话文件」，那在开了第二个对话后
// 必然出错。
const ACTIVE_SESSION_TTL_MS = 12000 // 与原版一致：12 秒没刷新就当离开了
let activeSession = ''
let activeSessionAt = 0
let lastClaimSource = ''

/**
 * 原版 pickSummonTarget 的选择顺序（逐字照搬，不改优先级）：
 *   1. blank   —— 用户正停在「新会话」页（Host 建的空壳）
 *   2. claim   —— 屏幕上选中的对话（SessionFocus 上报，就是用户诉求的那个）
 *   3. freshest—— 用户最后说话的那个（用 controller.list 的 updatedAt）
 *   4. last    —— live 里最近更新的
 *   5. none    —— 调用方新建
 *
 * ⚠ 原版注释特别警告过，别改这个顺序：
 *   · 把 blank 删掉 → 新会话页按呼唤会另开一个对话
 *   · 改成 claim 优先 → 选中对话能收到，但新建页永远走不到 blank
 */
async function pickSummonTarget(controller, sessions) {
  // 诊断：把 sessions 服务的真实结构 dump 出来 —— 2026-11-18 一直找不到
  // mainView>0 的会话，需要看它到底长什么样才知道哪里错了。
  try {
    let snap = null
    if (typeof sessions?.list?.getSnapshot === 'function') snap = sessions.list.getSnapshot()
    const dump = {
      at: Date.now(),
      hasSessions: sessions !== undefined,
      sessionsKeys: sessions !== undefined ? Object.keys(sessions) : [],
      hasList: typeof sessions?.list === 'object',
      // Host 侧 sessions 没有 list，是 store/counter/projections 结构。
      // dump 这些字段看当前会话信息藏在哪。
      storeKeys: sessions?.store !== undefined && typeof sessions.store === 'object'
        ? Object.keys(sessions.store) : [],
      storeCtor: sessions?.store?.constructor?.name ?? null,
      counter: sessions?.counter ?? null,
      projectionsKeys: sessions?.projections !== undefined && typeof sessions.projections === 'object'
        ? Object.keys(sessions.projections) : [],
      snapKeys: snap !== null && snap !== undefined ? Object.keys(snap) : [],
      ids: snap?.ids ?? null,
      byId: snap?.byId !== undefined
        ? Object.entries(snap.byId).map(([k, v]) => ({
            id: k,
            sessionId: v?.sessionId ?? v?.id ?? null,
            blank: v?.blank ?? null,
            retainedBy: v?.retainedBy ?? null,
            keys: v !== null && typeof v === 'object' ? Object.keys(v) : [],
          }))
        : null,
    }
    void writeJson(join(BOARD_DIR, 'sessions-dump.json'), dump).catch(() => {})
  } catch (e) {
    void writeJson(join(BOARD_DIR, 'sessions-dump.json'), { error: e.message }).catch(() => {})
  }

  let items = []
  try {
    if (controller !== undefined && typeof controller.list === 'function') {
      const result = await controller.list()
      if (Array.isArray(result?.items)) items = result.items
      else if (Array.isArray(result)) items = result
    }
  } catch {}

  // ── 0. 当前主视图里选中的会话（最高优先级）────────────────────────────
  // 用户诉求：「选中哪个对话就发给哪个，选中『新会话』就发给新对话」。
  //
  // ⚠ 之前靠 Client 的 SessionFocus 上报 claim，但那个 client 一直没加载
  //   （client-loaded.json 从不存在），claim 恒空，只能掉到 freshest ——
  //   于是消息永远发到最近活动的对话（我），而不是用户选中的那个。
  //
  // DSH 自己判断"当前会话"用的是 sessions.list.getSnapshot().byId 里
  // 每个会话的 retainedBy.mainView > 0（源码多处：dsh-client-ui-layout /
  // workspace / session 都是这个判据）。这是 Host 侧 sessions 服务能直接
  // 读到的，不需要浏览器 Client 参与 —— 这才是可靠来源。
  const snap = typeof sessions?.list?.getSnapshot === 'function'
    ? sessions.list.getSnapshot()
    : null
  if (snap !== null && snap.byId !== null && typeof snap.byId === 'object') {
    for (const session of Object.values(snap.byId)) {
      if ((session?.retainedBy?.mainView ?? 0) > 0) {
        const id = typeof session.id === 'string' ? session.id : ''
        if (id !== '') {
          const kind = session.blank === true ? 'blank-main' : 'main-view'
          return { kind: 'session', id, branch: kind }
        }
      }
    }
  }

  // 1. blank：正在看的新会话页（只要年轻的空壳）—— 主视图读不到时的兜底
  const now = Date.now()
  let bestBlank = ''
  let bestBlankAt = -1
  for (const item of items) {
    if (item?.blank !== true) continue
    const id = typeof item.sessionId === 'string' ? item.sessionId : ''
    if (id === '') continue
    const at = typeof item.updatedAt === 'number' ? item.updatedAt : 0
    if (at > 0 && now - at > 10 * 60 * 1000) continue // 老空壳不算
    if (at >= bestBlankAt) { bestBlankAt = at; bestBlank = id }
  }
  if (bestBlank !== '') return { kind: 'session', id: bestBlank, branch: 'blank' }

  // 2. claim：屏幕上选中的那个对话（用户当前诉求）
  if (activeSession !== '' && now - activeSessionAt <= ACTIVE_SESSION_TTL_MS) {
    return { kind: 'session', id: activeSession, branch: 'claim' }
  }
  if (activeSession !== '') {
    // 过期 claim 直接丢弃，绝不拿旧对话冒充当前
    activeSession = ''
    activeSessionAt = 0
  }

  // 3/4. 兜底：live 里按最后更新排序（无需读 zstd 日志）
  const live = items.filter((item) => {
    const id = typeof item?.sessionId === 'string' ? item.sessionId : ''
    return id !== '' && item.agentAvailable !== false && item.blank !== true
  })
  if (live.length > 0) {
    live.sort((a, b) => (Number(b?.updatedAt ?? 0)) - (Number(a?.updatedAt ?? 0)))
    const id = live[0].sessionId
    return { kind: 'session', id, branch: 'freshest' }
  }

  // 5. 全无线索 → 新建（不吞掉这次呼唤）
  return { kind: 'new', branch: 'none' }
}

/** 用户文件（画板文本框存在这里面）。 */
const userFile = () => join(BOARD_DIR, 'user.json')

/**
 * 画板文本 —— 照搬原版 userTextOf(board)：
 *
 *   每个文本框一行，按**创建顺序**（不按位置排 —— 用户是一句一句打的，
 *   按位置排会把「画只鸟在这」+「看鸟在那」语序颠倒）。
 *   整块以 [涂鸦] 开头。一个字没写也要带 [涂鸦] —— 呼唤本身就是请求，
 *   agent 全靠这个标记判断「这是画板来的、要画回去」。
 */
async function userTextOfBoard() {
  let board = null
  try {
    board = JSON.parse(await readFile(userFile(), 'utf8'))
  } catch {}
  const texts = Array.isArray(board?.texts) ? board.texts : []
  const lines = []
  for (const entry of texts) {
    if (typeof entry?.text !== 'string') continue
    const text = entry.text.trim()
    if (text !== '') lines.push(text)
  }
  return lines.length === 0 ? '[涂鸦]' : `[涂鸦]\n${lines.join('\n')}`
}

/** 抓当前屏幕，返回 PNG 的 Buffer —— 照搬原版 captureScreen()。 */
async function captureScreen(ctx) {
  const script = join(HERE, 'tools', 'screen.py')
  const frame = join(tmpdir(), `whale-electron-${process.pid}-${Date.now()}.png`)
  const python = resolvePython(false)
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(python, [script, '--mode', 'capture', '--out', frame], {
        windowsHide: true,
        stdio: 'ignore',
      })
      const timer = setTimeout(() => {
        try { child.kill() } catch {}
        reject(new Error('capture timed out'))
      }, 20000)
      child.once('error', (e) => { clearTimeout(timer); reject(e) })
      child.once('exit', (code) => {
        clearTimeout(timer)
        if (code === 0) resolve()
        else reject(new Error(`capture exited ${code}`))
      })
    })
    return await readFile(frame)
  } catch (e) {
    ctx.logger?.warn?.(`[whale-electron] capture failed: ${e.message}`)
    return null
  } finally {
    await rm(frame, { force: true }).catch(() => {})
  }
}

/**
 * 把一条 summon 投成 prompt。
 *
 * content 的顺序（用户明确要求的格式）：
 *   1. 屏幕截图（image/png）
 *   2. [涂鸦]\n<文本框1>\n<文本框2>\n...（text）
 *
 * 图片作为 content 里的 image 项（base64），和原版 deliverTo 一样 ——
 * 不用 attachments 服务提交，直接进 prompt。
 */
async function deliver(record, controller, sessions, ctx) {
  if (controller === undefined || typeof controller.prompt !== 'function') {
    return { ok: false, error: 'no-sessionController' }
  }
  const target = await pickSummonTarget(controller, sessions)
  let id = target.kind === 'session' ? target.id : ''

  // none：新建一个（原版 createSessionForSummon，不传 workspace = 当前工作区）
  if (id === '') {
    try {
      const created = await controller.create?.({})
      id = typeof created?.sessionId === 'string'
        ? created.sessionId
        : (typeof created?.id === 'string' ? created.id : '')
    } catch {}
    if (id === '') {
      try {
        const created = await sessions?.create?.()
        id = typeof created?.id === 'string' ? created.id : ''
      } catch {}
    }
    if (id === '') return { ok: false, error: 'no-session' }
  }
  ctx.logger?.info?.(`[whale-electron] summon target branch=${target.branch} id=${id}`)

  const shot = await captureScreen(ctx)
  const boardText = await userTextOfBoard()
  const content = []
  // ① 截图在前
  if (shot !== null) {
    content.push({
      type: 'image',
      mediaType: 'image/png',
      data: shot.toString('base64'),
      name: 'screen.png',
    })
  }
  // ② [涂鸦] + 文本框内容在后（没有文本框时也要带上 [涂鸦]）
  content.push({ type: 'text', text: boardText })

  try {
    await controller.prompt({
      requestId: `whale-electron-summon-${Date.now()}`,
      sessionId: id,
      // 插话，不排队 —— 用户按「唤起 agent」的意思是「停一下，看我这个」。
      // DSH 侧只有字面量 "steer" 是插话，其它值都会落进 followup（排队）。
      mode: 'steer',
      content,
    }, new AbortController().signal)
    return {
      ok: true, sessionId: id, branch: target.branch,
      claim: activeSession, claimSource: lastClaimSource,
      image: shot !== null, text: boardText,
    }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).slice(0, 300) }
  }
}

// ── /active-session 路由 ────────────────────────────────────────────────
// Client 侧的 SessionFocus 定时把「用户正在看的会话」POST 到这里。
// 原版逐字搬：
//   { sessionId }                     选中了某个对话 → 记下来
//   { sessionId: '', release: true }  明确离开 → 清掉
async function readJsonBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  try {
    const parsed = JSON.parse(text)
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

/** 只处理 /active-session，其它路径交回 false。 */
async function boardRoute(req, res) {
  // ⚠ 本 handler 以 kind:'prefix' path:'/api/whale-pencil' 注册，webServer 按
  //   「最长 prefix 胜出」把它整条接走 —— req.url 仍带完整前缀
  //   （如 /api/whale-pencil/active-session）。必须先剥掉前缀再匹配，
  //   否则每个分支都对不上 → return false 且不写响应 → 请求永远挂死。
  //   client.js 的所有请求（含 SessionFocus 的 /active-session 上报）都因此
  //   收不到应答，「当前选中的对话」恒为空，唤起永远掉进 freshest 兜底
  //   （发给列表最上面的对话）。之前 new1 的 route 有 slice(ROUTE.length)
  //   这一步，移植时丢了。
  const BOARD_PREFIX = '/api/whale-pencil'
  const raw = (req.url || '').split('?')[0]
  const path = raw.startsWith(BOARD_PREFIX)
    ? (raw.slice(BOARD_PREFIX.length).replace(/\/+$/u, '') || '/')
    : raw
  if (req.method === 'POST' && path === '/client-loaded') {
    // Client 半被浏览器加载了 —— 记录，用于确认模块有没有加载
    clientLoadedAt = Date.now()
    void writeJson(join(BOARD_DIR, 'client-loaded.json'), { at: clientLoadedAt }).catch(() => {})
    sendJson(res, 200, { ok: true })
    return true
  }
  if (req.method === 'POST' && path === '/active-session') {
    const body = await readJsonBody(req).catch(() => ({}))
    const id = typeof body.sessionId === 'string' ? body.sessionId.slice(0, 120) : ''
    if (id !== '') {
      activeSession = id
      activeSessionAt = Date.now()
      if (typeof body.source === 'string' && body.source !== '') {
        lastClaimSource = body.source.slice(0, 40)
      }
    } else if (body.release === true) {
      activeSession = ''
      activeSessionAt = 0
      lastClaimSource = ''
    }
    // 诊断：把每次上报记到文件，用于判断 Client 半有没有挂载、读到什么
    void writeJson(join(BOARD_DIR, 'focus-probe.json'), {
      at: Date.now(),
      sessionId: id,
      source: lastClaimSource,
      probe: body.probe ?? '',
      mount: body.mount === true,
      activeSession,
    }).catch(() => {})
    sendJson(res, 200, { ok: true, activeSession })
    return true
  }
  if (path === '/whale-health' || path === '/health') {
    sendJson(res, 200, { ok: true, activeSession, source: lastClaimSource })
    return true
  }

  // ── 「画板」页 ────────────────────────────────────────────────────────
  // GET  /state            画板状态 + 统计
  // POST /overlay/start    拉起画板窗口
  // POST /overlay/stop     收掉画板窗口
  //
  // ⚠ 这三个以前也没实现，所以画板页显示「出错」+ 红字 not found。
  //   面板每 1.5 秒轮询一次 /state，缺了它整页都是红的。
  if (req.method === 'GET' && path === '/state') {
    const status = await pencilStatus()
    sendJson(res, 200, {
      ok: true,
      status: status.status,
      // 面板读 info.overlay.status / info.overlay.error
      overlay: {
        status: status.status,
        error: status.error ?? '',
        pid: status.pid ?? 0,
      },
      // 面板读 info.layers 的长度
      layers: Array.from({ length: status.agentMarks ?? 0 }, (_, i) => ({ id: `m${i}` })),
      layerCount: status.agentMarks ?? 0,
      userStrokes: 0,
      unit: status.unit,
      revision: status.revision ?? 0,
      // 鲸鱼那一半。开关的状态要按「画板 or 鲸鱼任一在跑」来显示，
      // 否则鲸鱼活着、画板被关掉时，开关会显示「关」但桌面上明明有鲸鱼。
      whale: { running: whaleRunning(), pid: whalePid() },
    })
    return true
  }
  if (req.method === 'POST' && (path === '/overlay/start' || path === '/overlay/stop')) {
    const want = path === '/overlay/start'
    try {
      // ⚠ 这个开关同时管两样东西：桌面画板（python）和鲸鱼（Electron）。
      //
      //   它们本来是刻意解耦的两个进程，一方崩不拖死另一方。但用户在上位
      //   看到的只是「桌面上的那些东西」—— 关了开关却还剩一只鲸鱼在游，
      //   或者鲸鱼没了画板还占着全屏，都是错的。
      //
      //   顺序有意为之：
      //     开 → 先起画板再起鲸鱼（画板要等窗口，鲸鱼起来就能游）
      //     关 → 先关鲸鱼再关画板（鲸鱼关的时候会写尺寸，画板不参与）
      let status
      if (want) {
        status = await setOverlayWanted(true)
        startWhale(pluginCtx)
      } else {
        await stopWhale(pluginCtx)
        status = await setOverlayWanted(false)
      }
      sendJson(res, 200, {
        ok: true,
        status: status.status,
        overlay: { status: status.status, error: status.error ?? '', pid: status.pid ?? 0 },
        whale: { running: whaleRunning(), pid: whalePid() },
      })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error?.message ?? error).slice(0, 300) })
    }
    return true
  }

  // 防截屏开关：设置面板读写 BOARD_DIR/anti-capture.json。
  // 操控转移覆盖层渲染循环轮询这个文件，实时应用 WDA_EXCLUDEFROMCAPTURE。
  // 打开后覆盖层不出现在任何截图/录屏里（agent 截图也拍不到），干扰更小。
  if (path === '/anticapture') {
    const file = join(BOARD_DIR, 'anti-capture.json')
    if (req.method === 'GET') {
      let enabled = false
      try { enabled = JSON.parse(readFileSync(file, 'utf8')).enabled === true } catch {}
      sendJson(res, 200, { ok: true, enabled })
      return true
    }
    if (req.method === 'POST') {
      const body = await readJsonBody(req).catch(() => ({}))
      const enabled = body.enabled === true
      try {
        await mkdir(BOARD_DIR, { recursive: true })
        await writeFile(file, JSON.stringify({ enabled }), 'utf8')
        sendJson(res, 200, { ok: true, enabled })
      } catch (error) {
        sendJson(res, 500, { ok: false, error: String(error?.message ?? error).slice(0, 200) })
      }
      return true
    }
  }

  // 依赖面板：/deps、/deps/start、/deps/stop、/deps/reset
  // 交给 deps.js，那里负责下载便携 Python、建虚拟环境、装 Pillow/numpy。
  if (await depsRoute(req, res, path, sendJson)) return true

  // 未知路径明确回 404 —— return false 不写响应的话，webServer 认为本路由已接管，
  // 浏览器端 fetch 会一直挂到超时。
  sendJson(res, 404, { error: 'not found' })
  return true
}

/**
 * 起 Electron 那只鲸鱼。
 *
 * 实现在 whale.js —— 面板开关也要用它，两处必须走同一条路，
 * 否则「插件启动时起的鲸鱼」和「开关起的鲸鱼」会是两套逻辑，
 * 一边改了另一边忘改。
 */
function startElectron(ctx) {
  const pid = startWhale(ctx)
  if (pid === 0) return null
  // 返回一个带 killed 标记的占位对象：后面 stop() 里只看 electronProc 是否
  // 还在，真正的 kill 交给 stopWhale（它会按命令行扫，认得出我们自己起的）。
  return { pid, killed: false }
}

export function apply(ctx) {
  pluginCtx = ctx
  ctx.logger?.info?.('[whale-electron] plugin active')
  setAgentControlLogger(ctx.logger)
  startAgentControl() // 跟画板/鲸鱼一样，插件启动时就把守门人拉起来

  // 启动先吃掉磁盘上的旧请求：两小时前的 summon.json 不该被当成本次请求
  try {
    const at = Number(JSON.parse(readFileSync(summonFile(), 'utf8'))?.at ?? 0)
    if (Number.isFinite(at) && at > 0) {
      lastSummonAt = at
      ctx.logger?.info?.(`[whale-electron] stale summon ignored (at=${at})`)
    }
  } catch {}

  // ── Agent 桌面绘制（pencil 工具族）────────────────────────────────────
  // 读回磁盘上的 scene、挂上看门狗；随后把工具注册进 tools 服务。
  // 注意这里**不**拉起画板窗口 —— 由 draw 按需 ensureOverlay，或用户从
  // 鲸鱼菜单 / 设置面板主动开启。
  try {
    applyPencil(ctx)
  } catch (e) {
    ctx.logger?.warn?.(`[whale-electron] pencil init failed: ${e?.message ?? e}`)
  }
  ctx.inject(['tools'], (scoped) => {
    const registry = typeof scoped.get === 'function' ? scoped.get('tools') : scoped.tools
    if (registry === undefined || typeof registry.register !== 'function') {
      ctx.logger?.warn?.('[whale-electron] tools service unavailable; pencil tool skipped')
      return
    }
    registerPencilTool(scoped, registry)
    registerLookTool(scoped, registry)
    registerDrawTools(scoped, registry)
    registerImageTools(scoped, registry, openTask)
    registerProbeTools(scoped, registry)
    registerAgentControlTool(scoped, registry)
    ctx.logger?.info?.('[whale-electron] tools registered: pencil, look, sentmark, runmark, final, finish, history, now-image, image-save, structure, find, agent_control')
  })

  // 技能注册：告诉 agent 在什么场景用哪套流程。
  try {
    registerSkills(ctx)
  } catch (e) {
    ctx.logger?.warn?.(`[whale-electron] skills init failed: ${e?.message ?? e}`)
  }

  // 灵动岛：独立模块，自成一体 —— 订阅 agent 事件、拉起状态胶囊、
  // 处理红色停止按钮。其它模块不需要为它做任何适配。
  try {
    applyIsland(ctx)
  } catch (e) {
    ctx.logger?.warn?.(`[whale-electron] island init failed: ${e?.message ?? e}`)
  }

  // 接管「agent 提问」：覆盖层是全屏置顶窗口，盖住了 DSH 网页，
  // 用户点不到网页里的选项，所以必须在覆盖层自己身上把问答做了。
  // ★ 必须独立注册，不能挂在 applyIsland 的 try 里 —— 灵动岛一抛异常
  //   就会整段跳过，提问 hook 永远注册不上（这是之前静默失效的原因之一）。
  try { installQuestionHook(ctx) } catch (e) {
    ctx.logger?.info?.(`[control-bridge] question hook failed: ${e?.message ?? e}`)
  }

  // 提权审批的镜像/作答在网页侧 client.js（approval/request），和提问同构、
  // 但完全独立。host 侧 installApprovalHook 是保留的空实现，不再抢 waterfall。

  electronProc = startElectron(ctx)
  startHostHeartbeat() // 插件在 → 心跳在；插件停 → 画板判死 → 鲸鱼退出
  startWhaleWatchdog(ctx) // 插件在 → 鲸鱼意外死了就复活

  // 诊断：定期 dump Host 侧收到的所有运行状态到文件，不依赖呼唤触发。
  // 2026-11-18 追查「呼唤发不到选中会话」用：需要确认 sessions 服务
  // 的真实结构（有没有 list/retainedBy），以及 client 半有没有加载。
  diagTimer = setInterval(() => {
    void (async () => {
      const snap = typeof sessionsService?.list?.getSnapshot === 'function'
        ? sessionsService.list.getSnapshot() : null
      await writeJson(join(BOARD_DIR, 'diag.json'), {
        at: Date.now(),
        // client 半是否加载过（client.js 一加载就 POST /client-loaded）
        clientLoadedAt: clientLoadedAt,
        lastClaimSource,
        activeSession,
        activeSessionAt,
        // sessions 服务的结构
        sessionsType: typeof sessionsService,
        sessionsKeys: sessionsService !== undefined && sessionsService !== null
          ? Object.keys(sessionsService) : [],
        // store 里可能有当前会话
        storeKeys: sessionsService?.store !== undefined && sessionsService.store !== null
          ? Object.keys(sessionsService.store) : [],
        storeSample: sessionsService?.store !== undefined && typeof sessionsService.store === 'object'
          ? Object.fromEntries(Object.entries(sessionsService.store).slice(0, 5)
            .map(([k, v]) => [k, typeof v === 'object' && v !== null ? Object.keys(v) : typeof v]))
          : null,
      }).catch(() => {})
    })().catch(() => {})
  }, 3000)
  diagTimer.unref?.()
  // Client 的 SessionFocus 通过 /active-session 上报当前会话。
  // ⚠ 逐字照抄原版 new1/index.js:4917 的结构：在 ctx.inject(['webServer'])
  //   回调里，用 scoped.webServer.register + scoped.effect。
  //   原版注释警告过：放到别的 effect 里注册会不执行（日志只到
  //   "scoped.effect = function" 就断了）。
  const webDisposer = ctx.inject(['webServer'], (scoped) => {
    scoped.effect(() => {
      // 三个前缀都必须在**同一个 effect** 里注册。
      //
      // 设置面板是一个 client.js 里的多个页签，各请求各的前缀：
      //   /api/whale-pencil     「画板」+「依赖」页
      //   /api/dsh-companion    「历史」页
      //   /api/titanium-fisheye 「截图」页
      //
      // 只注册第一个时，后两页拿到 webServer 的**纯文本** 404，前端
      // JSON.parse 一解析就报「Unexpected token 'o', "not found" is not
      // valid JSON」—— 这正是用户截图里的那句。
      const disposers = [
        scoped.webServer.register({
          kind: 'prefix',
          path: '/api/whale-pencil',
          handler: boardRoute,
        }),
        scoped.webServer.register({
          kind: 'prefix',
          path: '/api/dsh-companion',
          handler: historyRoute,
        }),
        scoped.webServer.register({
          kind: 'prefix',
          path: '/api/titanium-fisheye',
          handler: eyeRoute,
        }),
        // 操控转移 ⇄ DSH 的消息通道。状态和投递全在 bridge.js 里，
        // C# 侧只认 HTTP，DSH 接口变了只改 bridge.js。
        scoped.webServer.register({
          kind: 'prefix',
          path: '/api/control-bridge',
          handler: bridgeRoute,
        }),
      ]

      // 把 DSH 的监听地址写到状态目录，AIControl 起来时读它。
      // ⚠ 端口是 DSH 自己决定的（不是固定的 3080），所以必须动态问。
      //   getOrigin() 在 listen 之前会抛 —— 用 try 兜住，register 之后再取。
      try {
        const origin = scoped.webServer.getOrigin()
        void writeJson(join(BOARD_DIR, 'bridge.json'), {
          origin,
          api: '/api/control-bridge',
          at: Date.now(),
        }).catch(() => {})
        ctx.logger?.info?.(`[control-bridge] origin=${origin}`)
      } catch (e) {
        ctx.logger?.info?.(`[control-bridge] getOrigin failed: ${e?.message ?? e}`)
      }

      return () => {
        for (const d of disposers) if (typeof d === 'function') d()
        // 插件卸载时删掉地址文件，AIControl 之后就不该再往一个死端口发请求
        void rm(join(BOARD_DIR, 'bridge.json'), { force: true }).catch(() => {})
      }
    }, 'whale-electron: routes')
  })

  // ⚠ 和原版 new1/index.js 一样：必须等 sessionController 注入回调真的来了，
  //   才开始轮询 summon.json。之前把 inject 套在 effect 里又在外层直接起
  //   timer，controller 可能一直是 undefined —— 请求写出来了却投不出去。
  //   ctx.inject 返回 disposer，交给 ctx.effect 管理生命周期。
  ctx.effect(() => {
    let controller
    let sessions
    // 归档状态只有 workspaceRegistry 知道（SessionSummary 没有这个字段），
    // 覆盖层的会话列表要靠它把「已归档」的排除掉。
    let workspaceRegistry
    // 自定义模式名字从 agentPresets.list() 拿
    let agentPresets

    const injectDisposers = []

    injectDisposers.push(ctx.inject(['sessionController'], (scoped) => {
      // 原版用 scoped.sessionController，这里同时兼容 scoped.get()
      controller = typeof scoped.get === 'function'
        ? scoped.get('sessionController')
        : scoped.sessionController
      ctx.logger?.info?.('[whale-electron] sessionController ready')
      // 和 sessions 那个回调里做同样的事：两个回调到达顺序不确定，
      // 谁后到谁负责把两边都齐备的引用再配置一次。
      configureBridge({
        controller,
        sessions,
        pick: async () => {
          const t = await pickSummonTarget(controller, sessions)
          return t ?? null
        },
        log: ctx.logger,
        workspaceRegistry,
        agentPresets,
        // 覆盖层上下线 → 收放灵动岛。
        // 这是「C# 自己上报」那条路径；被强杀时由 main.cjs 的 exit 回调兜底。
        overlay: (active) => {
          try { setIslandSuppressed(active) } catch {}
        },
      })
    }))

    // 归档状态只有 workspaceRegistry 知道：
    // SessionSummary 里没有 archived 字段，而 controller.list() 会把
    // 已归档的会话也一并返回（实测 210 个里混着大量归档的）。
    injectDisposers.push(ctx.inject(['workspaceRegistry'], (scoped) => {
      workspaceRegistry = typeof scoped.get === 'function'
        ? scoped.get('workspaceRegistry')
        : scoped.workspaceRegistry
      ctx.logger?.info?.('[whale-electron] workspaceRegistry ready')
      configureBridge({
        controller,
        sessions,
        workspaceRegistry,
        pick: async () => {
          const t = await pickSummonTarget(controller, sessions)
          return t ?? null
        },
        log: ctx.logger,
        workspaceRegistry,
        agentPresets,
        overlay: (active) => {
          try { setIslandSuppressed(active) } catch {}
        },
      })
    }))

    injectDisposers.push(ctx.inject(['sessions'], (scoped) => {
      sessions = typeof scoped.get === 'function' ? scoped.get('sessions') : scoped.sessions
      // 诊断：保留一份全局引用，diag 定时器能用
      sessionsService = sessions
      ctx.logger?.info?.('[whale-electron] sessions ready')
      // ⚠ configureBridge 必须在这里调（不能在外面）：
      //   controller / sessions 都是 inject 回调里才拿到的，写在 effect 主体里
      //   那一刻两个都还是 undefined，bridge 会永远返回 no-sessionController。
      //   两个 inject 回调谁先来不确定，所以两边都配一次，配的时候带上当前值。
      configureBridge({
        controller,
        sessions,
        pick: async () => {
          const t = await pickSummonTarget(controller, sessions)
          return t ?? null
        },
        log: ctx.logger,
        workspaceRegistry,
        agentPresets,
        // 覆盖层上下线 → 收放灵动岛。
        // 这是「C# 自己上报」那条路径；被强杀时由 main.cjs 的 exit 回调兜底。
        overlay: (active) => {
          try { setIslandSuppressed(active) } catch {}
        },
      })
    }))

    // agent preset 注册表：给 bridge 解析自定义模式名字用。
    injectDisposers.push(ctx.inject(['agentPresets'], (scoped) => {
      agentPresets = typeof scoped.get === 'function'
        ? scoped.get('agentPresets')
        : scoped.agentPresets
      agentPresetService = agentPresets
      ctx.logger?.info?.('[whale-electron] agentPresets ready')
      configureBridge({
        controller,
        sessions,
        workspaceRegistry,
        agentPresets,
        pick: async () => {
          const t = await pickSummonTarget(controller, sessions)
          return t ?? null
        },
        log: ctx.logger,
        overlay: (active) => {
          try { setIslandSuppressed(active) } catch {}
        },
      })
    }))

    // 轮询 summon.json：画板写了请求，这里负责真的投出去
    timer = setInterval(async () => {
      const record = await readJson(summonFile())
      if (record === null) return
      const at = Number(record?.at ?? 0)
      if (!Number.isFinite(at) || at <= lastSummonAt) return
      lastSummonAt = at

      const result = await deliver(record, controller, sessions, ctx)
      ctx.logger?.info?.(`[whale-electron] summon -> ${JSON.stringify(result)}`)
      // 回执给 Electron（它据此给用户反馈：成功就不动，失败冒汗滴）
      await writeJson(ackFile(), { at, ...result })
    }, POLL_MS)
    if (typeof timer.unref === 'function') timer.unref()

    return () => {
      if (timer !== null) clearInterval(timer)
      for (const d of injectDisposers) if (typeof d === 'function') d()
      if (typeof webDisposer === 'function') webDisposer()
      if (diagTimer !== null) clearInterval(diagTimer)
      // ⚠ 心跳和 Electron 必须在这里停 —— 之前只写在导出的 stop() 里，
      //   但 Cordis 卸载插件时调用的是 apply 返回的 cleanup，不是 stop()！
      //   结果 DSH 关了心跳还在写、Electron 还活着（用户实测）。
      stopHostHeartbeat()
      stopWhaleWatchdog() // 插件卸载：别再复活鲸鱼
      // ⚠ 画板必须**真的结束掉**，不能只停定时器。
      //   画板是 detached 进程，宿主死了它还活着 —— 实测跨了用户好几次
      //   重启 DSH 都不死。现在 stopPencil() 会 kill 画板进程。
      //   cleanup 返回 Promise，Cordis 会等它收完尾再算卸载完成。
      const teardown = (async () => {
        try { await stopPencil() } catch {}
        // Agent 操控守门人：停进程、释放通道。
        try { stopAgentControl() } catch {}
        // 灵动岛：清掉状态让胶囊自己隐藏，并停掉心跳与看门狗。
        try { stopIsland() } catch {}
        // 鲸鱼交给 whale.js —— 走 SIGTERM 让它先演旋转缩小再真退出。
        try { await stopWhaleAll(pluginCtx) } catch {}
        electronProc = null
        // 兜底：按命令行扫一遍，把前面漏掉的残留进程（tray/board/island/
        // capture/annotate 或上次会话遗留的）连进程树一起杀干净。
        // 不这样做，用户连插件目录都删不掉（文件被占用）。
        try { killAllOwnedProcesses() } catch {}
      })()
      return teardown
    }
  }, 'whale-electron: summon delivery')
}

export async function stop() {
  stopHostHeartbeat()
  stopWhaleWatchdog()
  try { await stopPencil() } catch {}
  try { stopAgentControl() } catch {}
  try { stopIsland() } catch {}
  try { await stopWhaleAll(pluginCtx) } catch {}
  electronProc = null
  // 兜底强扫：确保关闭后没有任何本插件进程残留占用目录。
  try { killAllOwnedProcesses() } catch {}
}

