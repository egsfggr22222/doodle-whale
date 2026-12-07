/**
 * 依赖面板的宿主半 —— 下载并安装插件自己需要的 Python 环境。
 *
 * 为什么需要它：插件只带代码，不带 Python。画板、截图、标注、看屏都要 Pillow
 * 和 numpy，这些必须装到一个**插件自己的**目录里，不能去用别的项目的环境
 * （以前的代码就是硬编码指向 new1 的 ocr_env，new1 一删全会瘫）。
 *
 * 装到哪里（全在插件目录下，卸载即清）：
 *   runtime/python/   便携版 CPython（python-build-standalone 解压而来）
 *   runtime/venv/     在上面建的虚拟环境，PyPI 的包都装进这里
 *
 * 两级安装的原因：一台干净的 Windows 上根本没有 Python，而「建虚拟环境」
 * 本身就需要一个 Python。所以先用 Node 下载一个便携解释器（bootstrap.js），
 * 之后才有 venv 可用。
 *
 * 对外只暴露四个接口，给 client.js 的依赖面板用：
 *   GET  /deps          当前进度与是否就绪
 *   POST /deps/start    开始（或继续）下载
 *   POST /deps/stop     在下一个安全点暂停
 *   POST /deps/reset    清掉进度记录，下次从头开始
 */

import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

/** 插件根目录（index.js / pencil.js 都在这）。 */
const PLUGIN = HERE

/** 便携解释器：bootstrap.js 解压到这里。 */
const RUNTIME_DIR = join(PLUGIN, 'runtime')
const RUNTIME_PY = join(RUNTIME_DIR, 'python', 'python.exe')
const RUNTIME_PYW = join(RUNTIME_DIR, 'python', 'pythonw.exe')

/** 虚拟环境：PyPI 的包装进这里。 */
const VENV_DIR = join(RUNTIME_DIR, 'venv')
const VENV_PY = join(VENV_DIR, 'Scripts', 'python.exe')
const VENV_PYW = join(VENV_DIR, 'Scripts', 'pythonw.exe')

/** 操控转移：编译产物 + 驱动。预配置会把它们一起装好。 */
const CONTROL_EXE = join(PLUGIN, 'modules', 'control-transfer', 'AIControl.exe')

/** 进度与日志，放在状态目录（和画板同一个地方）。 */
function stateDir() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'whale-pencil')
}
const stateFile = () => join(stateDir(), 'deps-state.json')
const logFile = () => join(stateDir(), 'deps-install.log')

async function readFileOrNull(file) {
  try {
    return await readFile(file, 'utf8')
  } catch {
    return null
  }
}

async function writeAtomic(file, body) {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, body, 'utf8')
  await rename(temp, file)
}

// ── 就绪判定 ──────────────────────────────────────────────────────────────────

/**
 * 插件现在能不能真正跑起来。
 *
 * 直接查文件系统，不查安装器的记账：唯一要紧的问题是「工具要调的解释器
 * 在不在、它里面的包齐不齐」。
 *
 * 检查内容按实际需要来 —— bef 的工具只用 Pillow 和 numpy：
 *   board.py（tkinter + PIL）、mark.py / annotate.py / capture.py / screen.py（PIL）、
 *   structure.py / board.py（numpy）
 */
export function depsInstalled() {
  const missing = []
  // 解释器只认插件内部；没有就是没有，不看 venv/PATH。
  const python = existsSync(RUNTIME_PY) ? RUNTIME_PY : ''
  if (python === '') missing.push('python')

  // 有内部解释器就探依赖；探测时锁死 sys.path 只含 vendor，确保不借外部库。
  if (python !== '') {
    const probe = probePython(python)
    if (!probe.tkinter) missing.push('tkinter')
    if (!probe.pil) missing.push('Pillow')
    if (!probe.numpy) missing.push('numpy')
  }
  // 操控转移覆盖层：随包带的 exe 即便存在也可能是旧的，预配置会重新编译。
  // 这里只判断文件在不在；重新编译由安装流程负责。
  if (!existsSync(CONTROL_EXE)) missing.push('control-transfer')
  return {
    ready: missing.length === 0,
    missing,
    python,
  }
}

/** 问一次解释器内部依赖齐不齐。探测时只让 sys.path 看到 vendor + 标准库。 */
function probePython(python) {
  try {
    const vendor = join(RUNTIME_DIR, 'vendor')
    const out = execFileSync(python, [
      '-c',
      'import json,sys,os\n'
      + 'vendor = r"' + vendor + '"\n'
      + '# 只保留 vendor + Python 自己的标准库路径，去掉外部 site-packages\n'
      + 'sys.path = [p for p in sys.path if "site-packages" not in p and "dist-packages" not in p]\n'
      + 'if os.path.isdir(vendor): sys.path.insert(0, vendor)\n'
      + 'r={}\n'
      + 'try:\n'
      + '    import tkinter; r["tkinter"]=True\n'
      + 'except Exception: r["tkinter"]=False\n'
      + 'try:\n'
      + '    import PIL; r["pil"]=hasattr(PIL,"__file__") and vendor.lower() in PIL.__file__.lower()\n'
      + 'except Exception: r["pil"]=False\n'
      + 'try:\n'
      + '    import numpy; r["numpy"]=hasattr(numpy,"__file__") and vendor.lower() in numpy.__file__.lower()\n'
      + 'except Exception: r["numpy"]=False\n'
      + 'print(json.dumps(r))\n',
    ], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const line = out.trim().split(/\r?\n/u).filter((l) => l.trim() !== '').pop() ?? ''
    const parsed = JSON.parse(line)
    return {
      tkinter: parsed.tkinter === true,
      pil: parsed.pil === true,
      numpy: parsed.numpy === true,
    }
  } catch {
    return { tkinter: false, pil: false, numpy: false }
  }
}

// ── 安装进程 ──────────────────────────────────────────────────────────────────

let installerProcess = null

/** 面板要看的：安装器自己写的状态文件 + 是不是我们起的进程。 */
export async function depsState() {
  const raw = await readFileOrNull(stateFile())
  let doc = null
  if (raw !== null) {
    try { doc = JSON.parse(raw) } catch { doc = null }
  }
  const running = installerProcess !== null && installerProcess.exitCode === null
  const state = doc !== null && typeof doc === 'object' ? doc : {}
  return {
    ok: true,
    // 状态文件说 running 但进程已经没了 = 谎报（宿主重启过，或安装器死了）。
    // 报成 paused，用户能按「继续」，而不是对着一个永远不动的进度条等。
    status: running
      ? (state.status ?? 'running')
      : (state.status === 'running' ? 'paused' : (state.status ?? 'idle')),
    step: state.step ?? '',
    stepIndex: state.stepIndex ?? 0,
    stepCount: state.stepCount ?? 0,
    detail: state.detail ?? '',
    percent: state.percent ?? 0,
    done: Array.isArray(state.done) ? state.done : [],
    failed: Array.isArray(state.failed) ? state.failed : [],
    updatedAt: state.updatedAt ?? 0,
    needsReboot: state.needsReboot === true,
    driverWarning: state.driverWarning === true,
    installed: depsInstalled(),
  }
}

/** 开始（或继续）安装。已经在跑就拒绝，避免两个进程抢同一个目录。 */
export async function startDeps() {
  if (installerProcess !== null && installerProcess.exitCode === null) {
    return { ok: false, error: 'already-running' }
  }
  await mkdir(stateDir(), { recursive: true })

  // 两个可能的启动者，取决于插件自己的解释器在不在：
  //   没有 runtime/python/  → Node 的 bootstrap 下载并解压 Python，
  //                            再用它重跑安装器
  //   有                   → 直接让 Python 跑 install_deps.py
  //
  // 分成两级是为了让「机器上一个 Python 都没有」也能启动：否则安装器会
  // 需要它正要安装的那个东西。
  const launcher = existingPython()
  if (launcher === '') return runBootstrap()

  const script = join(PLUGIN, 'tools', 'install_deps.py')
  if (!existsSync(script)) return { ok: false, error: 'install_deps.py missing' }
  try {
    installerProcess = spawn(launcher, [
      script,
      '--state', stateFile(),
      '--log', logFile(),
    ], { windowsHide: true, stdio: 'ignore', detached: false })
    installerProcess.once('error', () => { installerProcess = null })
    installerProcess.once('exit', () => { installerProcess = null })
  } catch (error) {
    installerProcess = null
    return { ok: false, error: String(error?.message ?? error).slice(0, 200) }
  }
  return { ok: true, started: true }
}

/**
 * 跑安装器的解释器。
 *
 * ⚠ 不能用「机器上碰巧有的那个 Python」当主路径：插件要在干净的 Windows 上
 *   也能用，那里根本没有 Python。所以默认走 Node 的 bootstrap，只有插件
 *   自己已经有了解释器才直接用。
 */
function existingPython() {
  if (existsSync(VENV_PY)) return VENV_PY
  if (existsSync(RUNTIME_PY)) return RUNTIME_PY
  return ''
}

/** 没有 Python 时的第一跳：用 Node 下载便携解释器。 */
function runBootstrap() {
  const script = join(PLUGIN, 'tools', 'bootstrap.js')
  if (!existsSync(script)) return { ok: false, error: 'bootstrap.js missing' }
  try {
    const child = spawn(process.execPath, [script,
      '--state', stateFile(),
      '--log', logFile(),
    ], { windowsHide: true, stdio: 'ignore' })
    installerProcess = child
    child.once('error', () => { installerProcess = null })
    child.once('exit', () => { installerProcess = null })
    return { ok: true, started: true }
  } catch (error) {
    installerProcess = null
    return { ok: false, error: String(error?.message ?? error).slice(0, 200) }
  }
}

/** 在下一个安全点暂停（安装器轮询状态文件里的这个标志）。 */
export async function stopDeps() {
  const raw = await readFileOrNull(stateFile())
  if (raw === null) return { ok: false, error: 'nothing-to-stop' }
  try {
    const doc = JSON.parse(raw)
    doc.status = 'pausing'
    doc.detail = '正在暂停…'
    await writeAtomic(stateFile(), JSON.stringify(doc, null, 1))
  } catch {
    return { ok: false, error: 'state-unreadable' }
  }
  return { ok: true }
}

/**
 * 重新开始：删掉进度记录，让下次从第一步来。
 *
 * 不删已经装好的文件 —— 那是「重置进度」，不是「卸载」。要真正卸载，
 * 直接删 runtime/ 目录即可，下次安装会重新建。
 */
export async function resetDeps() {
  if (installerProcess !== null && installerProcess.exitCode === null) {
    return { ok: false, error: 'stop-first' }
  }
  await rm(stateFile(), { force: true }).catch(() => {})
  return { ok: true }
}

// ── 路由 ──────────────────────────────────────────────────────────────────────

/** 给 boardRoute 用的：处理 /deps 下的四个动作。返回 true 表示已处理。 */
export async function depsRoute(req, res, path, sendJson) {
  const method = String(req.method ?? 'GET').toUpperCase()
  if (method === 'GET' && path === '/deps') {
    sendJson(res, 200, await depsState())
    return true
  }
  if (method === 'POST' && path === '/deps/start') {
    const result = await startDeps()
    sendJson(res, result.ok === true ? 200 : 409, { ...result, ...(await depsState()) })
    return true
  }
  if (method === 'POST' && path === '/deps/stop') {
    const result = await stopDeps()
    sendJson(res, 200, { ...result, ...(await depsState()) })
    return true
  }
  if (method === 'POST' && path === '/deps/reset') {
    const result = await resetDeps()
    sendJson(res, 200, { ...result, ...(await depsState()) })
    return true
  }
  return false
}

/** 供其它模块解析解释器路径：优先虚拟环境，其次便携解释器，最后都没有。 */
export function resolvePluginPython(windowless = false) {
  const venv = windowless ? VENV_PYW : VENV_PY
  const runtime = windowless ? RUNTIME_PYW : RUNTIME_PY
  if (existsSync(venv)) return venv
  if (existsSync(runtime)) return runtime
  return ''
}

/**
 * 统一的解释器解析 —— 所有要跑 tools/*.py 的模块都走这里。
 *
 * 规则（用户要求）：插件代码**只能**用插件内部的 Python，不准跑外部：
 *   1. 插件自己的 virtualenv       runtime/venv/Scripts/python(w).exe
 *   2. 插件自己的便携解释器         runtime/python/python(w).exe
 *
 * ⚠ 没有内部解释器就返回 undefined（调用方走 deps-missing 分支提示去预配置），
 *   绝不回退 PATH、也不硬编码任何别的目录。
 *   依赖包统一由 tools/loader.py 从 runtime/vendor 加载，解释器本身也必须内部化。
 */
export function resolvePython(windowless = false) {
  const own = resolvePluginPython(windowless)
  return own !== '' ? own : undefined
}

/** 插件自己的 runtime 目录（诊断用）。 */
export function depsPaths() {
  return {
    runtimeDir: RUNTIME_DIR,
    runtimePython: RUNTIME_PY,
    venvDir: VENV_DIR,
    venvPython: VENV_PY,
    stateFile: stateFile(),
    logFile: logFile(),
  }
}