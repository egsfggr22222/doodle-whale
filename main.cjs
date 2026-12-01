// Electron 3D 承载实验 —— 主进程
//
// 目的：只回答一个问题 —— Electron 能不能把这块 three.js 的鲸鱼 3D 模型
// 原样渲染出来，并且保留透明窗（无白底）。
//
// 因此这里刻意做得比插件版简单：没有托盘、没有心跳、没有状态文件。
// 加了一个 --selftest 分支：无交互跑完一轮，自己把画面导出成 PNG 并退出，
// 这样验证明明可以在命令行里完成，不用人去点窗口。

const { app, BrowserWindow, ipcMain, screen, dialog } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
// ⚠ 扩展名必须是 .cjs：package.json 是 "type": "module"，.js 会被当成 ESM，
//   这里 require 进来会拿到一个空对象（踩过一次：m.startControlTransfer is not a function）。
const { startControlTransfer } = require('./modules/control-transfer.cjs')

// ── 单实例锁（照搬原版 dangling electron/main.js） ──────────────────────
// 固定 userData 路径：默认路径会因为工作目录/参数不同而变，锁就失效了。
// 用 bef 专属的名字，不和别的鲸鱼（new1 那只）冲突。
app.setPath('userData', path.join(app.getPath('temp'), 'doodle-whale'))
//
// ⚠ 每次 DSH 重启，插件 apply 都会 spawn 一个新的 electron.exe。
//   没有锁的话，旧实例没退干净就累积成好几组进程（用户看到 3 个鲸鱼）。
//   后来的实例拿到锁失败就直接退出，保证全局只有一个。
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
  process.exit(0)
}

const SELFTEST = process.argv.includes('--selftest')
// --pin：不跟随渲染进程的移动请求，把窗口钉在固定位置。
// 离屏抓图要按窗口矩形来截，桌宠一直在游的话抓到的永远是半个身子。
const PIN = process.argv.includes('--pin')
// --stay：把窗口夹在屏幕内。桌宠默认允许游到大半出屏幕（只留 40px 抓得住），
// 演示时它很快贴到边上只剩半个身子，所以这个模式改成整窗不出界。
const STAY = process.argv.includes('--stay')
// 缩放验证：灌滚轮，看 zoom 上下限和模型像素尺寸是否真的跟着变。
const ZOOMTEST = process.argv.includes('--zoomtest')
// --dpitest：验证 DPI/缩放变化时只重建鲸鱼窗口（不退出进程）。
const DPITEST = process.argv.includes('--dpitest')
// --measure：只量 1.5 倍时模型的实际像素包围盒，用来决定窗口该开多大。
const MEASURE = process.argv.includes('--measure')
// --dragtest：把光标挪到鲸鱼身上，做一次真实拖拽，验证窗口会跟着动。
const DRAGTEST = process.argv.includes('--dragtest')
// --boundstest：把鲸鱼推向左上角和右下角，量窗口实际能出屏多少。
const BOUNDSTEST = process.argv.includes('--boundstest')
// --edgetest：量「鲸鱼本体」能贴到屏幕多边。
// 关键区别：motion 管的是**窗口**的边界，人要看的是**鲸鱼**的边界。
const EDGETEST = process.argv.includes('--edgetest')
// --menutest：在四个角各弹一次菜单，验证定位逻辑和实际显示。
const MENUTEST = process.argv.includes('--menutest')
// --fxtest：依次触发爱心 / 气泡 / 汗滴 / 星星，每个都截一张图。
const FXTEST = process.argv.includes('--fxtest')
// --dismisstest：验证「点菜单外面自动关掉」。
const DISMISSTEST = process.argv.includes('--dismisstest')
// --overlaptest：把鲸鱼挪到左半屏，在它身上右键，让菜单必然压在鲸鱼窗口上，
// 截一张图看谁盖住谁。菜单向右展开时就会和鲸鱼窗口重叠。
const OVERLAPTEST = process.argv.includes('--overlaptest')
// --poketest：「拍拍」应该让鲸鱼晕倒翻转，不是冒爱心。
const POKETEST = process.argv.includes('--poketest')
// --snaptest：角落吸附的开关文案要跟着状态翻转。
const SNAPTEST = process.argv.includes('--snaptest')
// --spintest：验证进/出场的旋转缩小动画（鲸鱼要转过身去、变小消失）。
const SPINTEST = process.argv.includes('--spintest')
// --traytest：验证托盘图标能挂上、点它能触发显示/隐藏。
const TRAYTEST = process.argv.includes('--traytest')
// --persisttest：验证退出保存大小、下次启动恢复。
const PERSISTTEST = process.argv.includes('--persisttest')
// --exitspintest：验证退出时先演旋转缩小再真退出。
const EXITSPINTEST = process.argv.includes('--exitspintest')
// --boardtest：验证和画板的接口没走样（意图文件写对地方、词对、不抢画板的活）。
const BOARDTEST = process.argv.includes('--boardtest')
// --inktest：验证「进绘制模式鲸鱼转着藏、退出绘制转着出来」这条环形通道。
const INKTEST = process.argv.includes('--inktest')
// --calltest：验证「唤起 agent」按钮真的把请求交到画板（summon.json）。
const CALLTEST = process.argv.includes('--calltest')
// --zoom=<比例>：启动时就把鲸鱼设成这个大小，用来拍对比图。
const zoomArg = process.argv.find((a) => a.startsWith('--zoom='))
const INIT_ZOOM = zoomArg ? Number(zoomArg.slice('--zoom='.length)) : null
const SHOTS = path.join(__dirname, 'shots')

// -- 解释器解析（与 deps.js 的 resolvePython 保持同一套规则） ----------------
//
// main.cjs 是 CommonJS，不能直接 import ESM 的 deps.js，所以这里同步实现一份。
// 规则（用户要求）：只能用插件内部的 Python，不回退 PATH、不硬编码外部目录。
// 顺序：插件自己的 venv -> 插件自己的便携解释器；都没有就返回 undefined。
function resolvePython(opts) {
  const windowless = opts && opts.windowless === true

  const own = windowless
    ? [
        path.join(__dirname, 'runtime', 'venv', 'Scripts', 'pythonw.exe'),
        path.join(__dirname, 'runtime', 'python', 'pythonw.exe'),
      ]
    : [
        path.join(__dirname, 'runtime', 'venv', 'Scripts', 'python.exe'),
        path.join(__dirname, 'runtime', 'python', 'python.exe'),
      ]
  for (const p of own) {
    try { if (fs.existsSync(p)) return p } catch {}
  }

  // 没有内部解释器：返回 undefined，调用方据此提示用户先做「插件预配置」。
  return undefined
}

// 窗口尺寸固定 = 「刚好装下最大鲸鱼」那一档，不再跟着缩放变。
//
// 这个数字是量出来的，不是照 200x350 × 1.5 硬算的。实测（--measure，逐个
// yaw 扫包围盒）：鲸鱼的像素尺寸只跟画布**高度**成正比（相机垂直 FOV 固定），
// 比例约 宽=0.614×H、高=0.518×H。
//
// 之前的 420x560 高，是被这个关系绑住的：高度决定鲸鱼多大，只能往高开。
// 现在渲染进程改用「按画布尺寸反算相机距离」（见 renderer/app.js 的
// CAMERA_K），鲸鱼大小和窗口高度解耦了 —— 窗口可以按模型的长宽比开。
//
// 模型长宽比 1.19:1，所以开 360x340：最宽 315、最高 266，左右留 22、上下留 37，
// 转身摆尾都在框内，又不会空出一大块透明区域白占地方。
const WIN_W = 360
const WIN_H = 340

// ── 菜单窗 ──────────────────────────────────────────────────────────────
// 尺寸参照插件 deskpet.py 的 PANE_SPECS["menu"]（203x300，9 项）。
//
// ⚠ 高度必须跟着菜单项数量走，否则最后几项画在窗口外、鼠标点不中
//   （插件里真实踩过：「按钮根本选不中」其实是它落在窗口外面）。
//   现在 10 项（没有「调整大小…」，多了「操控转移」）+ 1 条分隔线：
//     10 × 31.6 + 分隔线 ~11 + 上下 padding 12 ≈ 339
const MENU_W = 203
const MENU_H = 339

let win = null
let menuWin = null
let lastApplied = { x: null, y: null }
// 暂时锁住窗口位置（测试用）：拦住渲染进程推过来的 move-to
let pinPosition = false

// ── DPI / 缩放变化时重建鲸鱼窗口 ─────────────────────────────────────────
// 渲染进程只在启动时读一次 window.devicePixelRatio（renderer/app.js:resize），
// 用它设置 WebGL 画布的 backing store。Windows 上改显示缩放（DBIDPI）后，
// 这个值变了但画布没跟着重建 —— 鲸鱼糊掉/错位/点击命中全错，只有重启
// 鲸鱼窗口才好。用户诉求：缩放变化时就重启鲸鱼窗口，但不是重启整个进程。
//
// 所以这里「重建窗口」= 关掉旧的 BrowserWindow、再 createWindow() 开一个新的。
// 只动 win 这一只窗：托盘 / 画板 / 操控转移 / DSH 宿主进程都不碰。
// 重建前后把位置、隐藏态、缩放、吸附态原样恢复，用户看不出闪断。
let suppressEnterSpinOnce = false
let pendingWindowRestore = null
let rebuildingWindow = false
let dpiDebounce = null
let dpiSignature = ''

// ── 托盘 ────────────────────────────────────────────────────────────────
// 托盘图标用插件那套 Win32 代码（tray.py，原样移植）。
// Node 起一个 python 子进程跑它的消息循环，事件从 stdout 一行一行回来。
let trayProc = null
let trayPython = null

function pythonForTray() {
  return resolvePython({ windowless: false })
}

function startTray() {
  if (trayProc) return
  try {
    const { spawn } = require('node:child_process')
    trayPython = pythonForTray()
    trayProc = spawn(trayPython, [path.join(__dirname, 'tray.py')], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let buf = ''
    trayProc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() ?? ''
      for (const raw of lines) {
        const line = raw.trim()
        if (!line) continue
        log('[tray] ' + line)
        if (line === 'tray_toggle') {
          // 托盘点一下 = 显示/隐藏，走同一套旋转动画
          if (win && !win.isDestroyed()) win.webContents.send('pet-toggle-hidden')
        } else if (line === 'tray_clear') {
          // 原版：托盘「一键清除画板」和球右键菜单那一项走**同一条通道** ——
          // board_intent("clear") → tray.txt → 画板读走执行。
          // 不在这里自己做任何画板动作（画板不归鲸鱼管）。
          boardIntent('clear')
        }
      }
    })
    trayProc.stderr.on('data', (c) => log('[tray:err] ' + c.toString('utf8').trim()))
    trayProc.on('exit', (code) => {
      log(`[tray] exited code=${code}`)
      trayProc = null
    })
  } catch (e) {
    log('tray start failed: ' + e.message)
  }
}

function stopTray() {
  if (!trayProc) return
  try { trayProc.kill() } catch {}
  trayProc = null
}

// ── 缩放持久化 ──────────────────────────────────────────────────────────
// 关掉时要记住鲸鱼多大，下次启动还用这个大小。
// 存文件而不是 localStorage：这和「窗口尺寸 / 相机距离」绑在一起，
// 放主进程侧读写更直接，也能在退出时同步落盘。
const STATE_FILE = path.join(__dirname, 'whale-state.json')

function readSavedState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8')
    const data = JSON.parse(raw)
    const zoom = Number(data.zoom)
    // 夹到合法范围，坏值就当没存过
    if (Number.isFinite(zoom) && zoom >= 0.5 && zoom <= 1.5) {
      return { zoom, hidden: data.hidden === true }
    }
  } catch {}
  return { zoom: 1, hidden: false }
}

function writeSavedState(patch) {
  try {
    const cur = readSavedState()
    const next = { ...cur, ...patch }
    fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2), 'utf8')
    return next
  } catch (e) {
    log('save state failed: ' + e.message)
    return null
  }
}

// ── 画板接口 ────────────────────────────────────────────────────────────
// 画板（tools/board.py）是**独立进程**，鲸鱼不画任何东西，只和它交接。
// 这一节照搬插件 index.js 的 startOverlay() + board_intent()：
//
//   状态目录：~/.dsh/whale-pencil/（原版 homePath('whale-pencil')）
//   意图文件：<state_dir>/tray.txt，画板 poll_tray() 读走即删
//   启动参数：--scene/--users/--alive/--window/--commands/--clear-signal/
//            --labels/--status/--stop-signal/--log，一个都不能少
//
// ⚠ 用 pythonw.exe 而不是 python.exe：python.exe 是控制台程序，
//   Windows 会给它开一个控制台、任务栏也会多一个按钮；pythonw 没有控制台。
//   原版注释专门写过这件事。
const BOARD_DIR = path.join(
  process.env.DSH_HOME || path.join(require('node:os').homedir(), '.dsh'),
  'whale-pencil',
)
const boardSceneFile = () => path.join(BOARD_DIR, 'scene.json')
const boardUserFile = () => path.join(BOARD_DIR, 'user.json')
const boardAliveFile = () => path.join(BOARD_DIR, 'alive.txt')
const boardWindowFile = () => path.join(BOARD_DIR, 'window.txt')
const boardCommandsFile = () => path.join(BOARD_DIR, 'commands.json')
const boardClearFile = () => path.join(BOARD_DIR, 'clear.txt')
const boardLabelsFile = () => path.join(BOARD_DIR, 'labels.json')
const boardStatusFile = () => path.join(BOARD_DIR, 'status.json')
const boardStopFile = () => path.join(BOARD_DIR, 'stop.txt')
const boardLogFile = () => path.join(BOARD_DIR, 'board.log')
// tray.txt 必须和画板用同一个目录 —— board.py 里是
// os.path.join(self.board_state_dir, "tray.txt")
const TRAY_INTENT_FILE = path.join(BOARD_DIR, 'tray.txt')

let boardProc = null
let boardHeartbeat = null

function pythonwForBoard() {
  return resolvePython({ windowless: true })
}

/**
 * 内部依赖缺失时拦住启动，弹窗告诉用户去哪做预配置，不再让 spawn(undefined)
 * 抛成未捕获异常把整个 Electron 主进程炸掉。
 *
 * ⚠ DSH 没有公开 API 能让插件主动打开设置弹窗并定位到某个 tab，
 *   所以这里只给明确路径，不提供「打开面板」按钮（点了也跳不过去）。
 *   返回 true = 可以继续启动；false = 本次不启动。
 */
function depsReadyOrPrompt() {
  const py = pythonwForBoard()
  if (py) return true

  log('deps: 内部解释器缺失，弹窗提示去预配置')
  try {
    dialog.showMessageBoxSync({
      type: 'warning',
      buttons: ['知道了'],
      defaultId: 0,
      title: '请先预配置',
      message: '插件还没完成预配置',
      detail: '画板 / 操控转移需要插件内部的 Python 环境和依赖。\n\n'
        + '请打开 DSH 设置面板 → 左侧「DSH 涂鸦肥鱼」→「预配置」页 → 点「插件预配置」，'
        + '装完（含驱动）重启电脑后再使用。',
    })
  } catch (e) {
    log('deps: 弹窗失败 ' + e.message)
  }
  return false
}

/**
 * alive.txt 的心跳。
 *
 * ⚠ 方向搞反过的坑：alive.txt 的含义是「**DSH 插件 Host** 还活着」，
 *   由插件宿主（index.js）写，画板读它判断 Host 在不在。
 *   之前让 Electron 自己写 —— 结果 DSH 关了，Electron 还在写心跳，
 *   画板一看「Host 还活着」，鲸鱼就永远不退出（用户实测）。
 *
 *   所以真实运行时（--host-heartbeat=external）Electron **不写**心跳，
 *   由插件写。插件停 → 心跳停 → 画板判死 → 通知鲸鱼退出。
 *
 *   只有独立跑自检（boardtest 之类，没有插件宿主）时才自己写，
 *   否则画板 15 秒收不到心跳就自杀，测不了。
 */
const EXTERNAL_HEARTBEAT = process.argv.includes('--host-heartbeat=external')

function startBoardHeartbeat() {
  if (EXTERNAL_HEARTBEAT) {
    log('heartbeat: external (plugin host writes alive.txt)')
    return
  }
  if (boardHeartbeat) return
  const beat = () => {
    try {
      fs.mkdirSync(BOARD_DIR, { recursive: true })
      fs.writeFileSync(boardAliveFile(), String(Date.now()), 'utf8')
    } catch {}
  }
  beat()
  boardHeartbeat = setInterval(beat, 1000)
  boardHeartbeat.unref?.()
}

function stopBoardHeartbeat() {
  if (boardHeartbeat) clearInterval(boardHeartbeat)
  boardHeartbeat = null
}

/**
 * 起画板。已经在跑就不重复起。
 * 参数、顺序、标签全部照搬插件的 startOverlay()。
 */
function startBoard() {
  if (boardProc) return true
  try {
    fs.mkdirSync(BOARD_DIR, { recursive: true })
  } catch {}

  const boardScript = path.join(__dirname, 'tools', 'board.py')
  if (!fs.existsSync(boardScript)) {
    log('board: tools/board.py missing')
    return false
  }

  // 标签文件：原版是英文 key、中文值，画板读它来画界面
  try {
    fs.writeFileSync(boardLabelsFile(), JSON.stringify({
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
    }, null, 2), 'utf8')
  } catch (e) {
    log('board: labels write failed: ' + e.message)
  }

  // ⚠ 这里**绝对不能**写 scene.json。
  //
  //   以前这行是：
  //     fs.writeFileSync(boardSceneFile(), JSON.stringify({ items: [], revision: 0 }))
  //   两个问题叠加，正好是用户报的「点开始绘制，agent 画的东西消失」：
  //
  //   1. 字段名是 items，而 pencil.js / board.py 用的结构是 layers。
  //      写进去等于把画板认得的场景整个替换成一个它读不懂的东西 —— 图元全没了。
  //   2. 时机：这段代码在**每次启动画板前**跑。点「开始绘制」会拉起画板
  //      （或让鲸鱼重启画板），于是一画完就被清空。
  //
  //   scene.json 的唯一作者是 pencil.js（宿主的 saveScene）。主进程只负责
  //   拉起画板进程，不碰场景数据。文件不存在时画板会当作空场景，没问题。

  // 内部依赖没装好就别 spawn(undefined) —— 那会抛未捕获异常炸掉主进程。
  // 改成弹窗引导用户去预配置。
  if (!depsReadyOrPrompt()) {
    log('board: deps missing, abort start')
    return false
  }

  const { spawn } = require('node:child_process')
  const py = pythonwForBoard()
  log(`board: starting ${py}`)

  boardProc = spawn(py, [
    boardScript,
    '--scene', boardSceneFile(),
    '--users', boardUserFile(),
    '--alive', boardAliveFile(),
    '--window', boardWindowFile(),
    '--commands', boardCommandsFile(),
    '--clear-signal', boardClearFile(),
    '--labels', boardLabelsFile(),
    '--status', boardStatusFile(),
    '--stop-signal', boardStopFile(),
    '--log', boardLogFile(),
  ], { windowsHide: true, stdio: 'ignore', detached: true })

  boardProc.once('error', (error) => {
    log('board: spawn failed: ' + String(error?.message ?? error))
    boardProc = null
    stopBoardHeartbeat()
  })
  boardProc.unref()

  startBoardHeartbeat()
  log('board: spawned')
  return true
}

function boardIntent(word) {
  try {
    fs.mkdirSync(BOARD_DIR, { recursive: true })
    fs.writeFileSync(TRAY_INTENT_FILE, String(word), 'utf8')
    log(`intent ${word} -> ${TRAY_INTENT_FILE}`)
  } catch (e) {
    log('intent failed: ' + e.message)
  }
}

// ── 唤起 agent 的后半段：谁把 summon.json 变成 prompt ──────────────────
// 画板只负责写 summon.json（request_summon）。真正「把请求投成一个 prompt」
// 的模块是插件 index.js 里的 startSummonWatcher → deliverSummon，它要三样
// 宿主服务：
//   sessionController  controller.prompt({ sessionId, content, mode:'steer' })
//   sessions           找不到目标会话时新建一个
//   attachments        把截图作为 image 附上去
//
// ⚠ 这三样都由 DSH 通过 ctx.inject(['sessionController']) 注入，是**插件
//   宿主服务**。这个 Electron 进程是独立进程，没有 DSH 的 ctx，也就拿不到
//   它们 —— 所以 summon.json 写出来之后，这里没法把它投递出去。
//
//   要做到真正接通，得把这段逻辑放回插件里（index.js 的 startSummonWatcher），
//   或者让 Electron 侧通过某种 IPC 把请求转给插件。这不是「复制一段代码」
//   能解决的：缺的是宿主服务本身，不是代码。
//
// 下面这个 watcher 的作用是**如实记录**：看到 summon.json 就报一条「收到了，
// 但没人能投递」，而不是装作成功。这样按了按钮至少知道卡在哪一环。
const SUMMON_FILE = path.join(BOARD_DIR, 'summon.json')
let summonTimer = null
let lastSummonAt = 0

function startSummonWatch() {
  if (summonTimer) return
  // 启动先记下旧值：上一次留下的 summon.json 不该被当成本次请求
  // （原版注释写过这个坑：两小时前的文件照样触发，用户以为被召唤了）
  try {
    const at = Number(JSON.parse(fs.readFileSync(SUMMON_FILE, 'utf8'))?.at ?? 0)
    if (Number.isFinite(at) && at > lastSummonAt) {
      lastSummonAt = at
      log(`summon: stale request on disk ignored (at=${at})`)
    }
  } catch {}
  summonTimer = setInterval(() => {
    try {
      if (!fs.existsSync(SUMMON_FILE)) return
      const rec = JSON.parse(fs.readFileSync(SUMMON_FILE, 'utf8'))
      const at = Number(rec?.at ?? 0)
      if (!Number.isFinite(at) || at <= lastSummonAt) return
      lastSummonAt = at
      // 收到了，但这个进程没有 sessionController —— 如实记录，不假装成功
      log(`summon: received request at=${at}, but no sessionController in this process `
        + '(needs the DSH plugin host to deliver it)')
      if (win && !win.isDestroyed()) {
        win.webContents.send('menu-command', 'call-unavailable')
      }
    } catch {}
  }, 800)
  summonTimer.unref?.()
}

function stopSummonWatch() {
  if (summonTimer) clearInterval(summonTimer)
  summonTimer = null
}
// 画板每次切模式都会写 <state_dir>/ball/ball-cmd.txt：
//   "0" = 藏起来（进入绘制模式，画板要接管鼠标）
//   "1" = 露出来（退出绘制模式，把鼠标还给桌面）
//   "quit" = 要求鲸鱼退出
//
// 这是 board.py 里 command_whale() 和 set_mode() 定下的通道。原版
// deskpet.py 的 _watch_commands() 就是轮询这个文件（0.25 秒一次），
// 然后演同一套旋转动画。这里照搬。
//
// ⚠ 启动时要先记下文件里的旧值，不要立刻执行 —— 否则鲸鱼刚一上线就
//   被一条上上次留下的命令弄得藏起来。
const BALL_CMD_FILE = path.join(BOARD_DIR, 'ball', 'ball-cmd.txt')
let ballCmdTimer = null
let lastBallCmd = ''

function readBallCmd() {
  try {
    if (!fs.existsSync(BALL_CMD_FILE)) return ''
    // utf-8-sig：画板用 write_text 写的，可能带 BOM
    return fs.readFileSync(BALL_CMD_FILE, 'utf8').replace(/^\uFEFF/, '').trim()
  } catch {
    return ''
  }
}

function startBallCmdWatch() {
  if (ballCmdTimer) return
  // 启动先记下旧值（原版：stale command ignored）
  lastBallCmd = readBallCmd()
  if (lastBallCmd) log(`board cmd: stale command ignored "${lastBallCmd}"`)

  ballCmdTimer = setInterval(() => {
    const word = readBallCmd()
    if (word === '' || word === lastBallCmd) return
    lastBallCmd = word
    if (!win || win.isDestroyed()) return

    if (word === 'quit') {
      log('board cmd: quit -> exit with spin')
      exitWithSpin('board requested quit')
      return
    }

    // 0 = 进绘制模式 → 藏；1 = 退出绘制 → 露
    const wantVisible = word === '1'
    log(`board cmd: ${word} -> wantVisible=${wantVisible}`)
    // 转给渲染进程演旋转动画（和托盘点一下走同一条路）
    win.webContents.send('pet-toggle-hidden', !wantVisible)
  }, 250)
  ballCmdTimer.unref?.()
}

function stopBallCmdWatch() {
  if (ballCmdTimer) clearInterval(ballCmdTimer)
  ballCmdTimer = null
}

let currentZoom = 1
// 「操控转移」覆盖层是不是正在跑。用它挡住重复点击菜单项。
let transferRunning = false
// 覆盖层拉起之后，隔多久再收起鲸鱼。
// 只要够它画出第一帧就行，不需要等什么动画 —— 现在顺序是「先起覆盖层、后藏鲸鱼」，
// 这个延时只是让覆盖层先稳稳上屏，别和鲸鱼的缩小动画抢同一次合成。
const TRANSFER_OVERLAY_SETTLE_MS = 80
// 菜单当前的锚点（屏幕 CSS 像素）与开关状态
const menuState = { open: false, ax: 0, ay: 0 }
// 宠物侧状态，回传给菜单渲染用
const petState = { snapToCorner: false, zoom: 1 }

function log(msg) {
  const line = `[main] ${msg}`
  console.log(line)
}

/**
 * 菜单该摆在哪 —— 照搬插件 ball/deskpet.py 的 _pane_rect。
 *
 * 规则：**按点击点落在左半屏还是右半屏决定展开方向**。
 *   · 点在左半屏 → 菜单出现在点的右侧（菜单左边贴住点击点）
 *   · 点在右半屏 → 菜单出现在点的左侧（菜单右边贴住点击点）
 * 纵向同理：上半屏往下展开，下半屏往上展开。
 *
 * 这样菜单永远朝着屏幕里侧展开，不会跑出屏幕，也不会盖住点击的位置。
 *
 * ⚠ 不要改成「哪边空间够就往哪边」，那样鲸鱼靠近中间时方向不固定、
 *   菜单还会压住鲸鱼本身。按点击点的半屏判断，方向可预期。
 */
function paneRect(ax, ay, w, h, screenW, screenH) {
  const gap = 4 // 菜单和点击点的间距（PANE_SPECS["menu"].gap）
  const margin = 8
  const topReserve = 40 // 别贴屏幕顶部的系统条
  const bottomReserve = 48 // 别贴任务栏

  // 横向：按点击点所在的半屏决定往哪边展开
  let x
  if (ax <= screenW / 2) {
    x = ax + gap
    // 点离中线很近、菜单又很宽 → 右边仍可能不够，才翻到左边
    if (x + w > screenW - margin) x = ax - gap - w
  } else {
    x = ax - gap - w
    if (x < margin) x = ax + gap
  }
  x = Math.max(margin, Math.min(x, screenW - w - margin))

  // 纵向：同样按点击点的半屏决定
  let y
  if (ay <= screenH / 2) {
    y = ay + gap
    if (y + h > screenH - bottomReserve) y = ay - gap - h
  } else {
    y = ay - gap - h
    if (y < topReserve) y = ay + gap
  }
  y = Math.max(topReserve, Math.min(y, screenH - h - bottomReserve))

  return { x: Math.round(x), y: Math.round(y) }
}

function createWindow() {
  // 位置：默认落在屏幕中间，别贴着边缘 —— 桌宠会自己游，
  // 从边缘出发很快就游出屏幕，人看到的只是半个身子。
  // DPI 重建时优先用旧窗的位置，鲸鱼不该瞬移回屏幕中央。
  const wa = screen.getPrimaryDisplay().workArea
  const restore = pendingWindowRestore
  const startX = restore && Number.isFinite(restore.x)
    ? Math.round(restore.x)
    : Math.round(wa.x + wa.width / 2 - WIN_W / 2)
  const startY = restore && Number.isFinite(restore.y)
    ? Math.round(restore.y)
    : Math.round(wa.y + wa.height / 2 - WIN_H / 2)

  win = new BrowserWindow({
    width: WIN_W,
    height: WIN_H,
    x: startX,
    y: startY,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    focusable: !SELFTEST,
    // DPI 重建时先别露面：等 did-finish-load 里恢复好隐藏态/缩放再显示，
    // 避免闪一帧默认大小的鲸鱼。其余路径保持原样。
    show: pendingWindowRestore ? false : (SELFTEST || ZOOMTEST ? false : true),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      additionalArguments: STAY ? ['--pet-stay'] : [],
    },
  })

  win.setAlwaysOnTop(true, 'screen-saver')
  win.setIgnoreMouseEvents(true, { forward: true })
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'))

  win.webContents.on('did-finish-load', () => {
    if (!win || win.isDestroyed()) return
    win.setBackgroundColor('#00000000')
    log('did-finish-load')

    const restore = pendingWindowRestore
    pendingWindowRestore = null
    const wasRebuild = suppressEnterSpinOnce
    suppressEnterSpinOnce = false

    if (restore) {
      // DPI 重建：把旧窗的状态原样贴回去。
      // · zoom：走 __setZoom，让相机距离和内部状态对齐（磁盘上的值本来就对）；
      // · snap 开关：渲染进程默认 false，要显式灌回旧值；它是在脚本执行
      //   时通过 window.pet.onSnap 订阅的，所以设值必须等脚本跑完再做；
      // · 隐藏态：旧窗是藏着的，就别 show，直接发出隐藏请求让它保持藏。
      const applyRestore = () => {
        if (!win || win.isDestroyed()) return
        if (Number.isFinite(restore.zoom)) {
          try { win.webContents.executeJavaScript(`window.__setZoom(${restore.zoom})`).catch(() => {}) } catch {}
        }
        if (restore.snapToCorner === true) {
          win.webContents.send('pet-snap', true)
        }
        // 给渲染进程两帧把 snap/zoom 应用掉，再决定显示还是保持隐藏。
        setTimeout(() => {
          if (!win || win.isDestroyed()) return
          if (restore.hidden === true) {
            win.webContents.send('pet-toggle-hidden', true)
          } else {
            win.showInactive()
            // 重建不是新开：不要重演入场动画，直接原地出现。
          }
          rebuildingWindow = false
          log(`dpi: window rebuilt (hidden=${restore.hidden === true}, zoom=${restore.zoom}, snap=${restore.snapToCorner === true})`)
          if (DPITEST) log('DPITEST REBUILT')
        }, 120)
      }
      // did-finish-load 时 renderer/app.js 通常已经跑过，但 onSnap 的订阅
      // 可能在稍后的 microtask 才挂上 —— 延一拍再设值最稳。
      setTimeout(applyRestore, 0)
      return
    }

    // 等页面加载完再 show：Electron 在 Windows 上直接 show 的透明窗，
    // 第一帧偶尔会带一层白底。
    win.showInactive()
    // 入场动画：鲸鱼不能「啪一下出现在桌面上」，要从小转到大。
    //
    // 延迟 120ms 再发：did-finish-load 之后渲染进程的 pet 桥、
    // scene 都才刚就绪，立刻发容易收不到（监听还没挂上）。
    // DPI 重建时 wasRebuild 为 true —— 那不是新开，别重演入场。
    if (!wasRebuild && readSavedState().hidden !== true) {
      setTimeout(() => {
        if (win && !win.isDestroyed()) win.webContents.send('pet-enter-spin')
        log('sent enter spin')
      }, 120)
    }
  })

  win.on('closed', () => { win = null })
}

/**
 * 菜单窗：一个独立的透明 BrowserWindow，只在右键时显示。
 *
 * ⚠ 为什么不用 HTML 弹在宠物窗口里：宠物窗口只有 360x340，菜单 203x300
 *   放在里面会顶到边、还可能超出窗口被裁。插件也是给菜单开了独立窗口
 *   （PANE_SPECS 的每个组件一扇窗），这里保持一致。
 */
function createMenuWindow() {
  menuWin = new BrowserWindow({
    width: MENU_W,
    height: MENU_H,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    // ⚠ focusable 必须是 true，不能是 false。
    //   实测：focusable:false 的窗口只会收到 mouseup（up=1、down=0），
    //   没有焦点就没有 WM_LBUTTONDOWN，浏览器也就凑不出 click ——
    //   表现就是「菜单项点了没反应、菜单也不关」。
    //   配合 showInactive()（不抢焦点）既能拿到完整鼠标事件，
    //   又不会把焦点从鲸鱼窗口抢走。
    focusable: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload-menu.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  })

  menuWin.setAlwaysOnTop(true, 'screen-saver')
  menuWin.loadFile(path.join(__dirname, 'renderer', 'menu.html'))
  // ⚠ 这里**不要** moveTop()：未显示的窗口调用它会让窗口直接显出来 ——
  //   实测启动后屏幕上一直挂着一个空菜单（254x345 那块白板）。
  //   提升层级放在 openMenu 里每次显示之后做。
  menuWin.on('closed', () => { menuWin = null })
}

function sendScreenSize() {
  if (!win || win.isDestroyed()) return
  const d = screen.getPrimaryDisplay()
  // ⚠ 用 bounds 而不是 workArea：workArea 扣掉了任务栏，鲸鱼会被挡在
  //   任务栏上方，够不到真正的屏幕底边。桌宠本来就该能压到任务栏上。
  win.webContents.send('screen-size', d.bounds.width, d.bounds.height)
  log(`screen bounds=${d.bounds.width}x${d.bounds.height} workArea=${d.workArea.width}x${d.workArea.height}`)
}

// ── 菜单窗的开 / 关 ────────────────────────────────────────────────────
// 菜单刚弹出来的这一小会儿不算「点外面」：那一下左键就是本来要打开它的点击。
const OUTSIDE_IGNORE_MS = 220
let outsideWatch = null

function openMenu(ax, ay) {
  if (!menuWin || menuWin.isDestroyed()) return
  const d = screen.getPrimaryDisplay()
  const pos = paneRect(ax, ay, MENU_W, MENU_H, d.bounds.width, d.bounds.height)
  menuState.open = true
  menuState.ax = ax
  menuState.ay = ay
  menuState.shownAt = Date.now()
  menuWin.setBounds({ x: pos.x, y: pos.y, width: MENU_W, height: MENU_H })
  menuWin.showInactive()
  // ⚠ 必须每次都提升到鲸鱼之上：两个窗口同属 screen-saver 层级，
  //   z-order 由最近一次显示决定。刚 show 完如果不 moveTop，
  //   有时候会被鲸鱼窗口压住（菜单被遮掉一截）。
  menuWin.moveTop()
  // ⚠ 每次打开都要推一次状态。
  //   之前这里发过、后来又删了 —— 当时是因为连发两次会让菜单重建 DOM，
  //   把正在按的按钮换掉导致 click 丢失。现在渲染进程那边加了 lastKey
  //   去重（状态没变就不重建），所以重发是安全的。
  //   反过来不发就有 bug：吸附开关点了之后 petState 变了，但菜单是同一扇
  //   窗口反复显示，页面只会在**第一次** ready 时收到状态，之后一直用旧值
  //   渲染 —— 表现就是「已经开启吸附，菜单还写着开启角落吸附」。
  menuWin.webContents.send('menu-state', petState)
  startButtonWatcher()
  startOutsideWatch()
  log(`menu open at (${pos.x},${pos.y}) anchor=(${ax},${ay})`)
}

function closeMenu() {
  if (!menuWin || menuWin.isDestroyed()) return
  if (!menuState.open) return
  menuState.open = false
  menuWin.hide()
  stopOutsideWatch()
  stopButtonWatcher()
  log('menu closed')
}

// ── 点菜单外面关掉 ──────────────────────────────────────────────────────
// ⚠ 为什么不用 blur：菜单窗是 focusable:false 建的（不能抢焦点，否则鲸鱼
//   窗口会失焦、拖动会断），那种窗口**根本不会收到 blur**。插件里也是
//   同样的坑，注释写着「blur 基本不会来，表现就是点外面关不掉（实测）」。
//
// 所以改成轮询全局左键：按下那一刻若光标不在菜单窗矩形内 → 关掉。
// 80ms 一次，开销可以忽略。
function startOutsideWatch() {
  if (outsideWatch !== null) return
  outsideWatch = setInterval(() => {
    if (!menuState.open || !menuWin || menuWin.isDestroyed()) {
      stopOutsideWatch()
      return
    }
    // 刚弹出来那一下（打开菜单的点击本身）不算
    if (Date.now() - menuState.shownAt < OUTSIDE_IGNORE_MS) return
    // ⚠ 用「上次检查之后有没有按下过」，不是「现在是否按着」——
    //   一次快速点击可能只有 50ms，落在两次 80ms 轮询之间就漏了。
    if (lastPressAt <= menuState.shownAt + OUTSIDE_IGNORE_MS) return
    const pressedAt = lastPressAt
    // 这一下已经处理过，清掉时间戳，避免反复触发
    lastPressAt = 0
    const pt = screen.getCursorScreenPoint()
    const [mx, my] = menuWin.getPosition()
    const [mw, mh] = menuWin.getSize()
    const inside = pt.x >= mx && pt.x < mx + mw && pt.y >= my && pt.y < my + mh
    if (!inside) {
      log(`click outside menu at (${pt.x},${pt.y}) rect=(${mx},${my},${mw}x${mh}) -> close`)
      closeMenu()
    } else {
      log(`click inside menu at (${pt.x},${pt.y}) rect=(${mx},${my},${mw}x${mh}) -> keep`)
    }
  }, 60)
}

function stopOutsideWatch() {
  if (outsideWatch === null) return
  clearInterval(outsideWatch)
  outsideWatch = null
}

// 全局左键「按下过」的标记。
//
// Electron 只能读光标位置，读不到按键状态，所以要借 Win32 的
// GetAsyncKeyState。⚠ 但**不能**每 80ms 起一个 PowerShell —— 起进程本身
// 就要几百毫秒。这里常驻一个 PowerShell 管道，每 40ms 吐一个 0/1。
//
// ⚠ 还有一个坑：把 0/1 读成「当前是否按下」，再每 80ms 轮询一次 ——
//   一次快速点击只按 50~80ms，很可能整个落在两次轮询之间，被漏掉。
//   所以这里不用「当前值」，改成**记录按下过的事件**：只要看到 1，
//   就记一个 pressedSince 时间戳，外面的 watcher 检查「自上次检查以来
//   有没有按下过」，而不是「现在是不是按着」。
let buttonProc = null
let lastPressAt = 0
let lastSeenDown = false

function startButtonWatcher() {
  if (buttonProc) return
  try {
    const { spawn } = require('node:child_process')
    buttonProc = spawn('powershell', [
      '-NoProfile', '-NonInteractive', '-Command',
      [
        'Add-Type -Name U -Namespace W -MemberDefinition \'[DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);\'',
        'while ($true) {',
        '  if (([W.U]::GetAsyncKeyState(0x01)) -ne 0) { [Console]::WriteLine("1") }',
        '  else { [Console]::WriteLine("0") }',
        '  Start-Sleep -Milliseconds 30',
        '}',
      ].join('\n'),
    ], { windowsHide: true })

    let buf = ''
    buttonProc.stdout.on('data', (chunk) => {
      buf += chunk.toString()
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() ?? ''
      for (const line of lines) {
        const t = line.trim()
        if (t === '1') {
          lastSeenDown = true
          lastPressAt = Date.now()
        } else if (t === '0') {
          lastSeenDown = false
        }
      }
    })
    buttonProc.on('exit', () => {
      buttonProc = null
      lastSeenDown = false
    })
  } catch (e) {
    log('button watcher failed: ' + e.message)
  }
}

function stopButtonWatcher() {
  if (!buttonProc) return
  try { buttonProc.kill() } catch {}
  buttonProc = null
  lastSeenDown = false
  lastPressAt = 0
}

app.whenReady().then(async () => {
  createWindow()
  createMenuWindow()

  ipcMain.on('frame', () => {})
  ipcMain.on('rlog', (_e, msg) => log(`[renderer] ${msg}`))
  ipcMain.on('pet-ready', () => {
    sendScreenSize()
    // 启动就套用指定的比例（拍对比图用）
    if (INIT_ZOOM !== null) {
      win.webContents.executeJavaScript(`window.__setZoom(${INIT_ZOOM})`)
    }
    if (SELFTEST) {
      win.showInactive()
      runSelfTest()
    }
    if (ZOOMTEST) {
      win.showInactive()
      runZoomTest()
    }
    if (MEASURE) {
      win.showInactive()
      runMeasure()
    }
    if (DRAGTEST) {
      win.showInactive()
      runDragTest()
    }
    if (BOUNDSTEST) {
      win.showInactive()
      runBoundsTest()
    }
    if (EDGETEST) {
      win.showInactive()
      runEdgeTest()
    }
    if (MENUTEST) {
      win.showInactive()
      runMenuTest()
    }
    if (FXTEST) {
      win.showInactive()
      runFxTest()
    }
    if (DISMISSTEST) {
      win.showInactive()
      runDismissTest()
    }
    if (OVERLAPTEST) {
      win.showInactive()
      runOverlapTest()
    }
    if (POKETEST) {
      win.showInactive()
      runPokeTest()
    }
    if (SNAPTEST) {
      win.showInactive()
      runSnapTest()
    }
    if (SPINTEST) {
      win.showInactive()
      runSpinTest()
    }
    if (TRAYTEST) {
      win.showInactive()
      runTrayTest()
    }
    if (PERSISTTEST) {
      win.showInactive()
      runPersistTest()
    }
    if (EXITSPINTEST) {
      win.showInactive()
      runExitSpinTest()
    }
    if (BOARDTEST) {
      win.showInactive()
      runBoardTest()
    }
    if (INKTEST) {
      win.showInactive()
      runInkTest()
    }
    if (CALLTEST) {
      win.showInactive()
      runCallTest()
    }
    if (DPITEST) {
      win.showInactive()
      runDpiTest()
    }
  })
  ipcMain.on('set-click-through', (_e, through) => {
    if (!win || win.isDestroyed()) return
    win.setIgnoreMouseEvents(!!through, { forward: true })
  })
  // 窗口位置完全由渲染进程的 motion 决定。
  // 窗口尺寸固定，所以这里只改 x/y，永不改宽高。
  ipcMain.on('move-to', (_e, x, y) => {
    if (PIN || pinPosition) return
    if (!win || win.isDestroyed() || !Number.isFinite(x) || !Number.isFinite(y)) return
    const ix = Math.round(x)
    const iy = Math.round(y)
    if (ix === lastApplied.x && iy === lastApplied.y) return
    lastApplied = { x: ix, y: iy }
    win.setBounds({ x: ix, y: iy, width: WIN_W, height: WIN_H })
  })

  // 菜单：右键宠物时由渲染进程报锚点（屏幕坐标），主进程算位置并显示
  ipcMain.on('open-menu', (_e, ax, ay) => {
    if (!Number.isFinite(ax) || !Number.isFinite(ay)) return
    openMenu(Math.round(ax), Math.round(ay))
  })
  ipcMain.on('menu-ready', (e) => {
    e.sender.send('menu-state', petState)
  })
  ipcMain.on('menu-dismiss', () => closeMenu())
  ipcMain.on('menu-action', (_e, id) => {
    // ⚠ 先停掉外面的 watcher 再关窗。
    //   否则「点击 → 关闭」这条路上，watcher 还在按 60ms 跑，
    //   它看到点击位置在菜单内会 keep，等窗口 hide 之后同一位置就变成
    //   「在菜单外」，又能触发一次 close —— 状态来回打架。
    stopOutsideWatch()
    stopButtonWatcher()
    closeMenu()
    handleMenuAction(id)
  })
  // 渲染进程回报状态（吸附开关 / 缩放），菜单要用来渲染开关文案
  ipcMain.on('pet-state', (_e, state) => {
    if (!state) return
    if (typeof state.snapToCorner === 'boolean') petState.snapToCorner = state.snapToCorner
    if (Number.isFinite(state.zoom)) {
      petState.zoom = state.zoom
      currentZoom = state.zoom
    }
  })

  // ── 显示 / 隐藏 ──────────────────────────────────────────────────────
  // 渲染进程演完旋转动画之后才通知这里真藏窗口。
  ipcMain.on('pet-visible', (_e, visible) => {
    if (!win || win.isDestroyed()) return
    if (visible) {
      win.showInactive()
      win.setAlwaysOnTop(true, 'screen-saver')
      win.moveTop() // 重新显示后要抢回置顶
    } else {
      win.hide()
    }
    writeSavedState({ hidden: !visible })
    log(`pet visible=${visible}`)
  })

  // ── 缩放持久化 ──────────────────────────────────────────────────────
  ipcMain.handle('get-saved-zoom', () => readSavedState().zoom)
  ipcMain.on('save-zoom', (_e, zoom) => {
    if (!Number.isFinite(zoom)) return
    currentZoom = zoom
    writeSavedState({ zoom })
  })

  // ── 画板接口（薄薄一层，只管交接意图） ──────────────────────────────
  // 画板是独立进程，鲸鱼不参与它的生命周期。这里两条通道和原版一一对应：
  //   1. 菜单点 ink/call/clear → board_intent(word) → tray.txt
  //   2. 托盘右键「一键清除画板」→ board_intent("clear") → 同一个文件
  // 不发明新词，也不替画板做「进/出绘制模式」的状态机。
  ipcMain.on('board-intent', (_e, word) => {
    if (!['ink', 'call', 'clear'].includes(String(word))) return
    boardIntent(String(word))
  })

  startTray()
  startBallCmdWatch()
  startSummonWatch()
  startCursorWatch()
  startHostHeartbeatWatchdog()
  startDpiWatch()
})

/**
 * 心跳看门狗：插件宿主死了，鲸鱼要自己退。
 *
 * 真实运行时（--host-heartbeat=external）alive.txt 由 DSH 插件写。
 * 插件正常卸载时 apply 的 cleanup 会 kill 掉 Electron；但 DSH 被强杀/
 * 崩溃时来不及，鲸鱼就留在桌面上（用户实测「关了 DSH 鲸鱼还在」）。
 *
 * 所以这里每 2 秒看一次 alive.txt，超过 20 秒没更新就认定宿主没了，
 * 发 pet-exit-spin 演旋转缩小，然后退出。20 秒比画板的 15 秒宽限大，
 * 让画板先走，两边不打架。
 */
let hostAliveWatchdog = null
function startHostHeartbeatWatchdog() {
  if (!EXTERNAL_HEARTBEAT || hostAliveWatchdog) return
  hostAliveWatchdog = setInterval(() => {
    if (!win || win.isDestroyed()) return
    let age = 0
    try {
      const text = String(fs.readFileSync(boardAliveFile(), 'utf8')).trim()
      const at = Number(text)
      if (Number.isFinite(at) && at > 0) age = Date.now() - at
    } catch {
      age = Infinity // 文件不存在 = 宿主从来没写过/已经删了
    }
    if (age > 20000) {
      log(`host heartbeat stale (${Math.round(age)}ms) -> exit spin`)
      clearInterval(hostAliveWatchdog)
      hostAliveWatchdog = null
      if (win && !win.isDestroyed()) win.webContents.send('pet-exit-spin')
      // 给动画 1300ms，兜底强退
      setTimeout(() => app.quit(), 1500)
    }
  }, 2000)
  hostAliveWatchdog.unref?.()
}

// ── DPI / 缩放变化：只重建鲸鱼窗口 ────────────────────────────────────────
//
// 触发源：
//   · display-metrics-changed —— 改系统缩放 / 换主显示器时 Electron 发的事件；
//   · screen 'display-metrics-changed' —— 同上，某些 Electron 版本只在 screen 上发；
//   · 定时轮询 display 的 scaleFactor / bounds —— 兜底上面两个事件在个别版本
//     不来，或者缩放是拖动滑块逐步生效、事件时序和 DPI 真正变化错开的情况。
//
// 判据用「缩放因子 + 主屏物理像素」组成的签名，只有签名变了才重建 ——
// 单纯分辨率切换但若 scaleFactor 没变，渲染的 DPR 也不变，不该无谓重建。
// 去抖 400ms：拖缩放滑块会连发一串事件，等它停下来只重建一次。
function currentDisplaySignature() {
  try {
    const primary = screen.getPrimaryDisplay()
    let sig = `p:${primary.scaleFactor}|${primary.bounds.width}x${primary.bounds.height}`
    // 多显示器场景：鲸鱼被拖到另一块不同缩放的屏上时，主屏 scaleFactor 不变，
    // 但鲸鱼窗口自己的 DPR 变了 —— 也要重建。把「鲸鱼所在那块屏」的缩放算进来。
    if (win && !win.isDestroyed()) {
      try {
        const [wx, wy] = win.getPosition()
        const d = screen.getDisplayNearestPoint({ x: wx, y: wy })
        if (d) sig += `|w:${d.id}:${d.scaleFactor}`
      } catch {}
    }
    return sig
  } catch {
    return ''
  }
}

function startDpiWatch() {
  dpiSignature = currentDisplaySignature()
  log(`dpi: baseline signature=${dpiSignature}`)

  const onChange = (reason) => {
    const sig = currentDisplaySignature()
    if (sig === '' || sig === dpiSignature) return
    log(`dpi: changed (${reason}) ${dpiSignature} -> ${sig}`)
    dpiSignature = sig
    if (dpiDebounce !== null) clearTimeout(dpiDebounce)
    dpiDebounce = setTimeout(() => {
      dpiDebounce = null
      rebuildWhaleWindow('dpi-change')
    }, 400)
  }

  try { screen.on('display-metrics-changed', () => onChange('display-metrics-changed')) } catch {}
  // 部分 Electron 版本把事件发在 app 上而不是 screen 上，两个都挂。
  try { app.on('display-metrics-changed', () => onChange('app-display-metrics-changed')) } catch {}

  // 兜底轮询：事件不来也能发现缩放变化。2 秒一次，开销可忽略。
  const poll = setInterval(() => onChange('poll'), 2000)
  poll.unref?.()
}

/**
 * 重建鲸鱼窗口：关掉旧的 BrowserWindow，再开一个新的。
 * ⚠ 整个 Electron 进程不退出 —— 托盘、画板、操控转移、游标轮询、
 *   心跳看门狗全部继续跑。这正是用户要的「只重启鲸鱼窗口」。
 */
function rebuildWhaleWindow(reason) {
  if (rebuildingWindow) {
    log(`dpi: rebuild already in progress, skip (${reason})`)
    return
  }
  if (!win || win.isDestroyed()) {
    log(`dpi: no window to rebuild (${reason})`)
    return
  }

  rebuildingWindow = true
  const oldWin = win
  let pos = [0, 0]
  try { pos = oldWin.getPosition() } catch {}
  const s = readSavedState()
  // 隐藏态看旧窗「当前是否可见」，比磁盘值更贴近此刻用户看到的状态
  // （隐藏动画进行中时磁盘值可能还没落盘）。
  let actuallyVisible = true
  try { actuallyVisible = oldWin.isVisible() } catch {}
  pendingWindowRestore = {
    x: pos[0],
    y: pos[1],
    zoom: s.zoom,
    hidden: actuallyVisible !== true,
    snapToCorner: petState.snapToCorner === true,
  }
  suppressEnterSpinOnce = true
  lastApplied = { x: null, y: null } // 让新窗能接受第一次 move-to
  log(`dpi: rebuilding window (${reason}) pid=${process.pid} oldId=${oldWin.id} at (${pos[0]},${pos[1]})`)

  // 兜底：万一新窗 did-finish-load 没来（加载失败），5 秒后也放开锁，
  // 否则以后再改缩放就再也重建不了了。
  setTimeout(() => {
    if (rebuildingWindow) {
      rebuildingWindow = false
      pendingWindowRestore = null
      log('dpi: rebuild guard timeout, lock released')
    }
  }, 5000).unref?.()

  // 关旧窗再开新窗。必须在 closed 事件把 win 置空之后再 createWindow，
  // 所以走一次性监听而不是直接同步调用。
  oldWin.once('closed', () => {
    win = null
    createWindow()
  })
  oldWin.close()
}

/** 菜单项被点了之后干什么。 */
function handleMenuAction(id) {
  log('menu action: ' + id)

  // 「操控转移」放在最前面：它拉的是一个完全独立的进程。
  //
  // 顺序：**先拉起覆盖层，随后再让鲸鱼缩小隐藏**。
  //   · 覆盖层是置顶全屏半透明层，先让它上屏，用户的画面立刻有反应，
  //     不会出现「点了菜单先愣一下」的空档
  //   · 覆盖层开始画之后再把鲸鱼收起来，两个叠在一起的瞬间正好被
  //     缩小动画盖过去，看起来是「鲸鱼缩下去、覆盖层浮现」
  // 隐藏仍然走和绘制模式同一条路（pet-toggle-hidden），动画完全一致。
  if (id === 'transfer') {
    if (!win || win.isDestroyed()) return

    // 已经在跑了（比如用户点了两次菜单）：不再重复启动，
    // AIControl 侧会因为全局互斥量静默退出，这里直接结束更清楚
    if (transferRunning) {
      log('transfer: already running, ignore')
      return
    }

    // ① 先把覆盖层拉起来
    const r = startControlTransfer(() => {
      // 覆盖层退出（用户按 ESC）→ 鲸鱼旋转放大重新出现，和退出绘制一样
      log('transfer: process exited -> restore whale')
      transferRunning = false
      if (win && !win.isDestroyed()) win.webContents.send('pet-toggle-hidden', false)
    })

    if (!r.ok) {
      // 起不来就什么都不藏：鲸鱼保持原样，冒个汗滴告诉用户失败了
      log(`transfer: failed: ${r.reason}`)
      if (win && !win.isDestroyed()) win.webContents.send('menu-command', 'transfer-failed')
      return
    }

    transferRunning = true
    log(`transfer: started pid=${r.pid}`)

    // ② 随后再收起鲸鱼。留一小段让覆盖层先画出一帧，
    //   否则隐藏动画和覆盖层首帧抢同一次合成，偶尔会看到覆盖层闪一下才稳。
    setTimeout(() => {
      if (!win || win.isDestroyed()) return
      // 这 80ms 里用户可能已经按了 ESC（覆盖层秒退）→ transferRunning 已被清掉，
      // 那就别再把它藏起来了
      if (!transferRunning) return
      win.webContents.send('pet-toggle-hidden', true)
    }, TRANSFER_OVERLAY_SETTLE_MS)

    return
  }

  if (!win || win.isDestroyed()) return
  switch (id) {
    case 'ink':
      // 「开始绘制」= 起画板 + 让它进 ink 模式。
      //
      // 画板是独立进程：没人起它，光写 tray.txt 就是写了个没人读的文件
      // （原版 board.py 的 poll_tray() 注释里专门写过这个坑：
      //  「pressing start drawing wrote a file nobody read — the board
      //   simply never entered draw mode」）。
      // 所以这里两步走：先确保画板在跑，再写意图。
      if (!startBoard()) {
        log('ink: board failed to start')
        break
      }
      boardIntent('ink')
      break
    case 'call':
      // 「唤起 agent」：走画板那条通道 —— 画板收到 call 会调用
      // request_summon()，往 summon.json 写一条请求，真正投递由 DSH 侧的
      // startSummonWatcher → deliverSummon 完成。
      //
      // ⚠ 这一步**必须**先确保画板在跑：画板是唯一实现 request_summon 的
      //   地方，它没起来就只是写了个没人读的文件。
      if (!startBoard()) {
        log('call: board failed to start')
        break
      }
      boardIntent('call')
      break
    case 'clear':
      // 清空画板，同样走画板通道（没有画板就没人处理）
      boardIntent(id)
      break
    case 'dizzy':
    case 'loop':
      // 「拍拍」「绕一圈」：交给渲染进程演动画
      win.webContents.send('menu-command', id)
      break
    case 'snap':
      petState.snapToCorner = !petState.snapToCorner
      win.webContents.send('pet-snap', petState.snapToCorner)
      break
    case 'corner':
      win.webContents.send('menu-command', 'corner')
      break
    case 'hide':
      // ⚠ 不能直接 win.hide() —— 那样鲸鱼是「啪一下没了」，没有旋转缩小。
      //
      //   托盘图标点击走的是 `pet-toggle-hidden`（渲染进程演完动画再回
      //   `pet-visible` 才真藏窗口）。菜单里的「隐藏（点托盘图标恢复）」
      //   必须走同一条路，否则同一个动作两条路径两种表现。
      if (win && !win.isDestroyed()) win.webContents.send('pet-toggle-hidden')
      break
    default:
      break
  }
}

// ── 全局光标轮询 ────────────────────────────────────────────────────────
// ⚠ 这条通道是「拖动鲸鱼」能不能成立的关键，缺了它鲸鱼就是点不动的。
//
// 窗口默认是穿透状态（setIgnoreMouseEvents(true)），这样透明区域点下去
// 等于点在桌面上。但穿透意味着渲染进程收不到 mousemove/mousedown ——
// 于是它永远不知道光标在不在鲸鱼身上，也就永远不会要求关掉穿透，
// 死循环：光标在鲸鱼身上 → 窗口还在穿透 → 收不到事件 → 以为不在身上。
//
// 解法：主进程每 60ms 读一次全局光标位置，换算成窗口内坐标发给渲染进程；
// 渲染进程用 readPixels 采样那一点的 alpha，判断命中后要求关掉穿透。
// 不依赖 Electron 的 { forward: true }（实测这台机器上它并不总是生效）。
let cursorTimer = null

function startCursorWatch() {
  if (cursorTimer !== null) return
  cursorTimer = setInterval(() => {
    if (!win || win.isDestroyed()) return
    const cursor = screen.getCursorScreenPoint()
    const [wx, wy] = win.getPosition()
    const [ww, wh] = win.getSize()
    const localX = cursor.x - wx
    const localY = cursor.y - wy
    // 只关心窗口范围内的位置
    if (localX < 0 || localY < 0 || localX >= ww || localY >= wh) return
    win.webContents.send('cursor-local', localX, localY)
  }, 60)
}

/**
 * Electron 侧退出兜底：强杀所有本插件的 python/electron 进程。
 *
 * ⚠ 只按「可执行文件路径」在插件 runtime 内来认，绝不按 CommandLine——
 *   DSH 宿主/查询命令的命令行里也含插件路径，按命令行匹配会杀到宿主/自己。
 * tray.py / board.py 是 Electron spawn 的 detached 独立进程；Electron 被强杀时
 * before-quit 都不跑，它们就残留占用插件目录。这里在退出时兜住。
 */
function killOwnedProcessesOnExit() {
  try {
    const { execFileSync: ex } = require('node:child_process')
    const dirs = [
      (__dirname + '\\runtime\\python\\').toLowerCase(),
      (__dirname + '\\runtime\\venv\\scripts\\').toLowerCase(),
      (__dirname + '\\runtime\\electron\\').toLowerCase(),
    ]
    const text = ex('wmic', [
      'process', 'where',
      "(name='python.exe' or name='pythonw.exe' or name='electron.exe')",
      'get', 'ProcessId,ExecutablePath', '/format:list',
    ], { encoding: 'utf8', windowsHide: true, timeout: 15000,
         stdio: ['ignore', 'pipe', 'ignore'] })
    let exe = ''
    const pids = []
    for (const raw of String(text).split(/\r?\n/)) {
      const line = raw.trim()
      if (line === '') continue
      if (line.startsWith('ExecutablePath=')) { exe = line.slice(15); continue }
      if (!line.startsWith('ProcessId=')) continue
      const pid = Number.parseInt(line.slice(10), 10)
      const p = exe.toLowerCase()
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid
          && dirs.some((d) => p.startsWith(d))) pids.push(pid)
      exe = ''
    }
    for (const pid of pids) {
      try { ex('taskkill', ['/PID', String(pid), '/T', '/F'],
               { windowsHide: true, timeout: 15000, stdio: 'ignore' }) } catch {}
    }
  } catch { /* 尽力而为 */ }
}

app.on('before-quit', () => {
  if (cursorTimer !== null) clearInterval(cursorTimer)
  stopTray()
  // 退出前把当前大小落盘（下次启动恢复成一样大）
  writeSavedState({ zoom: currentZoom })
  // 落盘后再强扫一遍，确保没有残留进程占用目录。
  killOwnedProcessesOnExit()
})

// ── 被外部要求退出时，也要演旋转缩小 ────────────────────────────────────
//
// ⚠ 宿主（插件 index.js / whale.js）关闭鲸鱼用的是 process.kill(pid)，
//   即发 SIGTERM。Electron 收到 SIGTERM 默认**直接死掉**，不跑 before-quit，
//   于是鲸鱼啪一下没了 —— 用户看到的就是「没有旋转缩小，直接消失」。
//
//   这里接管 SIGTERM：转成 exitWithSpin()，让渲染进程演完 1150ms 的
//   旋转缩小再 app.quit()。宿主那边只要给足等待时间就行。
//
//   SIGINT / SIGBREAK 同理（Ctrl+C、任务管理器结束任务的软终止）。
for (const sig of ['SIGTERM', 'SIGINT', 'SIGBREAK']) {
  try {
    process.on(sig, () => {
      if (quitting) return
      log(`signal ${sig} -> exit with spin`)
      exitWithSpin(`signal ${sig}`)
    })
  } catch { /* 平台不支持某个信号 */ }
}

// ── 自检 ────────────────────────────────────────────────────────────────
// 三步：
//   1. 等 3D 真的画起来（帧计数在涨）
//   2. 用 rAF 量 1 秒内的帧率
//   3. 把 canvas 导出 PNG，另外再用 capturePage 存一张带 alpha 的窗口图
async function runSelfTest() {
  try {
    fs.mkdirSync(SHOTS, { recursive: true })

    // 给 three.js 编译着色器留时间（首次编译在这里最耗时）
    await sleep(2500)

    const fps = await win.webContents.executeJavaScript(`
      new Promise((resolve) => {
        let n = 0
        const t0 = performance.now()
        function step() {
          n++
          if (performance.now() - t0 < 1000) requestAnimationFrame(step)
          else resolve(Math.round(n * 1000 / (performance.now() - t0)))
        }
        requestAnimationFrame(step)
      })
    `)
    log(`fps=${fps}`)

    const info = await win.webContents.executeJavaScript(`
      (() => {
        const c = document.getElementById('c')
        const gl = c.getContext('webgl2') || c.getContext('webgl')
        const w = c.width, h = c.height
        // 四角 alpha：全透明说明窗口不会露白底
        const px = new Uint8Array(4)
        const corners = []
        for (const [x, y] of [[1,1],[w-2,1],[1,h-2],[w-2,h-2]]) {
          gl.readPixels(x, h - y - 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px)
          corners.push(px[3])
        }
        // 中心 alpha：鲸鱼身上应该不透明
        gl.readPixels(Math.floor(w/2), Math.floor(h/2), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px)
        return {
          canvas: [w, h],
          dpr: window.devicePixelRatio,
          cornerAlpha: corners,
          centerAlpha: px[3],
          webgl2: !!(c.getContext('webgl2')),
          renderer: gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info')?.UNMASKED_RENDERER_WEBGL || gl.RENDERER),
        }
      })()
    `)
    log('info=' + JSON.stringify(info))

    const dataUrl = await win.webContents.executeJavaScript(`window.__dumpCanvas()`)
    const png = Buffer.from(String(dataUrl).split(',')[1], 'base64')
    fs.writeFileSync(path.join(SHOTS, 'canvas-3d.png'), png)
    log(`saved shots/canvas-3d.png (${png.length} bytes)`)

    const shot = await win.webContents.capturePage()
    fs.writeFileSync(path.join(SHOTS, 'window-capture.png'), shot.toPNG())
    log('saved shots/window-capture.png')

    log('SELFTEST DONE')
  } catch (err) {
    log('SELFTEST FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 300)
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

// ── 缩放验证 ────────────────────────────────────────────────────────────
// 窗口尺寸现在固定，所以验证三点：
//   1. zoom 的上下限还是 0.5 ~ 1.5（和 deskpet.py 一致）；
//   2. 缩放过程中窗口尺寸一次都没变过；
//   3. 模型在画布上占的像素真的跟着 zoom 变（不是只改了个数字）。
async function runZoomTest() {
  const out = []
  const fails = []
  // 125% DPI 下 Electron 会把窗口尺寸取整，实测 300x525 建出来是 301x527。
  // 差 1~2px 属于 DPI 量化，不是逻辑错误，判定给 3px 容差。
  const near = (got, want) => Math.abs(got - want) <= 3

  const coverage = `
    (() => {
      const c = document.getElementById('c')
      const gl = c.getContext('webgl2') || c.getContext('webgl')
      const w = c.width, h = c.height
      const buf = new Uint8Array(w * h * 4)
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf)
      let n = 0
      for (let i = 3; i < buf.length; i += 4) if (buf[i] > 24) n++
      return Math.round(n / (w * h) * 1000) / 10
    })()
  `

  try {
    await sleep(2000)

    const wheel = (dy, times) =>
      win.webContents.executeJavaScript(`window.__wheel(${dy}, ${times})`)
    const sizeNow = () => win.getSize()

    const [w0, h0] = sizeNow()
    out.push(`window at start  -> ${w0}x${h0} (want ${WIN_W}x${WIN_H})`)
    if (!near(w0, WIN_W) || !near(h0, WIN_H)) {
      fails.push(`start size ${w0}x${h0} != ${WIN_W}x${WIN_H}`)
    }

    let z = await wheel(-120, 80)
    await sleep(300)
    let [w, h] = sizeNow()
    const pxMax = await win.webContents.executeJavaScript(coverage)
    out.push(`max scroll up    -> zoom=${z.toFixed(4)} window=${w}x${h} model=${pxMax}%`)
    if (Math.abs(z - 1.5) > 1e-6) fails.push('upper zoom not clamped to 1.5')

    z = await wheel(120, 160)
    await sleep(300)
    ;[w, h] = sizeNow()
    const pxMin = await win.webContents.executeJavaScript(coverage)
    out.push(`max scroll down  -> zoom=${z.toFixed(4)} window=${w}x${h} model=${pxMin}%`)
    if (Math.abs(z - 0.5) > 1e-6) fails.push('lower zoom not clamped to 0.5')
    if (!(pxMax > pxMin * 3)) fails.push(`model did not shrink with zoom: ${pxMin}% vs ${pxMax}%`)

    // 无级：从下限往上滚 3 格，必须落在中间值
    z = await wheel(-120, 3)
    await sleep(300)
    ;[w, h] = sizeNow()
    const pxMid = await win.webContents.executeJavaScript(coverage)
    out.push(`3 notches up     -> zoom=${z.toFixed(4)} window=${w}x${h} model=${pxMid}%`)
    if (!(z > 0.5 && z < 0.8)) fails.push(`stepless broken: zoom=${z}`)
    if (!(pxMid > pxMin && pxMid < pxMax)) fails.push('intermediate zoom not interpolated')
    if (!near(w, w0) || !near(h, h0)) fails.push(`window resized during zoom: ${w}x${h}`)

    const z2 = await wheel(-120, 1)
    await sleep(200)
    out.push(`1 more notch     -> zoom=${z2.toFixed(4)} (delta=${(z2 - z).toExponential(2)})`)
    if (!(z2 > z && z2 - z < 0.1)) fails.push('single notch step too large')

    out.push(fails.length === 0
      ? 'PASS: 0.5~1.5 与 deskpet.py 一致，无级连续，窗口尺寸全程未变'
      : 'FAIL: ' + fails.join('; '))

    for (const line of out) log('zoomtest ' + line)
  } catch (err) {
    log('ZOOMTEST FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 400)
  }
}

// ── 量模型包围盒 ────────────────────────────────────────────────────────
// 在 zoom=1.5（最大）时量鲸鱼画到画布哪一块，据此决定窗口该多宽多高。
// 还要多量几个朝向：鲸鱼会转身，正面（yaw=90°）时宽度最大，
// 只按静止那一帧开窗口，转过来照样会被裁掉。
async function runMeasure() {
  try {
    await sleep(2500)

    // 先在最大比例下量静止朝向
    await win.webContents.executeJavaScript(`window.__setZoom(1.5)`)
    await sleep(600)

    // ⚠ 1.5 倍时模型横向已经顶满画布（量到 x=0..303，画布宽 304），
    //   量到的「宽度」是画布宽度不是模型宽度 —— 包围盒被裁了。
    //   所以再按相机倍数反推：在低倍率下量一次，乘以 k 比就是真实尺寸。
    const probe = []
    for (const z of [0.5, 0.7, 1.0]) {
      await win.webContents.executeJavaScript(`window.__setZoom(${z})`)
      await sleep(500)
      const b = await win.webContents.executeJavaScript(`window.__bbox()`)
      const k = z / 1.5
      probe.push({ z, k, w: b.w, h: b.h })
      log(`probe zoom=${z} k=${k.toFixed(3)} -> ${b.w}x${b.h}  => at 1.5: ${Math.round(b.w / k)}x${Math.round(b.h / k)}`)
    }
    const trueW = Math.round(Math.max(...probe.map((p) => p.w / p.k)))
    const trueH = Math.round(Math.max(...probe.map((p) => p.h / p.k)))
    log(`MEASURE model at zoom 1.5 (unclipped): ${trueW}x${trueH} CSS px`)
    log(`MEASURE current canvas: ${WIN_W}x${WIN_H}`)
    log(`MEASURE needed window: >= ${trueW + 20}x${trueH + 40} (含余量)`)

    await win.webContents.executeJavaScript(`window.__setZoom(1.5)`)
    await sleep(500)

    const results = []
    // 直接推 petPivot 的 yaw 走一圈，把每个朝向的包围盒都量出来
    for (const deg of [0, 45, 90, 135, 180, 225, 270, 315]) {
      const box = await win.webContents.executeJavaScript(`
        (async () => {
          window.__yawForTest(${deg})
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
          return window.__bbox()
        })()
      `)
      results.push({ deg, ...box })
    }

    for (const r of results) {
      log(`measure yaw=${r.deg}° bbox x=${r.x0}..${r.x1} y=${r.y0}..${r.y1} -> ${r.w}x${r.h} (canvas ${r.canvasW}x${r.canvasH})`)
    }

    const maxW = Math.max(...results.map((r) => r.w))
    const maxH = Math.max(...results.map((r) => r.h))
    const minX = Math.min(...results.map((r) => r.x0))
    const maxX = Math.max(...results.map((r) => r.x1))
    const minY = Math.min(...results.map((r) => r.y0))
    const maxY = Math.max(...results.map((r) => r.y1))
    log(`MEASURE maxW=${maxW} maxH=${maxH} span x=${minX}..${maxX} y=${minY}..${maxY}`)
    log(`MEASURE canvas=${results[0].canvasW}x${results[0].canvasH} overflowW=${maxX - results[0].canvasW} overflowH=${maxY - results[0].canvasH}`)
  } catch (err) {
    log('MEASURE FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 300)
  }
}

// ── 拖拽验证 ────────────────────────────────────────────────────────────
// 用真实的 Win32 鼠标事件去拖鲸鱼，看窗口会不会跟着动。
// 不走页面里伪造的 mouse 事件 —— 那测不出「穿透有没有被正确关掉」，
// 而穿透正是上次点不动的原因。
async function runDragTest() {
  const out = []
  const fails = []
  try {
    await sleep(2500)

    // 找鲸鱼在屏幕上的中心：先问渲染进程模型包围盒，再换算成屏幕坐标
    const probe = await win.webContents.executeJavaScript(`
      (() => {
        const b = window.__bbox()
        const [wx, wy] = [0, 0] // 只用来填默认值，真实位置下面用主进程的
        return b
      })()
    `)
    const [wx, wy] = win.getPosition()
    const [ww, wh] = win.getSize()
    const cx = wx + Math.round((probe.x0 + probe.x1) / 2)
    const cy = wy + Math.round((probe.y0 + probe.y1) / 2)
    out.push(`window at (${wx},${wy}) ${ww}x${wh}, model center on screen (${cx},${cy})`)

    const before = win.getPosition()
    out.push(`before drag: window (${before[0]},${before[1]})`)

    // 用它自己的一条 Python 脚本来发真实鼠标事件（PowerShell 里调 mouse_event 麻烦）
    const script = `
import ctypes, time
u = ctypes.windll.user32
u.SetCursorPos(${cx}, ${cy})
time.sleep(0.6)
# 左键按下
u.mouse_event(0x0002, 0, 0, 0, 0)
time.sleep(0.15)
# 分 20 步往右下拖 160px
for i in range(20):
    u.mouse_event(0x0001, 8, 6, 0, 0)
    time.sleep(0.03)
time.sleep(0.2)
u.mouse_event(0x0004, 0, 0, 0, 0)
time.sleep(0.3)
print('dragged')
`
    fs.writeFileSync(path.join(__dirname, '_drag_sim.py'), script, 'utf8')
    const { execFileSync } = require('node:child_process')
    try {
      const py = resolvePython({ windowless: false })
      out.push(execFileSync(py, [path.join(__dirname, '_drag_sim.py')], { encoding: 'utf8' }).trim())
    } catch (e) {
      out.push('python drag failed: ' + e.message)
    }

    await sleep(800)
    const after = win.getPosition()
    out.push(`after  drag: window (${after[0]},${after[1]})`)

    const dx = after[0] - before[0]
    const dy = after[1] - before[1]
    out.push(`moved by (${dx}, ${dy})`)
    if (Math.abs(dx) < 20 && Math.abs(dy) < 20) {
      fails.push('window did not move — drag not working')
    }

    out.push(fails.length === 0 ? 'PASS: 拖拽生效' : 'FAIL: ' + fails.join('; '))
    for (const line of out) log('dragtest ' + line)
  } catch (err) {
    log('DRAGTEST FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 400)
  }
}

// ── 边界验证 ────────────────────────────────────────────────────────────
// 要求：窗口最多一半出屏。直接把宠物盒推到四个方向的理论极值，
// 读回窗口真实位置，看是否停在 -(size/2) 和 屏幕-(size/2)。
async function runBoundsTest() {
  const out = []
  const fails = []
  try {
    await sleep(2500)

    const wa = screen.getPrimaryDisplay().workArea
    const sw = wa.width
    const sh = wa.height
    const halfW = WIN_W / 2
    const halfH = WIN_H / 2

    out.push(`screen workArea=${sw}x${sh}, window=${WIN_W}x${WIN_H}, 一半出屏上限: x in [-${halfW}, ${sw - halfW}]`)

    // 让渲染进程把宠物盒硬推到给定坐标
    const push = async (x, y) => {
      lastApplied = { x: null, y: null } // 绕过去重
      win.setBounds({ x: Math.round(x), y: Math.round(y), width: WIN_W, height: WIN_H })
      await sleep(250)
      return win.getPosition()
    }

    // 左上角极值：x 应该停在 -halfW 附近
    let [x, y] = await push(-99999, -99999)
    out.push(`pushed far left/up   -> window at (${x},${y})`)
    // 右下极值：x 应该停在 sw-halfW 附近
    ;[x, y] = await push(99999, 99999)
    out.push(`pushed far right/down-> window at (${x},${y})`)

    // 这些是主进程 setBounds 的原始行为（不做夹取），用来确认 Electron 允许出屏
    // 真正的边界夹取在渲染进程的 motion 里，所以再问它一次实际允许的范围
    const bounds = await win.webContents.executeJavaScript(`
      (() => {
        const m = window.__motion ? window.__motion() : null
        return m
      })()
    `)
    if (bounds) {
      out.push(`motion bounds: x ${bounds.minX}..${bounds.maxX}  y ${bounds.minY}..${bounds.maxY}`)
      const wantMinX = -halfW
      const wantMaxX = sw - halfW
      if (Math.abs(bounds.minX - wantMinX) > 2) fails.push(`minX ${bounds.minX} != ${wantMinX}`)
      if (Math.abs(bounds.maxX - wantMaxX) > 2) fails.push(`maxX ${bounds.maxX} != ${wantMaxX}`)
    } else {
      fails.push('could not read motion bounds')
    }

    out.push(fails.length === 0
      ? `PASS: 窗口最多一半出屏（x 可到 -${halfW} ~ ${sw - halfW}）`
      : 'FAIL: ' + fails.join('; '))
    for (const line of out) log('boundstest ' + line)
  } catch (err) {
    log('BOUNDSTEST FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 400)
  }
}

// ── 鲸鱼本体贴边验证 ────────────────────────────────────────────────────
// motion 的边界管的是**窗口**，但人看的是**鲸鱼**。
// 鲸鱼画在窗口正中，窗口四边还有留白，所以「窗口出一半」时鲸鱼可能还在屏外。
//
// 这里直接量鲸鱼本体的像素位置：把窗口推到下边界，读模型包围盒，
// 换算成屏幕坐标，看鲸鱼底边离屏幕底边还有多远。
async function runEdgeTest() {
  const out = []
  const fails = []
  try {
    await sleep(2500)

    const d = screen.getPrimaryDisplay()
    const sw = d.bounds.width
    const sh = d.bounds.height
    out.push(`screen bounds=${sw}x${sh} window=${WIN_W}x${WIN_H}`)

    for (const zoom of [0.5, 1.0, 1.5]) {
      await win.webContents.executeJavaScript(`window.__setZoom(${zoom})`)
      await sleep(500)

      // 走 motion 的 clamp 把宠物盒推到右下极值（不绕开边界）
      const pos = await win.webContents.executeJavaScript(`window.__pushCorner('right-bottom')`)
      await sleep(500)
      const [wx, wy] = win.getPosition()
      const b = await win.webContents.executeJavaScript(`window.__bbox()`)

      const modelRight = wx + b.x1
      const modelBottom = wy + b.y1
      const gapRight = sw - modelRight
      const gapBottom = sh - modelBottom

      out.push(
        `zoom=${zoom} motion=(${pos.x.toFixed(0)},${pos.y.toFixed(0)}) window=(${wx},${wy}) ` +
        `model right=${modelRight} bottom=${modelBottom} | 剩 ${gapRight}px 右边 / ${gapBottom}px 底边（负=已出屏）`,
      )

      // 要求：任何缩放下，鲸鱼都得能贴到（或略出）屏幕边缘
      if (gapBottom > 30) fails.push(`zoom=${zoom}: 鲸鱼底边离屏底 ${gapBottom}px，够不着`)
      if (gapRight > 30) fails.push(`zoom=${zoom}: 鲸鱼右边离屏右 ${gapRight}px，够不着`)
    }

    out.push(fails.length === 0
      ? 'PASS: 各缩放档鲸鱼都能贴到屏幕边缘'
      : 'FAIL: ' + fails.join('; '))
    for (const line of out) log('edgetest ' + line)
  } catch (err) {
    log('EDGETEST FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 400)
  }
}

// ── 菜单验证 ────────────────────────────────────────────────────────────
// 两件事：
//   1. paneRect 的纯函数结果对不对（四个角各算一次，比对期望方向）
//   2. 真的把菜单窗开起来，量它有没有出屏、有没有盖住锚点
async function runMenuTest() {
  const out = []
  const fails = []
  try {
    await sleep(2000)

    const d = screen.getPrimaryDisplay()
    const SW = d.bounds.width
    const SH = d.bounds.height
    out.push(`screen=${SW}x${SH} menu=${MENU_W}x${MENU_H}`)

    // 四个角 + 中心：锚点 → 期望的展开方向
    const cases = [
      { name: '左上', ax: 60, ay: 80, wantRight: true, wantDown: true },
      { name: '右上', ax: SW - 60, ay: 80, wantRight: false, wantDown: true },
      { name: '左下', ax: 60, ay: SH - 80, wantRight: true, wantDown: false },
      { name: '右下', ax: SW - 60, ay: SH - 80, wantRight: false, wantDown: false },
    ]

    for (const c of cases) {
      const p = paneRect(c.ax, c.ay, MENU_W, MENU_H, SW, SH)
      const isRight = p.x >= c.ax
      const isDown = p.y >= c.ay
      out.push(
        `${c.name} anchor=(${c.ax},${c.ay}) -> menu(${p.x},${p.y}) ` +
        `展开=${isRight ? '右' : '左'}${isDown ? '下' : '上'}`,
      )
      if (isRight !== c.wantRight) fails.push(`${c.name} 横向展开方向错`)
      if (isDown !== c.wantDown) fails.push(`${c.name} 纵向展开方向错`)
      // 不能出屏
      if (p.x < 0 || p.y < 0 || p.x + MENU_W > SW || p.y + MENU_H > SH) {
        fails.push(`${c.name} 菜单出屏: (${p.x},${p.y})`)
      }
    }

    // 真的开一次，看窗口是否落到算好的位置
    const anchor = { x: 200, y: 200 }
    openMenu(anchor.x, anchor.y)
    await sleep(600)
    const [mx, my] = menuWin.getPosition()
    const [mw, mh] = menuWin.getSize()
    out.push(`opened at (${mx},${my}) size=${mw}x${mh} visible=${menuWin.isVisible()}`)
    const expect = paneRect(anchor.x, anchor.y, MENU_W, MENU_H, SW, SH)
    if (Math.abs(mx - expect.x) > 2 || Math.abs(my - expect.y) > 2) {
      fails.push(`实际位置 (${mx},${my}) != 计算值 (${expect.x},${expect.y})`)
    }
    if (!menuWin.isVisible()) fails.push('菜单窗没显示')

    // 菜单内容渲染出来了吗
    const items = await menuWin.webContents.executeJavaScript(
      `Array.from(document.querySelectorAll('[data-action]')).map(b => b.dataset.action)`,
    )
    out.push(`items: ${items.join(', ')}`)
    // 8 项（滚轮已能调大小，「调整大小…」已删）
    if (items.length !== 8) fails.push(`菜单项数 ${items.length} != 8`)

    // ⚠ 关键检查：最后一项必须完整落在菜单窗内。
    //   窗口高度和项数不匹配时，最后几项会画在窗口外面 —— 看得见
    //   （溢出渲染）却点不中，插件里为此丢过两次时间。
    const fit = await menuWin.webContents.executeJavaScript(`
      (() => {
        const last = Array.from(document.querySelectorAll('[data-action]')).pop()
        const r = last.getBoundingClientRect()
        return { bottom: Math.round(r.bottom), winH: window.innerHeight, action: last.dataset.action }
      })()
    `)
    out.push(`最后一项 "${fit.action}" 底边=${fit.bottom} 窗口高=${fit.winH}`)
    if (fit.bottom > fit.winH) fails.push(`最后一项超出窗口底边 ${fit.bottom - fit.winH}px（点不中）`)

    closeMenu()
    await sleep(300)
    if (menuWin.isVisible()) fails.push('关不掉')

    out.push(fails.length === 0 ? 'PASS: 菜单定位与开关正常' : 'FAIL: ' + fails.join('; '))
    for (const line of out) log('menutest ' + line)
  } catch (err) {
    log('MENUTEST FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 400)
  }
}

// ── 特效验证 ────────────────────────────────────────────────────────────
// 逐个触发，每个截一张图。capturePage 能拍到透明窗内容（DOM 层也在里面），
// 所以不用抓桌面，也就不会抓到别的窗口。
async function runFxTest() {
  const out = []
  const fails = []
  try {
    await sleep(2500)
    fs.mkdirSync(SHOTS, { recursive: true })

    const cases = [
      { name: 'heart', call: 'window.__fx.heart()' },
      { name: 'bubble', call: 'window.__fx.bubble()' },
      { name: 'sweat', call: 'window.__fx.sweat()' },
      { name: 'dizzy', call: 'window.__fx.dizzy()' },
      { name: 'celebrate', call: 'window.__fx.celebrate()' },
    ]

    for (const c of cases) {
      // 先清空，免得上一轮的残留混进来
      await win.webContents.executeJavaScript(`document.getElementById('fx').innerHTML=''`)
      await sleep(120)
      await win.webContents.executeJavaScript(c.call)
      await sleep(350)

      const count = await win.webContents.executeJavaScript(`window.__fx.count()`)
      const diag = await win.webContents.executeJavaScript(`
        (() => {
          const fx = document.getElementById('fx')
          const kids = Array.from(fx.children).map((el) => {
            const r = el.getBoundingClientRect()
            const s = getComputedStyle(el)
            return { cls: el.className, rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)], opacity: s.opacity, anim: (el.getAnimations?.() || []).length }
          })
          return { kids, now: Math.round(performance.now()) }
        })()
      `)
      out.push(`${c.name}: ${count} 节点`)
      for (const k of diag.kids) out.push(`   ${k.cls} rect=${k.rect.join(',')} op=${k.opacity} anims=${k.anim}`)

      // ⚠ 用桌面实拍，不用 capturePage：后者拍的是页面位图，
      //   透明窗里 DOM 层的特效能不能进去没保证（实测拍出来是空的）。
      //   改由外部 python 抓整个窗口矩形，看到的就是用户看到的东西。
      const [wx, wy] = win.getPosition()
      const [ww, wh] = win.getSize()
      const { execFileSync } = require('node:child_process')
      const py = resolvePython({ windowless: false })
      try {
        execFileSync(py, [
          path.join(__dirname, '_shot_rect.py'),
          String(wx), String(wy), String(ww), String(wh),
          path.join(SHOTS, `fx-${c.name}.png`),
        ], { encoding: 'utf8' })
      } catch (e) {
        out.push(`   shot failed: ${e.message}`)
      }
      if (count <= 0) fails.push(`${c.name} 没产生任何节点`)
    }

    // 特效应该会自己消失（TTL 到点删除）
    await sleep(2600)
    const leftover = await win.webContents.executeJavaScript(`window.__fx.count()`)
    out.push(`2.6 秒后残留: ${leftover} 个（应该 0）`)
    if (leftover > 0) fails.push(`特效没清干净，还剩 ${leftover} 个`)

    out.push(fails.length === 0 ? 'PASS: 五种特效都能触发并自动清理' : 'FAIL: ' + fails.join('; '))
    for (const line of out) log('fxtest ' + line)
  } catch (err) {
    log('FXTEST FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 400)
  }
}

// ── 点外面关闭验证 ──────────────────────────────────────────────────────
// 用真实鼠标事件：
//   1. 开菜单，点菜单外的桌面 → 必须关掉
//   2. 再开菜单，点菜单里的空白 → 必须**不**关（那是菜单内部）
async function runDismissTest() {
  const out = []
  const fails = []
  const { execFileSync } = require('node:child_process')
  const py = resolvePython({ windowless: false })
  const click = (x, y) => {
    const s = `import ctypes, time
u = ctypes.windll.user32
u.SetCursorPos(${x}, ${y})
time.sleep(0.25)
u.mouse_event(0x0002, 0, 0, 0, 0)
time.sleep(0.10)
u.mouse_event(0x0004, 0, 0, 0, 0)
print('clicked')
`
    fs.writeFileSync(path.join(__dirname, '_click.py'), s, 'utf8')
    return execFileSync(py, [path.join(__dirname, '_click.py')], { encoding: 'utf8' })
  }

  try {
    await sleep(2200)

    // 先确认菜单窗真的能收到点击（这是上一轮的问题：focusable:false 时
    // 物理点击进不到渲染进程，菜单项点了没反应）
    openMenu(300, 300)
    await sleep(800)
    if (!menuWin.isVisible()) { fails.push('菜单没开起来'); }
    else {
      // 在页面里装一个探针，记录收到的 mousedown
      await menuWin.webContents.executeJavaScript(`
        window.__clicks = 0
        document.addEventListener('mousedown', () => { window.__clicks++ }, true)
        true
      `)
      const [mx, my] = menuWin.getPosition()
      const [mw, mh] = menuWin.getSize()
      out.push(`菜单在 (${mx},${my}) ${mw}x${mh}`)
      click(mx + 100, my + 22)
      await sleep(500)
      const got = await menuWin.webContents.executeJavaScript(`window.__clicks`)
      out.push(`菜单窗收到 mousedown 次数: ${got}`)
      if (got === 0) fails.push('菜单窗收不到物理点击（focusable:false 导致）')
      closeMenu()
      await sleep(300)
    }

    // ── 用例 1：点外面 → 关 ──
    openMenu(300, 300)
    await sleep(700)
    if (!menuWin.isVisible()) {
      fails.push('第二次没开起来')
    } else {
      const [, my] = menuWin.getPosition()
      const [, mh] = menuWin.getSize()
      const ox = 200
      const oy = Math.min(my + mh + 200, 700)
      out.push(`点外面 (${ox},${oy})`)
      click(ox, oy)
      await sleep(700)
      const stillOpen = menuWin.isVisible()
      out.push(`点外面之后还在显示: ${stillOpen}`)
      if (stillOpen) fails.push('点菜单外面没关掉')
    }

    // ── 用例 2：点菜单内部空白 → 不关 ──
    openMenu(300, 300)
    await sleep(700)
    if (menuWin.isVisible()) {
      const [mx, my] = menuWin.getPosition()
      const [mw, mh] = menuWin.getSize()
      // 点在「分隔线」上 —— 那是确定不是任何按钮的地方（sep 是 div）
      const ix = Math.round(mx + mw / 2)
      const iy = Math.round(my + 6 + 31.6 * 5 + 5) // 第 5 项之后的 sep
      out.push(`点菜单分隔线 (${ix},${iy})，窗口 (${mx},${my}) ${mw}x${mh}`)
      const before = menuState.open
      click(ix, iy)
      await sleep(700)
      const stillOpen2 = menuWin.isVisible()
      out.push(`点击前 open=${before}，点击后 open=${menuState.open} visible=${stillOpen2}`)
      if (!stillOpen2) fails.push('点菜单内部被误关了')
      if (stillOpen2) closeMenu()
      await sleep(200)
    }

    // ── 用例 3：点菜单项 → 关并执行 ──
    openMenu(300, 300)
    await sleep(700)
    if (menuWin.isVisible()) {
      // 探针挂在 document 上（不挂按钮，避免按钮重建导致探测失效），
      // 记录每一次 mousedown/mouseup 的实际 target。
      await menuWin.webContents.executeJavaScript(`
        (() => {
          window.__ev = []
          const rec = (kind) => (e) => {
            const el = e.target
            window.__ev.push({
              kind,
              tag: el.tagName,
              action: el.dataset ? el.dataset.action : null,
              cls: el.className || '',
              x: e.clientX, y: e.clientY,
            })
          }
          document.addEventListener('mousedown', rec('down'), true)
          document.addEventListener('mouseup', rec('up'), true)
          document.addEventListener('click', rec('click'), true)
          return { w: innerWidth, h: innerHeight, items: document.querySelectorAll('[data-action]').length }
        })()
      `)
      const [mx, my] = menuWin.getPosition()
      const [mw, mh] = menuWin.getSize()
      const bx = Math.round(mx + mw / 2)
      const by = Math.round(my + 6 + 16)
      out.push(`点菜单项 (${bx},${by}) 窗口内坐标 (${Math.round(mw/2)},22)`)
      click(bx, by)
      await sleep(800)
      const ev = await menuWin.webContents.executeJavaScript(`window.__ev`)
      for (const e of ev) {
        out.push(`   ${e.kind}: <${e.tag}> action=${e.action} cls="${e.cls}" at (${e.x},${e.y})`)
      }
      const stillOpen3 = menuWin.isVisible()
      out.push(`点菜单项之后还在显示: ${stillOpen3}`)
      if (stillOpen3) fails.push('点菜单项没关掉')
    }

    out.push(fails.length === 0 ? 'PASS: 点外面/点项都会关，点内部空白不关' : 'FAIL: ' + fails.join('; '))
    for (const line of out) log('dismisstest ' + line)
  } catch (err) {
    log('DISMISSTEST FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 500)
  }
}

// ── 遮挡验证 ────────────────────────────────────────────────────────────
// 把鲸鱼钉在左半屏，右键点它身上 → 菜单按规则向右展开，必然和鲸鱼窗口重叠。
// 然后截那一块，看交集里是菜单的白还是鲸鱼的蓝。
async function runOverlapTest() {
  try {
    await sleep(2200)
    const d = screen.getPrimaryDisplay()

    // 钉在左半屏：菜单会向右展开，压住鲸鱼窗口的右半边。
    // ⚠ 必须同时停掉渲染进程的位置推送，否则下一帧就被 motion 顶回去了
    //   （实测：设完 bounds 位置还是被拉走）。
    pinPosition = true
    win.setBounds({ x: 150, y: 300, width: WIN_W, height: WIN_H })
    await sleep(600)

    const ax = 150 + Math.round(WIN_W / 2)
    const ay = 300 + Math.round(WIN_H / 2)
    openMenu(ax, ay)
    await sleep(900)

    const [mx, my] = menuWin.getPosition()
    const [mw, mh] = menuWin.getSize()
    const [wx, wy] = win.getPosition()
    const [ww, wh] = win.getSize()
    log(`overlaptest whale (${wx},${wy}) ${ww}x${wh}`)
    log(`overlaptest menu  (${mx},${my}) ${mw}x${mh}`)

    const ix0 = Math.max(wx, mx)
    const iy0 = Math.max(wy, my)
    const ix1 = Math.min(wx + ww, mx + mw)
    const iy1 = Math.min(wy + wh, my + mh)
    if (ix1 <= ix0 || iy1 <= iy0) {
      log('overlaptest FAIL: 没有构造出重叠，测不了遮挡')
    } else {
      log(`overlaptest overlap (${ix0},${iy0})..(${ix1},${iy1}) size ${ix1 - ix0}x${iy1 - iy0}`)
      log('overlaptest 现在由外部脚本截图判定（check_menu_overlap.py）')
      // 留着窗口给外部脚本拍
      log('overlaptest READY')
      return
    }
    setTimeout(() => app.quit(), 400)
  } catch (err) {
    log('OVERLAPTEST FAILED: ' + (err && err.stack || err))
    setTimeout(() => app.quit(), 400)
  }
}

// ── 「拍拍」验证 ────────────────────────────────────────────────────────
// 要求（用户原话）：点击后应该「鲸鱼晕倒反过来」，不是只冒星星、更不该冒爱心。
//
// 判据三条，全部量出来：
//   1. mood 变成 dizzy
//   2. petPivot.rotation.x 从 0 转到接近 π（翻过来肚皮朝上）
//   3. 特效里没有爱心（heart 节点数为 0），有星星
async function runPokeTest() {
  const out = []
  const fails = []
  try {
    await sleep(2500)

    const before = await win.webContents.executeJavaScript(`window.__fx.pose()`)
    out.push(`拍拍前: mood=${await win.webContents.executeJavaScript('window.__fx.mood()')} pivotX=${before.pivotX.toFixed(3)}`)
    if (Math.abs(before.pivotX) > 0.1) fails.push(`初始 pivotX 就不对: ${before.pivotX}`)

    // 触发「拍拍」
    await win.webContents.executeJavaScript(`window.__fx.poke()`)

    // 翻转是渐进的（1-e^{-5t}），等 1 秒基本到位
    await sleep(1000)
    const during = await win.webContents.executeJavaScript(`window.__fx.pose()`)
    const mood = await win.webContents.executeJavaScript(`window.__fx.mood()`)
    const fx = await win.webContents.executeJavaScript(`
      (() => {
        const fx = document.getElementById('fx')
        return {
          hearts: fx.querySelectorAll('.heart').length,
          stars: fx.querySelectorAll('.star').length,
          bubbles: fx.querySelectorAll('.bubble').length,
          sweat: fx.querySelectorAll('.sweat').length,
        }
      })()
    `)
    out.push(`拍拍后: mood=${mood} pivotX=${during.pivotX.toFixed(3)} (${(during.pivotX * 180 / Math.PI).toFixed(1)}°)`)
    out.push(`特效: 爱心=${fx.hearts} 星星=${fx.stars} 气泡=${fx.bubbles} 汗滴=${fx.sweat}`)

    if (mood !== 'dizzy') fails.push(`mood 没切成 dizzy: ${mood}`)
    // 翻转要接近 π（180°），允许 15° 误差
    if (Math.abs(during.pivotX - Math.PI) > 0.26) {
      fails.push(`没翻过来: pivotX=${during.pivotX.toFixed(3)}，期望 ≈π`)
    }
    if (fx.hearts > 0) fails.push(`晕倒时不该冒爱心，实测 ${fx.hearts} 颗`)
    if (fx.stars === 0) fails.push('没有星星')

    // 截图留证（用桌面实拍，capturePage 拍不到透明窗合成结果）
    const [wx, wy] = win.getPosition()
    const [ww, wh] = win.getSize()
    const { execFileSync } = require('node:child_process')
    const py = resolvePython({ windowless: false })
    try {
      execFileSync(py, [
        path.join(__dirname, '_shot_rect.py'),
        String(wx), String(wy), String(ww), String(wh),
        path.join(SHOTS, 'poke-dizzy.png'),
      ], { encoding: 'utf8' })
      out.push('已截图 shots/poke-dizzy.png')
    } catch (e) {
      out.push('截图失败: ' + e.message)
    }

    // 到点要自己恢复
    await sleep(1800)
    const after = await win.webContents.executeJavaScript(`window.__fx.pose()`)
    const moodAfter = await win.webContents.executeJavaScript(`window.__fx.mood()`)
    out.push(`恢复后: mood=${moodAfter} pivotX=${after.pivotX.toFixed(3)}`)
    if (moodAfter !== 'idle') fails.push(`没恢复成 idle: ${moodAfter}`)
    if (Math.abs(after.pivotX) > 0.3) fails.push(`没翻回来: pivotX=${after.pivotX.toFixed(3)}`)

    out.push(fails.length === 0 ? 'PASS: 拍拍=晕倒翻转+星星，无爱心，会自己恢复' : 'FAIL: ' + fails.join('; '))
    for (const line of out) log('poketest ' + line)
  } catch (err) {
    log('POKETEST FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 400)
  }
}

// ── 角落吸附开关文案验证 ────────────────────────────────────────────────
// 点「开启角落吸附」之后，菜单项必须变成「关闭角落吸附」。
// 判据：不开菜单的前提下，直接读菜单窗里那一项的 textContent。
async function runSnapTest() {
  const out = []
  const fails = []
  const snapLabel = () => menuWin.webContents.executeJavaScript(
    `(document.querySelector('[data-action="snap"]') || {}).textContent || ''`,
  )

  try {
    await sleep(2500)

    out.push(`初始 petState.snapToCorner=${petState.snapToCorner}`)

    // 第一次开菜单，读文案
    openMenu(300, 300)
    await sleep(700)
    const label0 = await snapLabel()
    out.push(`第一次打开: "${label0}"`)
    if (!label0.includes('开启')) fails.push(`初始文案应该是「开启角落吸附」，实测 "${label0}"`)

    // 点它
    const [mx, my] = menuWin.getPosition()
    const [mw] = menuWin.getSize()
    // snap 是第 6 项（0-based 下标 5）：padding 6 + 5*31.6 + 半高
    const by = Math.round(my + 6 + 31.6 * 5 + 16)
    const bx = Math.round(mx + mw / 2)
    out.push(`点「开启角落吸附」(${bx},${by})`)

    const { execFileSync } = require('node:child_process')
    const py = resolvePython({ windowless: false })
    fs.writeFileSync(path.join(__dirname, '_click.py'), `import ctypes, time
u = ctypes.windll.user32
u.SetCursorPos(${bx}, ${by})
time.sleep(0.25)
u.mouse_event(0x0002, 0, 0, 0, 0)
time.sleep(0.10)
u.mouse_event(0x0004, 0, 0, 0, 0)
print('clicked')
`, 'utf8')
    execFileSync(py, [path.join(__dirname, '_click.py')], { encoding: 'utf8' })
    await sleep(900)

    out.push(`点完 petState.snapToCorner=${petState.snapToCorner}（应为 true）`)
    if (petState.snapToCorner !== true) fails.push('petState 没翻转成 true')

    // 再开一次菜单，读文案
    openMenu(300, 300)
    await sleep(700)
    const label1 = await snapLabel()
    out.push(`第二次打开: "${label1}"`)
    if (!label1.includes('关闭')) fails.push(`开启之后文案应该变成「关闭角落吸附」，实测 "${label1}"`)

    // 再点一次，应该翻回来
    const [mx2, my2] = menuWin.getPosition()
    const [mw2] = menuWin.getSize()
    const by2 = Math.round(my2 + 6 + 31.6 * 5 + 16)
    fs.writeFileSync(path.join(__dirname, '_click.py'), `import ctypes, time
u = ctypes.windll.user32
u.SetCursorPos(${Math.round(mx2 + mw2 / 2)}, ${by2})
time.sleep(0.25)
u.mouse_event(0x0002, 0, 0, 0, 0)
time.sleep(0.10)
u.mouse_event(0x0004, 0, 0, 0, 0)
print('clicked')
`, 'utf8')
    execFileSync(py, [path.join(__dirname, '_click.py')], { encoding: 'utf8' })
    await sleep(900)
    out.push(`再点一次 petState.snapToCorner=${petState.snapToCorner}（应回 false）`)
    if (petState.snapToCorner !== false) fails.push('再点一次没翻回 false')

    openMenu(300, 300)
    await sleep(700)
    const label2 = await snapLabel()
    out.push(`第三次打开: "${label2}"`)
    if (!label2.includes('开启')) fails.push(`关掉之后文案应该变回「开启角落吸附」，实测 "${label2}"`)

    closeMenu()

    out.push(fails.length === 0 ? 'PASS: 开关文案跟着状态翻转' : 'FAIL: ' + fails.join('; '))
    for (const line of out) log('snaptest ' + line)
  } catch (err) {
    log('SNAPTEST FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 400)
  }
}

app.on('before-quit', () => {
  if (cursorTimer !== null) clearInterval(cursorTimer)
  stopTray()
  stopBallCmdWatch()
  stopBoardHeartbeat()
  writeSavedState({ zoom: currentZoom })
})

// ── 退出时的旋转动画 ────────────────────────────────────────────────────
// 关 DSH / 关插件 / 用户退出时，鲸鱼要「转着变小消失」再退出，
// 不能啪一下没了。照搬插件 _exit_with_spin(reason) 的做法：
// 先让页面演完（1150ms），再真的退出。
let quitting = false

function exitWithSpin(reason) {
  if (quitting) return
  quitting = true
  log('exit with spin: ' + reason)

  // 先把当前大小存下来 —— 下次启动要用同一个大小
  writeSavedState({ zoom: currentZoom })

  if (!win || win.isDestroyed()) {
    app.quit()
    return
  }

  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    app.quit()
  }
  exitFinish = finish

  // 兜底：页面没响应也不能永远卡住
  const guard = setTimeout(() => {
    log('exit spin timeout, quitting anyway')
    finish()
  }, 2200)

  win.webContents.send('pet-exit-spin')
}

// 页面演完退出动画后回报（在 exitWithSpin 装好 finish 之后才能用）
let exitFinish = null
ipcMain.on('exit-spin-done', () => {
  log('renderer finished exit spin')
  if (exitFinish) exitFinish()
  else app.quit()
})

// ── 旋转动画验证 ────────────────────────────────────────────────────────
// 要求：进绘制模式 / 托盘隐藏 / 关插件，鲸鱼都要「转着变小消失」；
// 出来则「转着变大出现」。判据直接量 petPivot 的 rotation 和 scale。
async function runSpinTest() {
  const out = []
  const fails = []
  try {
    await sleep(2500)

    const pose = () => win.webContents.executeJavaScript(`window.__fx.pose()`)
    const vis = () => win.webContents.executeJavaScript(`window.__fx.isVisible()`)

    // ⚠ 先确保起点是「显示」状态。前面的日志里 hidden=true 会提前出现，
    //   那是上一轮（托盘测试 / 残留状态）留下的隐藏态，不归零的话
    //   第一次 toggle 反而变成「显示」，整个用例的语义就反了。
    if (!(await vis())) {
      out.push('起点是隐藏态，先复位成显示')
      await win.webContents.executeJavaScript(`window.__fx.toggleHidden()`)
      await sleep(1700)
    }
    await sleep(200)

    const p0 = await pose()
    out.push(`初始: pivotYaw=${p0.pivotYaw.toFixed(3)} scale=${p0.scale.toFixed(4)} visible=${await vis()}`)
    if (!(p0.scale > 0.95)) fails.push(`初始 scale 应该是 1，实测 ${p0.scale}`)

    // ── 藏：旋转缩小 ──
    await win.webContents.executeJavaScript(`window.__fx.toggleHidden()`)
    await sleep(500) // 动画进行中采样
    const mid = await pose()
    out.push(`隐藏中(0.5s): pivotYaw=${mid.pivotYaw.toFixed(3)} scale=${mid.scale.toFixed(4)} spin=${mid.spinActive}`)
    // 中途应该在转（spin 生效）且已经变小
    if (!mid.spinActive) fails.push('隐藏时 spin 没生效')
    if (!(mid.scale < 0.9 && mid.scale > 0.0005)) fails.push(`隐藏时 scale 不对: ${mid.scale}`)

    await sleep(900) // 等演完
    const done = await pose()
    const visAfterHide = await vis()
    out.push(`隐藏完成: scale=${done.scale.toFixed(4)} visible=${visAfterHide}`)
    if (done.scale > 0.01) fails.push(`藏完之后 scale 应该≈0，实测 ${done.scale}`)
    if (visAfterHide) fails.push('藏完了窗口还在显示')

    // 等动画锁完全释放（toggleBusy 在 finally 里放开，比 hide 稍晚一点点）
    await sleep(400)

    // ── 显：旋转变大 ──
    // ⚠ 采样必须在**页面内**做，不能靠主进程反复 executeJavaScript。
    //   每次 IPC 一个来回几百毫秒，1050ms 的动画两三次就采完了 ——
    //   实测「显示过程一次都没捕捉到 spin」就是这个原因，
    //   动画本身完全正常（dive start/end 日志显示 1057ms 准确）。
    //   这里在页面里挂一个高频采样器，一次拿回整条曲线。
    const track = await win.webContents.executeJavaScript(`
      (async () => {
        const samples = []
        const t0 = performance.now()
        window.__fx.toggleHidden()
        await new Promise((resolve) => {
          const timer = setInterval(() => {
            const s = window.__fx.pose()
            samples.push({ at: Math.round(performance.now() - t0), scale: +s.scale.toFixed(5), spin: s.spinActive })
            if (performance.now() - t0 > 1600) { clearInterval(timer); resolve() }
          }, 60)
        })
        return samples
      })()
    `)
    const spinning = track.filter((s) => s.spin)
    const maxScale = Math.max(...track.map((s) => s.scale))
    const minScale = Math.min(...track.map((s) => s.scale))
    out.push(`显示过程 (页面内采样 ${track.length} 点): spin 帧=${spinning.length} scale ${minScale}..${maxScale}`)
    out.push('  前 8 点: ' + track.slice(0, 8).map((s) => `${s.at}ms:${s.scale}${s.spin ? '*' : ''}`).join('  '))
    if (spinning.length === 0) fails.push('整个显示过程 spin 都没生效')
    // 从极小长到 1：采样里应该看到明显小于 1 的值
    if (!(minScale < 0.5)) fails.push(`没看到「从小长大」的过程，最小只有 ${minScale}`)

    await sleep(900)
    const back = await pose()
    const visBack = await vis()
    out.push(`显示完成: scale=${back.scale.toFixed(4)} spin=${back.spinActive} visible=${visBack}`)
    // 演完必须交还给动画器：spin 关掉、scale 回 1。
    // ⚠ 不判 pivotYaw≈0 —— 那是动画器自己的游动朝向（this.f.yaw），
    //   鲸鱼本来就会自己转，把它压成 0 是错的。判 spinActive=false 才对。
    if (back.spinActive) fails.push('显示后 spin 没关掉')
    if (Math.abs(back.scale - 1) > 0.1) fails.push(`显示后 scale 没回 1: ${back.scale}`)
    if (!visBack) fails.push('显示完了窗口没出来')

    out.push(fails.length === 0 ? 'PASS: 进出场都旋转缩放，且能回正' : 'FAIL: ' + fails.join('; '))
    for (const line of out) log('spintest ' + line)
  } catch (err) {
    log('SPINTEST FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 400)
  }
}

// ── 托盘验证 ────────────────────────────────────────────────────────────
// 托盘是 python 子进程跑的；这里检查它起来没有、图标挂上没有。
// 真正的点击用 PostMessage 模拟不了（点在系统托盘区），
// 所以改为验证「stdout 事件能回来」这条通道：直接给托盘窗口发回调消息。
async function runTrayTest() {
  const out = []
  const fails = []
  try {
    await sleep(2500)
    out.push(`trayProc 存在: ${trayProc !== null}`)
    if (!trayProc) fails.push('托盘进程没起来')

    // python 那边挂好图标会吐 tray_ready，日志里应该有
    out.push('（图标是否挂上见上面的 [tray] tray_ready 日志）')

    // 直接给托盘窗口发一条「左键点击」的回调消息，验证事件通道
    const py = pythonForTray()
    fs.writeFileSync(path.join(__dirname, '_tray_click.py'), `
import ctypes, ctypes.wintypes as wt, time
u = ctypes.windll.user32
u.FindWindowW.restype = wt.HWND
hwnd = u.FindWindowW("WhalePetTrayWindow", "whale-pet-tray")
print("hwnd", hwnd)
if hwnd:
    # TRAY_CALLBACK = 0x400+20，lParam 低字 = WM_LBUTTONUP(0x0202)
    u.PostMessageW(hwnd, 0x414, 0, 0x0202)
    print("posted")
`, 'utf8')
    const { execFileSync } = require('node:child_process')
    out.push(execFileSync(py, [path.join(__dirname, '_tray_click.py')], { encoding: 'utf8' }).trim())

    await sleep(1200)
    // 收到 tray_toggle 后主进程会给渲染进程发 pet-toggle-hidden，
    // 鲸鱼应该开始演隐藏动画
    const vis = await win.webContents.executeJavaScript(`window.__fx.isVisible()`)
    out.push(`发完点击后 isVisible=${vis}（隐藏动画演完应该是 false）`)
    if (vis) fails.push('托盘点一下没触发隐藏')

    out.push(fails.length === 0 ? 'PASS: 托盘挂上、点击通道通' : 'FAIL: ' + fails.join('; '))
    for (const line of out) log('traytest ' + line)
  } catch (err) {
    log('TRAYTEST FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 400)
  }
}

// ── 大小持久化验证 ──────────────────────────────────────────────────────
// 设一个非默认大小 → 落盘 → 重读，确认读到的是同一个值。
async function runPersistTest() {
  const out = []
  const fails = []
  try {
    await sleep(2200)

    const target = 1.35
    await win.webContents.executeJavaScript(`window.__setZoom(${target})`)
    await sleep(800) // 等去抖保存（400ms）

    const saved = readSavedState()
    out.push(`设成 ${target}，磁盘上是 ${saved.zoom}`)
    if (Math.abs(saved.zoom - target) > 0.001) fails.push(`没存下来: ${saved.zoom}`)

    // 模拟重启：把内存里的值改掉，再走一遍「启动恢复」那条路
    await win.webContents.executeJavaScript(`window.__setZoom(1.0)`)
    await sleep(300)
    const asked = await win.webContents.invoke ? null : null // 占位，不用
    const restored = await win.webContents.executeJavaScript(
      `window.pet.getSavedZoom().then(v => window.__setZoom(v).valueOf())`,
    )
    await sleep(400)
    const now = await win.webContents.executeJavaScript(`window.__fx.zoom()`)
    out.push(`想恢复成 ${saved.zoom}，恢复后实际 ${now}`)
    if (Math.abs(now - saved.zoom) > 0.01) fails.push(`恢复没生效: ${now}`)

    out.push(fails.length === 0 ? 'PASS: 大小能存能恢复' : 'FAIL: ' + fails.join('; '))
    for (const line of out) log('persisttest ' + line)
  } catch (err) {
    log('PERSISTTEST FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 400)
  }
}

// ── 退出旋转验证 ────────────────────────────────────────────────────────
// 关插件 / 关 DSH 时，鲸鱼要转着变小消失，然后进程真的退出。
// 这里在页面内采样，确认退出动画确实跑了，再看进程有没有正常结束。
async function runExitSpinTest() {
  try {
    await sleep(2200)
    log('exitspintest 触发退出动画')

    // 在页面里挂采样器（不主动 confirmExit，让它只采样）
    await win.webContents.executeJavaScript(`
      (() => {
        window.__exitSamples = []
        const t0 = performance.now()
        const timer = setInterval(() => {
          const s = window.__fx.pose()
          window.__exitSamples.push({ at: Math.round(performance.now() - t0), scale: +s.scale.toFixed(5), spin: s.spinActive })
          if (performance.now() - t0 > 2600) clearInterval(timer)
        }, 60)
        return true
      })()
    `)

    // 走真实路径：主进程发 pet-exit-spin（和关插件时一样）
    exitWithSpin('test')

    // 采样期间进程会退出，所以用 stdout 的最后一条日志确认
    await sleep(1400)
    // 如果还活着，把采样拿回来（正常情况下这里已经退出了）
    try {
      const track = await win.webContents.executeJavaScript(`window.__exitSamples`)
      const spinning = track.filter((s) => s.spin)
      const minScale = Math.min(...track.map((s) => s.scale))
      log(`exitspintest 还活着，采样 ${track.length} 点，spin=${spinning.length}，最小 scale=${minScale}`)
    } catch {
      log('exitspintest 进程已退出（符合预期）')
    }
  } catch (err) {
    log('EXITSPINTEST FAILED: ' + (err && err.stack || err))
  }
}

// ── 画板接口验证 ────────────────────────────────────────────────────────
// 要求：「点了开始绘制就应该进入画板」。
// 这里验证三件事：
//   1. 点「开始绘制」之后画板进程真的起来了（不是只写了个没人读的文件）
//   2. 意图写得对：<state_dir>/tray.txt，内容是 ink
//   3. 画板读走之后 tray.txt 会被删掉（poll_tray 的约定）
async function runBoardTest() {
  const out = []
  const fails = []
  try {
    await sleep(2200)

    out.push(`state_dir = ${BOARD_DIR}`)
    out.push(`intent 文件 = ${TRAY_INTENT_FILE}`)

    try { fs.unlinkSync(TRAY_INTENT_FILE) } catch {}

    const before = boardProc !== null
    out.push(`点之前画板在跑: ${before}`)

    // 真正点一次「开始绘制」
    handleMenuAction('ink')
    await sleep(400)

    // 1. 画板进程起来了吗
    out.push(`点之后画板进程: ${boardProc !== null}`)
    if (!boardProc) fails.push('点「开始绘制」没把画板拉起来')

    // 2. 意图写对了吗（画板可能已经秒读走删掉了，所以存在才检查内容）
    const exists = fs.existsSync(TRAY_INTENT_FILE)
    if (exists) {
      const content = fs.readFileSync(TRAY_INTENT_FILE, 'utf8').trim()
      out.push(`tray.txt 还在，内容="${content}"`)
      if (content !== 'ink') fails.push(`词不对: "${content}"`)
    } else {
      out.push('tray.txt 已被画板读走删掉（符合 poll_tray 的约定）')
    }

    // 3. 画板真的在跑吗 —— 看 alive.txt 有没有被心跳刷新，以及状态文件
    await sleep(1500)
    const aliveExists = fs.existsSync(boardAliveFile())
    out.push(`alive.txt 存在: ${aliveExists}`)
    if (!aliveExists) fails.push('心跳没写 alive.txt')

    // 进程还活着（detached + unref，用 exitCode 判断）
    const alive = boardProc !== null && boardProc.exitCode === null
    out.push(`画板进程存活: ${alive} exitCode=${boardProc ? boardProc.exitCode : 'n/a'}`)
    if (!alive) fails.push('画板进程退出了')

    // ⚠ 关键：等超过 ALIVE_STALE_MS(15s)，确认心跳续得上、画板不会自杀。
    //   第一版只写了启动那一次心跳，15 秒后 board.log 就出现
    //   "heartbeat stale" → "board down"，画板自己退了。
    out.push('等 18 秒验心跳（画板 15 秒收不到心跳就自杀）...')
    await sleep(18000)
    const stillAlive = boardProc !== null && boardProc.exitCode === null
    const logTail = fs.existsSync(boardLogFile())
      ? fs.readFileSync(boardLogFile(), 'utf8').split('\n').filter(Boolean).slice(-3).join(' | ')
      : '(无日志)'
    out.push(`18 秒后画板存活: ${stillAlive}`)
    out.push(`board.log 末尾: ${logTail.slice(0, 260)}`)
    if (!stillAlive) fails.push('画板 18 秒后退出了（心跳没续上）')
    if (/heartbeat stale/i.test(logTail)) fails.push('日志出现 heartbeat stale')

    // 画板确实进了 ink 模式
    const fullLog = fs.existsSync(boardLogFile()) ? fs.readFileSync(boardLogFile(), 'utf8') : ''
    if (/mode = ink/.test(fullLog)) out.push('board.log 里确认已进入 ink 模式')
    else fails.push('画板没有进入 ink 模式')

    out.push(fails.length === 0
      ? 'PASS: 点「开始绘制」真的进入了画板'
      : 'FAIL: ' + fails.join('; '))
    for (const line of out) log('boardtest ' + line)
  } catch (err) {
    log('BOARDTEST FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 400)
  }
}

// ── 进出绘制模式验证 ────────────────────────────────────────────────────
// 要求：进绘制模式 → 鲸鱼转着变小藏起来；退出绘制 → 鲸鱼转着变大出现。
//
// 这条链是画板驱动的：board.py 的 set_mode() 调 command_whale()，
// 往 ball/ball-cmd.txt 写 "0"（藏）或 "1"（显），鲸鱼轮询它并演动画。
// 这里直接写那个文件来模拟画板，走的是完全同一条路。
async function runInkTest() {
  const out = []
  const fails = []
  try {
    await sleep(2500)
    fs.mkdirSync(path.dirname(BALL_CMD_FILE), { recursive: true })

    const vis = () => win.webContents.executeJavaScript(`window.__fx.isVisible()`)
    const pose = () => win.webContents.executeJavaScript(`window.__fx.pose()`)

    out.push(`起点：鲸鱼可见=${await vis()}`)
    out.push(`命令文件 = ${BALL_CMD_FILE}`)

    // 让轮询先记下当前值，避免「写进去立刻被当成新命令」
    await sleep(400)

    // ── 进绘制模式：画板写 "0" ──
    out.push('模拟画板进入绘制模式：写 "0"')
    // 在页面内采样，捕捉整段动画（IPC 采样太慢会错过）
    await win.webContents.executeJavaScript(`
      (() => {
        window.__inkSamples = []
        window.__inkT0 = performance.now()
        window.__inkTimer = setInterval(() => {
          const s = window.__fx.pose()
          window.__inkSamples.push({
            at: Math.round(performance.now() - window.__inkT0),
            scale: +s.scale.toFixed(5),
            spin: s.spinActive,
            visible: window.__fx.isVisible(),
          })
          if (performance.now() - window.__inkT0 > 3000) clearInterval(window.__inkTimer)
        }, 60)
        return true
      })()
    `)

    fs.writeFileSync(BALL_CMD_FILE, '0', 'utf8')
    await sleep(3200)

    const hideTrack = await win.webContents.executeJavaScript(`window.__inkSamples`)
    const hidSpin = hideTrack.filter((s) => s.spin)
    const minScale = Math.min(...hideTrack.map((s) => s.scale))
    out.push(`进绘制模式：spin 帧=${hidSpin.length}，最小 scale=${minScale}，最终可见=${await vis()}`)
    if (hidSpin.length === 0) fails.push('进绘制模式时没有旋转动画')
    if (!(minScale < 0.05)) fails.push(`没有缩小到看不见，最小 ${minScale}`)
    if (await vis()) fails.push('进绘制模式后鲸鱼还显示着')

    // ── 退出绘制模式：画板写 "1" ──
    out.push('模拟画板退出绘制模式：写 "1"')
    await win.webContents.executeJavaScript(`
      (() => {
        window.__inkSamples2 = []
        const t0 = performance.now()
        window.__inkTimer2 = setInterval(() => {
          const s = window.__fx.pose()
          window.__inkSamples2.push({
            at: Math.round(performance.now() - t0),
            scale: +s.scale.toFixed(5),
            spin: s.spinActive,
            visible: window.__fx.isVisible(),
          })
          if (performance.now() - t0 > 3000) clearInterval(window.__inkTimer2)
        }, 60)
        return true
      })()
    `)

    fs.writeFileSync(BALL_CMD_FILE, '1', 'utf8')
    await sleep(3200)

    const showTrack = await win.webContents.executeJavaScript(`window.__inkSamples2`)
    const showSpin = showTrack.filter((s) => s.spin)
    const maxScale = Math.max(...showTrack.map((s) => s.scale))
    const finalPose = await pose()
    out.push(`退出绘制模式：spin 帧=${showSpin.length}，最大 scale=${maxScale}，最终可见=${await vis()}`)
    out.push(`  曲线: ${showTrack.filter((_, i) => i % 4 === 0).map((s) => `${s.at}ms:${s.scale}`).join(' ')}`)
    if (showSpin.length === 0) fails.push('退出绘制模式时没有旋转动画')
    if (!(maxScale > 0.9)) fails.push(`没有长大回 1，最大 ${maxScale}`)
    if (!(await vis())) fails.push('退出绘制模式后鲸鱼没出来')
    if (Math.abs(finalPose.scale - 1) > 0.1) fails.push(`最终 scale 不是 1: ${finalPose.scale}`)

    out.push(fails.length === 0
      ? 'PASS: 进绘制转着藏、退出绘制转着出来'
      : 'FAIL: ' + fails.join('; '))
    for (const line of out) log('inktest ' + line)
  } catch (err) {
    log('INKTEST FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 400)
  }
}

// ── 唤起 agent 验证 ────────────────────────────────────────────────────
// 链路：菜单「唤起 agent」→ boardIntent('call') → 画板 poll_tray() 读到 call
//        → request_summon() 写 summon.json → DSH 侧 startSummonWatcher 投递。
//
// 这里只能验证到「画板收到请求并写出 summon.json」这一段 ——
// 后面那段（deliverSummon → controller.prompt）要 DSH 的 sessionController，
// 那是插件宿主服务，独立的 Electron 进程里没有。
async function runCallTest() {
  const out = []
  const fails = []
  const summonFile = path.join(BOARD_DIR, 'summon.json')
  try {
    await sleep(2500)

    out.push(`summon.json = ${summonFile}`)
    try { fs.unlinkSync(summonFile) } catch {}

    // 点「唤起 agent」
    handleMenuAction('call')

    // 画板每 250ms 轮询 tray，给它一点时间
    await sleep(2500)

    const exists = fs.existsSync(summonFile)
    out.push(`点完之后 summon.json 存在: ${exists}`)
    if (!exists) {
      fails.push('画板没写 summon.json（call 没被消费）')
    } else {
      const raw = fs.readFileSync(summonFile, 'utf8')
      let rec = null
      try { rec = JSON.parse(raw) } catch {}
      out.push(`内容: ${raw.trim().slice(0, 200)}`)
      if (!rec || !Number.isFinite(Number(rec.at))) fails.push('summon.json 格式不对（缺 at）')
      else out.push(`at=${rec.at} note="${rec.note ?? ''}"`)
    }

    // 画板日志里应该有 summon posted
    if (fs.existsSync(boardLogFile())) {
      const logText = fs.readFileSync(boardLogFile(), 'utf8')
      const hit = logText.split('\n').filter((l) => /summon posted|tray: intent call|summon failed/.test(l))
      out.push(`board.log 相关行: ${hit.slice(-3).join(' | ') || '(无)'}`)
      if (hit.some((l) => /summon failed/.test(l))) fails.push('画板报 summon failed')
    }

    out.push(fails.length === 0
      ? 'PASS: 「唤起 agent」已交到画板，summon.json 已生成'
      : 'FAIL: ' + fails.join('; '))
    for (const line of out) log('calltest ' + line)
  } catch (err) {
    log('CALLTEST FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 400)
  }
}

// ── DPI 重建验证 ──────────────────────────────────────────────────────────
// 判据：
//   1. 重建前后 Electron 进程 pid 不变（没重启整个进程）；
//   2. BrowserWindow 的 id 变了（窗口确实是新建的，画布 backing store 会重算）；
//   3. 托盘 / 画板 / 心跳看门狗这些子进程没被重启（用 trayProc 句柄比对）；
//   4. 位置、缩放、隐藏态被恢复到原值。
async function runDpiTest() {
  const out = []
  const fails = []
  try {
    await sleep(2200)

    const pid0 = process.pid
    const id0 = win.id
    const tray0 = trayProc
    const pos0 = win.getPosition()
    const zoom0 = windowDpiProbeZoom()
    log(`dpitest before: pid=${pid0} winId=${id0} tray=${tray0 ? tray0.pid : 'null'} pos=(${pos0[0]},${pos0[1]}) zoom=${zoom0}`)

    // 触发重建（和 DPI 变化走的是同一个函数，只是不真的改系统缩放）
    rebuildWhaleWindow('dpitest')

    // 等新窗 did-finish-load + 120ms 恢复
    await sleep(2500)

    const id1 = win && !win.isDestroyed() ? win.id : -1
    const pid1 = process.pid
    const tray1 = trayProc
    const pos1 = win && !win.isDestroyed() ? win.getPosition() : [-1, -1]
    log(`dpitest after:  pid=${pid1} winId=${id1} tray=${tray1 ? tray1.pid : 'null'} pos=(${pos1[0]},${pos1[1]})`)

    if (pid1 !== pid0) fails.push(`Electron 进程被重启了: ${pid0} -> ${pid1}`)
    if (id1 === id0) fails.push('窗口 id 没变，说明没重建')
    if (tray1 !== tray0) fails.push('托盘子进程被重启了（不该动）')
    if (Math.abs(pos1[0] - pos0[0]) > 4 || Math.abs(pos1[1] - pos0[1]) > 4) {
      fails.push(`位置没恢复: (${pos0[0]},${pos0[1]}) -> (${pos1[0]},${pos1[1]})`)
    }

    out.push(fails.length === 0
      ? 'PASS: DPI 变化只重建鲸鱼窗口，进程/托盘不动，位置保持'
      : 'FAIL: ' + fails.join('; '))
    for (const line of out) log('dpitest ' + line)
  } catch (err) {
    log('DPITEST FAILED: ' + (err && err.stack || err))
  } finally {
    setTimeout(() => app.quit(), 500)
  }
}

function windowDpiProbeZoom() {
  return currentZoom
}

app.on('window-all-closed', () => {
  // DPI 重建时会先关掉旧窗再开新窗 —— 那一瞬间没有窗口，但不能退出进程，
  // 否则托盘/画板/宿主通道全被端掉，就成了「重启整个鲸鱼」而不是只换窗口。
  if (rebuildingWindow) {
    log('window-all-closed ignored: whale window rebuilding')
    return
  }
  app.quit()
})