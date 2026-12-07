// ⚠ 扩展名必须是 .cjs（不是 .js）：bef 的 package.json 是 "type": "module"，
//   任何 .js 都会被当成 ESM，index.js/main.cjs 用 require() 拿到的会是空对象。
//   和 main.cjs、preload.cjs 保持一致。
//
// 操控转移 —— 鲸鱼菜单「操控转移」那一项的启动器
//
// 和画板（tools/board.py）同一个模式：鲸鱼**不参与**这个进程的生命周期，
// 只负责拉起来。启动之后两边谁也不管谁，关掉靠 AIControl 自己的 ESC。
//
// 模块本体在 modules/control-transfer/，是原项目「模块2，操控转移 / 精简版」
// 编译出来的产物（exe + 驱动 DLL + 词库 + 驱动安装工具），和鲸鱼的代码
// 没有任何交叉 —— 这里只做三件事：
//   1. 找到模块目录
//   2. spawn AIControl.exe
//   3. 报告成功 / 失败 / 已经在跑
//
// ⚠ 不要试图在这里解析 AIControl 的配置或改它的文件：
//   它有自己的版本库，改代码去原项目里改，改完把新产物覆盖进模块目录。

const path = require('node:path')
const fs = require('node:fs')
const { spawn } = require('node:child_process')

const MODULE_DIR = path.join(__dirname, 'control-transfer')
const EXE = path.join(MODULE_DIR, 'AIControl.exe')
// 驱动接口。缺了它 AIControl 启动时会弹「无法使用 Interception 驱动」，
// 提前查一下，好给出更明确的提示。
const DLL = path.join(MODULE_DIR, 'interception.dll')

// AIControl 内部用的是固定名字的全局互斥量（Program.cs 的 MUTEX_NAME），
// 第二个实例会自己静默退出。所以这里**不需要**做防重入，
// 重复点菜单项的结果就是「什么都没发生」，不会叠出两个覆盖层。
// 下面的返回值只用来告诉鲸鱼这一下到底有没有起进程。

/**
 * 拉起操控转移覆盖层。
 *
 * @param {() => void} [onExit] 进程结束（用户按 ESC / 崩溃）时回调。
 *   鲸鱼靠它把「缩小隐藏」的动画反向演回来 —— 用户按 ESC 退出覆盖层，
 *   鲸鱼就该重新出现，不能让它一直藏着。
 * @returns {{ ok: boolean, reason?: string, pid?: number }}
 */
function startControlTransfer(onExit) {
  if (!fs.existsSync(EXE)) {
    return { ok: false, reason: `模块文件缺失：${EXE}` }
  }
  if (!fs.existsSync(DLL)) {
    return { ok: false, reason: `驱动接口缺失：${DLL}` }
  }

  let child
  try {
    child = spawn(EXE, [], {
      cwd: MODULE_DIR, // 词库是相对路径（dict\pinyin.dat），工作目录必须是模块目录
      detached: true,
      stdio: 'ignore',
      windowsHide: false, // 它是窗口程序（winexe），本来就没有控制台
    })
  } catch (e) {
    return { ok: false, reason: `启动失败：${String(e?.message ?? e)}` }
  }

  // ENOENT 之类是异步报的，不让它变成未捕获异常。
  // 同时也要触发 onExit：进程根本没起来，鲸鱼不能一直藏着。
  child.once('error', () => {
    try { onExit?.() } catch {}
  })

  // 进程真的结束了（按 ESC 正常退出，或被结束）→ 通知调用方
  child.once('exit', () => {
    try { onExit?.() } catch {}
    // 兜底恢复灵动岛：正常退出时 AIControl 自己会发 active=0，
    // 但被强杀 / 崩溃时它来不及发，灵动岛就会一直藏着。
    // 这里补一发，失败也无所谓（DSH 没起来时本来就没有灵动岛）。
    notifyOverlayClosed()
  })

  // ⚠ 必须 unref：否则鲸鱼退出时会连带把这个子进程的句柄留住。
  //   unref 只影响事件循环的保持，不影响上面 exit 事件的回调。
  child.unref()

  return { ok: true, pid: child.pid }
}

/**
 * 覆盖层死了，通知 DSH 把灵动岛放出来。
 *
 * 用 bridge.json 里的 origin —— 和 AIControl 用的是同一份地址，
 * 这样即使 C# 崩溃没来得及发 active=0，灵动岛也能恢复。
 * 全程尽力而为：没 DSH、端口变了、文件没了，一律静默跳过。
 */
function notifyOverlayClosed() {
  try {
    const stateDir = path.join(
      process.env.DSH_HOME || path.join(require('node:os').homedir(), '.dsh'),
      'whale-pencil',
    )
    const file = path.join(stateDir, 'bridge.json')
    if (!fs.existsSync(file)) return
    const origin = JSON.parse(fs.readFileSync(file, 'utf8'))?.origin
    if (typeof origin !== 'string' || origin === '') return

    const http = require('node:http')
    const req = http.request(
      `${origin.replace(/\/+$/, '')}/api/control-bridge/overlay?active=0`,
      { method: 'POST', timeout: 1500 },
      (res) => res.resume(),
    )
    req.on('error', () => {})
    req.on('timeout', () => { try { req.destroy() } catch {} })
    req.end('{}')
  } catch {}
}

module.exports = { startControlTransfer, MODULE_DIR }