/**
 * 流程护栏 —— 一个不依赖模型自觉的状态机。
 *
 * 为什么要有它：文档里写「能框就停」，那只是【描述】。模型读了可以不听，
 * 觉得「再确认一下更稳」就多走一步。护栏不是描述，它在 execute() 里拦：
 * 当前状态不允许的动作，直接返回错误，模型想走也走不了。
 *
 * 三个状态，只能往前走，不能回头：
 *
 *   seeking ──(mark: 有坐标)──► marked ──(finish)──► done
 *      │
 *      └──(next: 没坐标)──► tiling ──(next)──► griding ──(mark)──► marked
 *
 * 每个状态【只允许】下列动作：
 *
 *   seeking    structure tree / windows        读结构，找候选
 *              structure probe / pick            坐标核验（猜→看图→回编号）
 *              find window / look tree          同上，另外两扇门
 *              mark (带坐标)                    找到就标 → 进 marked
 *              next                             没找到 → 进 tiling
 *
 *   tiling     structure tile / find tile      拼图（对 seeking 拿到的候选）
 *              mark (带坐标)                    认出就标 → 进 marked
 *              next                             还认不出 → 进 griding
 *
 *   griding    structure grid / look screen    带刻度全图
 *              find scan/blocks/grid/zoom/act   像素兜底
 *              mark (带坐标)                    看到就标 → 进 marked
 *              next                             禁止 —— 没有下一步了
 *
 *   marked     finish                         只允许收尾
 *              ❌ tree / tile / grid / look    一律拒绝：已经标了，不许回头看
 *
 * 三个通道（structure / look / find）必须一起拦。只拦其中一个，模型就会从
 * 另一个绕过去 —— 这不是理论问题，用户亲眼看到过：structure 被拦，它改调
 * find act，一步从「找结构」跳到全屏 OCR。
 *
 * 关键约束（用户明确要求的）：
 *   · 有坐标 = 已经开始标注 = 【不能】next
 *   · 没有坐标 = 才能 next
 *   · 同一个状态里重复调 tree 是允许的（换 query 再筛），不限次数
 *   · 每轮涂鸦呼唤由调用方 reset，状态不跨轮累积
 *
 * ⚠ 这里曾经有个 MAX_QUERIES_PER_PHASE = 4 的计数上限，已删除。
 *   它是个纯粹的负担：计数器只在一个地方清零（托盘呼唤），所以在聊天框里
 *   正常提问时会继承之前所有对话的累计次数，查几次就永久锁死在「已查满」，
 *   那个对话从此读不了界面。而真正的「原地打转」是同一组参数反复查，
 *   不是查询次数多 —— 换窗口、换 query、换 role 都是正常操作。
 *   现在只保留阶段流转：拦的是【不该做的动作】，不是【做得太多】。
 */

const PHASES = ['seeking', 'tiling', 'griding', 'marked', 'done']

/**
 * 护栏已经全部打开 —— 任何阶段都可以调用任何工具。
 *
 * ⚠ 这是一次明确的撤销，记下原因，免得以后又被人「优化」回来。
 *
 *   之前这里是按阶段互斥的白名单：seeking 只能读结构，tiling 只能拼图，
 *   griding 只能看全图，进了下一阶段旧工具立刻失效。
 *
 *   设计意图是「逼模型一步步来，不要跳步」。实际效果相反：
 *
 *     · 模型看不见下一步。一部分技能文档里没有 next 这个动作，
 *       它手里就只剩一条路；被拦时只能换个工具绕，或者硬凑一个结果。
 *     · 每加一条限制，就多一个「合法的操作被拦住」的可能。
 *       用户看到的报错「本阶段已经查了 4 次」「已经标注了，不许再查」，
 *       全部来自这里，而它们没有一次帮上忙。
 *     · 顺序问题本来就该由提示词说清楚，不该用拒绝执行来教。
 *
 *   所以现在：guardQuery / guardNext / guardMark 一律放行。
 *   函数和阶段状态都保留 —— 它们还在记录「走到哪一步了」，
 *   只是不再拒绝任何调用。
 *
 *   如果将来要恢复限制，请先回答一个问题：
 *   「这条限制拦住的是错误操作，还是只是让模型多做一步？」只有前者值得加。
 */
const ALL_ACTIONS = {
  structure: ['windows', 'tree', 'tile', 'grid', 'probe', 'pick', 'next', 'reset', 'state'],
  look: ['windows', 'tree', 'screen', 'window', 'desktop', 'info', 'list', 'next'],
  // ⚠ OCR / blocks / zoom / act 已删除，方法只剩这三个。
  find: ['window', 'tile', 'grid'],
  mayMark: true,
}

const ALLOWED = {
  seeking: ALL_ACTIONS,
  tiling: ALL_ACTIONS,
  griding: ALL_ACTIONS,
  marked: ALL_ACTIONS,
  done: ALL_ACTIONS,
}

/** next 推进到哪一阶段（只用于记录，不再拦截）。 */
const NEXT_PHASE = { seeking: 'tiling', tiling: 'griding', griding: null }

// ── 状态存储 ────────────────────────────────────────────────────────────────
//
// 用模块级变量而不是文件：一次任务的生命周期就在一个 Host 进程里，
// 落盘反而会留下「上次任务的状态」污染下一次。任务开始时 reset。

let task = null

function fresh() {
  return {
    phase: 'seeking',
    markedCount: 0,      // 标了几次
    lastMarkedRects: [], // 标过什么，供错误信息说明
    startedAt: Date.now(),
  }
}

export function resetFlow() {
  task = fresh()
  return snapshot()
}

export function startFlowIfNeeded() {
  if (task === null) task = fresh()
  return snapshot()
}

export function snapshot() {
  if (task === null) return { phase: 'idle' }
  return {
    phase: task.phase,
    markedCount: task.markedCount,
  }
}

/**
 * 查询类动作的守门员。所有结构/截图类调用都要先过它。
 *
 * @returns {{ok:true}|{ok:false, reason:string}}
 */
export function guardQuery(tool, action) {
  startFlowIfNeeded()
  // 全部放行。护栏不再拦任何查询动作。
  //
  // 上面的 ALLOWED 表和阶段状态都还在，但只用于记录「走到哪一步」，
  // 不用于拒绝。理由见文件顶部 ALL_ACTIONS 上那段注释：
  // 之前每一条限制最终都变成了「合法的操作被拦住」，一次都没帮上忙。
  return { ok: true }
}

/**
 * 询问能否标记 —— 现在一律放行。
 *
 * 唯一保留的是「空坐标」这一条：没有 shapes 就没有可画的图元，
 * 那已经不是拦不拦的问题了。除此之外不再看阶段。
 */
export function guardMark(shapes) {
  startFlowIfNeeded()
  if (!Array.isArray(shapes) || shapes.length === 0) {
    return { ok: false, reason: 'mark 至少要有一个图元 —— 空数组没有东西可画。' }
  }
  return { ok: true }
}

/** mark 成功后：进 marked。 */
export function commitMark(rects) {
  if (task === null) task = fresh()
  task.markedCount += 1
  if (Array.isArray(rects)) {
    for (const r of rects) {
      if (r && Number.isFinite(r.x)) task.lastMarkedRects.push(r)
    }
  }
  task.phase = 'marked'
  return snapshot()
}

/**
 * next：只是记录「换到下一步」，不再拒绝任何调用。
 *
 * 以前它会在 marked / done 阶段报错，也会在最后一站拒绝。
 * 现在一律返回 ok —— 阶段推进照做，但不拦。
 * 调用方想连环 next 也没问题，最多是 phase 停在 griding。
 */
export function guardNext() {
  startFlowIfNeeded()
  const p = task.phase

  const target = NEXT_PHASE[p]
  if (target === null || p === 'marked' || p === 'done') {
    return { ok: true, phase: p, exhausted: true }
  }

  task.phase = target
  return { ok: true, phase: target }
}

/** finish 之后关闸。 */
export function closeFlow() {
  if (task !== null) task.phase = 'done'
  return snapshot()
}

/** 给工具描述用：当前状态的一句话说明。 */
export function phaseBanner() {
  if (task === null) return ''
  const names = {
    seeking: '① 找结构（structure tree / windows）',
    tiling: '② 拼图辨认（structure tile）',
    griding: '③ 带刻度全图（structure grid）',
    marked: '④ 已标注，只等 finish',
    done: '已结束',
  }
  return `当前阶段：${names[task.phase] ?? task.phase}`
}
