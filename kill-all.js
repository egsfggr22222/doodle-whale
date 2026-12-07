/**
 * kill-all.js —— 插件卸载/关闭时的进程大扫除。
 *
 * 背景（用户实测的痛点）：
 *   插件起的进程散在三个进程里（Electron 主进程起 tray/board，DSH 宿主起
 *   island/capture/annotate）。各模块只按自己的句柄去关，句柄一丢就残留，
 *   结果用户连插件目录都删不掉。
 *
 * ⚠⚠ 关键教训（踩过坑）：
 *   绝不能按「命令行含插件路径」来匹配进程 —— DSH 自己、查询命令、甚至
 *   当前这条 PowerShell 的命令行里都可能含插件路径，那样会杀到宿主/自己。
 *
 *   正确做法：只认「可执行文件路径」（ExecutablePath）在插件目录内的
 *   python.exe / pythonw.exe / electron.exe。这些进程的可执行文件就在
 *   runtime/python/ 和 runtime/electron/ 里，路径精确匹配，绝不误伤。
 *
 * 只在卸载/关闭时调用，不影响正常运行。
 */

import { execFileSync } from 'node:child_process'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN = dirname(fileURLToPath(import.meta.url))
// 这两个可执行文件必须落在插件目录内才算"我们的进程"。
const OWNED_EXE_DIRS = [
  (PLUGIN + '\\runtime\\python\\').toLowerCase(),
  (PLUGIN + '\\runtime\\venv\\scripts\\').toLowerCase(),
  (PLUGIN + '\\runtime\\electron\\').toLowerCase(),
]

/** ExecutablePath 是否落在插件自己的 runtime 里。 */
function isOwnedExe(exePath) {
  if (typeof exePath !== 'string') return false
  const p = exePath.toLowerCase()
  return OWNED_EXE_DIRS.some((d) => p.startsWith(d))
}

/** 扫出可执行文件在插件 runtime 内的 python / electron 进程 PID。 */
function findOwnedPids() {
  const out = []
  try {
    // 用 wmic 拿 ProcessId + ExecutablePath（不是 CommandLine！）
    const text = execFileSync('wmic', [
      'process', 'where',
      "(name='python.exe' or name='pythonw.exe' or name='electron.exe')",
      'get', 'ProcessId,ExecutablePath', '/format:list',
    ], {
      encoding: 'utf8', windowsHide: true, timeout: 15000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let exe = ''
    for (const raw of String(text).split(/\r?\n/)) {
      const line = raw.trim()
      if (line === '') continue
      if (line.startsWith('ExecutablePath=')) { exe = line.slice(15); continue }
      if (!line.startsWith('ProcessId=')) continue
      const pid = Number.parseInt(line.slice(10), 10)
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && isOwnedExe(exe)) {
        out.push(pid)
      }
      exe = ''
    }
  } catch { /* wmic 不可用就算了 —— 各模块自己的 stop 仍会跑 */ }
  return out
}

/**
 * 强杀所有属于本插件的进程（含进程树）。
 * @returns {number} 杀掉的进程数。
 */
export function killAllOwnedProcesses() {
  const pids = findOwnedPids()
  let killed = 0
  for (const pid of pids) {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true, timeout: 15000,
        stdio: 'ignore',
      })
      killed += 1
    } catch {
      // 进程可能已经退了；或没权限。尽力而为。
    }
  }
  return killed
}
