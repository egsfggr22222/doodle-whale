/**
 * 技能注册 —— 把插件的方法论交给 agent（搬自 new1）。
 *
 * 技能和工具是两回事：工具是「能做什么」，技能是「什么时候用、按什么顺序用」。
 * 没有技能，agent 会拿着 11 个工具自己发明流程，然后在错误的步骤上反复打转。
 *
 * ⚠ 技能目录**只把 name + description 展示给模型**（DSH 的实现如此，
 *   whenToUse 从不外露）。所以触发条件必须写在 description 的第一句，
 *   模型才会在这个场景里选中对应技能。这条是 new1 反复验证过的。
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

/**
 * 技能定义。
 *
 * description 的写法有讲究：第一句是触发条件（模型只看得到这里），
 * 后面是硬门禁与关键顺序，把「必须先做什么、绝不能做什么」前置。
 */
const SKILLS = [
  {
    name: 'pencil-act',
    file: 'pencil-act.md',
    description: '【总调度，只在消息以 [涂鸦] 开头时加载】用户从画板按了「呼唤 agent」（一个字没写也带 [涂鸦]），'
      + '回答必须画在屏幕上。流程：pencil scene 读画板 → structure tree → read 把 sight.md 整份读完 → '
      + '看原图（图是裁判，要回答「是不是它」「框大不大」两问）→ pencil draw → 最多看一次 → finish。'
      + '没有 OCR / YOLO，不要去找。',
    whenToUse: '有且只有一种情况加载：消息以 [涂鸦] 开头。用户直接发图要求标注走 dsh-companion，不加载本技能。',
    provider: 'doodle-whale',
  },
  {
    name: 'structure-check',
    file: 'structure-check.md',
    description: '【第一顺位】structure tree 把 UIA 结果写进 sight.md，read 必须整份读完（不给 limit，读到 End of file）'
      + '—— 清单里每一条都是可用坐标，读一半等于把答案扔了再去猜。'
      + 'tree 是现场读的，读到「只有十几个组件」是树还没建好，隔一下重读。'
      + '看图要回答两问：是不是它、它在框里占多大偏哪边（后者才决定画出来偏不偏）。画完最多看一次。总调度是 pencil-act。',
    whenToUse: '[涂鸦] 任务第一步就加载本技能。',
    provider: 'doodle-whale',
  },
  {
    name: 'grid-view',
    file: 'grid-view.md',
    description: '【用户发图时唯一量位置的手段】find { method:"grid" } 给图片叠坐标网格，'
      + '刻度数字就是那张图自己的像素，读完原样用。本插件已无 OCR / YOLO / UI 检测，'
      + '用户发来的图片只能靠网格量。涂鸦任务不用它（整屏图已在消息里）。',
    whenToUse: '用户发图片问「这个在哪 / 标一下」。这是量位置的唯一办法，不要去别处找检测模型。',
    provider: 'doodle-whale',
  },
  {
    name: 'catch',
    file: 'catch.md',
    description: '我自己看一眼当前屏幕：structure windows/tree 读结构，需要看画面时 look screen。'
      + '没有 OCR、没有检测模型。',
    whenToUse: '用户明确让我看当前屏幕、或问题必须看桌面才能答时。',
    provider: 'doodle-whale',
  },
  {
    name: 'plugin-identity',
    file: 'plugin-identity.md',
    description: '【身份自查，用户说「插件」时先加载】你是 doodle-whale（DSH 鲸鱼 Electron 版）插件的 agent，'
      + '手上 pencil / look / structure / find / sentmark / runmark / final / now-image / image-save / finish / history '
      + '就是本插件的能力。用户说「插件 / 那个插件 / 用插件做 X」时先读本技能，按表判断能不能用现有工具做；'
      + '不要因为别的插件目录里没有就断言「这台机器没这个功能」，也不要一上来就另写代码。',
    whenToUse: '用户提到「插件」泛指、问「插件能干什么」、或你正准备去别的插件目录找能力 / 另写代码绕过时。',
    provider: 'doodle-whale',
  },
  {
    name: 'dsh-companion',
    file: 'companion.md',
    description: '适用：用户发图要求画东西 / 标注 / 找东西，或让我看屏幕找东西，'
      + '**或让我「画一张图」却没有原图**。'
      + '硬门禁：先 skill 加载本技能正文再动手。'
      + '有原图时：①find { method:"grid" } 叠坐标网格，read_image 看刻度读位置；'
      + '②sentmark 交画图代码（SVG 或 JSON 形状表，整份替换）；'
      + '③runmark 把代码跑在带网格的图上对位置；④final 出干净图；⑤finish 归档。'
      + '没有原图要从零画时：sentmark 不传 image、给 width/height，'
      + '并在 SVG 里第一个 `<rect>` 铺底色（白/米白/深色随主题）——'
      + '**绝不要为了造底图去写 pwsh/Python 脚本**，那就是绕过工具自己写代码。'
      + '这是「写代码画图」：你写描述、插件画、你看图判断。没有 OCR、没有检测模型。',
    whenToUse: '用户发来一张图片要求画东西 / 标注 / 找东西时加载；'
      + '用户说「画一张…」「生成一张图」「画个 XX 给我」而**没有给原图**时也加载（从零画图）；'
      + '用户让我看屏幕或某个窗口里有什么、在哪时也加载；'
      + '用户对上一次交付结果有明确不满时加载 dsh-companion-retouch，不加载本技能。',
    provider: 'doodle-whale',
  },
  {
    name: 'dsh-companion-retouch',
    file: 'retouch.md',
    description: '适用：用户看过上一轮交付的标注图，明确表达不满（漏了 / 没标全 / 框偏了 / 标错了 / 重来）。'
      + '这是唯一允许重新出网格图、仔细量一次的场景。'
      + '用户没提不满就不加载；先 skill 加载本技能正文再动手。',
    whenToUse: '有且只有一种情况加载：用户对上一次的标注结果表达明确不满或异议'
      + '（漏了 / 没标全 / 框偏了 / 标错了 / 重来 / 看不清）。'
      + '用户只说「好」「嗯」「可以」、提出新问题、或发来新图片，一律不加载。判不准时按不加载处理。',
    provider: 'doodle-whale',
  },
]

/** 读技能正文；读不到返回空串（该技能会被跳过）。 */
function readSkill(path) {
  try {
    if (!existsSync(path)) return ''
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

/**
 * 注册全部技能。
 * @param ctx - 调用方作用域（需要 skills 服务）。
 */
export function registerSkills(ctx) {
  ctx.inject(['skills'], (scoped) => {
    const skills = scoped.skills ?? (typeof scoped.get === 'function' ? scoped.get('skills') : undefined)
    if (skills === undefined || typeof skills.register !== 'function') {
      ctx.logger?.warn?.('[whale-electron] skills service unavailable; skills skipped')
      return
    }

    let registered = 0
    for (const skill of SKILLS) {
      const content = readSkill(join(HERE, 'skills', skill.file))
      if (content === '') {
        ctx.logger?.warn?.(`[whale-electron] skill file missing: ${skill.file}`)
        continue
      }
      scoped.effect(() => skills.register({
        name: skill.name,
        description: skill.description,
        whenToUse: skill.whenToUse,
        source: 'custom',
        provider: skill.provider,
        invocation: { modelInvocable: true, userInvocable: true },
        content,
      }), `whale-electron: skill ${skill.name}`)
      registered += 1
    }
    ctx.logger?.info?.(`[whale-electron] skills registered: ${registered}/${SKILLS.length}`)
  })
}

/** 技能清单（供诊断用）。 */
export function skillList() {
  return SKILLS.map(({ name, file }) => ({ name, file, present: existsSync(join(HERE, 'skills', file)) }))
}