/**
 * 鲸鱼运动控制器 —— 从插件 src/client/motion.ts 逐字移植。
 *
 * 原版在浏览器里驱动一个 DOM 元素；这里改成驱动 Electron 窗口：
 * 每帧算出的 pet 盒坐标 (x, y) 就是窗口左上角，由主进程 setBounds 应用。
 *
 * 依赖处理：原版依赖 activity.ts 的 IDLE_ACTIVITY / isActiveMood 等，
 * 验证项目里没有会话情绪系统，所以换成一个最小 activity 替身（只有 mood）。
 */

// 宠物盒尺寸 = 窗口尺寸，**随缩放变化**。
//
// ⚠ 这里必须是可变的：窗口越大，鲸鱼能走到的边界越小。
//   窗口左上角最多只能到 (屏幕 - 窗口)，所以 640 的窗口在 1536 宽的屏幕上
//   只能横着走 896px，缩到角落就走不动了。要让鲸鱼到屏幕任何位置，
//   窗口必须和鲸鱼本体一样大 —— 也就是缩放时窗口跟着变。
export let PET_WIDTH = 320
export let PET_HEIGHT = 320

/** 缩放时同步宠物盒尺寸（窗口尺寸会一起改）。 */
export function setPetSize(w, h) {
  PET_WIDTH = w
  PET_HEIGHT = h
}

const MARGIN_X = 14
const MARGIN_Y = 24

const CORNER_SNAP_MIN_DRAG_PX = 24

const clamp = (value, min, max) => Math.max(min, Math.min(max, value))
const blend = (rate, dt) => 1 - Math.exp(-rate * dt)
const easeInOut = (value) => (value < 0.5 ? 2 * value * value : 1 - Math.pow(-2 * value + 2, 2) / 2)

const DRAG_MOVE_EPSILON_PX = 1
const DRAG_MAX_MOVE_SAMPLE_MS = 100

// ── activity 替身：验证项目固定 idle，不需要会话情绪 ──────────────────────
export const IDLE_ACTIVITY = { mood: 'idle', intensity: 0 }
const ACTIVE_MOODS = ['thinking', 'working', 'focused', 'error', 'celebrating']
const isActiveMood = (mood) => ACTIVE_MOODS.includes(mood)
const isSessionEngaged = (mood) => ACTIVE_MOODS.includes(mood)

/** Frame-rate-independent screen-space motion for the whale overlay. */
export class WhaleMotionController {
  constructor(width = 1920, height = 1080, random = Math.random) {
    this.random = random
    this.width = Math.max(PET_WIDTH + 30, width)
    this.height = Math.max(PET_HEIGHT + 46, height)

    this.vx = 0
    this.vy = 0
    this.x = Math.max(MARGIN_X, this.width - PET_WIDTH - 24)
    this.y = Math.max(MARGIN_Y, this.height - PET_HEIGHT - 16)

    this.pointerX = this.width * 0.5
    this.pointerY = this.height * 0.5
    this.lastPointerX = this.pointerX
    this.lastPointerY = this.pointerY
    this.hasPointer = false

    this.dragging = false
    this.hovering = false
    this.grabX = 0
    this.grabY = 0
    this.dragTargetX = this.x
    this.dragTargetY = this.y
    this.dragDistance = 0
    this.dragStartedAt = 0
    this.dragMovingMs = 0
    this.dragLastSampleAt = 0
    this.lastDragResult = null

    this.mode = 'idle'
    this.moveTime = 0
    this.moveDuration = 2
    this.startX = 0
    this.startY = 0
    this.targetX = 0
    this.targetY = 0
    this.moveDx = 0
    this.moveDy = 0
    this.loopStartAngle = 0
    this.loopStartYaw = 0
    this.loopDuration = 7
    this.depthScale = 1

    this.angle = 0
    this.angleTarget = 0
    this.motionVelocityX = 0
    this.motionVelocityY = 0
    this.motionDirectionX = 0
    this.motionDirectionY = 0
    this.motionSpeed = 0

    this.snapToCorner = false // 桌面宠不吸附角落，停在放手的位置
    this.settlingToCorner = false
    this.settleTargetX = 0
    this.settleTargetY = 0

    this.sizeScale = 1

    this.minX = MARGIN_X
    this.minY = MARGIN_Y
    this.boundsMaxX = null
    this.boundsMaxY = null

    this.nextLook = 12 + this.random() * 18
    this.lookTime = 0
    // ⚠ 原版是 55 + random*35（平均 70 秒才游第一次），验证桌面宠时
    //   人根本等不到。这里缩到 4~8 秒，方便马上看到游动。
    this.nextPatrol = 4 + this.random() * 4
    this.desiredYaw = 0
    this.desiredPitch = 0
    this.activity = IDLE_ACTIVITY
  }

  resize(width, height) {
    this.width = Math.max(PET_WIDTH + 30, width)
    this.height = Math.max(PET_HEIGHT + 46, height)
    this.x = clamp(this.x, this.minX, this.maxX())
    this.y = clamp(this.y, this.minY, this.maxY())
    this.dragTargetX = clamp(this.dragTargetX, this.minX, this.maxX())
    this.dragTargetY = clamp(this.dragTargetY, this.minY, this.maxY())
  }

  /**
   * 缩放时同步宠物盒尺寸。
   *
   * ⚠ 关键：窗口尺寸会跟着变，所以「屏幕范围」要重新给 —— 这里的
   *   width/height 是屏幕尺寸，和宠物盒尺寸无关，不用改；但要重新 clamp
   *   当前位置，否则缩小后宠物可能落在旧边界外。
   */
  setPetSize(w, h) {
    this.x = clamp(this.x, this.minX, this.maxX())
    this.y = clamp(this.y, this.minY, this.maxY())
    this.dragTargetX = clamp(this.dragTargetX, this.minX, this.maxX())
    this.dragTargetY = clamp(this.dragTargetY, this.minY, this.maxY())
  }

  setDesiredYaw(target) {
    let delta = target - this.desiredYaw
    delta = Math.atan2(Math.sin(delta), Math.cos(delta))
    this.desiredYaw += delta
  }

  /** 屏幕方向 → 模型 yaw（0 = 朝左，π = 朝右）。 */
  directionYaw(dx, dy) {
    if (Math.hypot(dx, dy) < 0.001) return this.desiredYaw
    return Math.PI - Math.atan2(dy, dx)
  }

  pointerMove(x, y, at = Date.now()) {
    const dx = x - this.lastPointerX
    const dy = y - this.lastPointerY
    const step = Math.hypot(dx, dy)
    this.pointerX = x
    this.pointerY = y
    this.hasPointer = true
    if (this.dragging) {
      this.dragTargetX = clamp(x - this.grabX, this.minX, this.maxX())
      this.dragTargetY = clamp(y - this.grabY, this.minY, this.maxY())
      this.dragDistance += step
      const sampleAt = Number.isFinite(at) ? at : this.dragLastSampleAt
      if (step > DRAG_MOVE_EPSILON_PX) {
        const span = Math.max(0, sampleAt - this.dragLastSampleAt)
        this.dragMovingMs += Math.min(span, DRAG_MAX_MOVE_SAMPLE_MS)
      }
      this.dragLastSampleAt = sampleAt
    }
    this.lastPointerX = x
    this.lastPointerY = y
  }

  beginDrag(pointerX, pointerY, startedAt = Date.now()) {
    this.dragging = true
    this.hovering = true
    this.mode = 'dragging'
    this.vx = 0
    this.vy = 0
    this.grabX = pointerX - this.x
    this.grabY = pointerY - this.y
    this.dragTargetX = this.x
    this.dragTargetY = this.y
    this.pointerX = pointerX
    this.pointerY = pointerY
    this.lastPointerX = pointerX
    this.lastPointerY = pointerY
    this.hasPointer = true
    this.dragDistance = 0
    this.dragStartedAt = Number.isFinite(startedAt) ? startedAt : 0
    this.dragMovingMs = 0
    this.dragLastSampleAt = this.dragStartedAt
    this.lastDragResult = null
  }

  releaseDrag(releasedAt = Date.now(), cancelled = false) {
    if (!this.dragging) return false
    const durationMs = Math.max(0, (Number.isFinite(releasedAt) ? releasedAt : this.dragStartedAt) - this.dragStartedAt)
    const movingMs = this.dragMovingMs
    this.lastDragResult = Object.freeze({
      durationMs,
      distance: this.dragDistance,
      averageSpeed: movingMs > 0 ? this.dragDistance / (movingMs / 1000) : 0,
      cancelled,
    })
    this.dragging = false
    this.hovering = false
    this.vx = this.motionVelocityX * 0.45
    this.vy = this.motionVelocityY * 0.45
    this.nextPatrol = 5 + this.random() * 5
    this.nextLook = 4 + this.random() * 6
    this.mode = 'settling'
    this.moveTime = 0
    if (this.snapToCorner && this.dragDistance >= CORNER_SNAP_MIN_DRAG_PX) {
      this.beginCornerSnap()
    } else {
      this.settlingToCorner = false
    }
    return true
  }

  consumeLastDragResult() {
    const result = this.lastDragResult
    this.lastDragResult = null
    return result
  }

  setSnapToCorner(enabled) {
    this.snapToCorner = enabled
    if (!enabled) this.settlingToCorner = false
  }

  snapToCornerNow() {
    if (this.dragging || this.mode === 'loop' || this.activity.mood === 'dizzy') return
    this.beginCornerSnap()
  }

  setSizeScale(scale) {
    this.sizeScale = Number.isFinite(scale) && scale > 0 ? scale : 1
  }

  setMovementBounds(bounds) {
    this.minX = bounds.minX
    this.minY = bounds.minY
    this.boundsMaxX = Math.max(bounds.minX, bounds.maxX)
    this.boundsMaxY = Math.max(bounds.minY, bounds.maxY)
    this.x = clamp(this.x, this.minX, this.maxX())
    this.y = clamp(this.y, this.minY, this.maxY())
    this.dragTargetX = clamp(this.dragTargetX, this.minX, this.maxX())
    this.dragTargetY = clamp(this.dragTargetY, this.minY, this.maxY())
  }

  restorePosition(x, y) {
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return
    this.x = clamp(x, this.minX, this.maxX())
    this.y = clamp(y, this.minY, this.maxY())
    this.dragTargetX = this.x
    this.dragTargetY = this.y
    this.startX = this.x
    this.startY = this.y
  }

  get position() {
    return { x: this.x, y: this.y }
  }

  beginCornerSnap() {
    const corner = this.nearestCorner()
    this.settlingToCorner = true
    this.settleTargetX = corner.x
    this.settleTargetY = corner.y
    this.mode = 'settling'
    this.moveTime = 0
    this.vx = 0
    this.vy = 0
  }

  nearestCorner() {
    const candidates = [
      { x: this.minX, y: this.minY },
      { x: this.maxX(), y: this.minY },
      { x: this.minX, y: this.maxY() },
      { x: this.maxX(), y: this.maxY() },
    ]
    let best = candidates[0]
    let bestDistance = Math.hypot(best.x - this.x, best.y - this.y)
    for (const candidate of candidates.slice(1)) {
      const distance = Math.hypot(candidate.x - this.x, candidate.y - this.y)
      if (distance < bestDistance) {
        bestDistance = distance
        best = candidate
      }
    }
    return best
  }

  setHover(hovering) {
    if (!hovering && this.dragging) return
    this.hovering = hovering
    if (!hovering) return
    this.lookTime = 0
    if (this.mode === 'patrol') {
      this.mode = 'settling'
      this.moveTime = 0
      this.vx = this.motionVelocityX * 0.35
      this.vy = this.motionVelocityY * 0.35
    }
  }

  setActivity(activity) {
    const previous = this.activity.mood
    this.activity = activity
    if (activity.mood === 'dizzy') {
      this.mode = 'idle'
      this.settlingToCorner = false
      this.moveTime = 0
      this.vx = 0
      this.vy = 0
      this.angleTarget = 0
      return
    }
    const activeNow = isActiveMood(activity.mood)
    const activeBefore = isActiveMood(previous)
    if (activeNow && !activeBefore && this.mode !== 'dragging' && this.mode !== 'patrol') {
      this.mode = 'idle'
      this.moveTime = 0
      this.vx = 0
      this.vy = 0
      this.nextPatrol = 0.35 + this.random() * 0.4
      this.lookTime = Math.max(this.lookTime, 1.2)
    }
    if (activity.mood === 'sleeping' && (this.mode === 'patrol' || this.mode === 'loop')) {
      this.mode = 'settling'
      this.moveTime = 0
      this.vx = this.motionVelocityX * 0.2
      this.vy = this.motionVelocityY * 0.2
    }
  }

  celebrate() {
    if (this.mode === 'dragging' || this.activity.mood === 'dizzy') return
    this.startCelebrationLoop()
  }

  patrolNow() {
    if (this.mode === 'dragging' || this.activity.mood === 'dizzy') return
    this.beginActivePatrol()
  }

  beginActivePatrol() {
    this.beginPatrol(isActiveMood(this.activity.mood) ? 60 : 0)
  }

  wasClick(maximumDrag = 7) {
    return this.dragDistance < maximumDrag
  }

  step(deltaSeconds) {
    const dt = clamp(deltaSeconds, 0.004, 0.04)
    const centerX = this.x + PET_WIDTH * 0.5
    const centerY = this.y + PET_HEIGHT * 0.5
    const beforeX = this.x
    const beforeY = this.y

    if (this.dragging) {
      const follow = blend(22, dt)
      this.x += (this.dragTargetX - this.x) * follow
      this.y += (this.dragTargetY - this.y) * follow
      this.mode = 'dragging'
    } else if (this.mode === 'loop') {
      this.stepLoop(dt)
    } else if (this.mode === 'patrol') {
      this.stepPatrol(dt)
    } else if (this.mode === 'settling') {
      this.stepSettling(dt)
    } else {
      this.angleTarget = 0
      if (this.activity.mood === 'sleeping') {
        this.desiredPitch *= Math.exp(-2.5 * dt)
      } else if (this.activity.mood === 'dizzy') {
        this.desiredPitch *= Math.exp(-5 * dt)
      } else {
        this.desiredPitch *= Math.exp(-7 * dt)
        if (!this.hovering) {
          const activePace = isSessionEngaged(this.activity.mood) ? 2.5 : 1
          this.nextLook -= dt * activePace
          this.nextPatrol -= dt * activePace
          if (this.nextLook <= 0) {
            this.lookTime = 2.4 + this.random() * 2.2
            this.nextLook = 5 + this.random() * 6
          }
          if (this.nextPatrol <= 0) this.beginActivePatrol()
        }
      }
    }

    const rawVelocityX = (this.x - beforeX) / dt
    const rawVelocityY = (this.y - beforeY) / dt
    const velocityMix = blend(12, dt)
    this.motionVelocityX += (rawVelocityX - this.motionVelocityX) * velocityMix
    this.motionVelocityY += (rawVelocityY - this.motionVelocityY) * velocityMix
    const velocityMagnitude = Math.hypot(this.motionVelocityX, this.motionVelocityY)
    const targetSpeed = clamp(velocityMagnitude / 120, 0, 1)
    this.motionSpeed += (targetSpeed - this.motionSpeed) * blend(targetSpeed > this.motionSpeed ? 10 : 7, dt)

    let targetDirectionX = this.motionDirectionX
    let targetDirectionY = this.motionDirectionY
    if (this.mode === 'patrol') {
      const pathLength = Math.max(1, Math.hypot(this.moveDx, this.moveDy))
      targetDirectionX = this.moveDx / pathLength
      targetDirectionY = this.moveDy / pathLength
    } else if (velocityMagnitude > 2) {
      targetDirectionX = this.motionVelocityX / velocityMagnitude
      targetDirectionY = this.motionVelocityY / velocityMagnitude
    }
    const directionMix = blend(8, dt)
    this.motionDirectionX += (targetDirectionX - this.motionDirectionX) * directionMix
    this.motionDirectionY += (targetDirectionY - this.motionDirectionY) * directionMix
    const directionLength = Math.hypot(this.motionDirectionX, this.motionDirectionY)
    if (directionLength > 0.001) {
      this.motionDirectionX /= directionLength
      this.motionDirectionY /= directionLength
    }

    if (this.dragging) {
      if (this.motionSpeed > 0.04 && directionLength > 0.12) {
        this.setDesiredYaw(this.directionYaw(this.motionDirectionX, this.motionDirectionY))
      }
      const pitchTarget = clamp(-this.motionDirectionY * this.motionSpeed * 0.28, -0.28, 0.28)
      this.desiredPitch += (pitchTarget - this.desiredPitch) * blend(9, dt)
      this.angleTarget = clamp(this.motionDirectionY * this.motionSpeed * 10, -10, 10)
    }

    if (!this.dragging && this.mode !== 'patrol' && this.mode !== 'loop') {
      const mood = this.activity.mood
      const sessionFocused = isSessionEngaged(mood) || mood === 'listening' || mood === 'awaiting'
      if (this.hovering || this.lookTime > 0) {
        this.setDesiredYaw(this.directionYaw(this.pointerX - centerX, this.pointerY - centerY))
        const lookPitch = clamp(((this.pointerY - centerY) / PET_HEIGHT) * 0.2, -0.2, 0.2)
        this.desiredPitch += (lookPitch - this.desiredPitch) * blend(7, dt)
        if (this.lookTime > 0) this.lookTime -= dt
      } else if (sessionFocused && this.activity.mood !== 'sleeping') {
        const inputX = this.width * 0.5
        const inputY = this.height * 0.88
        this.setDesiredYaw(this.directionYaw(inputX - centerX, inputY - centerY))
        const lookPitch = clamp(((inputY - centerY) / PET_HEIGHT) * 0.25, -0.25, 0.25)
        this.desiredPitch += (lookPitch - this.desiredPitch) * blend(6, dt)
      } else {
        this.setDesiredYaw(this.restingYaw())
      }
    }

    this.angle += (this.angleTarget - this.angle) * blend(10, dt)
    return this.frame()
  }

  stepPatrol(dt) {
    this.moveTime += dt
    const progress = clamp(this.moveTime / this.moveDuration, 0, 1)
    const eased = easeInOut(progress)
    const length = Math.max(1, Math.hypot(this.moveDx, this.moveDy))
    const nx = this.moveDx / length
    const ny = this.moveDy / length
    const envelope = Math.sin(Math.PI * progress)
    const wriggle = Math.sin(progress * Math.PI * 6) * envelope * 5
    this.x = this.startX + this.moveDx * eased - ny * wriggle
    this.y = this.startY + this.moveDy * eased + nx * wriggle
    this.angleTarget = clamp(ny * 8 + Math.sin(progress * Math.PI * 6) * envelope * 3, -11, 11)
    if (length > 4) this.setDesiredYaw(this.directionYaw(nx, ny))
    this.desiredPitch = clamp(-ny * 0.18, -0.22, 0.22)
    if (progress < 1) return
    this.x = this.targetX
    this.y = this.targetY
    this.mode = 'settling'
    this.moveTime = 0
    this.vx = 0
    this.vy = 0
    this.angleTarget = 0
    const active = isActiveMood(this.activity.mood)
    // 同样缩短：原版空闲时 45 + random*45（约一分钟一次），
    // 验证时要能连续看到游动，改成 5~10 秒。
    this.nextPatrol = active ? 5 + this.random() * 5 : 5 + this.random() * 5
  }

  stepSettling(dt) {
    this.moveTime += dt
    if (this.settlingToCorner) {
      const follow = blend(9, dt)
      this.x += (this.settleTargetX - this.x) * follow
      this.y += (this.settleTargetY - this.y) * follow
      this.angleTarget = 0
      this.desiredPitch *= Math.exp(-7 * dt)
      if (Math.hypot(this.settleTargetX - this.x, this.settleTargetY - this.y) < 1.2 || this.moveTime > 3) {
        this.x = this.settleTargetX
        this.y = this.settleTargetY
        this.settlingToCorner = false
        this.mode = 'idle'
        this.moveTime = 0
      }
      return
    }
    this.x = clamp(this.x + this.vx * dt, this.minX, this.maxX())
    this.y = clamp(this.y + this.vy * dt, this.minY, this.maxY())
    const decay = Math.exp(-10 * dt)
    this.vx *= decay
    this.vy *= decay
    this.angleTarget = 0
    this.desiredPitch *= Math.exp(-7 * dt)
    if (this.moveTime < 0.8 && Math.hypot(this.vx, this.vy) >= 0.4) return
    this.mode = 'idle'
    this.moveTime = 0
    this.vx = 0
    this.vy = 0
  }

  startCelebrationLoop() {
    const baseX = this.loopBaseX()
    const baseY = this.loopBaseY()
    this.loopStartAngle = Math.atan2(this.y - baseY, this.x - baseX)
    this.loopStartYaw = Math.PI / 2 - this.loopStartAngle
    this.loopDuration = 6.5 + this.random() * 1.0
    this.moveTime = 0
    this.mode = 'loop'
    this.lookTime = this.loopDuration + 0.5
  }

  stepLoop(dt) {
    this.moveTime += dt
    const progress = clamp(this.moveTime / this.loopDuration, 0, 1)
    const eased = easeInOut(progress)
    const angle = this.loopStartAngle + eased * Math.PI * 2
    const radiusX = this.loopRadiusX()
    const radiusY = this.loopRadiusY()
    const baseX = this.loopBaseX()
    const baseY = this.loopBaseY()
    this.x = clamp(baseX + Math.cos(angle) * radiusX, this.minX, this.maxX())
    this.y = clamp(baseY + Math.sin(angle) * radiusY, this.minY, this.maxY())
    this.desiredYaw = this.loopStartYaw - eased * Math.PI * 2
    const tangentY = Math.cos(angle) * radiusY
    this.desiredPitch = clamp((-tangentY / Math.max(1, radiusY)) * 0.22, -0.22, 0.22)
    this.angleTarget = clamp((tangentY / Math.max(1, radiusY)) * 10, -10, 10)
    this.depthScale = 0.88 + 0.24 * (0.5 + 0.5 * Math.sin(angle))
    if (progress < 1) return
    this.beginEdgeReturn()
  }

  beginEdgeReturn() {
    this.startX = this.x
    this.startY = this.y
    this.targetX = this.x + PET_WIDTH * 0.5 < this.width * 0.5 ? this.minX : this.maxX()
    this.targetY = this.y
    this.moveDx = this.targetX - this.startX
    this.moveDy = 0
    this.moveTime = 0
    this.moveDuration = 1.3 + this.random() * 0.3
    this.mode = 'patrol'
    this.lookTime = this.moveDuration + 0.4
    this.depthScale = 1
  }

  loopBaseX() {
    return Math.max(this.minX, this.width * 0.5 - PET_WIDTH * 0.5)
  }

  loopBaseY() {
    return Math.max(this.minY, this.height * 0.5 - PET_HEIGHT * 0.5)
  }

  loopRadiusX() {
    const half = Math.max(0, (this.width - PET_WIDTH) * 0.5 - this.minX)
    return clamp(this.width * 0.35, Math.min(120, half), Math.max(120, half))
  }

  loopRadiusY() {
    const half = Math.max(0, (this.height - PET_HEIGHT) * 0.5 - this.minY)
    return clamp(this.height * 0.35, Math.min(100, half), Math.max(100, half))
  }

  beginPatrol(lateralDrift = 0) {
    const edge = this.nearestEdge()
    const travel = 100 + this.random() * 80
    const pointerX = this.hasPointer ? this.pointerX : this.width * 0.5
    const pointerY = this.hasPointer ? this.pointerY : this.height * 0.5
    let ax = this.x
    let ay = this.y
    let bx = this.x
    let by = this.y

    if (edge === 'top' || edge === 'bottom') {
      const edgeY = edge === 'top' ? 18 : Math.max(18, this.height - PET_HEIGHT - 14)
      const drift = lateralDrift > 0 ? (this.random() - 0.5) * lateralDrift * 2 : 0
      const lineY = clamp(edgeY + drift, this.minY, this.maxY())
      ax = clamp(this.x - travel, this.minX, this.maxX())
      bx = clamp(this.x + travel, this.minX, this.maxX())
      ay = lineY
      by = lineY
    } else {
      const edgeX = edge === 'left' ? this.minX : this.maxX()
      const drift = lateralDrift > 0 ? (this.random() - 0.5) * lateralDrift * 2 : 0
      const lineX = clamp(edgeX + drift, this.minX, this.maxX())
      ay = clamp(this.y - travel, this.minY, this.maxY())
      by = clamp(this.y + travel, this.minY, this.maxY())
      ax = lineX
      bx = lineX
    }

    const distanceA = Math.hypot(ax + PET_WIDTH * 0.5 - pointerX, ay + PET_HEIGHT * 0.5 - pointerY)
    const distanceB = Math.hypot(bx + PET_WIDTH * 0.5 - pointerX, by + PET_HEIGHT * 0.5 - pointerY)
    this.startX = this.x
    this.startY = this.y
    this.targetX = distanceA >= distanceB ? ax : bx
    this.targetY = distanceA >= distanceB ? ay : by
    this.moveDx = this.targetX - this.startX
    this.moveDy = this.targetY - this.startY
    if (Math.abs(this.moveDx) + Math.abs(this.moveDy) < 32) {
      this.targetX = distanceA >= distanceB ? bx : ax
      this.targetY = distanceA >= distanceB ? by : ay
      this.moveDx = this.targetX - this.startX
      this.moveDy = this.targetY - this.startY
    }
    this.moveTime = 0
    this.moveDuration = 1.9 + this.random() * 0.6
    this.mode = 'patrol'
    this.lookTime = this.moveDuration + 0.5
  }

  nearestEdge() {
    const candidates = [
      { edge: 'left', distance: this.x },
      { edge: 'right', distance: this.width - this.x - PET_WIDTH },
      { edge: 'top', distance: this.y },
      { edge: 'bottom', distance: this.height - this.y - PET_HEIGHT },
    ]
    let best = candidates[0]
    for (const candidate of candidates.slice(1)) {
      if (candidate.distance < best.distance) best = candidate
    }
    return best.edge
  }

  restingYaw() {
    const edge = this.nearestEdge()
    if (edge === 'right') return 0
    if (edge === 'left') return Math.PI
    return this.x + PET_WIDTH * 0.5 > this.width * 0.5 ? 0 : Math.PI
  }

  maxX() {
    return this.boundsMaxX ?? Math.max(this.minX, this.width - PET_WIDTH - 14)
  }

  maxY() {
    return this.boundsMaxY ?? Math.max(this.minY, this.height - PET_HEIGHT - 14)
  }

  frame() {
    let mode = 0
    if (this.dragging) mode = 2
    else if (this.mode === 'patrol' || this.mode === 'loop') mode = 1
    else if (this.mode === 'settling') mode = 3
    return {
      x: this.x,
      y: this.y,
      angle: this.angle,
      scale: (this.mode === 'loop' ? this.depthScale : 1) * this.sizeScale,
      dragging: this.dragging,
      hover: this.hovering,
      mode,
      speed: this.motionSpeed,
      motionX: this.motionDirectionX,
      motionY: this.motionDirectionY,
      yaw: this.desiredYaw,
      pitch: this.desiredPitch,
      roll: clamp(((this.angle * Math.PI) / 180) * 0.65, -0.2, 0.2),
    }
  }
}
