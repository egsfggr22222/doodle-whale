/**
 * 3D 鲸鱼场景工厂 —— 从插件 src/client/whale/scene.ts 移植。
 * 去掉了 TypeScript 类型；渲染器清屏色仍是 (0,0,0,0) 全透明，这是关键。
 */

import * as THREE from 'three'

import { WhaleAnimator } from './animation.js'
import {
  CFG,
  PATH,
  BROW_PATH,
  TAIL_PATH,
  DORSAL_PATH,
  PEC_PATH,
  TAIL_NOTCH,
  DORSAL_BL,
  DORSAL_BR,
  PEC_BL,
  PEC_BR,
  PEC_DROP,
} from './config.js'
import {
  backSurfaceAt,
  buildLeafGeometry,
  buildSurfacePatch,
  buildSwept,
  catmullRomResample,
  checkedAt,
  extractLeftHalf,
  extrudePolygon3D,
  requireBox,
  samplePath,
  toHalfFloat,
} from './geometry.js'
import {
  createBodyMaterial,
  createBrowMaterial,
  createEyeMaterial,
  createFinMaterial,
} from './materials.js'

export function createWhaleScene(canvas) {
  const geoms = []
  const mats = []
  const texs = []

  // --- 身体轮廓 ---
  const rawContour = catmullRomResample(samplePath(PATH, 50), 800, true)
  let cx = 0
  let cy = 0
  for (const p of rawContour) {
    cx += p.x
    cy += p.y
  }
  cx /= rawContour.length
  cy /= rawContour.length
  const pts = rawContour.map(p => ({ x: (p.x - cx) * 1.1, y: -(p.y - cy) }))
  if (THREE.ShapeUtils.isClockWise(pts.map(p => new THREE.Vector2(p.x, p.y)))) pts.reverse()

  const { geometry: geo, profile: swept } = buildSwept(pts, CFG.SWEPT_SLICES, CFG.SWEPT_RINGS)
  geo.computeVertexNormals()
  const bodyBox = requireBox(geo)
  const scale = CFG.BODY_TARGET_HEIGHT / bodyBox.getSize(new THREE.Vector3()).y
  geo.scale(scale, scale, scale)
  geoms.push(geo)

  // --- 渲染器：透明清屏是关键 ---
  // preserveDrawingBuffer: 保留绘制缓冲，这样帧结束后还能 readPixels。
  // 鼠标命中判定（点到鲸鱼才算点到）必须靠它 —— 否则每帧合成后缓冲被
  // 清空，readPixels 永远读到 0，判定全错（之前「拖不动」就是这么来的）。
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    preserveDrawingBuffer: true,
  })
  renderer.shadowMap.enabled = false
  renderer.toneMapping = THREE.NoToneMapping
  // 全透明清屏：窗口露出来的地方就是桌面，不该有任何底色。
  renderer.setClearColor(0x000000, 0)
  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 100)
  camera.position.set(0, 0.8, 11.8)
  camera.lookAt(0, 0, 0)

  // --- 蓝白遮罩纹理 ---
  const bb = requireBox(geo)
  const nSw = swept.mid.length
  const mrData = new Uint16Array(nSw * 2)
  for (let i = 0; i < nSw; i++) {
    mrData[i * 2] = toHalfFloat(checkedAt(swept.mid, i) * scale)
    mrData[i * 2 + 1] = toHalfFloat(checkedAt(swept.rad, i) * scale)
  }
  const mrTex = new THREE.DataTexture(mrData, nSw, 1, THREE.RGFormat, THREE.HalfFloatType)
  mrTex.minFilter = mrTex.magFilter = THREE.LinearFilter
  mrTex.needsUpdate = true
  texs.push(mrTex)

  const bodyMat = createBodyMaterial(mrTex, bb)
  mats.push(bodyMat)
  const model = new THREE.Mesh(geo, bodyMat)

  // --- 眉斑 ---
  const browSvg = samplePath(BROW_PATH, 40)
  const browMat = createBrowMaterial()
  mats.push(browMat)
  const browGroup = new THREE.Group()
  const browGeomL = buildSurfacePatch(browSvg, swept, scale, cx, cy, false)
  const browGeomR = buildSurfacePatch(browSvg, swept, scale, cx, cy, true)
  geoms.push(browGeomL, browGeomR)
  browGroup.add(new THREE.Mesh(browGeomL, browMat))
  browGroup.add(new THREE.Mesh(browGeomR, browMat))
  model.add(browGroup)

  // --- 眼睛 ---
  const dentPoint = browSvg.reduce((prev, cur) => (cur.y < prev.y ? cur : prev), checkedAt(browSvg, 0))
  const eyeCenterX = dentPoint.x - 2
  const eyeCenterY = dentPoint.y + CFG.EYE_OFFSET_Y
  const circlePoints = []
  for (let i = 0; i < CFG.EYE_CIRCLE_SEGMENTS; i++) {
    const angle = (i / CFG.EYE_CIRCLE_SEGMENTS) * Math.PI * 2
    circlePoints.push({ x: eyeCenterX + CFG.EYE_RADIUS * Math.cos(angle), y: eyeCenterY + CFG.EYE_RADIUS * Math.sin(angle) })
  }
  const eyeMat = createEyeMaterial()
  mats.push(eyeMat)
  const eyeGroup = new THREE.Group()
  const eyeGeomL = buildSurfacePatch(circlePoints, swept, scale, cx, cy, false)
  const eyeGeomR = buildSurfacePatch(circlePoints, swept, scale, cx, cy, true)
  geoms.push(eyeGeomL, eyeGeomR)
  eyeGroup.add(new THREE.Mesh(eyeGeomL, eyeMat))
  eyeGroup.add(new THREE.Mesh(eyeGeomR, eyeMat))
  model.add(eyeGroup)

  // --- 尾鳍 ---
  const tailSvgPts = samplePath(TAIL_PATH, 60)
  if (tailSvgPts.length > 0) {
    const first = checkedAt(tailSvgPts, 0)
    tailSvgPts.push({ x: first.x, y: first.y })
  }
  const bodyTipX = checkedAt(swept.xs, swept.xs.length - 1) * scale
  const bodyTipY = checkedAt(swept.mid, swept.mid.length - 1) * scale
  const openAng = (CFG.TAIL_OPEN_ANGLE_DEG * Math.PI) / 180
  const oc = Math.cos(openAng)
  const os = Math.sin(openAng)
  const finPts = tailSvgPts.map((p) => {
    const lx = (p.x - TAIL_NOTCH.x) * CFG.TAIL_FORK_SCALE
    const ly = -(p.y - TAIL_NOTCH.y) * CFG.TAIL_FORK_SCALE
    return { x: lx * oc + ly * os, z: -lx * os + ly * oc }
  })
  const tailMat = createFinMaterial(CFG.COLOR_BODY_BLUE)
  mats.push(tailMat)
  const tailGroup = new THREE.Group()
  const leftHalf = extractLeftHalf(finPts)
  if (leftHalf && leftHalf.length > 2) {
    const first = checkedAt(leftHalf, 0)
    const closedLeft = [...leftHalf, { x: first.x, z: first.z }]
    const leftGeom = buildLeafGeometry(closedLeft, CFG.TAIL_THICKNESS)
    tailGroup.add(new THREE.Mesh(leftGeom, tailMat))
    const rightGeom = leftGeom.clone()
    const rightMesh = new THREE.Mesh(rightGeom, tailMat)
    rightMesh.scale.z = -1
    tailGroup.add(rightMesh)
    geoms.push(leftGeom, rightGeom)
  } else {
    const fallbackGeom = buildLeafGeometry(finPts, CFG.TAIL_THICKNESS)
    tailGroup.add(new THREE.Mesh(fallbackGeom, tailMat))
    geoms.push(fallbackGeom)
  }
  model.add(tailGroup)
  tailGroup.position.set(bodyTipX + CFG.TAIL_NOTCH_DX, bodyTipY + CFG.TAIL_NOTCH_DY, 0)
  tailGroup.rotation.z = (CFG.TAIL_TILT_DEG * Math.PI) / 180

  // --- 背鳍 ---
  const dorsalSvg = samplePath(DORSAL_PATH, CFG.DORSAL_SAMPLES)
  if (dorsalSvg.length > 0) {
    const first = checkedAt(dorsalSvg, 0)
    dorsalSvg.push({ x: first.x, y: first.y })
  }
  const by0 = backSurfaceAt(CFG.DORSAL_START_FRAC, swept, scale).top
  const by1 = backSurfaceAt(CFG.DORSAL_END_FRAC, swept, scale).top
  const dorsalPts = dorsalSvg.map((p) => {
    const u = (p.x - DORSAL_BL) / (DORSAL_BR - DORSAL_BL)
    const baseY = 2.993 + u * (4.746 - 2.993)
    const h = Math.max(0, (baseY - p.y) * CFG.DORSAL_HEIGHT_SCALE)
    const frac = CFG.DORSAL_START_FRAC + u * (CFG.DORSAL_END_FRAC - CFG.DORSAL_START_FRAC)
    const xsArr = swept.xs
    const px = (checkedAt(xsArr, 0) + (checkedAt(xsArr, xsArr.length - 1) - checkedAt(xsArr, 0)) * frac) * scale
    const py = by0 + u * (by1 - by0) - CFG.DORSAL_SINK + h
    return { x: px, y: py }
  })
  const dorsalMat = createFinMaterial(CFG.COLOR_BODY_BLUE)
  mats.push(dorsalMat)
  const dorsalGeom = extrudePolygon3D(
    dorsalPts,
    CFG.DORSAL_THICKNESS,
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(1, 0, 0),
    new THREE.Vector3(0, 1, 0),
  )
  geoms.push(dorsalGeom)
  model.add(new THREE.Mesh(dorsalGeom, dorsalMat))

  // --- 胸鳍 ---
  const pecSvg = samplePath(PEC_PATH, 30)
  if (pecSvg.length > 0) {
    const first = checkedAt(pecSvg, 0)
    pecSvg.push({ x: first.x, y: first.y })
  }
  const pecMat = createFinMaterial(CFG.COLOR_BODY_BLUE)
  mats.push(pecMat)
  const pecAngle = (CFG.PEC_RADIAN * Math.PI) / 180
  const finPivots = []
  for (const side of [1, -1]) {
    const s0 = backSurfaceAt(CFG.PEC_START_FRAC, swept, scale)
    const s1 = backSurfaceAt(CFG.PEC_END_FRAC, swept, scale)
    const r0 = s0.rad - CFG.PEC_SINK
    const r1 = s1.rad - CFG.PEC_SINK
    const Rh = new THREE.Vector3(
      s0.x + CFG.PEC_BACKWARD_OFFSET,
      s0.mid + r0 * Math.cos(pecAngle),
      side * (r0 * Math.sin(pecAngle) + CFG.PEC_OUTWARD_OFFSET),
    )
    const Rt = new THREE.Vector3(
      s1.x + CFG.PEC_BACKWARD_OFFSET,
      s1.mid + r1 * Math.cos(pecAngle),
      side * (r1 * Math.sin(pecAngle) + CFG.PEC_OUTWARD_OFFSET),
    )
    const rootLen = Rh.distanceTo(Rt)
    const axisX = new THREE.Vector3().subVectors(Rt, Rh).normalize()
    const outRaw = new THREE.Vector3(
      0,
      -Math.sin((CFG.PEC_ANGLE_DEG * Math.PI) / 180),
      side * Math.cos((CFG.PEC_ANGLE_DEG * Math.PI) / 180),
    )
    const axisY = outRaw.clone().addScaledVector(axisX, -outRaw.dot(axisX)).normalize()
    const pec2D = pecSvg.map((p) => {
      const u = (p.x - PEC_BL) / (PEC_BR - PEC_BL)
      const baseY = 19.267 + u * (19.565 - 19.267)
      const w = Math.max(0, (p.y - baseY) / PEC_DROP)
      return { x: u * rootLen + w * CFG.PEC_SWEEP, y: w * CFG.PEC_SPAN }
    })
    const finGeom = extrudePolygon3D(pec2D, CFG.PEC_THICKNESS, new THREE.Vector3(0, 0, 0), axisX, axisY)
    geoms.push(finGeom)
    const pivot = new THREE.Group()
    pivot.position.copy(Rh)
    pivot.add(new THREE.Mesh(finGeom, pecMat))
    model.add(pivot)
    finPivots.push({ pivot, side })
  }

  // --- 居中 pivot ---
  model.updateMatrixWorld(true)
  const petBounds = new THREE.Box3().setFromObject(model)
  const petCenter = petBounds.getCenter(new THREE.Vector3())
  const petPivot = new THREE.Group()
  model.position.set(-petCenter.x, -petCenter.y, -petCenter.z)
  petPivot.add(model)
  scene.add(petPivot)
  const petBaseY = model.position.y
  const spin = { active: false, yaw: 0, pitch: 0, scale: 1 }
  const animator = new WhaleAnimator({
    model,
    petPivot,
    tailGroup,
    eyeMat,
    eyeGroup,
    finPivots,
    petBaseY,
  })

  function resize(width, height, dpr) {
    renderer.setPixelRatio(Math.min(Math.max(dpr, 1), 2))
    renderer.setSize(width, height)
    camera.aspect = width / Math.max(1, height)
    camera.updateProjectionMatrix()
  }

  function render(deltaSeconds, elapsedSeconds, external) {
    animator.update(deltaSeconds, elapsedSeconds, external)
    // ⚠ 动画器每帧用绝对赋值覆写 petPivot.rotation（见 animation.js
    //   里的 this.f.yaw / this.f.pitch），它**不写 scale** ——
    //   scale 是进/退场动画独占的。
    //
    //   所以这里：
    //     rotation → 累加（在动画器写好的值上叠加旋转）
    //     scale    → 绝对赋值（不是 multiplyScalar！那样每帧都会乘上一次，
    //                0.9 连乘 60 帧就变成 0.0018，鲸鱼瞬间消失）
    if (spin.active) {
      petPivot.rotation.y += spin.yaw
      petPivot.rotation.x += spin.pitch
      petPivot.scale.setScalar(spin.scale)
    }
    renderer.render(scene, camera)
  }

  /**
   * 进场 / 退场的旋转缩放通道（照搬插件 DIVE_JS 用的 setSpin）。
   *
   * 语义和原版一致：
   *   · 显：yaw 从 -2.6 圈转到 0，scale 从 0.001 长到 1，缓出
   *   · 隐：yaw 从 0 转到 +3.4 圈，scale 从 1 缩到 0.001，缓入
   * 这里只负责「把当前这一帧的量叠上去」，时间轴和缓动在 app.js 里
   * （复用同一个 requestAnimationFrame 循环）。
   */
  function setSpin(yaw, pitch, scale) {
    spin.active = true
    spin.yaw = yaw
    spin.pitch = pitch
    spin.scale = scale
  }

  /** 结束旋转状态，交还给动画器（否则 scale 会一直乘着 0.001）。 */
  function clearSpin() {
    spin.active = false
    spin.yaw = 0
    spin.pitch = 0
    spin.scale = 1
    // ⚠ 必须把 pivot 的 scale 显式拉回 1。
    //   动画器每帧只写 rotation（见 animation.js：petPivot.rotation.x/y/z），
    //   它**不写** petPivot.scale —— 那个 scale 是 spin 独占的。
    //   不显式复位的话，最后一次乘上去的 1.03 会一直留在矩阵里，
    //   鲸鱼从此比正常大 3%（实测显示完成后 scale=1.0334 一直是这个值）。
    petPivot.scale.setScalar(1)
  }

  /**
   * 缩放鲸鱼本体。用相机距离实现，不是缩放模型 —— 透视关系保持正确，
   * 放大后依然有立体感。
   *
   * baseZ 是原版固定的相机距离 11.8；zoom 越大鲸鱼越大。
   */
  const BASE_CAM_Z = 11.8
  function setZoom(zoom) {
    const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1
    camera.position.set(0, 0.8, BASE_CAM_Z / z)
  }

  function getZoom() {
    return BASE_CAM_Z / camera.position.z
  }

  function dispose() {
    scene.clear()
    for (const g of geoms) g.dispose()
    for (const m of mats) m.dispose()
    for (const tex of texs) tex.dispose()
    renderer.dispose()
  }

  // 自检用：读当前姿态（晕倒时 rotation.x 会翻到 ~π；
  // 进/退场动画时 scale 会从 1 缩到 0.001）
  function getPose() {
    return {
      pivotX: petPivot.rotation.x,
      pivotYaw: petPivot.rotation.y,
      pivotZ: petPivot.rotation.z,
      scale: petPivot.scale.x,
      spinActive: spin.active,
    }
  }

  return { resize, render, setSpin, clearSpin, setZoom, getZoom, dispose, getPose }
}
