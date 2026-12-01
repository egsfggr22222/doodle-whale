/**
 * 表情特效 —— 照搬插件 ball/dist/app.js 里那一套。
 *
 * 原版是 React 组件：状态里存 effects 数组，渲染成 span，靠 CSS 动画飞走，
 * TTL 到点从数组里删掉。这里没有 React，但机制完全一样 ——
 * 造一个 span、加类名、设个定时器删掉，CSS 动画负责表现。
 *
 * 四种特效（原版的类名和动画曲线都照抄）：
 *   heart  两颗爱心一前一后飘上去       920ms
 *   bubble 嘴边的气泡，位置跟朝向有关   1100ms
 *   sweat  汗滴（出错时）                1000ms
 *   dizzy  星星绕头顶转（拍拍时）        无限循环，由动画时间控制
 *
 * 时间常量也是照抄的，改之前先看原版：
 *   EFFECT_TTL_MS / CELEBRATION_* 在 app.js 的 WhalePetController 里。
 */

// 每种特效活多久（毫秒）—— 对应原版 EFFECT_TTL_MS
const EFFECT_TTL_MS = {
  heart: 920,
  bubble: 1100,
  sweat: 1000,
}

let root = null
let nextId = 1

export function initEffects() {
  root = document.getElementById('fx')
  return root
}

/** 一颗爱心 = 原版 HeartPair：左右各一颗，右边那颗小一号、晚 110ms。 */
export function playHeart() {
  if (!root) return
  const id = nextId++

  const left = document.createElement('span')
  left.className = 'heart heartLeft'
  left.textContent = '♥'
  left.setAttribute('aria-hidden', 'true')

  const right = document.createElement('span')
  right.className = 'heart heartRight'
  right.textContent = '♥'
  right.setAttribute('aria-hidden', 'true')

  root.append(left, right)

  // ⚠ TTL 取右边那颗的结束时间（110ms 延迟 + 920ms），
  //   否则右边会演到一半被删掉，看着像闪了一下。
  setTimeout(() => {
    left.remove()
    right.remove()
  }, EFFECT_TTL_MS.heart + 120)
}

/**
 * 气泡。锚点在嘴那一侧，跟当前朝向有关 ——
 * 原版 bubbleOrigin()：yaw 0 朝左，π 朝右，取 forwardX = -cos(yaw)。
 */
export function playBubble(yaw) {
  if (!root) return
  const forwardX = -Math.cos(yaw ?? 0)
  // 原版把 x 夹在 34..286（那是 320 宽的宠物盒），这里按实际宽度等比缩放
  const w = window.innerWidth
  const scale = w / 320
  const x = Math.min(286 * scale, Math.max(34 * scale, 160 * scale + forwardX * 126 * scale))
  const y = 70 * (window.innerHeight / 240)

  const b = document.createElement('span')
  b.className = 'bubble'
  b.style.left = `${x}px`
  b.style.top = `${y}px`
  b.style.setProperty('--bubble-drift', `${((nextId % 3) - 1) * 12}px`)
  b.style.setProperty('--bubble-scale', `${0.8 + (nextId % 3) * 0.2}`)
  b.setAttribute('aria-hidden', 'true')
  nextId++
  root.appendChild(b)
  setTimeout(() => b.remove(), EFFECT_TTL_MS.bubble)
}

/** 汗滴。原版出错时一颗一颗往外冒，这里一次一颗。 */
export function playSweat() {
  if (!root) return
  const s = document.createElement('span')
  s.className = 'sweat'
  s.textContent = '💧'
  s.setAttribute('aria-hidden', 'true')
  root.appendChild(s)
  setTimeout(() => s.remove(), EFFECT_TTL_MS.sweat)
}

// ── 头顶星星（拍拍） ───────────────────────────────────────────────────
// 原版是 mood === 'dizzy' 时渲染，动画无限循环，靠 mood 退出时才消失。
// 这里用一个定时器模拟：演这么久就收。
const DIZZY_DURATION_MS = 2200
let dizzyEl = null
let dizzyTimer = null

export function playDizzy(durationMs = DIZZY_DURATION_MS) {
  if (!root) return
  if (dizzyEl) {
    // 已经在转：只延长结束时间，不要叠第二圈星星
    clearTimeout(dizzyTimer)
  } else {
    dizzyEl = document.createElement('span')
    dizzyEl.className = 'dizzyOrbit'
    dizzyEl.innerHTML =
      '<span class="star one">★</span>' +
      '<span class="star two">★</span>' +
      '<span class="star three">★</span>'
    dizzyEl.setAttribute('aria-hidden', 'true')
    root.appendChild(dizzyEl)
  }
  dizzyTimer = setTimeout(() => {
    dizzyEl?.remove()
    dizzyEl = null
    dizzyTimer = null
  }, durationMs)
}

/** 「拍拍」+ 一点爱心，手感更像原版：拍一下它高兴。 */
export function celebrate() {
  playHeart()
  playBubble(0)
  playBubble(Math.PI)
  // 原版庆祝会连续冒爱心，这里补两轮
  setTimeout(playHeart, 260)
  setTimeout(playHeart, 560)
}
