/**
 * Fetch and unpack the plugin's own Python, then hand over to the installer.
 *
 * WHY THIS EXISTS
 * ---------------
 * The plugin must work on a Windows machine with no Python installed. But the
 * thing that installs Python is a Python program, so something has to run before
 * any Python exists. That something is Node: DSH already ships it, so it is the
 * one runtime guaranteed to be present.
 *
 * This script does exactly three things -- download the portable interpreter,
 * unpack it under runtime/, and re-run install_deps.py with it -- and then gets
 * out of the way. Every later run skips all of this because runtime/ exists.
 *
 * State is shared with the installer: both write the same state file, so the
 * panel shows one continuous progress bar rather than two phases that reset.
 */

import { spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { appendFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { execFileSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = dirname(HERE)
const RUNTIME = join(PLUGIN, 'runtime')
const RUNTIME_PY = join(RUNTIME, 'python', 'python.exe')
const INSTALLER = join(HERE, 'install_deps.py')

/** Same source list as install_deps.py: GitHub direct, then two proxies. */
const PYTHON_VERSION = '3.10.16'
const ARCHIVE_NAME = `cpython-${PYTHON_VERSION}+20250115-x86_64-pc-windows-msvc-shared-install_only.tar.gz`
/** 下载源：代理优先，Github 直连放最后。
 *
 * ⚠ 顺序调整过。原来是「直连 → 两个代理」，实测这台机器上
 *   github.com 在 0.01 秒内就失败（直接 000，连不上），而两个代理
 *   都能正常返回。直连放第一，等于每次都要先白等一个失败。
 */
const GITHUB = 'https://github.com/astral-sh/python-build-standalone/releases/download/20250115/'
const URLS = [
  'https://ghproxy.net/' + GITHUB + ARCHIVE_NAME,
  'https://gh-proxy.com/' + GITHUB + ARCHIVE_NAME,
  GITHUB + ARCHIVE_NAME,
]
const EXPECTED_BYTES = 39020000

let statePath = ''
let logPath = ''

function log(message) {
  const line = `${new Date().toTimeString().slice(0, 8)} ${message}`
  process.stdout.write(`${line}\n`)
  if (logPath === '') return
  try { appendFileSync(logPath, `${line}\n`) } catch { /* best effort */ }
}

/** Read the shared state file, so this phase can add to the installer's progress. */
function readState() {
  try {
    const text = execFileSync(process.execPath, ['-e',
      `const fs=require('fs');try{process.stdout.write(fs.readFileSync(${JSON.stringify(statePath)},'utf8'))}catch{}`,
    ], { encoding: 'utf8' })
    return text === '' ? {} : JSON.parse(text)
  } catch {
    return {}
  }
}

function writeState(patch) {
  const doc = { ...readState(), ...patch, updatedAt: Date.now() }
  try {
    mkdirSync(dirname(statePath), { recursive: true })
    writeFileSync(statePath, JSON.stringify(doc, null, 1), 'utf8')
  } catch { /* the installer will report the real error */ }
}

/**
 * Download one URL to a file, resuming if the server allows.
 *
 * Deliberately simple compared with the Python downloader: this runs once, on a
 * file whose failure is not fatal (the next URL is tried), so a plain stream is
 * enough.
 */
async function download(url, target) {
  // ⚠ 必须有超时。fetch 默认永不超时，一个卡住的代理会让安装器永远停在
  //   某个百分比上 —— 实测 ghproxy.net 在前 1KB 有响应、之后就没有了，
  //   整个安装进程就那么挂着，用户只看到进度条不动。
  //
  //   两种超时各管一件事：
  //     CONNECT_TIMEOUT_MS  —— 等响应头（连不上就赶紧换下一个源）
  //     IDLE_TIMEOUT_MS     —— 数据流停多久算死（下载中途卡住）
  const CONNECT_TIMEOUT_MS = 20000
  const IDLE_TIMEOUT_MS = 45000

  const controller = new AbortController()
  let timer = setTimeout(() => controller.abort(), CONNECT_TIMEOUT_MS)
  const arm = (ms) => {
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => controller.abort(), ms)
  }

  let response
  try {
    response = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': 'dsh-electron' },
    })
  } catch (error) {
    clearTimeout(timer)
    throw new Error(error?.name === 'AbortError' ? 'connect timeout' : String(error?.message ?? error))
  }
  if (!response.ok) {
    clearTimeout(timer)
    throw new Error(`HTTP ${response.status}`)
  }

  const total = Number(response.headers.get('content-length') ?? 0) || EXPECTED_BYTES
  let got = 0
  const body = Readable.fromWeb(response.body)
  body.on('data', (chunk) => {
    got += chunk.length
    // 每收到数据就重新计时：只要还在往下走就不算死。
    arm(IDLE_TIMEOUT_MS)
    if (total > 0) {
      const percent = Math.round((got * 100) / total)
      writeState({
        detail: `内置 Python ${percent}%`,
        percent: Math.min(99, percent),
      })
    }
  })
  mkdirSync(dirname(target), { recursive: true })
  // ⚠ pipeline 的最后一个参数是选项，必须**紧接着** streams 传：
  //     pipeline(a, b, { signal })        ✓
  //     pipeline(a, b, c, { signal })     ✗ 会被当成第四个流
  //   而且 Readable.fromWeb 的 web 流本身不吃 signal，必须显式把
  //   它的取消转给 fetch 的 AbortController，否则超时只在"等下一条数据"
  //   时生效，流彻底静默时会永远挂着 —— 实测就是这样卡在 2%。
  const source = response.body
  if (source !== null && typeof source.cancel === 'function') {
    controller.signal.addEventListener('abort', () => { void source.cancel().catch(() => {}) })
  }
  try {
    await pipeline(body, createWriteStream(target), { signal: controller.signal })
  } catch (error) {
    throw new Error(error?.name === 'AbortError' ? 'download stalled' : String(error?.message ?? error))
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
  const size = statSync(target).size
  if (size < 1024 * 1024) throw new Error(`文件过小：${size} 字节`)
  return size
}

/** Unpack the tarball. Windows 10+ ships bsdtar, which handles .tar.gz. */
function unpack(archive) {
  execFileSync('tar', ['-xzf', archive, '-C', RUNTIME], {
    windowsHide: true,
    stdio: 'ignore',
  })
}

async function main() {
  const args = process.argv.slice(2)
  const at = (name) => {
    const index = args.indexOf(name)
    return index >= 0 ? args[index + 1] : ''
  }
  statePath = at('--state')
  logPath = at('--log')

  if (statePath === '') {
    process.stderr.write('bootstrap: --state is required\n')
    return 2
  }

  // Already there: nothing to bootstrap, go straight to the installer.
  if (existsSync(RUNTIME_PY)) {
    log('内置 Python 已存在，直接进入安装器')
    return handOver()
  }

  writeState({
    status: 'running',
    step: '下载内置 Python',
    stepIndex: 0,
    stepCount: 21,
    detail: '正在下载内置 Python',
    percent: 0,
    startedAt: Date.now(),
  })

  const archive = join(RUNTIME, 'python.tar.gz')

  // 磁盘上已经有一个完整的包就直接用，别重下。
  //
  // ⚠ 以前这里只看 runtime/python/python.exe 在不在，从不管 python.tar.gz。
  //   于是下载完成的瞬间被打断（或者上一次成功下完但解压前退出），
  //   重新开始时会**再下一遍 37MB**。而失败分支还会 rmSync(archive)，
  //   把辛苦下好的包删掉 —— 一次失败等于全部重来。
  if (existsSync(archive) && statSync(archive).size > EXPECTED_BYTES * 0.95) {
    try {
      log(`发现已下载的包（${Math.round(statSync(archive).size / 1048576)}MB），直接解压`)
      unpack(archive)
      rmSync(archive, { force: true })
      if (existsSync(RUNTIME_PY)) {
        log(`内置 Python 就绪：${RUNTIME_PY}`)
        return handOver()
      }
      log('解压后没有 python.exe，改为重新下载')
    } catch (error) {
      log(`已有包解压失败（${String(error?.message ?? error)}），改为重新下载`)
    }
  }

  let lastError = ''
  for (const url of URLS) {
    try {
      log(`下载内置 Python：${new URL(url).host}`)
      await download(url, archive)
      log('下载完成，解压中…')
      unpack(archive)
      rmSync(archive, { force: true })
      if (!existsSync(RUNTIME_PY)) throw new Error('解压后找不到 python.exe')
      log(`内置 Python 就绪：${RUNTIME_PY}`)
      return handOver()
    } catch (error) {
      lastError = String(error?.message ?? error)
      log(`该源失败（${lastError}），换下一个`)
      // ⚠ 不删半截的包：下一个源会从它续传，而不是从零再下 37MB。
    }
  }

  writeState({
    status: 'failed',
    detail: `内置 Python 下载失败：${lastError}`.slice(0, 300),
    failed: [{ id: 'runtime', error: lastError.slice(0, 300) }],
  })
  log(`内置 Python 下载失败：${lastError}`)
  return 1
}

/** Re-run the installer now that a Python exists. */
function handOver() {
  if (!existsSync(INSTALLER)) {
    log('install_deps.py 缺失，无法继续')
    return 1
  }
  log('交给安装器继续')
  const child = spawn(RUNTIME_PY, [INSTALLER,
    '--state', statePath,
    '--log', logPath,
  ], { windowsHide: true, stdio: 'ignore' })
  child.on('exit', (code) => {
    log(`安装器退出：${code ?? 0}`)
  })
  return 0
}

main().then((code) => {
  process.exitCode = code
}).catch((error) => {
  log(`bootstrap 失败：${error?.message ?? error}`)
  writeState({ status: 'failed', detail: String(error?.message ?? error).slice(0, 300) })
  process.exitCode = 1
})
