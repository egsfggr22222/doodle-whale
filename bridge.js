// ============================================================
//  bridge.js —— 操控转移 ⇄ DSH 的消息通道
//  ------------------------------------------------------------
//  为什么单独一个文件：操控转移（AIControl.exe）是独立的 C# 程序，
//  它不该知道 DSH 的任何内部细节。所有「问状态 / 发消息 / 停任务」
//  都由这里负责翻译成 DSH 的 Session API 调用。
//
//  ★ DSH 的接口以后变了，只改这个文件，C# 那边一行都不用动。
//    这是用户明确要求的边界。
//
//  对外接口（AIControl 通过 HTTP 调）：
//    GET  /api/control-bridge/status
//         → { ok, running, queued, sessionId, button }
//           button: 'send' | 'stop' | 'interrupt'
//    POST /api/control-bridge/send   { text }
//         → { ok, mode: 'queue'|'steer', sessionId }
//    POST /api/control-bridge/stop
//         → { ok, cancelled }
//    POST /api/control-bridge/promote
//         把已排队的那条提升为插话（红按钮再点一次）= 取消排队、立刻插进去
//         → { ok, promoted }
//
//  按钮形态和状态的对应（用户定义）：
//    send      蓝圆 + ↑     空转，点一下直接发
//    stop      蓝圆 + ■     有任务、没排队，点一下结束当前任务
//    interrupt 红色 + ↑     有任务、且有排队，点一下把排队改成插话
// ============================================================

import { Buffer } from 'node:buffer'

const PREFIX = '/api/control-bridge'

// 侧栏最多列多少个会话。这台机器上有 260+ 个历史会话，
// 全列出来侧栏放不下、也没人往下翻两百条。
const MAX_SESSIONS = 40

// 覆盖层上下线时通知宿主（现在是用来收放灵动岛）。
// main.cjs 注入 —— 它在拉起/回收 AIControl 进程，最清楚覆盖层是否还活着。
let onOverlayChange = null

/** 覆盖层状态变了：active=true 开着，false 已退出。 */
function notifyOverlay(active) {
  try {
    onOverlayChange?.(active === true)
  } catch {}
}

// 覆盖层当前是否开着。提问接管只在开着的时候做 —— 没开着就把提问
// 交还给 DSH 自己的界面（用户那边能正常点）。
let overlayActive = false
// 覆盖层心跳时间：C# 每 2s POST /overlay-beat。DSH 重启后 overlayActive
// 会清零、但覆盖层进程还在，所以「是否活着」以心跳为准（6 秒内算活跃）。
let overlayLastBeat = 0
const OVERLAY_BEAT_TTL = 6000
function overlayAlive() {
  return overlayActive === true || (Date.now() - overlayLastBeat) < OVERLAY_BEAT_TTL
}

// 和「唤起 agent」用同一套目标会话选择逻辑（当前主视图 > 空壳 > 最近活动）。
// 由 index.js 在 apply 时注入，避免这里重复实现一遍（也避免两边不一致）。
let pickTarget = null
// DSH 服务句柄，apply 时注入
let controller = null
let sessions = null
let workspaceRegistry = null
// agent preset 注册表服务：用来把自定义模式的 id 解析成它声明的名字。
// 内置模式不走它（内置 preset 没有 name，靠 MODE_LABEL 中文映射）。
let agentPresets = null
let logger = null

/**
 * 覆盖层里用户选中的会话。
 *
 * ★ 用户明确要求：「发送逻辑不再按照当前 DSH 选中会话，而是覆盖层选中哪个发哪个」。
 *   所以只要这个值非空，一律用它，不再走 pickTarget。
 *   覆盖层没选（空字符串）时退回 pickTarget —— 保持向后兼容，
 *   也让「刚打开还没点会话」有个合理默认。
 */
let selectedSessionId = ''

/** 上一次投递用的 requestId 前缀，只用于日志排查。 */
let seq = 0

/**
 * 待回答的提问（用户说的「你提问题的情况下」）。
 *
 * ★ 为什么要在覆盖层里接管：
 *   覆盖层是全屏置顶窗口（WS_EX_TOPMOST），物理上盖住了 DSH 网页 ——
 *   用户根本点不到网页里的问题选项。必须在覆盖层自己身上把这个问答做了。
 *
 * ★ 做法：监听 DSH 的 user-questions/request（waterfall 事件）。
 *   覆盖层开着时返回一个 Promise，等用户点完再 resolve；
 *   覆盖层没开就 next() 交还给 DSJ 自己的界面。
 *
 * 只保留一条：同一时刻用户只可能在回答一个问题，多出来的排队反而混乱。
 */
let pendingQuestion = null
/**
 * 老 /answer 路径用（镜像模式下不会赋值）。
 * ⚠ 覆盖层作答**不再走这里** —— 宿主侧 resolve 不了官方卡片，见 overlayAnswers。
 */
let pendingResolve = null

/**
 * 覆盖层刚提交的答案，等**浏览器侧**来取走。
 *
 * ★ 为什么要有这个「信箱」：
 *   真正握着 waterfall 的是浏览器侧那个 `$on('user-questions/request')`
 *   （client.js），它返回什么 DSH 就收到什么。宿主侧的 hook 不一定能拿到
 *   同一个请求（两个进程/两套 ctx）。
 *   所以覆盖层提交 → 存进这里 → 浏览器侧轮询 `/overlay-answer` 取走 →
 *   在它自己的 waterfall 里返回 → 答案真正生效。
 *
 * key = `${sessionId}|${callId}`，取走即删（一次性）。
 */
const overlayAnswers = new Map()

/**
 * 全局兜底的那一份提问（只给不带 id 的老诊断路径用）。
 *
 * ⚠ 不要再拿它做「认领给某个会话」的兜底 —— 那正是串台污染的来源。
 *   按会话的提问一律走 storedQuestions / mirrorQuestions。
 */
let mirrorQuestion = null

/**
 * 按会话隔离的镜像提问。
 *
 * ★ 为什么不能只用一个 mirrorQuestion：覆盖层侧栏能看到所有会话，
 *   如果提问是全局的，切到别的会话也会看到 A 会话的问题 —— 串台。
 *   client.js 镜像时带上 sessionId（用户提问时正看着的那个会话），
 *   这里按会话存；/question?id=xxx 只返回该会话的提问，
 *   /sessions 也据此给对应会话打上 questionPending 标记（标题画黄）。
 */
const mirrorQuestions = new Map()   // sessionId -> shaped question

/**
 * 提问的真实归属（sessionId -> shaped question），只由 installQuestionHook 写。
 *
 * 和 mirrorQuestions 的区别：
 *   mirrorQuestions —— 网页侧 client.js 上报的镜像，归属靠「覆盖层选中会话」猜。
 *   storedQuestions —— host 侧 hook 拿 request.agent.id 得到的**真实**归属。
 * 两者都查，真实的优先。
 */
const storedQuestions = new Map()

// ================= 提权审批（独立于提问，绝不共用通道）=================
// 和提问一样采用「双通道并存」：网页侧 client.js 镜像审批给覆盖层显示，
// 覆盖层作答写进信箱，网页侧轮询信箱并调官方审批卡片的 answer()，
// 任一边作答另一边自动消失。host 侧不接管 waterfall（只放行）。
//
// ★ 这套和提问完全独立：不碰 storedQuestions / overlayAnswers / user-questions。
const mirrorApprovals = new Map()        // sessionId -> { toolName, reason, callId }
const overlayApprovalAnswers = new Map() // sessionId -> 'allowed-once'|'rejected'（一次性）

/**
 * 保留导出以兼容 index.js 的调用。
 * host 侧只放行，不做任何作答 —— 审批由网页侧 client.js 的
 * ctx.remote.$on('approval/request') 镜像 + 官方卡片 answer 完成。
 */
export function installApprovalHook(ctx) {
  // 故意空实现：真正的镜像在 client.js。留空函数避免改 index.js 的调用点，
  // 也避免 host 侧误抢 waterfall 导致官方卡片悬挂。
  void ctx
}

/** 把 request 翻译成覆盖层能画的样子（只留标题和选项文案）。 */
function shapeQuestion(request) {
  const qs = Array.isArray(request?.questions) ? request.questions : []
  if (qs.length === 0) return null

  // 一次只画第一个问题 —— DSH 的提问工具通常是单问题，
  // 多问题依次弹会让覆盖层的交互状态变复杂，先保证最常见的情况能用。
  const q = qs[0]
  const options = Array.isArray(q?.options) ? q.options : []
  return {
    id: typeof q?.id === 'string' ? q.id : 'q0',
    header: typeof q?.header === 'string' ? q.header : '',
    question: typeof q?.question === 'string' ? q.question : '',
    detail: typeof q?.detail === 'string' ? q.detail : '',
    multiSelect: q?.multiSelect === true,
    options: options.map((o, i) => ({
      index: i,
      label: typeof o?.label === 'string' ? o.label : '',
      description: typeof o?.description === 'string' ? o.description : '',
    })),
  }
}

/**
 * 注册提问接管。由 index.js 在 apply 时调用。
 *
 * ★ 核心机制：并行 race，不是接管。
 *
 *   调用 next() 会拿到 DSH 网页 answerer 的答案 Promise，但我们**不 await 它**，
 *   而是把它和「覆盖层作答」的 Promise 一起丢进 Promise.race。
 *     · 网页先答 → 网页赢，DSH 弹窗正常收起
 *     · 覆盖层先答 → 覆盖层赢，答案直接交回这个 waterfall
 *   两边都活着，谁先答谁赢。网页永远不会被堵。
 *
 * ★ 为什么不能 await 一个裸 Promise 再返回（老做法）：
 *   那样 waterfall 会挂在这里，后面的网页 answerer 永远轮不到，
 *   DSH 自己的弹窗就出不来（用户明确要求两边都要显示）。
 *   next() 一调，网页那张卡片就正常渲染了 —— 差别就在这一句。
 *
 * ★ 归属：用 request.agent 拿「提问真正所属」的会话。
 *   早期用覆盖层当前选中的 selectedSessionId 当归属 → 串台（Bug B）。
 *   现在优先用 agent.id；拿不到才退回 selectedSessionId。
 *   ⚠ request.agent 在 host 侧 ctx.on 里是真实 Agent 对象，不是 scoped 代理，
 *     读它的 id 不会抛 without-inject（网页侧 ctx.remote.$on 才会）。
 */
export function installQuestionHook(ctx) {
  if (typeof ctx?.on !== 'function') return
  try {
    ctx.on('user-questions/request', (request, next) => {
      // ★ 绝不按「覆盖层开没开」提前 return。
      //
      //   这里原来有一句 `if (overlayActive !== true) return next()`，是致命 bug：
      //   overlayActive 只在 AIControl 启动时 POST /overlay?active=1 才会置 true，
      //   而 DSH 一重启这个变量就清零了 —— AIControl 进程还在跑、但不会再上报。
      //   结果 hook 每次都直接 next() 返回：
      //     · 提问没进 storedQuestions → 覆盖层轮询 /question 永远 null（不显示）
      //     · 没有 pendingResolve → /mirror-answer 退化成发文字（DSH 的题还挂着）
      //   两个用户可见的 bug 都是这一句造成的。
      //
      // ★ 只 next() 放行，宿主侧**不参与作答**。
      //
      //   这里是几轮反复踩出来的结论：
      //     · 官方 answerer 会创建自己的 waterfall channel 并挂在卡片上；
      //       只要宿主侧 race 先返回，那个 channel 就永远没人 resolve ——
      //       工具拿到答案了，但**网页卡片一直挂着**（用户一直看到的现象）。
      //     · 所以宿主 hook 只能负责「把提问记下来给覆盖层显示」，
      //       真正的作答必须由浏览器侧调官方卡片的 answer() 完成。
      const webAnswer = next()
      if (webAnswer === undefined || typeof webAnswer.then !== 'function') return webAnswer

      const shaped = shapeQuestion(request)
      if (shaped === null) return webAnswer

      // 提问真正所属的会话 id（优先 agent，覆盖层选中只是兜底）。
      let ownerSid = ''
      try {
        const aid = request?.agent?.id
        if (typeof aid === 'string' && aid !== '') ownerSid = aid
      } catch (e) {
        // 极少数情况下 agent 是代理，读 id 会抛 —— 退回选中会话，绝不冒泡。
        void e
      }
      if (ownerSid === '') ownerSid = selectedSessionId

      // 只记录，供覆盖层轮询显示；不作答。
      storedQuestions.set(ownerSid, shaped)
      mirrorQuestion = shaped
      if (ownerSid !== '') mirrorQuestions.set(ownerSid, shaped)
      logger?.info?.(`[control-bridge] question mirrored sid=${ownerSid || 'unknown'}`)

      // 提问结束（无论谁答的）就清掉显示用的镜像。
      // ★ 按会话删（两份镜像都要清），但要先确认「当前存的还是这道题」——
      //   否则同一会话紧接着来了新提问，会被这次收尾误删。
      const clearMirror = () => {
        if (ownerSid !== '') {
          const curStored = storedQuestions.get(ownerSid)
          if (curStored === undefined || curStored.id === shaped.id) storedQuestions.delete(ownerSid)
          const curMirror = mirrorQuestions.get(ownerSid)
          if (curMirror === undefined || curMirror.id === shaped.id) mirrorQuestions.delete(ownerSid)
          overlayAnswers.delete(ownerSid + '|')
        }
        if (mirrorQuestion === shaped) mirrorQuestion = null
        if (pendingQuestion === shaped) pendingQuestion = null
      }
      // ★ 原样返回官方答案：卡片由官方自己管，绝不会挂住。
      return webAnswer.then(
        (v) => { clearMirror(); return v },
        (e) => { clearMirror(); throw e },
      )
    }, { global: true })
  } catch (e) {
    // hook 注册失败最多覆盖层看不到提问，绝不能拖垮 DSH 提问。
    logger?.info?.(`[control-bridge] question hook failed: ${e?.message ?? e}`)
  }
}

/**
 * 解析「这次该发到哪个会话」。
 *
 * ★ 优先级：覆盖层选中的 > DSH 当前主视图。
 *   用户明确要求发送目标跟着覆盖层走，所以选过就绝不回退。
 *
 * 为什么集中成一个函数：状态、发送、停止、插话、撤销五处都要用它，
 * 分散写五遍迟早有一处漏改，就会出现「按钮显示 A 会话状态、
 * 消息却发到 B 会话」这种极难查的错位。
 */
async function resolveSessionId() {
  if (selectedSessionId !== '') {
    return { id: selectedSessionId, branch: 'overlay' }
  }
  const target = await pickTarget?.()
  return { id: target?.id ?? '', branch: target?.branch ?? 'auto' }
}

/**
 * 读一个会话的实时状态。
 *
 * SessionState = { cursor, active, running, queue, pendingInput }
 *   running —— Agent 正在跑一轮（决定按钮「能不能停」）
 *   queue   —— 排队 / 插话 / 上下文三类，placement 区分
 *
 * ⚠ 只有 placement === 'queued' 才算「排队」。
 *   'steering' 是已经在插话路上的一条，'context' 是附加上下文，
 *   这两类都不该让按钮变红 —— 否则用户点一下插话，按钮立刻变红，
 *   再点一下又要插一次，来回打架。
 */
async function readState(sessionId) {
  if (controller === null || typeof controller.state !== 'function') {
    return { error: 'no-sessionController' }
  }
  try {
    const st = await controller.state({ sessionId }, new AbortController().signal)
    const queue = Array.isArray(st?.queue) ? st.queue : []
    const queued = queue.filter((q) => q?.placement === 'queued')
    return {
      running: st?.running === true,
      queued: queued.length,
      // 排队里最后一条（最新）的 id —— 点红按钮时把它提升为插话
      queuedIds: queued.map((q) => q?.id).filter((v) => typeof v === 'string'),
      pendingInput: Array.isArray(st?.pendingInput) ? st.pendingInput : [],
    }
  } catch (e) {
    return { error: String(e?.message ?? e).slice(0, 200) }
  }
}

/**
 * 状态 → 按钮形态。
 *
 * ★ 判定依据是「用户点过 ↑、内容已进队列」这件事，不是「agent 忙不忙」。
 *   上一版写成「running 且 queued>0 就红」是错的 —— agent 一忙按钮就红，
 *   用户还没点任何东西，看不出发生了什么。
 *
 *   pending 由 C# 侧传上来（它记得自己点发送时发生了什么），
 *   这里只做校验：pending 且队列里确实还留着一条，才算「待插话」。
 *
 * @param {object} st  readState 的结果
 * @param {boolean} pending  调用方认为「这段内容已在队列里等着」
 * @param {boolean} hasText  输入框里有没有内容（C# 侧传上来）
 */
function buttonFor(st, pending, hasText) {
  if (st?.error) return 'send' // 读不到状态就当空转，至少能发出去
  // 用户点过 ↑、内容确实还在排队 —— 这才该是红按钮。
  //
  // ⚠ 还要要求 running：agent 已经空闲了，队列里剩的东西会紧接着执行，
  //   这时候「插话」已经没有意义（没有正在跑的一轮可插），
  //   红按钮留着只会骗人。
  if (pending === true && st.queued > 0 && st.running === true) return 'interrupt'
  if (!st.running) return 'send'
  // agent 在忙：输入框里有字 → 还是向上箭头（用户想发送，不想停止）；
  //               空着     → 方框（没东西可发，唯一的用处就是停任务）
  //
  // ★ 这一条不能省。只看 running 的话，用户一边等一边打字，
  //   按钮一直是方框，他不知道「现在能发」。
  if (hasText === true) return 'send'
  return 'stop'
}

/** 把 HTTP body 读成字符串（和 index.js 里 readJsonBody 一样的做法）。 */
async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  try {
    const v = JSON.parse(text)
    return v !== null && typeof v === 'object' ? v : {}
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

/**
 * 投一条文字进会话。
 *
 * mode 的语义（DSH 只有这两个字面量有效）：
 *   'queue' —— 排队，等当前任务跑完再处理
 *   'steer' —— 插话，立刻插进当前这一轮
 */
async function deliver(text, mode, sessionId) {
  if (controller === null || typeof controller.prompt !== 'function') {
    return { ok: false, error: 'no-sessionController' }
  }
  const content = [{ type: 'text', text }]
  try {
    await controller.prompt({
      requestId: `control-bridge-${Date.now()}-${seq++}`,
      sessionId,
      mode,
      content,
    }, new AbortController().signal)
    return { ok: true, sessionId, mode }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e).slice(0, 300) }
  }
}

/** 路由处理器。挂在 /api/control-bridge 前缀下。 */
export async function bridgeRoute(req, res) {
  // ⚠ req.url 带完整前缀（webServer 按最长 prefix 接管，不会剥掉），
  //   必须自己剥。不剥的话所有分支都对不上 → return false 且不写响应 → 请求挂死。
  //
  // ⚠ 剥前缀之后还要剥掉 ?query —— 否则 '/status?pending=0&text=1' 和
  //   '/status' 不相等，带参数的请求全部 404（实测踩到）。
  //   query 里的参数从 raw 里单独读，不影响路径匹配。
  const raw = req.url ?? '/'
  const qIdx = raw.indexOf('?')
  const rawPath = qIdx >= 0 ? raw.slice(0, qIdx) : raw
  const path = rawPath.startsWith(PREFIX)
    ? (rawPath.slice(PREFIX.length).replace(/\/+$/u, '') || '/')
    : rawPath
  const method = (req.method ?? 'GET').toUpperCase()

  // ── 状态：AIControl 轮询这个来决定按钮画什么 ────────────────────────
  //
  // pending 由调用方带上来（query 参数）：它记得自己点过 ↑、
  // 那段内容应该还在队列里。这里拿它和 DSH 的真实队列对一下 ——
  // 对不上（比如 agent 已经跑完了、那条已经消化掉）就自动回落成蓝按钮，
  // 不会一直停在红按钮上骗人。
  if (path === '/status' || path === '/') {
    if (method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    const pending = /[?&]pending=1(?:&|$)/.test(raw)
    // 输入框里有没有字 —— C# 侧知道，必须由它告诉我们。
    // 桥接层不持有输入框内容，光靠 DSH 状态判不出这一条。
    const hasText = /[?&]text=1(?:&|$)/.test(raw)
    const resolved = await resolveSessionId()
    const sessionId = resolved.id
    if (sessionId === '') {
      // 没有会话可发 —— 按钮保持空转形态，点了也不会消失
      sendJson(res, 200, {
        ok: true, running: false, queued: 0, sessionId: '', button: 'send',
      })
      return
    }
    const st = await readState(sessionId)
    const btn = buttonFor(st, pending, hasText)
    sendJson(res, 200, {
      ok: true,
      running: st.running === true,
      queued: st.queued ?? 0,
      sessionId,
      button: btn,
      // 告诉调用方「你标记的那条还在不在队列里」——
      // 不在了就说明已经被执行掉，该清掉本地的 pending 标记
      pendingAlive: pending && (st.queued ?? 0) > 0,
      ...(st.error ? { warning: st.error } : {}),
    })
    return
  }

  // ── 发送文字 ────────────────────────────────────────────────────────
  if (path === '/send') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    const body = await readBody(req)
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (text === '') {
      sendJson(res, 400, { ok: false, error: 'empty-text' })
      return
    }

    const resolved = await resolveSessionId()
    const sessionId = resolved.id
    if (sessionId === '') {
      sendJson(res, 409, { ok: false, error: 'no-session' })
      return
    }

    // 先看当前状态，决定是排队还是插话：
    //   空转     → queue（其实会立刻开始执行，效果等同直接发）
    //   有任务   → queue（排到后面，用户要的就是这个）
    //   ⚠ 这里**不**自动插话。插话是用户点红按钮的明确动作，
    //     自动插话会把正在跑的任务打断，用户没有表达这个意图。
    const st = await readState(sessionId)
    const mode = 'queue'
    const r = await deliver(text, mode, sessionId)
    // queued=true 告诉调用方「这条只是排上了队、还没执行」——
    // 它据此保留输入框里的文字并变红，等用户决定插话还是撤销。
    const queued = st.running === true
    logger?.info?.(`[control-bridge] send -> ${JSON.stringify({ ...r, wasRunning: st.running === true, queued })}`)
    sendJson(res, r.ok ? 200 : 500, { ...r, queued, wasRunning: st.running === true })
    return
  }

  // ── 结束当前任务（蓝圆 + 方框） ──────────────────────────────────────
  if (path === '/stop') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    if (controller === null || typeof controller.cancel !== 'function') {
      sendJson(res, 500, { ok: false, error: 'no-sessionController' })
      return
    }
    const resolved = await resolveSessionId()
    const sessionId = resolved.id
    if (sessionId === '') {
      sendJson(res, 409, { ok: false, error: 'no-session' })
      return
    }
    try {
      controller.cancel({ sessionId })
      logger?.info?.(`[control-bridge] cancel session=${sessionId}`)
      sendJson(res, 200, { ok: true, cancelled: true, sessionId })
    } catch (e) {
      sendJson(res, 500, { ok: false, error: String(e?.message ?? e).slice(0, 300) })
    }
    return
  }

  // ── 把排队提升为插话（点红按钮） ────────────────────────────────────
  if (path === '/promote') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    if (controller === null || typeof controller.updateQueue !== 'function') {
      sendJson(res, 500, { ok: false, error: 'no-sessionController' })
      return
    }
    const resolved = await resolveSessionId()
    const sessionId = resolved.id
    if (sessionId === '') {
      sendJson(res, 409, { ok: false, error: 'no-session' })
      return
    }
    const st = await readState(sessionId)
    if (st.error) {
      sendJson(res, 500, { ok: false, error: st.error })
      return
    }
    const ids = st.queuedIds ?? []
    if (ids.length === 0) {
      sendJson(res, 409, { ok: false, error: 'no-queued-item' })
      return
    }
    // 把排队中的每一条都提升为插话 —— 用户点红按钮的意思是
    // 「别等了，我现在就要说」，队列里积的几条都该立刻进入。
    let promoted = 0
    let lastError = ''
    for (const itemId of ids) {
      try {
        await controller.updateQueue({
          sessionId,
          itemId,
          action: { kind: 'steer' },
        })
        promoted++
      } catch (e) {
        lastError = String(e?.message ?? e).slice(0, 200)
      }
    }
    logger?.info?.(`[control-bridge] promote ${promoted}/${ids.length} session=${sessionId}`)
    sendJson(res, promoted > 0 ? 200 : 500, {
      ok: promoted > 0, promoted, total: ids.length,
      ...(lastError ? { error: lastError } : {}),
    })
    return
  }

  // ── 撤销排队（点垃圾桶） ────────────────────────────────────────────
  // 用户把内容标成待插话之后反悔了：把队列里那条撤掉，
  // 文字还在输入框里（C# 侧负责留着），颜色恢复成普通蓝色。
  if (path === '/cancel') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    if (controller === null || typeof controller.updateQueue !== 'function') {
      sendJson(res, 500, { ok: false, error: 'no-sessionController' })
      return
    }
    const resolved = await resolveSessionId()
    const sessionId = resolved.id
    if (sessionId === '') {
      sendJson(res, 409, { ok: false, error: 'no-session' })
      return
    }
    const st = await readState(sessionId)
    if (st.error) {
      sendJson(res, 500, { ok: false, error: st.error })
      return
    }
    const ids = st.queuedIds ?? []
    if (ids.length === 0) {
      // 队列里已经没有东西了（可能 agent 刚好跑完把它消化掉）——
      // 这不算失败，C# 侧照样该把 pending 标记清掉、恢复蓝色
      sendJson(res, 200, { ok: true, removed: 0, note: 'already-empty' })
      return
    }
    let removed = 0
    let lastError = ''
    for (const itemId of ids) {
      try {
        await controller.updateQueue({
          sessionId,
          itemId,
          action: { kind: 'remove' },
        })
        removed++
      } catch (e) {
        lastError = String(e?.message ?? e).slice(0, 200)
      }
    }
    logger?.info?.(`[control-bridge] cancel ${removed}/${ids.length} session=${sessionId}`)
    sendJson(res, 200, {
      ok: true, removed, total: ids.length,
      ...(lastError ? { warning: lastError } : {}),
    })
    return
  }

  // ── 覆盖层上下线通知（灵动岛据此隐藏/恢复） ─────────────────────────
  // AIControl 启动时由它自己调一次 /overlay?active=1，
  // 退出时调 /overlay?active=0。不过 C# 被强杀就调不到了，
  // 所以 main.cjs 那边也会在子进程 exit 时兜底调一次。
  if (path === '/overlay') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    const active = /[?&]active=1(?:&|$)/.test(raw)
    overlayActive = active === true
    notifyOverlay(active)
    logger?.info?.(`[control-bridge] overlay active=${active}`)
    sendJson(res, 200, { ok: true, active })
    return
  }

  // ── 覆盖层心跳：C# 每 2s 打一次，让审批 hook 判断覆盖层是否活着 ──────
  if (path === '/overlay-beat') {
    overlayLastBeat = Date.now()
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end('{"ok":true}')
    return
  }

  // ── 会话列表：覆盖层左侧那一栏用 ───────────────────────────────────
  if (path === '/sessions') {
    if (method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    sendJson(res, 200, { ok: true, ...(await listSessions()) })
    return
  }

  // ── 某个会话的历史 ──────────────────────────────────────────────────
  if (path === '/history') {
    if (method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    // 会话 id 从 query 里取（可能是任意字符串，只接受安全字符集，
    // 免得把奇怪的东西塞进 URL 或日志）
    const m = /[?&]id=([A-Za-z0-9._:-]{1,128})/.exec(raw)
    const id = m !== null ? m[1] : ''
    if (id === '') {
      sendJson(res, 400, { ok: false, error: 'missing-id' })
      return
    }
    // before=SEQ：从该 seq 往前取更早的一页（覆盖层滑到顶时触发）
    const bm = /[?&]before=(\d+)/.exec(raw)
    const beforeSeq = bm !== null ? Number(bm[1]) : undefined
    const r = await readHistory(id, beforeSeq)
    sendJson(res, r.ok ? 200 : 500, r)
    return
  }

  // ── 切换覆盖层选中的会话 ────────────────────────────────────────────
  // 发送目标从此跟着它走，不再看 DSH 主视图选中了谁。
  if (path === '/select') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    const m = /[?&]id=([A-Za-z0-9._:-]{1,128})/.exec(raw)
    const id = m !== null ? m[1] : ''
    if (id === '') {
      sendJson(res, 400, { ok: false, error: 'missing-id' })
      return
    }
    selectedSessionId = id
    logger?.info?.(`[control-bridge] select ${id}`)
    sendJson(res, 200, { ok: true, sessionId: id })
    return
  }

  // ── 会话权限：GET 即时查单个；POST 设置 ──────────────────────────────
  // GET /permission?id=xxx → 只读这一个会话的权限，不遍历全部、不轮询。
  //   覆盖层右键菜单时用，拿到真实档位再画蓝色高亮（事件触发，非定时）。
  // POST body: { id, permission }  permission ∈ read-only|workspace-write|danger-full-access
  if (path === '/permission') {
    if (method === 'GET') {
      const pm = /[?&]id=([A-Za-z0-9._:-]{1,128})/.exec(raw)
      const sid = pm !== null ? pm[1] : ''
      let permission = ''
      if (sid !== '' && typeof controller?.projections === 'function') {
        try {
          const p = await controller.projections({ sessionId: sid }, new AbortController().signal)
          const values = p?.values ?? p
          if (values !== null && typeof values === 'object') {
            const v = values.permissions?.currentValue
            if (typeof v === 'string') permission = v
          }
        } catch {}
      }
      sendJson(res, 200, { ok: true, permission })
      return
    }
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    const body = await readBody(req)
    const sid = typeof body?.id === 'string' ? body.id : ''
    const permission = typeof body?.permission === 'string' ? body.permission : ''
    const r = setSessionPermission(sid, permission)
    logger?.info?.(`[control-bridge] permission ${sid} -> ${permission}: ${r.ok}`)
    sendJson(res, r.ok ? 200 : 400, { ok: r.ok, ...(r.ok ? {} : { error: r.error }) })
    return
  }

  // ── 提权审批（独立通道，和提问完全分开）──────────────────────────────
  // 覆盖层轮询这个：有镜像审批就画「允许/拒绝」弹窗。
  if (path === '/approval') {
    if (method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    const am = /[?&]id=([A-Za-z0-9._:-]{1,128})/.exec(raw)
    const sid = am !== null ? am[1] : ''
    const pending = sid !== '' ? (mirrorApprovals.get(sid) ?? null) : null
    sendJson(res, 200, { ok: true, approval: pending })
    return
  }

  // 网页侧 client.js 上报审批镜像：{ sessionId, toolName, reason, callId }
  if (path === '/mirror-approval') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    const body = await readBody(req)
    const sid = typeof body?.sessionId === 'string' ? body.sessionId : ''
    if (sid !== '') {
      mirrorApprovals.set(sid, {
        toolName: typeof body?.toolName === 'string' ? body.toolName : '',
        reason: typeof body?.reason === 'string' ? body.reason : '',
        callId: typeof body?.callId === 'string' ? body.callId : '',
      })
      overlayApprovalAnswers.delete(sid)
    }
    logger?.info?.(`[control-bridge] approval mirrored sid=${sid || 'unknown'}`)
    sendJson(res, 200, { ok: true })
    return
  }

  // 覆盖层提交审批结果：{ id, outcome }  outcome ∈ allowed-once|rejected
  // 写进信箱，网页侧轮询 /overlay-approval-answer 取走并调官方卡片 answer()。
  if (path === '/approval-answer') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    const body = await readBody(req)
    const sid = typeof body?.id === 'string' ? body.id : ''
    const outcome = body?.outcome
    if (sid === '' || (outcome !== 'allowed-once' && outcome !== 'rejected')) {
      sendJson(res, 400, { ok: false, error: 'bad-approval' })
      return
    }
    if (mirrorApprovals.has(sid)) overlayApprovalAnswers.set(sid, outcome)
    sendJson(res, 200, { ok: true })
    return
  }

  // 网页侧答完后清镜像（让覆盖层弹窗收起）。body: { id }
  if (path === '/clear-approval-mirror') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    const body = await readBody(req)
    const sid = typeof body?.id === 'string' ? body.id : ''
    if (sid !== '') {
      mirrorApprovals.delete(sid)
      overlayApprovalAnswers.delete(sid)
    }
    sendJson(res, 200, { ok: true })
    return
  }

  // 网页侧取走覆盖层的审批答案（一次性，取走即删）
  if (path === '/overlay-approval-answer') {
    const am = /[?&]sessionId=([A-Za-z0-9._:-]{1,128})/.exec(raw)
    const sid = am !== null ? am[1] : ''
    const outcome = sid !== '' ? (overlayApprovalAnswers.get(sid) ?? null) : null
    if (sid !== '' && outcome !== null) {
      overlayApprovalAnswers.delete(sid)
      mirrorApprovals.delete(sid)   // 已答，覆盖层也该收起
    }
    sendJson(res, 200, { ok: true, outcome })
    return
  }

  // ── 待回答的提问 ────────────────────────────────────────────────────
  // 覆盖层轮询这个：有内容就在左半屏下半屏画出来让用户选。
  if (path === '/question') {
    if (method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    // 带 id 时只返回「那个会话」的提问 —— 切会话互不串台。
    const qm = /[?&]id=([A-Za-z0-9._:-]{1,128})/.exec(raw)
    const sid = qm !== null ? qm[1] : ''
    let question
    if (sid !== '') {
      // ★ 只按会话取，绝不做「全局问题认领给任意查询者」的兜底。
      //   那个兜底是串台污染的直接来源：A 会话有问题时，覆盖层切到 B 会话
      //   也来查 /question?id=B，全局那条就被认领给 B 了 —— B 被污染。
      //   真实归属由 hook 的 request.agent.id 写进 storedQuestions，
      //   网页镜像由 /mirror 写入（它现在也从 client 拿到了真实会话 id）。
      question = storedQuestions.get(sid) ?? mirrorQuestions.get(sid) ?? null
    } else {
      // 不带 id：老诊断路径，只认全局那一份。
      question = mirrorQuestion ?? pendingQuestion
    }
    sendJson(res, 200, { ok: true, question })
    return
  }

  // ── 镜像提问上报（网页侧 client.js 调用）──────────────────────────────
  // 网页侧收到 user-questions/request 后，把问题复制一份 POST 到这里，
  // 覆盖层轮询 /question 就能画出来。网页自己的界面不动、照常能答。
  if (path === '/mirror') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    const body = await readBody(req)
    // body 已经是 shapeQuestion 的样子：{ id, header, question, options:[{label,description}], multiSelect }
    const shaped = body && typeof body === 'object'
      && Array.isArray(body.options) && body.options.length > 0
      ? {
          id: typeof body.id === 'string' ? body.id : 'mirror',
          header: typeof body.header === 'string' ? body.header : '',
          question: typeof body.question === 'string' ? body.question : '',
          detail: typeof body.detail === 'string' ? body.detail : '',
          multiSelect: body.multiSelect === true,
          options: body.options.map((o, i) => ({
            index: i,
            label: typeof o?.label === 'string' ? o.label : '',
            description: typeof o?.description === 'string' ? o.description : '',
          })),
        }
      : null
    // ★ 归属优先用 client.js 传来的真实会话 id（它现在用 ctx.sessions.scopeOf(owner)
    //   拿到了提问真正所属的会话）。以前这里硬用 selectedSessionId —— 那是
    //   「覆盖层当前选中」，和提问所属完全是两回事，切会话就串台。
    //   selectedSessionId 只作老客户端没传 sid 时的兜底。
    const bodySid = typeof body?.sessionId === 'string' && body.sessionId !== ''
      ? body.sessionId
      : ''
    const sid = bodySid !== '' ? bodySid : (typeof selectedSessionId === 'string' ? selectedSessionId : '')
    if (sid !== '') {
      if (shaped !== null) mirrorQuestions.set(sid, shaped)
      else mirrorQuestions.delete(sid)
    } else {
      // 连兜底都没有：只供不带 id 的老路径诊断，不进 Map，免得以 '' 为 key 串台。
      mirrorQuestion = shaped
    }
    logger?.info?.(`[control-bridge] mirror question ${shaped ? shaped.question.slice(0, 40) : 'cleared'} session=${sid || 'global'}`)
    sendJson(res, 200, { ok: true, sessionId: sid })
    return
  }

  // ── 浏览器侧来取「覆盖层刚才提交的答案」────────────────────────────
  // 真正握着 waterfall 的是浏览器侧，它取走答案后自己返回，DSH 才真正收到。
  if (path === '/overlay-answer') {
    if (method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    const sm = /[?&]sessionId=([A-Za-z0-9._:-]{1,128})/.exec(raw)
    const cm = /[?&]callId=([^&]{1,128})/.exec(raw)
    const sid = sm !== null ? sm[1] : ''
    const callId = cm !== null ? decodeURIComponent(cm[1]) : ''
    const key = sid + '|' + callId
    const answer = overlayAnswers.get(key) ?? null
    if (answer !== null) overlayAnswers.delete(key)   // 一次性，取走即删
    sendJson(res, 200, { ok: true, answer })
    return
  }

  // ── 覆盖层点选镜像提问后，把选择投进会话 ─────────────────────────────
  // 覆盖层点选项走的是老 /answer，但镜像模式没有 pendingResolve，会 409。
  // 所以 C# 那边点镜像选项时改调这里：把选中的 label 当作用户输入发进会话。
  if (path === '/mirror-answer') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    const body = await readBody(req)
    const selected = Array.isArray(body?.selected)
      ? body.selected.filter((s) => typeof s === 'string')
      : []
    const custom = typeof body?.custom === 'string' ? body.custom : ''

    // 这次回答投进的会话 —— 用它清掉「那个会话」的提问标记。
    const resolved = await resolveSessionId()
    const answerSid = resolved.id

    // ★ 一律走信箱，交给浏览器侧调官方卡片作答 —— 宿主侧不再自己 resolve。
    //
    //   为什么删掉原来的「HIT handle → h.resolve()」分支：
    //   那样确实能让工具拿到答案（agent 也继续跑了），但官方 answerer 创建的
    //   waterfall channel 也永远不会被 resolve，于是**网页卡片一直挂着**。
    //   用户反复反馈的就是这个。宿主侧没有能力结束那张卡片，只有浏览器侧
    //   拿着 PendingQuestion.answer() 才行。
    const bodySid = typeof body?.sessionId === 'string' && body.sessionId !== ''
      ? body.sessionId
      : ''
    const answerSidFinal = bodySid !== '' ? bodySid : answerSid
    if (answerSidFinal !== '') {
      const shapedForAnswer = storedQuestions.get(answerSidFinal)
        ?? mirrorQuestions.get(answerSidFinal)
        ?? pendingQuestion
      // callId 可能缺失（老 C#）；浏览器侧用空串作 key，单题场景够用。
      const callIdForAnswer = typeof body?.callId === 'string' ? body.callId : ''
      overlayAnswers.set(answerSidFinal + '|' + callIdForAnswer, {
        answers: [{
          id: shapedForAnswer?.id ?? 'q0',
          selected,
          ...custom !== '' ? { custom } : {},
        }],
      })
      // ★ 立刻清掉显示用的镜像 —— 覆盖层弹窗要马上收起。
      //
      //   这里踩过一次坑：早先想「等浏览器侧真正答完再清，避免割裂感」，
      //   结果 hook 的 clearMirror 只按对象同一性删得掉宿主那份，
      //   网页侧 POST /mirror 存的另一份残留 → 覆盖层轮询 /question
      //   一直拿到这道题，弹窗关不掉（用户反馈的「DSH 卡片消失了、
      //   操控转移还停在回答模式」就是这个）。
      //   现在按会话直接删，两份都清，不依赖任何对象同一性。
      storedQuestions.delete(answerSidFinal)
      mirrorQuestions.delete(answerSidFinal)
      if (answerSid !== '' && answerSid !== answerSidFinal) {
        storedQuestions.delete(answerSid)
        mirrorQuestions.delete(answerSid)
      }
      if (mirrorQuestion === shapedForAnswer) mirrorQuestion = null
      if (pendingQuestion === shapedForAnswer) pendingQuestion = null
      logger?.info?.(`[control-bridge] mirror-answer queued sid=${answerSidFinal} ${JSON.stringify(selected)}`)
      sendJson(res, 200, { ok: true, selected, mode: 'queued', sessionId: answerSidFinal })
      return
    }

    // 答完收起覆盖层面板：清掉本会话的镜像，别让它继续标黄/弹出。
    if (answerSid !== '') {
      mirrorQuestions.delete(answerSid)
      storedQuestions.delete(answerSid)
    }
    mirrorQuestion = null
    // 选项优先；没有选项就用自定义文字；都没有就是「跳过」——
    // 跳过也投一条明确标记，让 agent 知道用户主动跳过了这道题，流程能继续。
    const text = selected.length > 0 ? selected.join('、')
      : (custom.trim() !== '' ? custom : '（跳过此题）')
    if (answerSid === '') {
      sendJson(res, 409, { ok: false, error: 'no-session' })
      return
    }
    const r = await deliver(text, 'queue', answerSid)
    logger?.info?.(`[control-bridge] mirror-answer -> ${text.slice(0, 40)}`)
    sendJson(res, r.ok ? 200 : 500, { ...r, sent: true, text })
    return
  }

  // ── 回答 ────────────────────────────────────────────────────────────
  if (path === '/answer') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    const body = await readBody(req)
    const resolve = pendingResolve
    if (resolve === null) {
      sendJson(res, 409, { ok: false, error: 'no-pending-question' })
      return
    }
    // selected 是选项 label 数组；DSH 的答案是选中的 label
    const selected = Array.isArray(body.selected)
      ? body.selected.filter((s) => typeof s === 'string')
      : []
    const custom = typeof body.custom === 'string' ? body.custom : undefined

    try { resolve.resolve({ selected, custom }) } catch {}

    logger?.info?.(`[control-bridge] answer ${JSON.stringify({ selected })}`)
    sendJson(res, 200, { ok: true, selected })
    return
  }

  sendJson(res, 404, { ok: false, error: 'unknown-path', path })
}

/**
 * 列出可选会话。
 *
 * 数据来自 sessions.list.getSnapshot()：
 *   byId[id] 里有 title / updatedAt / running / blank / retainedBy
 * 按最后活动时间倒序 —— 用户最可能接着聊的就是刚聊完的那个。
 *
 * ⚠ 子会话（origin === 'subagent'）不列：那是 agent 自己派生的，
 *   用户不该在侧栏里手动选它发消息。
 */
/**
 * 查一个会话的标题。查不到返回空字符串。
 *
 * 标题存在 Session 的 projections 里（不是 SessionSummary 的字段）。
 * 用 controller.projections({sessionId}) 读，失败就当没有 ——
 * 标题只是显示用，读不到不能影响列表本身。
 *
 * 结果缓存：标题不会频繁变，同一个会话不重复查。
 */
const titleCache = new Map()

/**
 * 后台补标题队列。
 *
 * ★ 为什么单独一个队列：
 *   /sessions 必须在几毫秒内返回（C# 每 2 秒轮询一次）。
 *   在 handler 里对 40 个会话串行查投影 = 40 次 RPC，整个 DSH 主进程被堵住，
 *   用户感受就是「打开覆盖层后整个程序卡」。
 *
 *   改成：handler 只用内存数据返回，缺的标题扔进这个队列，
 *   由空闲定时器**一次只查一个**，查完写缓存，下次轮询自然就带出来了。
 *   —— 慢一点没关系，绝对不能卡。
 */
const titleQueue = []
const titleQueued = new Set()
let titleDraining = false

function queueTitleFetch(sessionId) {
  if (titleQueued.has(sessionId)) return
  titleQueued.add(sessionId)
  titleQueue.push(sessionId)
  if (!titleDraining) {
    titleDraining = true
    // 用 setImmediate 起步，别在 HTTP handler 的同一个 tick 里干活
    setTimeout(drainTitleQueue, 0)
  }
}

async function drainTitleQueue() {
  // 一次只取一个，每两个之间让出事件循环 —— 保证主进程始终能响应
  while (titleQueue.length > 0) {
    const id = titleQueue.shift()
    try {
      const t = await titleOf(id)
      if (t !== '') titleCache.set(id, t)
      else titleCache.set(id, '')   // 查不到也记下，别反复查
    } catch {}
    titleQueued.delete(id)

    // 让出：给 HTTP 和其它定时器一个插入的机会
    await new Promise((r) => setTimeout(r, 30))
  }
  titleDraining = false
}

async function titleOf(sessionId) {
  // 缓存里已有（包括"查过但确实没有"的空串）就直接返回，别重复查
  if (titleCache.has(sessionId)) return titleCache.get(sessionId)

  let title = ''
  try {
    if (typeof controller?.projections === 'function') {
      const p = await controller.projections(
        { sessionId }, new AbortController().signal,
      )
      // projections 的形状：{ kind:'sequenced', values:{...} } 或 null
      const values = p?.values ?? p
      if (values !== null && typeof values === 'object') {
        // 常见键名都试一遍 —— DSH 不同版本叫法不一样
        for (const key of ['title', 'sessionTitle', 'name', 'summary']) {
          const v = values[key]
          if (typeof v === 'string' && v.trim() !== '') { title = v.trim(); break }
        }
      }
    }
  } catch {}

  titleCache.set(sessionId, title)
  return title
}

/**
 * 取「已归档」的会话 id 集合。
 *
 * ★ 正确来源：workspaceRegistry.archivedSessionIds（registry-global 归档集合）。
 *   这是查 DSH 源码确认的 —— dsh-api-workspace-controller/lib/index.js 里：
 *     archiveSession()   → workspaceRegistry.archiveSession(id)
 *     unarchiveSession() → workspaceRegistry.unarchiveSession(id)
 *     两者的返回值都是 [...workspaceRegistry.archivedSessionIds]
 *   说明这个属性就是权威的归档清单。
 *
 * ⚠ 不要用 record.sessionIds：那是工作区里的会话列表，
 *   归档掉的**仍在里面**（实测 188 个，等于全部），拿它过滤没有效果。
 *
 * 读不到返回 null → 调用方跳过过滤（宁可多显示，不能清空）。
 */
function archivedSessionIds() {
  try {
    const raw = workspaceRegistry?.archivedSessionIds
    if (raw === undefined || raw === null) return null
    // 可能是 Set、也可能是数组，两种都收
    const ids = new Set()
    if (typeof raw[Symbol.iterator] === 'function') {
      for (const id of raw) {
        if (typeof id === 'string' && id !== '') ids.add(id)
      }
    }
    return ids
  } catch (e) {
    logger?.info?.(`[control-bridge] archivedSessionIds failed: ${e?.message ?? e}`)
    return null
  }
}

// 权限档 → 底层 sandbox/approval 值。直接用 session.append 写这两个事件
// （setSandboxMode / setApprovalPolicy 的实现就是 append），绕开 preset 表，
// 这样 read-only 即使不在 preset 表里也能设，且完全不改 DSH 配置。
const PERMISSION_KNOBS = {
  'read-only': { sandbox: 'read-only', approval: 'ask' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
  'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
}

/** 设置某会话的权限档。返回 { ok, permission?, error? }。 */
function setSessionPermission(sessionId, permission) {
  const knob = PERMISSION_KNOBS[permission]
  if (knob === undefined) return { ok: false, error: 'unknown-permission' }
  const session = sessions?.get?.(sessionId)
  if (session === null || session === undefined || typeof session.append !== 'function') {
    return { ok: false, error: 'session-not-live' }
  }
  try {
    // append 这两个事件就是权威写路径（setSandboxMode/setApprovalPolicy 内部如此）。
    // 重复 append 同一档是幂等的，只是多一条日志，不影响投影结果。
    session.append('sandbox/mode', { mode: knob.sandbox })
    session.append('approval/policy', { policy: knob.approval })
    return { ok: true, permission }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e).slice(0, 200) }
  }
}

// 会话模式（内置 agent preset id → 中文显示名），和 DSH 的 locales.ts 一致：
// standard=标准模式、cordis=创造模式、ptc=PTC 模式、minimal=极简模式。
const MODE_LABEL = {
  standard: '标准模式',
  cordis: '创造模式',
  ptc: 'PTC 模式',
  minimal: '极简模式',
}

// 自定义 preset 的 id→name 缓存。agentPresets.list() 每次调用可能触发 RPC，
// 所以只在遇到未知 id 时懒加载一次，缓存 30 秒；内置模式直接走 MODE_LABEL。
let presetNames = null
let presetNamesAt = 0
let presetNamesLoading = false
const PRESET_NAMES_TTL = 30_000

/**
 * 把 agent preset id 解析成显示名。
 * 内置 → 中文映射；自定义 → agentPresets.list() 里该 preset 声明的 name。
 * 解析不到返回 ''（覆盖层就不显示模式行）。
 */
function modeLabelFor(id) {
  if (typeof id !== 'string' || id === '') return ''
  if (MODE_LABEL[id] !== undefined) return MODE_LABEL[id]
  if (agentPresets === null || typeof agentPresets.list !== 'function') return ''

  const now = Date.now()
  if ((presetNames === null || now - presetNamesAt > PRESET_NAMES_TTL) && !presetNamesLoading) {
    // 异步刷新，先按旧缓存（或空）应答，下一轮 /sessions 就能拿到新名字。
    // loading 标志防止同一批 /sessions 里多个自定义会话各触发一次 list()。
    presetNamesLoading = true
    Promise.resolve(agentPresets.list())
      .then((presets) => {
        if (Array.isArray(presets)) {
          const m = Object.create(null)
          for (const p of presets) {
            if (typeof p?.id === 'string' && typeof p?.name === 'string' && p.name.trim() !== '') {
              m[p.id] = p.name.trim()
            }
          }
          presetNames = m
          presetNamesAt = Date.now()
        }
      })
      .catch(() => {})
      .finally(() => { presetNamesLoading = false })
  }
  if (presetNames !== null && presetNames[id] !== undefined) return presetNames[id]
  return ''
}

async function listSessions() {
  const items = []
  try {
    // ★ 主数据源：controller.list()（返回 Promise，必须 await）。
    //   之前用 sessions.list.getSnapshot().byId，实测拿到空列表 ——
    //   那个快照是「客户端主视图保留的会话」，桌面覆盖层不是 Web 客户端，
    //   拿不到 byId 里那些带 retainedBy 的行。
    //   list() 是 SessionListValue 的正式入口，返回所有可见会话的摘要。
    const snap = sessions?.list?.getSnapshot?.()
    const byId = snap?.byId

    let rows = []
    try {
      const r = await controller?.list?.({}, new AbortController().signal)
      if (Array.isArray(r?.items)) rows = r.items
      else if (Array.isArray(r)) rows = r
    } catch (e) {
      logger?.info?.(`[control-bridge] controller.list failed: ${e?.message ?? e}`)
    }

    // list() 拿不到就退回快照（有些环境下快照里是齐的）
    if (rows.length === 0 && byId !== null && typeof byId === 'object') {
      rows = Object.entries(byId).map(([id, v]) => ({ sessionId: id, ...v }))
    }

    // ★ 过滤掉「已归档」的会话。
    //   controller.list() 返回的 SessionListValue 里归档的也在，
    //   而 SessionSummary 没有 archived 字段 —— 归档集合只在
    //   workspaceRegistry.archivedSessionIds（查源码确认）。
    const archived = archivedSessionIds()

    if (archived !== null && archived.size > 0) {
      const before = rows.length
      rows = rows.filter((r) => {
        const id = typeof r?.sessionId === 'string'
          ? r.sessionId
          : (typeof r?.id === 'string' ? r.id : '')
        return id !== '' && !archived.has(id)
      })
      logger?.info?.(`[control-bridge] 归档过滤：${before} -> ${rows.length}（归档 ${archived.size}）`)
    }

    // ★ 返回【未归档的全部】会话（按更新时间排序），不再截断到 MAX_SESSIONS。
    //   归档的已在上面过滤掉；侧栏已支持滚动，所以全部列出也能看。
    //   标题走纯内存、不 RPC，所以全量返回不会卡主进程。
    rows.sort((a, b) => (Number(b?.updatedAt ?? 0)) - (Number(a?.updatedAt ?? 0)))

    for (const row of rows) {
      if (row === null || typeof row !== 'object') continue
      if (row.origin === 'subagent') continue
      const id = typeof row.sessionId === 'string'
        ? row.sessionId
        : (typeof row.id === 'string' ? row.id : '')
      if (id === '') continue

    // 标题：只用**本地已有**的数据算，绝不在这里做 RPC。
    //
    // ⚠ 之前这里对每个会话 await titleOf() —— 40 个会话就是 40 次串行 RPC，
    //   而这个 handler 跑在 DSH 主进程里，C# 每 2 秒轮询一次 /sessions，
    //   等于每 2 秒把主进程堵死 40 次 RPC 的时间（实测整个程序卡住）。
    //   现在这一层只读内存：summary.title → 快照 → cwd → id 末位。
    //   缺失的标题交给后台任务慢慢补（见 queueTitleFetch）。
    let title = typeof row.title === 'string' ? row.title.trim() : ''
    if (title === '' && byId !== null && typeof byId === 'object') {
      const t = byId[id]?.title
      if (typeof t === 'string') title = t.trim()
    }
    if (title === '') {
      const cached = titleCache.get(id)
      if (typeof cached === 'string') title = cached
    }
    if (title === '' && typeof row.cwd === 'string' && row.cwd !== '') {
      const seg = row.cwd.replace(/[\\/]+$/, '').split(/[\\/]/)
      title = seg[seg.length - 1] || ''
    }
    if (title === '') {
      title = '会话 ' + id.slice(-6)
    }

    // 标题还是占位的 → 排进后台队列，下次轮询就能拿到真标题
    if (!titleCache.has(id)) queueTitleFetch(id)

      // 会话模式 = 该会话 committed 的 agent preset。
      // controller.list() 的每行 summary 都带 projections.values.agentPreset
      // （standard/cordis/ptc/minimal/自定义 id/null，见 dsh-api-session-controller/list.ts）。
      // 内置做中文映射，自定义从 agentPresets.list() 的 name 解析。
      const presetId = row.projections?.values?.agentPreset
      const mode = modeLabelFor(presetId)

      // 会话权限档：projections.values.permissions.currentValue
      // = read-only | workspace-write | danger-full-access | custom | auto。
      const rawPerm = row.projections?.values?.permissions?.currentValue
      const permission = typeof rawPerm === 'string' ? rawPerm : ''

      items.push({
        id,
        title: title !== '' ? title : '新会话',
        mode,
        permission,
        updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : 0,
        running: row.running === true,
        // 该会话有 agent 提问待答 —— 覆盖层据此把标题画成黄色。
        // 真实归属（storedQuestions）和网页镜像都算，不用全局兜底，避免串台。
        questionPending: storedQuestions.has(id) || mirrorQuestions.has(id),
        blank: row.blank === true,
      })
    }
  } catch (e) {
    logger?.info?.(`[control-bridge] listSessions failed: ${e?.message ?? e}`)
    return { items: [], selected: selectedSessionId, error: String(e?.message ?? e).slice(0, 200) }
  }

  items.sort((a, b) => b.updatedAt - a.updatedAt)
  logger?.info?.(`[control-bridge] listSessions -> ${items.length} 个会话`)
  return { items, selected: selectedSessionId }
}

/**
 * 读一个会话的历史消息。
 *
 * 只用两种事件：
 *   user/message      用户说的
 *   assistant/message agent 回的
 * 工具调用/结果、turn 边界这些不显示 —— 覆盖层是给用户看对话的，
 * 不是调试器；混进 tool/call 会让内容又长又乱。
 *
 * ⚠ 用 events() 而不是 follow()：
 *   follow 是流式订阅，为一次读取开流太重；events 是一次性分页读。
 */
async function readHistory(sessionId, beforeSeq) {
  if (controller === null || typeof controller.events !== 'function') {
    return { ok: false, error: 'no-sessionController' }
  }
  try {
    const req = { address: { kind: 'session', sessionId }, maxMessages: 120 }
    // 带 beforeSeq 就是「从这条往前翻一页更早的」，不带就是取最新一页。
    if (beforeSeq !== undefined) req.beforeSeq = beforeSeq
    const page = await controller.events(req, new AbortController().signal)
    const records = Array.isArray(page?.records) ? page.records : []
    const msgs = []

    for (const rec of records) {
      const ev = rec?.event
      if (ev === undefined) continue
      if (ev.type !== 'user/message' && ev.type !== 'assistant/message') continue

      const role = ev.type === 'user/message' ? 'user' : 'assistant'

      // 只显示真人打的字。DSH 会把系统提醒（时间采样、system-reminder 等）
      // 也记成 user/message，但它们的 source.kind 不是 'user'。
      // 不滤掉的话历史里全是蓝色长篇系统文字，把真对话淹了。
      if (role === 'user') {
        const kind = ev.data?.source?.kind
        if (kind !== 'user') continue
      }

      const text = textOfMessage(ev.data)
      if (text === '') continue
      msgs.push({ role, text, seq: ev.seq, time: ev.time })
    }

    // earliestSeq = 本页最早一条的 seq，覆盖层滑到顶时用它当 beforeSeq 再翻一页。
    const earliestSeq = msgs.length > 0 ? msgs[0].seq : undefined
    return { ok: true, sessionId, messages: msgs, hasMore: page?.hasMore === true,
      earliestSeq }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e).slice(0, 300) }
  }
}

/**
 * 从消息事件的 data 里抽出纯文本（content 是 block 数组）。
 *
 * ⚠ 用户消息和 assistant 消息的结构不一样：
 *   · assistant/message：内容在 data.message.content
 *   · user/message：data 本身就是消息体，内容在 data.content（没有 .message 这层）
 *   以前只认 data.message.content，导致所有用户消息被当成空串丢掉，
 *   历史里只剩 assistant。这里两种都兼容。
 */
function textOfMessage(data) {
  if (!data) return ''
  // assistant / system / developer：data.message.content
  // user：data.content 本身
  const content = Array.isArray(data?.message?.content)
    ? data.message.content
    : (Array.isArray(data?.content) ? data.content : null)
  if (!content) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('').trim()
}

/**
 * 在 apply 时调用，把 DSH 服务句柄注进来。
 *
 * ⚠ 只更新「本次真有值」的字段，不能用 `?? null` 覆盖。
 *   三个服务（controller / sessions / workspaceRegistry）各有独立的
 *   inject 回调，到达顺序不确定。若先到的那个把后到的字段写成 null，
 *   后到的那次又会把先到的写回 null —— 结果总有一边是空的，
 *   表现为「归档过滤不生效」或「列表为空」这类随机故障。
 *
 * @param {{ controller?: object, sessions?: object, workspaceRegistry?: object,
 *           pick?: () => Promise<{id:string}|null>, log?: object,
 *           overlay?: (active:boolean)=>void }} deps
 */
export function configureBridge(deps) {
  if (deps?.controller !== undefined && deps.controller !== null) controller = deps.controller
  if (deps?.sessions !== undefined && deps.sessions !== null) sessions = deps.sessions
  if (deps?.workspaceRegistry !== undefined && deps.workspaceRegistry !== null) {
    workspaceRegistry = deps.workspaceRegistry
  }
  if (deps?.agentPresets !== undefined && deps.agentPresets !== null) {
    agentPresets = deps.agentPresets
  }
  if (typeof deps?.pick === 'function') pickTarget = deps.pick
  if (deps?.log !== undefined && deps.log !== null) logger = deps.log
  if (typeof deps?.overlay === 'function') onOverlayChange = deps.overlay
}