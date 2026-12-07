/**
 * 鲸鱼进程的开关 —— 让面板上那个开关能同时管画板和鲸鱼。
 *
 * 为什么单独一个模块：鲸鱼是 Electron 进程，画板是 python 进程，两者互不知情
 * （这是当初刻意的设计，一方崩了不拖死另一方）。但用户在上位看到的是「桌面上的
 * 东西」，关掉就该一起没、打开就该一起有。所以由这里统一负责「鲸鱼」这一半，
 * pencil.js 负责「画板」那一半，index.js 的路由把两边串起来。
 */

import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

/**
 * 让鲸鱼自己退出的文件通道。
 *
 * ⚠ SIGTERM 在 Windows 上对 Electron **完全无效** —— 实测发 SIGTERM 后
 *   进程 1 秒内就没了，说明信号根本没进到 JS 层（Windows 没有 POSIX 信号，
 *   Node 的 process.kill(SIGTERM) 等价于 TerminateProcess）。
 *   所以「发个信号让它优雅退出」这条路在 Windows 上不存在。
 *
 * 鲸鱼自己有一套文件轮询（main.cjs 的 startBallCmdWatch）：
 *   读 <state>/ball/ball-cmd.txt，看到 "quit" 就 exitWithSpin()
 *   即：渲染进程演 1150ms 旋转缩小 → app.quit()。
 *
 * 这个通道和画板、托盘共用同一套机制，跨平台可靠。宿主想关鲸鱼，
 * 就写这个文件请它自己走，而不是从背后一枪。
 */
function whaleCmdFile() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'whale-pencil', 'ball', 'ball-cmd.txt')
}

async function askWhaleToQuit() {
  try {
    const file = whaleCmdFile()
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, 'quit', 'utf8')
    return true
  } catch {
    return false
  }
}

/** 当前这只鲸鱼的进程句柄（我们亲手起的才有）。 */
let whaleProc = null

/** 正在跑的那只鲸鱼的 pid，0 表示没有。 */
export function whalePid() {
  if (whaleProc !== null && whaleProc.killed !== true && whaleProc.exitCode === null) {
    return whaleProc.pid ?? 0
  }
  return 0
}

/** 鲸鱼现在是否在跑。 */
export function whaleRunning() {
  return whalePid() > 0
}

/**
 * 起一只鲸鱼。已经在跑就不重复起。
 *
 * @param ctx - 插件上下文（只为写警告日志）。
 * @param options.skip - true 时什么都不做，返回已有的 pid（测试用）。
 */
export function startWhale(ctx) {
  const existing = whalePid()
  if (existing > 0) return existing

  const exe = join(HERE, 'runtime', 'electron', 'electron.exe')
  if (!existsSync(exe)) {
    ctx?.logger?.warn?.(`[whale] electron 未就绪: ${exe}`)
    return 0
  }

  // ⚠ 入口必须显式给 main.cjs，理由见 index.js 的 startElectron：
  //   package.json 的 main 指向插件入口（ESM），Electron 当 .js 是 ESM 会报
  //   "require is not defined"。
  const entry = join(HERE, 'main.cjs')
  if (!existsSync(entry)) {
    ctx?.logger?.warn?.(`[whale] main.cjs 缺失: ${entry}`)
    return 0
  }

  try {
    const proc = spawn(exe, [entry, '--host-heartbeat=external'], {
      cwd: HERE,
      stdio: 'ignore',
      // detached + unref：窗口要独立于宿主进程的 stdio/生命周期。
      detached: true,
      env: (() => {
        // ⚠ 必须**删掉**，不能设成空字符串：Electron 只判断变量在不在，
        //   空字符串也算存在，那样 electron.exe 会退化成纯 Node。
        const env = { ...process.env }
        delete env.ELECTRON_RUN_AS_NODE
        return env
      })(),
    })
    proc.on('error', (e) => {
      ctx?.logger?.warn?.(`[whale] spawn: ${e.message}`)
      whaleProc = null
    })
    proc.on('exit', () => {
      // 自己退了（用户点了托盘退出、窗口关了）就清掉句柄，
      // 否则 whaleRunning() 会一直说在跑。
      if (whaleProc === proc) whaleProc = null
    })
    proc.unref?.()
    whaleProc = proc
    ctx?.logger?.info?.(`[whale] started pid=${proc.pid}`)
    return proc.pid ?? 0
  } catch (error) {
    ctx?.logger?.warn?.(`[whale] spawn failed: ${error?.message ?? error}`)
    return 0
  }
}

/**
 * 关掉鲸鱼。
 *
 * 等一小会儿让它自己退（Electron 关窗要走 before-quit 把尺寸落盘），
 * 超时才强杀。强杀等于丢掉「下次按原大小启动」，所以要给机会。
 */
export async function stopWhale(ctx, waitMs = 2500) {
  const pid = whalePid()
  const targets = pid > 0 ? [pid] : findAllWhalePids()
  if (targets.length === 0) return 0

  // ⚠ 先写 quit 文件请它自己退，不能直接 kill。
  //
  //   Windows 上 process.kill(pid, 'SIGTERM') 等于 TerminateProcess，
  //   Electron 根本收不到，进程 1 秒内就没了 —— 实测过，动画一帧都演不出来。
  //   所以只能走鲸鱼自己的文件轮询通道（ball-cmd.txt = "quit"）：
  //   它读到就会 exitWithSpin()，渲染进程演 1150ms 旋转缩小再退出。
  await askWhaleToQuit()

  // 等它演完动画自己走。动画 1150ms + 主进程收尾，给 3 秒余量。
  const deadline = Date.now() + Math.max(waitMs, 3000)
  while (Date.now() < deadline) {
    if (targets.every((p) => !alivePid(p))) {
      whaleProc = null
      ctx?.logger?.info?.(`[whale] exited gracefully (${targets.join(',')})`)
      return targets.length
    }
    await new Promise((r) => setTimeout(r, 120))
  }

  // 3 秒还没退 = 它卡住了或没在轮询，只能强杀。
  let killed = 0
  for (const p of findAllWhalePids()) {
    try { process.kill(p, 'SIGKILL') } catch { /* 没了 */ }
    killed += 1
  }
  whaleProc = null
  ctx?.logger?.warn?.(`[whale] exit timed out, force-killed ${killed}`)
  return killed
}

/** 整只鲸鱼（含渲染子进程）都随手关掉。 */
export async function stopWhaleAll(ctx) {
  let total = await stopWhale(ctx)
  // 渲染/GPU 子进程是 Electron 自己收的，但主进程被强杀时会漏，扫一遍。
  const leftovers = findAllWhalePids()
  for (const pid of leftovers) {
    try { process.kill(pid, 'SIGKILL') } catch { /* 没了 */ }
    total += 1
  }
  whaleProc = null
  return total
}

function alivePid(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * 找出所有以本插件 main.cjs 为入口的 electron.exe。
 *
 * 用命令行匹配而不是记 pid：宿主重启过、或者鲸鱼是上一次会话起的，
 * 内存里的句柄早没了，只有命令行还认得出来。
 *
 * ⚠ 判断用 exe 结尾的 'main.cjs'（不带 --type=），不要用「路径里含 bef」：
 *   Electron 的子进程（gpu/renderer）命令行里同样带插件路径，靠路径判断
 *   会把 5 个子进程当鲸鱼，杀的时候乱杀一气。
 */
export function findAllWhalePids() {
  const out = []
  try {
    const text = execFileSync('wmic', [
      'process', 'where', "name='electron.exe'", 'get', 'ProcessId,CommandLine', '/format:list',
    ], { encoding: 'utf8', windowsHide: true, timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] })
    let cmd = ''
    for (const line of String(text).split(/\r?\n/u)) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      if (trimmed.startsWith('CommandLine=')) { cmd = trimmed.slice(12); continue }
      if (!trimmed.startsWith('ProcessId=')) continue
      const pid = Number.parseInt(trimmed.slice(10), 10)
      // 主进程的特征：命令行里有 main.cjs，且没有 --type=（子进程才有 --type）
      if (Number.isInteger(pid) && pid > 0
          && cmd.includes('main.cjs')
          && !cmd.includes('--type=')) {
        out.push(pid)
      }
      cmd = ''
    }
  } catch { /* wmic 不可用就算了，句柄那条路够用 */ }
  return out
}