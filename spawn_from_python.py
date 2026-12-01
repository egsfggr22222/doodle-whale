"""模拟插件拉起 Electron 的那条路径：Python 用 Popen 起 electron.exe。

验证两件事：
  1. 从 Python 子进程起 Electron，窗口能正常出来（不是 RUN_AS_NODE 降级）；
  2. 窗口在桌面上是真透明的，鲸鱼 3D 真的画出来了。

关键坑：如果父进程环境里带 ELECTRON_RUN_AS_NODE=1，electron.exe 会退化成
纯 Node 解释器，require('electron') 拿到的是路径字符串而不是 app —— 报的错是
"Cannot read properties of undefined (reading 'whenReady')"。所以拉起前必须
把它从环境里剔掉。
"""
import os
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).parent
ELECTRON = HERE / "node_modules" / "electron" / "dist" / "electron.exe"

env = os.environ.copy()
env.pop("ELECTRON_RUN_AS_NODE", None)  # ← 必须
env["ELECTRON_ENABLE_LOGGING"] = "1"

print("ELECTRON_RUN_AS_NODE in parent env:", "ELECTRON_RUN_AS_NODE" in os.environ)
print("launching", ELECTRON)

proc = subprocess.Popen(
    [str(ELECTRON), ".", "--pin"],
    cwd=str(HERE),
    env=env,
    stdout=subprocess.PIPE,
    stderr=subprocess.STDOUT,
    text=True,
    encoding="utf-8",
    errors="replace",
)
print("pid =", proc.pid)
time.sleep(7)

alive = proc.poll() is None
print("still alive:", alive)

# 用 DPI 感知的抓屏脚本核对
r = subprocess.run(
    [sys.executable, str(HERE / "grab_desktop.py"), str(HERE / "shots" / "python-spawned.png")],
    cwd=str(HERE), capture_output=True, text=True, encoding="utf-8", errors="replace",
)
print(r.stdout)
if r.returncode != 0:
    print("grab stderr:", r.stderr)

proc.terminate()
try:
    out, _ = proc.communicate(timeout=5)
except subprocess.TimeoutExpired:
    proc.kill()
    out, _ = proc.communicate()
print("--- electron output (first 20 lines) ---")
for line in (out or "").splitlines()[:20]:
    print(line)

sys.exit(0 if alive and r.returncode == 0 else 1)
