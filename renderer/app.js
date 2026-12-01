/**
 * 渲染进程入口：鲸鱼 3D 动画 + 游动 + 拖动转向。
 *
 * 两套坐标系要分清：
 *   · motion.js 里的 (x, y) 是「宠物盒在屏幕上的左上角」，单位 CSS 像素；
 *   · Electron 窗口左上角就等于这个 (x, y)。
 * 所以每帧把 motion 算出的位置发给主进程 setBounds，鲸鱼就游起来了。
 *
 * 拖动反过来：鼠标拖动 → 喂给 motion.pointerMove → motion 自己算出
 * 窗口该去哪、鲸鱼该朝哪（directionYaw），窗口位置和模型转向一起变。
 */

import { createWhaleScene } from './whale/scene.js'
import { WhaleMotionController, PET_WIDTH, PET_HEIGHT, setPetSize } from './motion.js'
import { initEffects, playHeart, playBubble, playSweat, playDizzy, celebrate } from './effects.js'

const canvas = document.getElementById('c')

const scene = createWhaleScene(canvas)

// WebGL 上下文：命中判定（readPixels 采样光标处 alpha）要用，
// 必须在 sampleAlpha 之前拿到。
const gl = canvas.getContext('webgl2') || canvas.getContext('webgl')

// 屏幕尺寸由主进程给（渲染进程的 window.innerWidth 是窗口自己的尺寸，不是屏幕）
let screenW = 1920
let screenH = 1080

const motion = new WhaleMotionController(screenW, screenH)
// 桌面宠不吸附角落：放手就停在那儿，不要自己滑回角落
motion.setSnapToCorner(false)

/**
 * 计算宠物盒（=窗口）的合法活动范围。
 *
 * 要求（用户原话）：「至少可以移到屏幕外面去移一半」。
 *
 * ⚠ 这里用的是**屏幕物理边界**（screen.bounds），不是 workArea ——
 *   workArea 扣掉了任务栏，用它算边界的话窗口停在任务栏上面，
 *   鲸鱼永远够不着屏幕底边。桌宠本来就该能压到任务栏上。
 *
 * 边界 = 「窗口最多一半出屏」：
 *     minX = -sizeW / 2               左边最多出去一半
 *     maxX = 屏幕宽 - sizeW / 2        右边最多出去一半
 *
 * ⚠ 为什么不是「至少留 40px 在屏内」：鲸鱼画在窗口**正中**，窗口只剩
 *   40px 露在屏内时，鲸鱼本体（约 300px 宽）早就整只在屏外了 —— 人看到的是
 *   「鲸鱼游丢了」。改成按窗口一半算，出屏一半时鲸鱼正好也剩一半在外面。
 */
const KEEP_FRACTION = 0.5 // 窗口最多一半出屏

// 演示模式（主进程 --stay）：整窗不出界。
const STAY_IN_SCREEN = window.pet?.stay === true

function computeBounds(w, h, sizeW, sizeH) {
  if (STAY_IN_SCREEN) {
    return { minX: 0, minY: 0, maxX: Math.max(0, w - sizeW), maxY: Math.max(0, h - sizeH) }
  }
  const keepX = Math.round(sizeW * KEEP_FRACTION)
  const keepY = Math.round(sizeH * KEEP_FRACTION)
  return {
    minX: -(sizeW - keepX),
    minY: -(sizeH - keepY),
    maxX: w - keepX,
    maxY: h - keepY,
  }
}

function applyBounds(w, h) {
  screenW = w
  screenH = h
  motion.resize(w, h)
  motion.setMovementBounds(computeBounds(w, h, PET_WIDTH, PET_HEIGHT))
}

// 窗口尺寸固定不变，所以不需要监听 resize —— 初始化时设一次就够。
function resize() {
  const dpr = window.devicePixelRatio || 1
  scene.resize(window.innerWidth, window.innerHeight, dpr)
}
resize()

// 让主进程告诉我们屏幕尺寸，并把初始位置摆好
window.pet?.ready()

// 主进程回传屏幕尺寸时更新活动范围
window.pet?.onScreen?.((w, h) => {
  applyBounds(w, h)
})

// ── 上游外部状态 ────────────────────────────────────────────────────────
// 验证项目不接 DSH 会话，mood 平时固定 idle；
// 「拍拍」会临时切到 dizzy —— 3D 晕倒翻转就是靠这个 mood 驱动的。
const activity = { mood: 'idle', intensity: 0 }
motion.setActivity(activity)

// 晕倒状态：mood 切成 dizzy 一段时间后自动恢复 idle。
// 原版是上游把 mood 推成 dizzy、再由上游撤掉；这里没有上游，
// 自己用定时器模拟「拍一下晕一会儿」。
const DIZZY_DURATION_MS = 2200
let dizzyTimer = null

function setMood(mood, durationMs = 0) {
  activity.mood = mood
  motion.setActivity(activity)
  if (dizzyTimer !== null) {
    clearTimeout(dizzyTimer)
    dizzyTimer = null
  }
  if (durationMs > 0) {
    dizzyTimer = setTimeout(() => {
      dizzyTimer = null
      activity.mood = 'idle'
      motion.setActivity(activity)
      window.pet?.rlog('dizzy over -> idle')
    }, durationMs)
  }
  window.pet?.rlog(`mood=${mood}`)
}

// ── 特效层 ──────────────────────────────────────────────────────────────
initEffects()
// 当前朝向给气泡定位用（气泡锚在嘴那一侧）
let currentYaw = 0

// ── 进场 / 退场旋转动画 ────────────────────────────────────────────────
// 照搬插件 DIVE_JS（ball/deskpet.py 里的 _intro_spin / whale_dive 那一段），
// 参数一个都没改：
//
//   显（进场）：yaw -2.6 圈 → 0，scale 0.001 → 1，pitch -0.5 → 0，缓出
//   隐（退场）：yaw 0 → +3.4 圈，scale 1 → 0.001，pitch 0 → 0.5，缓入
//   时长：隐 1150ms、显 1050ms
//
// ⚠ 消失的终点必须是 0.001 而不是 0：scale=0 会除零，用一个极小数。
//   原版注释写着不能停在 0.02 —— 那样在 200px 窗口里还剩几个像素，
//   用户看到「关掉之后有个小点在那儿」。
//
// ⚠ 演动画期间加锁（toggleBusy）：原版为这事专门加过 _toggle_lock。
//   不加锁的话连点几下，几次动画会同时在跑、互相抢 rotate/scale，
//   表现是鲸鱼卡顿、窗口忽隐忽现。
const DIVE_LEAVE_MS = 1150
const DIVE_ENTER_MS = 1050
const TINY_SCALE = 0.001

let diveAnim = null // { timer, done }

function playDive(leaving) {
  return new Promise((resolve) => {
    const dur = leaving ? DIVE_LEAVE_MS : DIVE_ENTER_MS

    const fromYaw = leaving ? 0 : -Math.PI * 2 * 2.6
    const toYaw = leaving ? Math.PI * 2 * 3.4 : 0
    const fromScale = leaving ? 1 : TINY_SCALE
    const toScale = leaving ? TINY_SCALE : 1
    const fromPitch = leaving ? 0 : -0.5
    const toPitch = leaving ? 0.5 : 0

    const ease = leaving
      ? (t) => t * t
      : (t) => 1 - (1 - t) * (1 - t)

    // ⚠ 用 setInterval + Date.now() 驱动，**不用 requestAnimationFrame**。
    //
    //   原因（踩了两次）：窗口从隐藏恢复时，rAF 会集中补帧 —— 一秒钟内
    //   连发几十上百次回调，而我们却在外面按真实时间采样。两次实测的结果：
    //     · 用 performance.now() 当起点：首帧时间戳和记下的起点不同源，
    //       动画瞬间跑完（t 一上来就是 1）
    //     · 用帧内时间戳 + 每帧最小步长：加起来变成「加速跑」，
    //       1050ms 的动画在 300ms 内就演完了，采样永远错过
    //
    //   setInterval 是墙钟驱动，不受 rAF 补帧影响，节奏就是真实的 16ms。
    //   渲染靠 tick() 那边每帧读 spin 的值，两条路互不干扰。
    const startWall = Date.now()
    const stepMs = 16

    const timer = setInterval(() => {
      const t = Math.min(1, (Date.now() - startWall) / dur)
      const k = ease(t)
      scene.setSpin(
        fromYaw + (toYaw - fromYaw) * k,
        fromPitch + (toPitch - fromPitch) * k,
        fromScale + (toScale - fromScale) * k,
      )
      if (t >= 1) {
        clearInterval(timer)
        scene.setSpin(toYaw, toPitch, toScale)
        diveAnim = null
        resolve()
      }
    }, stepMs)

    diveAnim = { timer, done: resolve }
  })
}

/** 立刻复位到「完全显示」的姿态，不给动画。 */
function resetSpin() {
  if (diveAnim) {
    clearInterval(diveAnim.timer)
    diveAnim = null
  }
  scene.setSpin(0, 0, 1)
  scene.clearSpin()
}

/**
 * 显示 / 隐藏鲸鱼（托盘点一下、菜单点隐藏都走这里）。
 *
 * 顺序照搬原版：
 *   藏 → 窗口还开着，先演「越转越小」，演完再藏窗口
 *   显 → 先把窗口露出来，再演「从小转到大」
 *
 * ⚠ 「演完再藏」和「藏完再演」的区别是根本性的：
 *   如果先 hide 再演动画，requestAnimationFrame 在隐藏窗口里会被节流到
 *   几乎不跑，动画就卡在第一帧 —— 实测就是 yaw 一直是 0、scale 一直是 1，
 *   然后窗口啪一下没了。所以顺序必须是「先演，演完才 hide」。
 */
let hidden = false
let toggleBusy = false
// 动画期间收到的新意图。原来是直接丢弃 —— 对托盘点击够用（人不可能那么快），
// 但「操控转移」是「藏完 1.4 秒后启动、覆盖层一退出就要求露」，
// 如果用户在动画没演完时按 ESC，露的命令会被丢掉、鲸鱼就一直藏着。
// 所以改成记下最后一次意图，等动画结束再补一次。
let pendingHidden = null

async function setHiddenAnimated(wantHidden) {
  if (wantHidden === hidden && !toggleBusy) return
  // 动画期间拒收新的动画，但记下意图，等这一轮演完再补
  if (toggleBusy) {
    window.pet?.rlog(`toggle queued (anim busy) want=${wantHidden}`)
    pendingHidden = wantHidden
    return
  }
  toggleBusy = true
  try {
    if (wantHidden) {
      // 窗口还在，先演完旋转缩小，再通知主进程 hide
      resetSpin()
      await playDive(true)
      hidden = true
      window.pet?.setVisible(false)
    } else {
      // 先让窗口出来（此时模型应该是极小的一点点）
      scene.setSpin(-Math.PI * 2 * 2.6, -0.5, TINY_SCALE)
      hidden = false
      window.pet?.setVisible(true)
      // ⚠ 给窗口两帧时间真正开始合成，再启动动画。
      //   hide → show 之后立刻开始推时间轴，第一帧可能拖到几百毫秒后，
      //   会看到「窗口先露出来、停一小会儿才开始长大」。
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      await playDive(false)
      resetSpin()
    }
    window.pet?.rlog(`hidden=${hidden}`)
  } finally {
    // ⚠ 一定在 finally 解锁：中途抛异常也得放开，
    //   否则之后所有点击都会被当成「动画在跑」永久丢弃。
    toggleBusy = false
  }

  // 动画演完之后，把期间攒下的最后一次意图补上
  if (pendingHidden !== null) {
    const want = pendingHidden
    pendingHidden = null
    if (want !== hidden) void setHiddenAnimated(want)
  }
}
let last = performance.now()
let frames = 0
let lastSentX = null
let lastSentY = null

function tick(now) {
  const dt = Math.min((now - last) / 1000, 0.1)
  last = now

  // 1) 推进运动控制器：算出宠物盒该在哪、鲸鱼该朝哪
  const frame = motion.step(dt)

  // 2) 窗口跟着宠物盒走（只有真的变了才发，减少 IPC）
  const ix = Math.round(frame.x)
  const iy = Math.round(frame.y)
  if (ix !== lastSentX || iy !== lastSentY) {
    lastSentX = ix
    lastSentY = iy
    window.pet?.moveTo(ix, iy)
  }

  // 3) 把运动信息喂给 3D 场景（游动速度 → 摆尾频率，拖动速度 → 转向）
  currentYaw = forcedYaw !== null ? forcedYaw : frame.yaw
  scene.render(dt, now / 1000, {
    hover: frame.hover,
    dragging: frame.dragging,
    mode: frame.mode,
    speed: frame.speed,
    motionX: frame.motionX,
    motionY: frame.motionY,
    // 测量脚本可以锁死朝向，好逐个角度量包围盒
    yaw: forcedYaw !== null ? forcedYaw : frame.yaw,
    pitch: frame.pitch,
    roll: frame.roll,
    activity,
  })
  frames++
  window.pet?.frame(frames)
  // 低频状态回报（每 300 帧一次），出问题时能看位置/朝向/帧率
  if (frames % 300 === 0) {
    window.pet?.rlog(
      `mode=${frame.mode} pos=(${Math.round(frame.x)},${Math.round(frame.y)}) ` +
      `yaw=${frame.yaw.toFixed(2)} speed=${frame.speed.toFixed(2)} ` +
      `moves=${moveCount} cursor=${cursorHits} through=${clickThrough} zoom=${zoom.toFixed(2)}`,
    )
  }
  requestAnimationFrame(tick)
}
requestAnimationFrame(tick)

// ── 缩放：滚轮无级调节鲸鱼大小 ──────────────────────────────────────────
// 窗口尺寸**固定**，永远是「装得下最大模型」的那个尺寸。
// 理由：窗口透明部分本来就穿透鼠标和点击，做大一点没有任何代价 ——
// 反过来，让窗口跟着鲸鱼一起变才是麻烦：改尺寸要重建窗口、会闪、
// 而且窗口越小鲸鱼能到的范围越受限。
//
// 所以这里是「相机变焦」，不是「窗口变大」：
//   · 画布 / 窗口固定 300x525（= 200x350 基准 × 上限 1.5）；
//   · 鲸鱼本体由 scene.setZoom() 拉近拉远，在同一个窗口里变大变小；
//   · 透明的地方照常穿透，看着就像鲸鱼自己在缩放。
//
// （相机倍数见下面 CAMERA_K 的说明）
const BASE_W = 200 // 对应 deskpet.py 的 WIN_BASE_W
const BASE_H = 350 // 对应 deskpet.py 的 WIN_BASE_H
const ZOOM_MIN = 0.5 // 对应 deskpet.py 的下限判断 `0.5 <= last`
const ZOOM_MAX = 1.5 // 对应 deskpet.py 的 WIN_MAX_SCALE

// 窗口（= 宠物盒）固定尺寸，必须和主进程 main.js 的 WIN_W / WIN_H 一致。
//
// 这个尺寸只决定「留白」，不决定鲸鱼大小 —— 相机距离是按画布尺寸反算的，
// 见下面 CAMERA_K。模型长宽比 1.19:1，所以窗口也按这个比例开，
// 最宽 315 / 最高 266 的鲸鱼在里面左右留 22、上下留 37，转身摆尾都不出界。
const WIN_W = 360
const WIN_H = 340

// 宠物盒一次定死：motion 用它算活动范围和朝向，缩放不再碰它。
setPetSize(WIN_W, WIN_H)
motion.setPetSize(WIN_W, WIN_H)

let zoom = 1

/**
 * 把「插件语义的 zoom」换算成 scene.setZoom() 的参数。
 *
 * 插件里鲸鱼的像素宽就是 200×zoom（窗口宽 = 200·zoom，相机锁死在 11.8）。
 * 这个工程窗口固定，如果相机也锁死，鲸鱼多大就完全由窗口高度决定了 ——
 * 想让它显示得小，就得把窗口开矮，窗口一矮能游的范围又变小，互相绑死。
 *
 * 所以相机距离改成「按画布尺寸反算」：不管窗口开多大，zoom=1 时鲸鱼都是
 * 200px 宽、zoom=1.5 时 300px。窗口尺寸从此只影响留白，不影响鲸鱼大小。
 *
 * 推导（WHALE_W_RATIO 是 --measure 量出来的常数）：
 *   实测  鲸鱼宽 = WHALE_W_RATIO × 画布高 × (11.8 / d)
 *   想要  鲸鱼宽 = 200 × zoom
 *   →     d = WHALE_W_RATIO × 画布高 × 11.8 / (200 × zoom)
 *   而 scene.setZoom(m) 里 d = 11.8 / m
 *   →     m = 200 × zoom / (WHALE_W_RATIO × 画布高)
 */
const WHALE_W_RATIO = 0.6144 // 鲸鱼宽 / 画布高（相机距离 11.8 时实测）
const WHALE_W_AT_ZOOM1 = 200 // 插件语义：zoom=1 时鲸鱼宽 200px

const CAMERA_K = (z) =>
  (WHALE_W_AT_ZOOM1 * z) / (WHALE_W_RATIO * Math.max(1, window.innerHeight))

function applyZoom(next) {
  const z = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, next))
  if (Math.abs(z - zoom) < 0.001) return
  zoom = z
  // 只改相机距离，窗口和宠物盒一动不动
  scene.setZoom(CAMERA_K(zoom))
  window.pet?.rlog(`zoom=${zoom.toFixed(3)} cam=${CAMERA_K(zoom).toFixed(3)} window=${WIN_W}x${WIN_H} (fixed)`)
  // 记住这个大小：关掉后下次启动要用同一个
  scheduleSaveZoom()
}

// 初始比例：和插件一样从 1.0 起步
scene.setZoom(CAMERA_K(zoom))

// 供自检脚本读取当前比例
window.__zoom = () => zoom

// 供边界自检读取 motion 允许的活动范围
window.__motion = () => ({
  minX: motion.minX, maxX: motion.boundsMaxX, minY: motion.minY, maxY: motion.boundsMaxY,
  x: motion.x, y: motion.y, w: motion.width, h: motion.height,
})

// 供自检把宠物盒推到极值（走 motion 的 clamp，不绕开边界）
window.__pushCorner = (corner) => {
  const b = window.__motion()
  const tx = corner === 'left' ? b.minX : b.maxX
  const ty = corner === 'top' ? b.minY : b.maxY
  motion.x = tx
  motion.y = ty
  motion.dragTargetX = tx
  motion.dragTargetY = ty
  return { x: motion.x, y: motion.y }
}

// 供外部直接设一个比例（拍对比图用）
window.__setZoom = (z) => { applyZoom(z); return zoom }

// 量模型在画布上的像素包围盒 —— 用来决定窗口要留多大。
window.__bbox = () => {
  if (!gl) return null
  const w = canvas.width
  const h = canvas.height
  const buf = new Uint8Array(w * h * 4)
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf)
  let x0 = w, y0 = h, x1 = -1, y1 = -1
  for (let y = 0; y < h; y++) {
    const row = y * w * 4
    for (let x = 0; x < w; x++) {
      if (buf[row + x * 4 + 3] > 24) {
        if (x < x0) x0 = x
        if (x > x1) x1 = x
        // WebGL 原点在左下，翻成左上
        const ty = h - 1 - y
        if (ty < y0) y0 = ty
        if (ty > y1) y1 = ty
      }
    }
  }
  if (x1 < 0) return null
  const dpr = window.devicePixelRatio || 1
  return {
    x0: Math.round(x0 / dpr), y0: Math.round(y0 / dpr),
    x1: Math.round(x1 / dpr), y1: Math.round(y1 / dpr),
    w: Math.round((x1 - x0 + 1) / dpr), h: Math.round((y1 - y0 + 1) / dpr),
    canvasW: Math.round(w / dpr), canvasH: Math.round(h / dpr),
  }
}

// 测量用：非 null 时覆盖 yaw（弧度）
let forcedYaw = null

// 供测量脚本强制某个朝向：直接把 yaw 塞给动画器，比拖鼠标快得多。
window.__yawForTest = (deg) => {
  forcedYaw = (deg * Math.PI) / 180
}

// 供自检脚本灌滚轮：同步执行 N 格，返回最终比例。
// 不写成 async IIFE —— executeJavaScript 对带 await 的表达式会包一层，
// 实测在那里报 "Invalid left-hand side in assignment"。
window.__wheel = (deltaY, times) => {
  const c = document.getElementById('c')
  for (let i = 0; i < times; i++) {
    c.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }))
  }
  return zoom
}

canvas.addEventListener('wheel', (e) => {
  // 无级：按滚轮增量连续插值，不是一档一档跳。
  // 每 100 单位 deltaY 对应约 8% 的缩放，再乘 dt 无关的固定系数 ——
  // 鼠标滚一格（deltaY 通常 100~120）约 2~3%，细腻但不会慢到没反应。
  const delta = Math.max(-240, Math.min(240, e.deltaY))
  applyZoom(zoom * Math.exp(-delta * 0.0008))
  e.preventDefault()
}, { passive: false })

// ── 鼠标命中判定 + 穿透切换 ─────────────────────────────────────────────
// 目标：窗口的透明区域对鼠标完全穿透（点得到桌面），只有鲸鱼本体可点可拖。
//
// 做法：
//   · 窗口平时是「穿透」状态（主进程 setIgnoreMouseEvents(true, {forward:true})）；
//     forward 保证穿透时仍能收到 mousemove。
//   · 每次 mousemove 用 readPixels 采样光标处的 alpha：
//     alpha > 阈值 = 在鲸鱼身上 → 关掉穿透，让这个窗口接管点击；
//     否则 → 打开穿透，点击落到桌面上。
//   · 只在状态真的变化时才发 IPC，避免每帧刷。
//
// ⚠ readPixels 能读到像素，靠 scene.js 里 preserveDrawingBuffer: true。
let clickThrough = true
let lastHitAt = 0
// 主进程轮询光标的接收次数，用来确认命判定通道是否真的在工作
let cursorHits = 0

// 命中判定的 alpha 阈值。鲸鱼边缘有抗锯齿，取 24 比较稳。
const HIT_ALPHA = 24

function sampleAlpha(clientX, clientY) {
  if (!gl) return 255
  const dpr = window.devicePixelRatio || 1
  const px = Math.round(clientX * dpr)
  // WebGL 原点在左下角
  const py = Math.round(canvas.height - clientY * dpr - 1)
  if (px < 0 || py < 0 || px >= canvas.width || py >= canvas.height) return 0
  const buf = new Uint8Array(4)
  gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf)
  return buf[3]
}

function setClickThrough(through) {
  if (through === clickThrough) return
  clickThrough = through
  window.pet?.setClickThrough(through)
  canvas.style.cursor = through ? 'default' : 'grab'
  // 穿透状态变化时记一笔，方便排查（只在变化时，不会刷屏）
  window.pet?.rlog(`clickThrough=${through}`)
}

// ── 拖动 ────────────────────────────────────────────────────────────────
let dragging = false

canvas.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return
  // 能收到 mousedown 说明此刻没穿透，也就是光标在鲸鱼身上
  dragging = true
  canvas.style.cursor = 'grabbing'
  const screenX = (lastSentX ?? 0) + e.clientX
  const screenY = (lastSentY ?? 0) + e.clientY
  motion.beginDrag(screenX, screenY)
  e.preventDefault()
})

let moveCount = 0
window.addEventListener('mousemove', (e) => {
  moveCount++
  const screenX = (lastSentX ?? 0) + e.clientX
  const screenY = (lastSentY ?? 0) + e.clientY

  // 拖动中：不切换穿透（否则拖一半会丢事件）
  if (!dragging) {
    const alpha = sampleAlpha(e.clientX, e.clientY)
    const onWhale = alpha > HIT_ALPHA
    setClickThrough(!onWhale)
    // 悬停也要喂给 motion：它用光标位置决定鲸鱼看哪儿
    motion.pointerMove(screenX, screenY)
    if (!onWhale) return
  } else {
    motion.pointerMove(screenX, screenY)
  }
})

// ── 命中判定主通道：主进程轮询的全局光标 ────────────────────────────────
// 窗口穿透时收不到 mousemove（forward 不可靠），所以命中判定靠这条。
// 只有「光标在窗口内」时主进程才发，事件频率 60ms 一次，开销很小。
const HIT_ALPHA_ = 24
window.pet?.onCursorLocal?.((localX, localY) => {
  cursorHits++
  // 拖动中不让穿透，否则拖一半窗口会"漏"掉鼠标
  if (dragging) return
  const alpha = sampleAlpha(localX, localY)
  const onWhale = alpha > HIT_ALPHA_
  setClickThrough(!onWhale)
})

window.addEventListener('mouseup', () => {
  if (!dragging) return
  dragging = false
  canvas.style.cursor = 'grab'
  motion.releaseDrag()
})

window.addEventListener('mouseleave', () => {
  // 光标离开窗口：回到穿透状态，别挡住桌面
  if (!dragging) {
    motion.setHover(false)
    setClickThrough(true)
  }
})
window.addEventListener('blur', () => {
  if (dragging) {
    dragging = false
    motion.releaseDrag()
  }
})

// ── 右键菜单 ────────────────────────────────────────────────────────────
// 右键点在鲸鱼身上才弹菜单（透明区域照样穿透到桌面）。
//
// 位置由主进程算，这里只报锚点 —— 照搬插件：open_pane("menu", screenX, screenY)，
// 主进程的 _pane_rect 按「点在左半屏就往右展开」决定方向。
canvas.addEventListener('contextmenu', (e) => {
  e.preventDefault()
  // 只有在鲸鱼身上才弹（抗锯齿边缘容差同命中判定）
  const alpha = sampleAlpha(e.clientX, e.clientY)
  if (alpha <= HIT_ALPHA) {
    window.pet?.rlog(`contextmenu ignored: alpha=${alpha}`)
    return
  }
  // 屏幕坐标 = 窗口左上角 + 窗口内坐标。
  // lastSentX/Y 是上一帧报给主进程的窗口位置，可能差一帧，
  // 但右键是低频事件，这点偏差无所谓（插件用的也是 event.screenX）。
  const sx = (lastSentX ?? 0) + e.clientX
  const sy = (lastSentY ?? 0) + e.clientY
  window.pet?.rlog(`contextmenu at screen (${sx},${sy})`)
  window.pet?.openMenu(sx, sy)
})

// 菜单点了某项之后主进程转回来，在这里演动画
window.pet?.onMenuCommand?.((id) => {
  window.pet?.rlog(`menu command: ${id}`)
  switch (id) {
    case 'dizzy':
      // 拍拍 → 晕倒。原版的「拍拍」就是让鲸鱼 dizzy 一段时间：
      //   · mood 切 dizzy → 动画器把 petPivot.rotation.x 翻 180°（肚皮朝上）
      //   · 同时叠一个 sinusoidal 摆动（DIZZY_WOBBLE 3.8Hz / 0.12rad）
      //   · 尾巴振幅降到 0.18、漂移停下
      // 这些全在 animation.js 里按 mood 走，这里只要把 mood 切过去。
      // ⚠ 不要再冒爱心 —— 晕倒和庆祝是相反的两件事。
      setMood('dizzy', DIZZY_DURATION_MS)
      playDizzy(DIZZY_DURATION_MS)
      break
    case 'loop':
      // 绕一圈：让 motion 走一次环游（原版叫 startCelebrationLoop）
      motion.startCelebrationLoop?.()
      break
    case 'corner':
      motion.snapToCornerNow?.()
      break
    case 'call-failed':
      // 「唤起 agent」的请求发出去了，但插件那边投递失败（没有会话、
      // sessionController 没就绪等）。冒个汗滴，不静默。
      window.pet?.rlog('summon delivery failed')
      playSweat()
      break
    case 'transfer-failed':
      // 「操控转移」没能拉起来（模块文件缺失 / spawn 失败）。
      // 和上面同一套处理：冒汗滴，不静默。
      window.pet?.rlog('control transfer failed to start')
      playSweat()
      break
    case 'ink':
    case 'call':
    case 'clear':
      // 实验工程里没有画板 / DSH 通道，给个视觉反馈而不是静默失败
      playSweat()
      break
    default:
      break
  }
})

// 吸附开关
window.pet?.onSnap?.((on) => {
  motion.setSnapToCorner(on)
  window.pet?.rlog(`snapToCorner=${on}`)
  // ⚠ 改完必须回报一次：主进程的 petState 是菜单渲染开关文案的唯一来源，
  //   不回传的话菜单永远显示旧文案（点了「开启角落吸附」，
  //   再打开菜单还是写着「开启角落吸附」）。
  reportPetState()
})

// 把宠物状态同步给主进程（菜单渲染开关文案要用）
function reportPetState() {
  window.pet?.reportState({ snapToCorner: motion.snapToCorner === true, zoom })
}
reportPetState()

// ── 启动：恢复上次的鲸鱼大小 ────────────────────────────────────────────
// 关掉时主进程把 zoom 存进 whale-state.json，这里读回来直接套用。
// ⚠ 必须在首帧渲染之前设好，否则会看到「先从 100% 跳成上次的大小」。
async function restoreZoom() {
  try {
    const saved = await window.pet?.getSavedZoom?.()
    if (Number.isFinite(saved) && saved >= ZOOM_MIN && saved <= ZOOM_MAX) {
      // 走 applyZoom 才能把相机距离和内部状态一起对齐
      if (Math.abs(saved - zoom) > 0.001) applyZoom(saved)
      window.pet?.rlog(`restored zoom=${saved.toFixed(3)}`)
    }
  } catch (e) {
    window.pet?.rlog('restore zoom failed: ' + e.message)
  }
}
restoreZoom()

// 大小变化时存一次（滚轮停下来才写，不刷盘）
let saveTimer = null
function scheduleSaveZoom() {
  if (saveTimer !== null) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    window.pet?.saveZoom?.(zoom)
    reportPetState()
  }, 400)
}

// ── 托盘 / 菜单要求「显示 / 隐藏」 ──────────────────────────────────────
// ⚠ 必须按主进程给的参数走，不能写成 setHiddenAnimated(!hidden)：
//   托盘点击是「切换」（不带参数），但「操控转移」进来 / 退出要求的是
//   明确的「藏」和「露」。按取反理解的话，连发两次就自己抵消了。
//
//   main.cjs 现在两处调用都会传参数：
//     · 托盘 / 菜单「隐藏」→ 不传 → 这里按切换处理
//     · 操控转移进入 → true；覆盖层退出 → false
window.pet?.onToggleHidden?.((wantHidden) => {
  // 没给参数（undefined）= 切换
  if (typeof wantHidden !== 'boolean') {
    setHiddenAnimated(!hidden)
    return
  }
  setHiddenAnimated(wantHidden)
})

// ── 退出时演旋转缩小动画 ────────────────────────────────────────────────
// 关 DSH / 关插件 → 主进程发 pet-exit-spin，演完 1150ms 再告诉它可以退出。
window.pet?.onExitSpin?.(async () => {
  try {
    resetSpin()
    await playDive(true)
  } catch (e) {
    window.pet?.rlog('exit spin failed: ' + e.message)
  } finally {
    window.pet?.confirmExit?.()
  }
})

// ── 入场时演旋转放大动画 ────────────────────────────────────────────────
// DSH 启动 / 插件启用 → 主进程发 pet-enter-spin。
// 鲸鱼不能「啪一下出现在桌面上」，要从小转到大。
//
// ⚠ 先把 scale 压到 TINY_SCALE 再演，否则窗口露出的一瞬间会先看到
//   正常大小的一帧，然后才跳回极小 —— 看起来像闪了一下。
window.pet?.onEnterSpin?.(async () => {
  try {
    scene.setSpin(-Math.PI * 2 * 2.6, -0.5, TINY_SCALE)
    hidden = false
    // 给窗口两帧时间真正开始合成，再启动动画（同 setHiddenAnimated 的理由）
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    await playDive(false)
    resetSpin()
    window.pet?.rlog('enter spin done')
  } catch (e) {
    window.pet?.rlog('enter spin failed: ' + e.message)
    resetSpin()
  }
})

// ── 自检：把当前画面导出成 PNG（不依赖屏幕截图，能确认 3D 真的画了东西）──
window.__dumpCanvas = () => canvas.toDataURL('image/png')

// ── 供自检触发特效（不用真的右键） ──────────────────────────────────────
window.__fx = {
  heart: () => playHeart(),
  bubble: () => playBubble(currentYaw),
  sweat: () => playSweat(),
  dizzy: () => playDizzy(),
  celebrate: () => celebrate(),
  // 数一下当前屏幕上有几个特效元素
  count: () => document.getElementById('fx').children.length,
  // 触发「拍拍」的完整效果（切 mood + 星星）
  poke: () => {
    setMood('dizzy', DIZZY_DURATION_MS)
    playDizzy(DIZZY_DURATION_MS)
  },
  // 读当前姿态：晕倒时 pivotX 应该接近 π
  pose: () => scene.getPose(),
  mood: () => activity.mood,
  // 当前比例
  zoom: () => zoom,
  // 是否被藏起来了（动画演完才算）
  isVisible: () => !hidden,
  // 触发一次「显示/隐藏」切换（和托盘点一下走同一条路）
  toggleHidden: () => setHiddenAnimated(!hidden),
  // 触发退出旋转（和主进程发 pet-exit-spin 走同一条路）
  triggerExitSpin: async () => {
    try {
      resetSpin()
      await playDive(true)
    } finally {
      window.pet?.confirmExit?.()
    }
  },
}

// ── 透明健康检查 ────────────────────────────────────────────────────────
let lastReport = 0
let badStreak = 0

function checkAlpha() {
  if (!gl) return
  const w = canvas.width
  const h = canvas.height
  const points = [
    [1, 1],
    [w - 2, 1],
    [1, h - 2],
    [w - 2, h - 2],
  ]
  const px = new Uint8Array(4)
  let maxAlpha = 0
  for (const [x, y] of points) {
    gl.readPixels(x, h - y - 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px)
    if (px[3] > maxAlpha) maxAlpha = px[3]
  }
  const now = performance.now()
  if (now - lastReport > 2000) {
    lastReport = now
    if (maxAlpha > 16) {
      badStreak++
      window.pet?.rlog(`ALPHA WARNING corners alpha=${maxAlpha} (streak ${badStreak})`)
    } else if (badStreak > 0) {
      window.pet?.rlog(`alpha recovered after ${badStreak} bad checks`)
      badStreak = 0
    }
  }
}
setInterval(checkAlpha, 250)
