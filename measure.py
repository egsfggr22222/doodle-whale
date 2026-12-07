"""常驻测量：起 Electron，量内存 / CPU / 帧率，再关。

为什么要这个：3D 桌宠的问题往往不是「能不能画」，而是「画了之后一直跑
会不会吃满 CPU」。这台机器是核显（Intel Iris Xe），WebGL 走 D3D11，
和 pywebview 的 WebView2 是同一块 GPU，但合成路径不同。
"""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).parent
ELECTRON = HERE / "node_modules" / "electron" / "dist" / "electron.exe"

env = os.environ.copy()
env.pop("ELECTRON_RUN_AS_NODE", None)

proc = subprocess.Popen(
    [str(ELECTRON), ".", "--pin"],
    cwd=str(HERE), env=env,
    stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
    text=True, encoding="utf-8", errors="replace",
)


def ps(cmd):
    r = subprocess.run(["powershell", "-NoProfile", "-Command", cmd],
                       capture_output=True, text=True, timeout=30)
    return r.stdout.strip()


def mem_cpu():
    out = ps(
        "$p = Get-Process electron -ErrorAction SilentlyContinue;"
        "if (-not $p) { 'none' } else {"
        "  $m = ($p | Measure-Object WorkingSet64 -Sum).Sum;"
        "  $c = ($p | Measure-Object CPU -Sum).Sum;"
        "  $n = $p.Count;"
        "  '{0}|{1}|{2}' -f $n, [math]::Round($m/1MB,1), [math]::Round($c,2) }"
    )
    return out


print("waiting for startup ...")
time.sleep(8)
print("t0 :", mem_cpu())

# 稳定后再采样两次 CPU 增量，算平均占用
s1 = time.time()
c1 = float(mem_cpu().split("|")[2])
time.sleep(10)
c2 = float(mem_cpu().split("|")[2])
s2 = time.time()
n, mb, _ = mem_cpu().split("|")

cores = int(ps("(Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors"))
cpu_pct = (c2 - c1) / (s2 - s1) / cores * 100

print(f"processes={n} mem={mb}MB cpu={cpu_pct:.1f}% (logical cores={cores})")

# 让渲染进程报一次 fps
proc.terminate()
try:
    out, _ = proc.communicate(timeout=8)
except subprocess.TimeoutExpired:
    proc.kill()
    out, _ = proc.communicate()

fps_lines = [l for l in (out or "").splitlines() if "fps" in l.lower() or "zoom" in l.lower()]
print("--- renderer fps lines ---")
for l in fps_lines[-5:]:
    print(l)

result = {"processes": int(n), "mem_mb": float(mb), "cpu_pct": round(cpu_pct, 1), "cores": cores}
print("RESULT " + json.dumps(result))
