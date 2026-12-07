/**
 * DSH 涂鸦肥鱼 — 界面结构工具。
 *
 * 这是一条和截图完全无关的通道：直接问操作系统的无障碍树，拿到界面里
 * 每个组件的类型、名字和精确矩形。不截图、不 OCR、不画网格、不用模型。
 *
 *   structure  windows                          这台电脑上有哪些窗口
 *   structure  tree --window <hwnd|标题> ...     某个窗口的组件树（可按条件筛）
 *   structure  tile   --ids 1,3,5               把指定编号的组件裁成一张带编号的拼图
 *
 * 为什么要有 tile：agent 看图之后唯一能说出来的只有「几号」。所以拼图上必须
 * 印编号，且编号和矩形要在同一份数据里绑死 —— 说 2-1，程序就能查回坐标，
 * 中间不需要人抄任何数字。
 */
import { execFileSync } from 'node:child_process'
import { readFile, writeFileSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  closeFlow, commitMark, guardMark, guardNext, guardQuery, phaseBanner,
  resetFlow, snapshot, startFlowIfNeeded,
} from './flow-guard.js'
import { resolvePython } from './deps.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const TOOLS_DIR = join(HERE, 'tools')
const STATE_DIR = join(HERE, 'data', 'state')

/**
 * 跑这些 Python 脚本的解释器 —— 统一由 deps.js 解析。
 *
 * 顺序：BEF_PYTHON → 插件自己的 runtime/venv → 插件自己的 runtime/python
 * 只用插件自己的 runtime/python（解释器经 deps.js resolvePython；第三方库经 tools/loader.py 从 runtime/vendor 加载），绝不碰外部。
 */
let OCR_PY = resolvePython(false)

/**
 * 子进程必须拿到的环境：让 Python 的 stdout 按 UTF-8 建。
 *
 * ⚠ PYTHONIOENCODING 只在**解释器启动时**读一次。所以它必须在这里、
 *   经由 execFileSync 的 env 传进去 —— 在 structure.py 里
 *   os.environ.setdefault(...) 是没有用的，那时 sys.stdout 早已按
 *   GBK 建好了。这一行曾经在 12 个脚本里写着，全是摆设。
 *
 * 不传会怎样（真实发生过的故障）：控制台代码页是 936，Python 的
 * stdout.encoding 就是 gbk。JSON 用 ensure_ascii=False 输出中文，
 * 一旦遇到 GBK 里没有的字符（哔哩哔哩标题里夹了个窄空格 U+200A），
 * 整条命令就 UnicodeEncodeError 退出码 1，组件树一个字都读不出来。
 * 看起来像「读不到界面」，实际只是编码。
 */
function pyEnv() {
  return { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
}

/** 跑 structure.py，返回它打出来的 JSON。 */
export function runStructure(argv, timeoutMs = 120000) {
  const out = execFileSync(OCR_PY, [join(TOOLS_DIR, 'structure.py'), ...argv], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: pyEnv(),
  })
  // 脚本可能往 stdout 打多行；只认最后一行能被解析的 JSON。
  // 
  // 解码用 utf8，但子进程失败时 stderr 可能混着 GBK 的中文 —— 那种
  // 情况留给调用方看，这里只负责找到 JSON。
  const lines = String(out).split(/\r?\n/u).filter((l) => l.trim() !== '')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(lines[i])
    } catch { /* 继续往上找 */ }
  }
  throw new Error(`structure: 没有可解析的输出 — ${String(out).slice(0, 300)}`)
}

function fmtRect(r) {
  if (!r) return '(no rect)'
  return `(${r.x},${r.y}) ${r.w}x${r.h}`
}

const STRUCTURE_DESCRIPTION = [
  '读这台电脑上任意窗口的界面结构：不截图、不 OCR，直接问操作系统的无障碍树。',
  '位置来自系统本身，窗口被别的窗口挡住也读得到。',
  '⚠ 但位置不一定准（会整体偏移），也混着大量不在画面上的元素 —— 当线索用。',
  '',
  '本工具属于 **dsh-doodle-ufish** 插件（DSH 涂鸦肥鱼）。用户说「那个插件 / 涂鸦插件 /',
  '肥鱼 / 用插件做 X」时先想本插件：structure / find / mark / pencil / look / finish。',
  '`tile` 就是本插件的拼图能力（按编号裁成带编号的格子图），不要为此另写脚本。',
  '',
  '每个节点给三样：role（它是什么）/ name（它叫什么）/ rect（它报的矩形，物理像素）。',
  'rect 是**坐标来源**，可以直接用；只有和原图对不上时才按图修正。',
  '看不到图像内容 —— 只知道「这里有个 257x145 的框」，框里画的是什么它不知道。',
  '',
  '⚠ **sight.md 必须整份读完。** 清单里每一条都是可用坐标，读一半等于把答案扔了。',
  '   实测：一份 299 行的清单我只读了前 120 行就开画，剩下的 179 行里正好写着',
  '   我要找的那几个坐标，结果用 20 轮 probe 去「找」文件里已有的东西。',
  '',
  '⚠ **tree 是现场读的，可能还没建好。** 读到「只有十几个组件、全是标题栏按钮」，',
  '   那是无障碍树还没长起来（刚切到前台的窗口要一两秒），隔一下重读一次。',
  '   同一个窗口实测读到过 14 条和 1205 条 —— 前者不代表「读不到结构」。',
  '',
  '⚠ 同尺寸多条不是噪音：B站首页 257x145 的卡片有 71 条、十几组，每组 y 不同。',
  '   它们代表不同位置的候选，靠「跟谁并排、y 是多少」配合原图来认。',
  '',
  '── action 一览 ──',
  '',
  '  windows   这台电脑上有哪些窗口。返回 hwnd / 进程 / 标题 / rect / 是否最小化 /',
  '            是否前台。先看这个，决定读哪一个。',
  '',
  '  tree      读某个窗口的全部节点，按屏幕位置 (y, x) 排序 —— 同一排的元素自然相邻。',
  '            ⚠ 完整清单写在插件目录的 sight.md 里，返回值只给一行摘要 + 路径。',
  '            用 read 工具读那个文件：**不给 limit，读到 End of file**。',
  '            每次调用覆盖上一份，所以它永远是最新的一次结果。',
  '',
  '  tile      按编号把候选裁成一张带编号的图，用来辨认「这一格画的是什么」。',
  '            每张最多 4 格，超出自动拆成多张，每张给一个路径。',
  '            图里的编号和坐标已经绑死：说「3 号」，程序自己知道画在哪。',
  '',
  '  grid      截一张带四边坐标刻度的图。刻度上的数字就是屏幕物理坐标，',
  '            看完能直接说回坐标。整屏或指定窗口都行。',
  '',
  '  probe     把你猜的坐标交上来，插件记住它们、立刻截图裁成带编号的四宫格拼图回给你。',
  '            参数 rects："x,y,w,h" 用分号或换行分隔，一次可以给很多个。',
  '            拼图完全不缩放 —— 格子里看到的，就是那个矩形此刻的样子。',
  '            ⚠ probe 只用来「确认是哪一组 / 哪一格」，**不是用来找坐标的**。',
  '              坐标在 sight.md 里已经有了，读完清单就能画。',
  '',
  '  pick      把拼图里对得上的编号交回去，插件返回那一格的坐标。',
  '            参数 picks："2" 或 "1,3"。⚠ 它返回的就是你 probe 时交上去的那个 rect',
  '            —— 不会修正任何偏移。要修正，看拼图里目标在格子里占多大，自己改数字。',
  '',
  '  next      把「这一步换个方法」记下来，顺便推进阶段记录。随时可调。',
  '  reset     清空阶段状态，开新一轮。随时可调。',
  '  state     看当前记到哪一步了。',
  '',
  '── 几个参数 ──',
  '',
  '  window    hwnd 或标题子串。留空取前台窗口。',
  '  role      按类型筛，如 Button / Image / Text / Hyperlink。',
  '  box       尺寸区间 "minW,minH,maxW,maxH"，如 "35,35,42,42" 找 38px 的图标。',
  '  limit     最多返回多少条。默认 0 = 全返回。',
  '',
  '── 用法要点 ──',
  '',
  '  · 读整份清单，理解这个页面的布局：哪一排是导航、哪块是内容区、谁跟谁并排。',
  '    某个元素是哪一个，靠它跟谁并排、尺寸多大来判断。',
  '  · 名字不可靠：屏幕上真正显示的图标常常没有名字（B 站头像就是 name 为空的',
  '    Hyperlink），而有名字的那些可能是藏起来的隐藏层，名字很对、位置是假的。',
  '',
  '── 整个流程里的位置 ──',
  '',
  '  windows 挑窗口 → tree 读清单（sight.md，**整份读完**）→ 看原图裁决 → 画。',
  '  probe / pick 只在「拿不准是哪一组、哪一格」时才用，不是必经步骤。',
  '  这几步之间可以来回，任何 action 随时可调、可以反复用。',
].join('\n')

export function registerStructureTool(ctx, registry) {
  // ── 拼图一次回传全部：附件服务（可选） ──
  //
  // 为什么执行时存、渲染时只引用：
  //   execute 是唯一能 await 的地方，而且附件必须在工具事件落盘前就位
  //   （read_image 也是这个顺序）。render 拿不到附件服务、也不能 await，
  //   而且它会随每次渲染重跑 —— 在里面存图会重复落盘。
  //
  // 为什么可选：
  //   附件后端没挂上时 saveImage 不存在。那时退回老路（只给路径、
  //   让 agent 逐张 read_image），绝不能让整个 structure 工具挂掉。
  const attachOf = () => {
    try {
      let a
      if (typeof ctx.get === 'function') {
        a = ctx.get('attachments')
        // 有的 ctx.get 需要「先 inject 过」才认，拿不到就退回属性访问。
        if (a === undefined && ctx.attachments !== undefined) a = ctx.attachments
      } else {
        a = ctx.attachments
      }
      return a !== undefined && typeof a.saveImage === 'function' ? a : undefined
    } catch {
      return undefined
    }
  }

  // 这次调用到底走了哪条路：诊断用，写进工具的返回值里。
  // 返回值里出现 attachDebug 就说明插件是「新版」在跑。
  let lastAttachDebug = null

  /**
   * 把磁盘上的拼图挂成附件，随工具结果一起回传。
   *
   * 任何一张存失败就整批退回路径模式（返回 []）：
   * 部分成功会让 agent 一半看图一半读文件，比统一走老路更难解释。
   */
  async function attachSheets(sheets, namePrefix) {
    const attachments = attachOf()
    if (attachments === undefined) {
      lastAttachDebug = { mode: 'paths', why: 'attachments service unavailable' }
      return []
    }
    try {
      const saved = []
      for (const s of sheets) {
        const bytes = await readFile(s.path)
        const mediaType = s.path.toLowerCase().endsWith('.jpg') || s.path.toLowerCase().endsWith('.jpeg')
          ? 'image/jpeg'
          : 'image/png'
        const ref = await attachments.saveImage({ data: bytes, mediaType, name: `${namePrefix}-${s.index}` })
        saved.push({
          ...s,
          attach: {
            attachmentId: ref.attachmentId,
            mediaType: ref.mediaType,
            bytes: ref.bytes,
            width: ref.width,
            height: ref.height,
            ...ref.name === undefined ? {} : { name: ref.name },
            ...ref.originalDimensions === undefined ? {} : {
              originalDimensions: { ...ref.originalDimensions },
            },
          },
        })
      }
      lastAttachDebug = { mode: 'inline', saved: saved.length }
      return saved
    } catch (error) {
      // 退回路径模式：render 看到没有 attach，就会走「逐张 read_image」。
      lastAttachDebug = { mode: 'paths', why: String(error?.message ?? error).slice(0, 300) }
      return []
    }
  }

  ctx.effect(() => registry.register({
    name: 'structure',
    description: STRUCTURE_DESCRIPTION,
    parameters: {      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['windows', 'tree', 'tile', 'grid', 'probe', 'pick', 'next', 'reset', 'state'],
          description: 'windows = 列窗口；tree = 读组件（写进 sight.md，要整份读完）；'
            + 'tile = 拼图认内容；grid = 带坐标刻度的截图；'
            + 'probe = 交一批坐标，回来是带编号的拼图（不缩放，用来确认是哪一格）；'
            + 'pick = 把拼图里对得上的编号交回去，取回那个 rect（不修正偏移）；'
            + 'next = 推进阶段记录；'
            + 'state = 看当前阶段；reset = 开新一轮任务。',
        },
        rects: {
          type: 'string',
          description: 'probe 用：你猜的坐标，格式 "x,y,w,h"，多个用分号或换行分隔，'
            + '如 "943,374,257,205;1221,374,257,205"。给几组就出几格拼图。',
        },
        picks: {
          type: 'string',
          description: 'pick 用：拼图里确认对得上的编号，如 "2" 或 "1,3"。',
        },
        window: {
          type: 'string',
          description: 'tree 用：窗口句柄或标题子串。留空取前台窗口。',
        },
        role: {
          type: 'string',
          description: 'tree 用：组件类型过滤，如 Button / Image / Text / Hyperlink / Group / Document。',
        },
        bigOnly: {
          type: 'boolean',
          description: 'tree 用：只留「像一块内容」的组件（>=120x80），滤掉图标和装饰。',
        },
        visibleOnly: {
          type: 'boolean',
          description: 'tree 用：只留当前真正可见的组件（去掉被折叠、在后台标签页里的）。',
        },
        limit: {
          type: 'integer',
          description: 'tree 用：最多返回多少条。默认 0 = 全返回（按屏幕位置排序，'
            + '同一排的元素自然相邻）。只有确实嫌多时才设一个数。',
        },
        ids: {
          type: 'string',
          description: 'tile 用：上一次 tree 的组件编号，逗号分隔，如 "1,3,5"。',
        },
        hwnd: {
          type: 'integer',
          description: 'tile 用：窗口句柄（tree 结果里那个 #数字）。桌面那块被别的窗口盖住时，'
            + '用它让窗口自己绘制（PrintWindow）。留空就用最近一次 tree 的窗口。',
        },
        cols: { type: 'integer', description: 'tile 用：每行几个格子，默认 5。' },
        out: { type: 'string', description: 'tile 用：拼图保存路径；省略则写到 data/probe/tiles.png。' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          reason: { type: 'string' },
          path: { type: 'string' },
          count: { type: 'integer' },
        },
      },
      render: (_args, value) => {
        if (value === undefined || value === null) return []
        if (value.ok === false) {
          return [{ type: 'text', text: `structure: ${value.reason ?? '失败'}` }]
        }

        if (value.action === 'windows') {
          const wins = Array.isArray(value.windows) ? value.windows : []
          const lines = wins.map((w) => {
            const flag = w.iconic ? ' [最小化]' : ''
            const fg = w.foreground ? ' *前台' : ''
            // ⚠ 这里的 # 只是给人眼看的列表符号，不是句柄的一部分。
            //   agent 曾把 "#19859178" 原样抄进 tree 的 window 参数，
            //   # 到 PowerShell 里被当注释符，把句柄吞掉导致命令失败。
            //   所以这里同时输出纯数字句柄（hwnd=19859178），明确告诉调用方
            //   下一条命令该传哪个值。
            return `  #${w.hwnd}  hwnd=${w.hwnd}  ${w.process || '?'}  ${fmtRect(w.rect)}  ${w.title.slice(0, 40)}${fg}${flag}`
          })
          return [{
            type: 'text',
            text: `structure: ${wins.length} 个窗口，屏幕 ${value.screen?.w}x${value.screen?.h}\n`
              + '下面的 # 只是列表符号；传给 tree 的 window 请用纯数字 hwnd（不带 #）。\n'
              + lines.join('\n'),
          }]
        }

        if (value.action === 'tree') {
          const nodes = Array.isArray(value.nodes) ? value.nodes : []
          const head = `structure: 「${value.window?.title?.slice(0, 36) ?? '?'}」`
            + `  共 ${value.total_nodes} 个组件，命中 ${value.matched}，返回 ${value.returned}`
            + (value.truncated ? '（已截断，用 limit 取更多或用 query 收窄）' : '')
          const lines = nodes.map((n) => {
            const nm = n.name ? n.name.slice(0, 40) : '（无名）'
            // 只标「无名」：屏幕上真正显示的图标常常没有名字，位置是准的，
            // 只是没法按文字搜到，只能靠排列和尺寸认。
            // 「⚠坐标不可信 / ⚠需目视确认」两个标记已废弃：实测它们没有
            // 区分力（网页类窗口整页都被标 offscreen），反而误导，不再输出。
            const bits = []
            if (n.nameless === true) bits.push('无名')
            const mark = bits.length > 0 ? '  ' + bits.join(' ') : ''
            return `  ${n.id}. ${n.role.padEnd(10)} ${fmtRect(n.rect)}  ${nm}${mark}`
          })
          const tailBits = []
          if (nodes.some((n) => n.nameless === true)) {
            tailBits.push('标记「无名」的条目：它没有可读文字，只能用位置和尺寸判断。'
              + '这类往往是真正显示在屏幕上的图标（有名字的那些反倒可能是隐藏层）。'
              + '要精确找它们，用 `--role` + `--box` 按类型和尺寸筛，例如 '
              + '`--role Hyperlink --box 35,35,42,42`。')
          }
          const tail = tailBits.length > 0 ? '\n\n' + tailBits.join('\n') : ''
          // 文件头写清楚它是什么、怎么用 —— 谁打开都立刻明白。
          const header = [
            '# sight.md —— 最近一次 structure tree 的结果',
            '',
            `生成时间: ${new Date().toLocaleString('zh-CN')}`,
            `窗口: ${value.window?.title ?? '?'}  ${fmtRect(value.window?.rect)}`,
            `共 ${value.total_nodes} 个组件，列出 ${value.returned} 条，按 (y, x) 排序。`,
            '',
            '怎么用：同一排的元素 y 相近，找东西就找它所在的那一排。',
            '  · 名字为空（无名）的，往往才是屏幕上真正显示的图标；',
            '',
            '---',
            '',
          ].join('\n')
          const body = `${header}${head}\n${lines.join('\n')}${tail}`

          // ── 全量写进 sight.md，返回值只给摘要和路径 ──
          //
          // ⚠ 这个改动的理由是一次真实事故：
          //
          //   以前把 2374 条全塞进返回值，共 18 万字节。DSH 在约 11 万字节处
          //   截断，落进 %TEMP%\dsh-spill-*/...，并提示 agent「完整内容在
          //   临时文件里」。agent 的判断是：「只需导航那一排，读它白灌几万
          //   token，且不会改变结论」—— 它没读。恰好目标在它看到的前 248 条
          //   里，所以画对了，但那是运气。
          //
          //   根本问题不是 agent 懒，是工具逼它在 18 万字里捞信息。
          //   现在：完整清单写进插件目录的 sight.md（每次覆盖上次的内容），
          //   返回值只有一行摘要 + 路径。agent 用 read 工具读这个文件，
          //   不受任何截断影响，还能用 offset/limit 分页。
          const sightPath = join(HERE, 'sight.md')
          // 这个文件写在插件自己目录里，目录一定可写 —— 插件运行期的
          // data/、board.log、scene.json 都在同一棵树下，一直能写。
          // 所以不需要「写失败就退回全文」的分支：那只会掩盖真正的错误。
          writeFileSync(sightPath, body, 'utf8')

          const summary = [
            `structure tree: 「${value.window?.title?.slice(0, 28) ?? '?'}」`
              + ` 共 ${value.total_nodes} 组件，本次列出 ${value.returned} 条，约 ${(body.length / 1024).toFixed(0)} KB`,
            `完整清单已写入 ${sightPath}（覆盖了上一次的内容）`,
            '你要的信息都在那个文件里：每条带 role / 精确坐标 / 名字 / 可信度标记。',
            '用 read 工具读它，可以分页（offset + limit），也可以按关键字 grep。',
          ]
          if (value.truncated) {
            summary.push('注意：本次因 limit 只列了一部分，去掉 limit 可拿全量。')
          }
          return [{ type: 'text', text: summary.join('\n') }]
        }

        if (value.action === 'probe') {
          // 坐标核验：模型猜的坐标已经裁成带编号的格子了。
          // 这里的每一句话都指向同一个动作 —— 看图，然后 pick。
          const sheets = Array.isArray(value.sheets) ? value.sheets : []
          if (sheets.length === 0) {
            return [{ type: 'text', text: 'structure probe: 没有可拼的格子' }]
          }
          const rects = Array.isArray(value.rects) ? value.rects : []
          const lines = [
            `structure probe: ${rects.length} 个候选坐标，裁成 ${sheets.length} 张拼图（不缩放）`,
            '每格左上角的编号就是它对应的那个坐标 —— 编号和矩形已经绑死。',
            '',
          ]
          for (const r of rects) {
            lines.push(`  ${r.id}. (${r.rect.x},${r.rect.y}) ${r.rect.w}x${r.rect.h}`)
          }
          lines.push('')
          const attached = sheets.filter((s) => s.attach !== undefined)
          if (attached.length > 0) {
            lines.push('✅ 拼图就在本条结果里，直接往下看。')
          }
          lines.push('看完之后：哪一格就是目标，就 `structure { action:"pick", picks:"那个编号" }`。')
          lines.push('**一格都不对时不要勉强选** —— 说明目标不在你猜的这批坐标里，')
          lines.push('换一批坐标重新 probe（可以更大范围、也可以从 grid 全图上取）。')
          const blankIds = Array.isArray(value.blank) ? value.blank : []
          if (blankIds.length > 0) {
            lines.push('')
            lines.push(`⚠ 这 ${blankIds.length} 格没读到内容：${blankIds.join(', ')}`
              + '（截图失败或该区域被别的窗口盖住，不是「那里是空的」）')
          }
          const images = []
          for (const s of attached) {
            images.push({
              type: 'text',
              text: `\n第 ${s.index} 张 —— ${Array.isArray(s.ids) ? s.ids.join(', ') : ''}`,
            })
            images.push({ type: 'image', attachment: s.attach })
          }
          if (attached.length === 0) {
            // 附件服务没挂上时，图仍然存在磁盘上 —— 必须把**确切路径**说出来。
            //
            // ⚠ 以前这里只说「按上面的路径打开」，而上面那串路径和真正
            //   生成的文件名可能对不上：只有 1 张拼图时文件名不带 -1，
            //   多张时才带。实测读 probe-1.png 报 not found，实际叫 probe.png。
            //   所以路径要逐张列清楚，并且说清命名规则。
            lines.push('')
            lines.push('图存好了，用 read_image 去这个路径拿（就是下面的绝对路径，不要自己拼）：')
            for (const s of sheets) {
              const ids = Array.isArray(s.ids) ? s.ids.join(', ') : ''
              lines.push(`  第 ${s.index} 张（${s.cells} 格：${ids}）`)
              lines.push(`    ${s.path}`)
            }
            if (sheets.length === 1) {
              lines.push('  （只有 1 张拼图时文件名不带 -1 后缀，就是 probe.png）')
            }
          }
          return [{ type: 'text', text: lines.join('\n') }, ...images]
        }

        if (value.action === 'pick') {
          const picked = Array.isArray(value.picked) ? value.picked : []
          const lines = [`structure pick: 已确认 ${picked.length} 个坐标`]
          for (const p of picked) {
            lines.push(`  ${p.id} → x=${p.rect.x} y=${p.rect.y} w=${p.rect.w} h=${p.rect.h}`)
          }
          lines.push('')
          lines.push('⚠ 这就是 probe 时交上去的那个矩形，没有修正任何偏移。')
          lines.push('  拼图里目标只占格子的一部分的话（比如字只占左边三分之一），')
          lines.push('  下面的数字就偏大 —— 按图里的实际边界改，再拿去画。')
          return [{ type: 'text', text: lines.join('\n') }]
        }

        if (value.action === 'tile') {
          // 可能是一张，也可能是多张（每张最多 4 格，格子接近原尺寸）。
          //
          // 为什么要分张：一张 20 格的拼图里，258x145 的封面被缩到 200x110，
          // agent 只能认出「这是视频封面」，认不出画面里画的是什么。
          // 实测给它 1548x904 的 20 格图问「猴子在哪」，它答不出来 ——
          // 不是它不努力，是细节已经缩没了。宁可多发几张，每张必须看得清。
          const sheets = Array.isArray(value.sheets) ? value.sheets : []
          if (sheets.length === 0) {
            return [{ type: 'text', text: `structure tile: 没有可拼的格子` }]
          }
          const lines = [
            `structure tile: 共 ${value.totalCells ?? value.cells} 格，拆成 ${sheets.length} 张图`,
            '每张最多 4 格，格子保持接近原始尺寸 —— 这样图里有什么就看得清什么。',
            '',
          ]
          for (const s of sheets) {
            const ids = Array.isArray(s.ids) ? s.ids.join(', ') : ''
            lines.push(`第 ${s.index} 张（${s.cells} 格：${ids}）`)
            lines.push(`  ${s.width}x${s.height}  ${s.path}`)
          }
          lines.push('')

          // ── 拼图已经随结果一起回来了，直接看，别再逐张 read_image ──
          //
          // ⚠ 这段同时防两件真事：
          //   1. 以前只给路径，agent 得一张一张 read_image —— 实测看完第 1 张
          //      就下结论，后面几张压根没打开。
          //   2. 现在图片就在本条结果里。如果再叫它 read_image，等于把同一张图
          //      灌进上下文两遍，纯烧 token。
          const attached = Array.isArray(value.sheets)
            ? value.sheets.filter((s) => s.attach !== undefined)
            : []
          const images = []
          if (attached.length > 0) {
            lines.push(`✅ 这 ${sheets.length} 张拼图**已经附在本条结果里**，按顺序往下看即可。`)
            lines.push('   不要再用 read_image 打开它们 —— 图片已经在眼前了，再读一遍只是重复烧 token。')
            lines.push('   看完之后说「第几张图的几号」—— 编号和坐标已经绑好。')
            if (attached.length < sheets.length) {
              lines.push(`   注意：其中有 ${sheets.length - attached.length} 张没挂上附件，`
                + '那几张按上面的路径 read_image 打开。')
            }
          } else if (sheets.length === 1) {
            lines.push('用 read_image 看这张图，然后说出「几号」—— 编号和坐标已经绑好。')
          } else {
            // ⚠ 必须强调「每一张都要看」。
            //
            //   实测：只写「逐张看（先看第 1 张）」时，agent 看完第一张就
            //   下结论了 —— 后面几张它压根没打开。目标不在第一张里就只能瞎猜。
            //   这里把话说死：每一张都 read_image，看完再判断。
            lines.push(`⚠ 这 ${sheets.length} 张**每一张都要用 read_image 打开看**，不许只看第 1 张。`)
            lines.push('  每一行的路径就是一张图，按顺序全部打开；')
            lines.push('  看完之后再说「第几张图的几号」—— 编号和坐标已经绑好。')
            lines.push(`  全部 ${sheets.length} 张都看过了还没有，再用 next 进带刻度的全图。`)
          }
          // 没读到内容的格子必须说出来。
          //
          // ⚠ 以前这里什么都不提：拼图里是一块纯色，agent 只能自己猜原因。
          //   实测它就猜错了 —— 以为是「浏览器内容抓不出来」，于是跳过拼图
          //   直接去 grid，用户看到的是「不按流程走」。真正的原因通常只是
          //   那块区域此刻被别的窗口盖着。
          const blankIds = Array.isArray(value.blank) ? value.blank : []
          if (blankIds.length > 0) {
            lines.push('')
            lines.push(`⚠ 这 ${blankIds.length} 格没读到内容：${blankIds.join(', ')}`)
            lines.push('  要么截图失败，要么那块区域此刻是单色 —— 多半被别的窗口盖着')
            lines.push('  （自己的浮层、另一个编辑器、全屏窗口）。画面内容是有的，只是现在看不见。')
            lines.push('  处理办法：先把挡住的窗口挪开或最小化，再原样调一次 tile。')
            lines.push('  不要因为一格是黑的就断定「这页读不出来」，也不要去猜它是内容。')
          }
          // PrintWindow 兜底抓到的格子：不是实时桌面，是窗口自己画出来的那一帧。
          //
          // ⚠ 这条必须说：PrintWindow 对浏览器可能返回**缓存的旧帧**（实测
          //   Zen 前后两次抓到的图哈希完全相同）。agent 不知道这一点，就会把
          //   旧画面当成「现在是这样」，然后按旧坐标下结论。
          const pwIds = Array.isArray(value.printwindow) ? value.printwindow : []
          if (pwIds.length > 0) {
            lines.push('')
            lines.push(`ℹ 这 ${pwIds.length} 格是 PrintWindow 抓的（桌面那块被盖住了）：`
              + pwIds.join(', '))
            lines.push('  它是窗口自己绘制的那一帧，可能是缓存的旧画面，'
              + '不代表「现在是这个样」。只用来认「这块画的是什么」。')
          }
          // 诊断：这次是内联还是退回路径模式。没有它，「插件到底加载了没」
          // 只能靠猜；有了它，返回值本身就说明走的是哪条分支。
          if (value.attachDebug !== undefined) {
            lines.push('')
            lines.push(`[attach] ${JSON.stringify(value.attachDebug)}`)
          }
          // 文字在前、图在后，中间不再插别的东西：图片块紧跟它那张图的
          // 路径说明，模型看的就是「哪一段字说的是哪张图」。
          for (const s of attached) {
            images.push({
              type: 'text',
              text: `\n第 ${s.index} 张 —— ${Array.isArray(s.ids) ? s.ids.join(', ') : ''}`,
            })
            images.push({ type: 'image', attachment: s.attach })
          }
          return [{ type: 'text', text: lines.join('\n') }, ...images]
        }

        if (value.action === 'grid') {
          const r = value.region ?? {}
          return [{
            type: 'text',
            text: `structure grid: ${value.width}x${value.height}，覆盖屏幕区域 `
              + `(${r.x},${r.y}) ${r.w}x${r.h}，刻度间距 ${value.step}px\n图: ${value.path}\n`
              + '四边刻度上的数字就是屏幕坐标（不是图上像素）。看完直接说坐标。',
          }]
        }

        return [{ type: 'text', text: JSON.stringify(value).slice(0, 800) }]
      },
    },
    async execute(args) {
      const action = String(args?.action ?? '')

      // ── 流程控制：next / state / reset 不碰界面，只动状态机 ──
      if (action === 'state') {
        return { ok: true, action, flow: snapshot(), banner: phaseBanner() }
      }

      if (action === 'reset') {
        return { ok: true, action, flow: resetFlow(), banner: phaseBanner() }
      }

      if (action === 'next') {
        const gate = guardNext()
        if (gate.ok !== true) throw new Error(`next 被拒绝：${gate.reason}`)
        return {
          ok: true,
          action,
          phase: gate.phase,
          banner: phaseBanner(),
          // 下一步写成命令，不是建议：模型在这一点上最容易换工具绕路。
          note: gate.phase === 'tiling'
            ? '下一步：调用 structure { action:"tile", ids:"…" }，插件已经把候选截好拼成一张图了。'
              + '看拼图认出编号，编号对应的就是上一步 tree 的那一行。'
            : '下一步：调用 structure { action:"grid" }，它给带四边刻度的全图，刻度数字就是屏幕坐标。'
              + '看到目标就 pencil draw。',
        }
      }

      // ── 每一个查询动作都要先过状态机 ──
      const gate = guardQuery('structure', action)
      if (gate.ok !== true) throw new Error(`structure ${action} 被拒绝：${gate.reason}`)

      if (action === 'windows') {
        const doc = runStructure(['windows'])
        if (doc.ok !== true) throw new Error(`structure windows: ${doc.reason}`)
        return { ok: true, action, ...doc }
      }

      if (action === 'tree') {
        const argv = ['tree']
        if (args?.window !== undefined && String(args.window).trim() !== '') {
          // ⚠ 剥掉列表显示格式里的 # 和 hwnd= 前缀。
          //
          //   windows 的渲染曾输出 "#19859178"，agent 照抄进 window 参数后，
          //   # 到 PowerShell 命令行被当注释符，--window 的值被整段吞掉，
          //   structure.py 报 "treе --window #19859178" 失败。
          //
          //   现在两种写法都容错：
          //     "#19859178"      → "19859178"
          //     "hwnd=19859178"  → "19859178"
          //     纯数字 / 标题子串 → 原样
          //   剥离只针对「# 开头」或「hwnd= 开头」，不碰标题本身（标题可能含 #）。
          let w = String(args.window).trim()
          if (/^#\d+$/u.test(w)) w = w.slice(1)
          else if (/^hwnd=\d+$/iu.test(w)) w = w.slice(5)
          argv.push('--window', w)
        }
        if (args?.role !== undefined && String(args.role).trim() !== '') {
          argv.push('--role', String(args.role).trim())
        }
        if (args?.bigOnly === true) argv.push('--big-only')
        if (args?.visibleOnly === true) argv.push('--visible-only')
        // 默认全返回，不设上限。
        //
        // ⚠ 以前默认 40、硬顶 400。那是自作主张的限制，代价很实在：
        //   这一屏 B 站有 2220 个节点，真头像 (1421,61) 38x38 排在第几百条，
        //   默认 40 条根本看不到它。另一个对话的 agent 正因为看不到全貌，
        //   只好用关键词碰运气，一碰就撞上同名隐藏节点。
        //
        //   「按位置看全这一屏」才是这个工具的正确用法：排序是 (y,x)，
        //   同一排的元素自然相邻，头像就夹在「大会员」「消息」中间，
        //   一眼能认出来。limit 只在确实嫌多时手动设。
        const lim = Number.isFinite(args?.limit) && args.limit > 0
          ? Math.max(1, Math.floor(args.limit))
          : 0
        if (lim > 0) argv.push('--limit', String(lim))

        const doc = runStructure(argv)
        return { ok: true, action, ...doc }
      }

      if (action === 'tile') {
        const ids = String(args?.ids ?? '').trim()
        if (ids === '') throw new Error('structure tile: 需要 ids，例如 "1,3,5"')
        const argv = ['tile', '--ids', ids]
        if (Number.isFinite(args?.cols)) argv.push('--cols', String(args.cols))
        if (Number.isFinite(args?.hwnd) && args.hwnd > 0) {
          argv.push('--hwnd', String(Math.floor(args.hwnd)))
        }
        if (typeof args?.out === 'string' && args.out.trim() !== '') {
          argv.push('--out', args.out.trim())
        }
        const doc = runStructure(argv, 180000)
        if (doc.ok !== true) throw new Error(`structure tile: ${doc.reason}`)
        // 一次存全部拼图，随结果一起回传。
        const sheets = Array.isArray(doc.sheets) ? doc.sheets : []
        const saved = await attachSheets(sheets, 'tiles')
        if (saved.length > 0) {
          return { ok: true, action, ...doc, sheets: saved, attachDebug: lastAttachDebug }
        }
        return { ok: true, action, ...doc, attachDebug: lastAttachDebug }
      }

      if (action === 'probe') {
        // 坐标核验的第一步：模型把猜的坐标交上来，这里只负责
        // 「记住 + 立刻裁成带编号的拼图」。判定留给看图的那一步。
        const rects = String(args?.rects ?? '').trim()
        if (rects === '') {
          throw new Error('structure probe: 需要 rects，例如 "943,374,257,205;1221,374,257,205"')
        }
        const argv = ['probe', '--rects', rects]
        if (Number.isFinite(args?.cols)) argv.push('--cols', String(args.cols))
        if (Number.isFinite(args?.hwnd) && args.hwnd > 0) {
          argv.push('--hwnd', String(Math.floor(args.hwnd)))
        }
        if (typeof args?.out === 'string' && args.out.trim() !== '') {
          argv.push('--out', args.out.trim())
        }
        const doc = runStructure(argv, 180000)
        if (doc.ok !== true) throw new Error(`structure probe: ${doc.reason}`)
        const raw = Array.isArray(doc.sheets) ? doc.sheets : []
        const saved = await attachSheets(raw, 'probe')
        // ⚠ 附件挂不上时不能把 sheets 覆盖成空数组。
        //
        //   真实事故：probe 已经生成了 data/probe/probe.png（135KB，就在磁盘上），
        //   但附件服务没挂上，attachSheets 返回 []，这行直接把 doc.sheets
        //   写成 []。render 看到空列表就报「没有可拼的格子」——
        //   图明明就在那儿，工具却说没有，调用方只能以为这一步失败了。
        //
        //   有图就给路径：看得见图，这条路才走得下去。
        return {
          ok: true, action, ...doc,
          sheets: saved.length > 0 ? saved : raw,
          attachDebug: lastAttachDebug,
        }
      }

      if (action === 'pick') {
        // 把「看图得出的编号」换回那一格的 rect。
        //
        // ⚠ 返回的就是 probe 时交上去的那个矩形，**不做任何偏移修正**。
        //   以前这里写「换回精确坐标 / 到这一步坐标才第一次算被看见过」，
        //   读起来像它会校准，实际只是查表 —— 照它画会照样偏。
        //   要修正就自己看拼图里目标在格子里占多大，改数字再画。
        const picks = String(args?.picks ?? '').trim()
        if (picks === '') throw new Error('structure pick: 需要 picks，例如 "2" 或 "1,3"')
        const doc = runStructure(['pick', '--picks', picks])
        if (doc.ok !== true) throw new Error(`structure pick: ${doc.reason}`)
        return { ok: true, action, ...doc }
      }

      if (action === 'grid') {
        // 带坐标刻度的画面。四边数字就是屏幕物理坐标，
        // 看完能直接说回坐标去画框 —— 这是它和普通截图的唯一区别。
        const argv = ['grid']
        if (typeof args?.window === 'string' && args.window.trim() !== '') {
          argv.push('--window', args.window.trim())
        }
        if (typeof args?.out === 'string' && args.out.trim() !== '') {
          argv.push('--out', args.out.trim())
        }
        const doc = runStructure(argv, 180000)
        if (doc.ok !== true) throw new Error(`structure grid: ${doc.reason}`)
        return { ok: true, action, ...doc }
      }

      throw new Error(`structure: 未知 action ${JSON.stringify(action)}`)
    },
  }), 'dsh-doodle: structure tool')
}

export { STATE_DIR }
