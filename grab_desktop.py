"""桌面临场验证：Electron 窗口在真实桌面上是不是真透明。

capturePage 拍到的是页面内容，透明会被合成为白底 —— 那不能说明窗口透明。
这里用真实屏幕抓取。

⚠ DPI：这台机器缩放 125%。python 进程默认不声明 DPI 感知时，GetWindowRect
返回的是被虚拟化过的 DIP 坐标，而 ImageGrab.grab(all_screens=True) 拿的是
物理像素 —— 两者一混，抓到的框就会偏，实测偏了 200 多像素。
所以开头必须先 SetProcessDpiAwareness(2)，让两边都用物理像素。
"""
import ctypes
import subprocess
import sys
from ctypes import wintypes

from PIL import ImageGrab

# 必须在任何窗口/截图 API 之前调用
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)  # PER_MONITOR_AWARE
except Exception:
    ctypes.windll.user32.SetProcessDPIAware()

user32 = ctypes.windll.user32
WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)


def electron_windows():
    hits = []

    def cb(hwnd, _):
        if not user32.IsWindowVisible(hwnd):
            return True
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        rect = wintypes.RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(rect))
        w = rect.right - rect.left
        h = rect.bottom - rect.top
        if w < 50 or h < 50:
            return True
        hits.append((hwnd, int(pid.value), rect.left, rect.top, w, h))
        return True

    user32.EnumWindows(WNDENUMPROC(cb), 0)

    out = []
    for hwnd, pid, x, y, w, h in hits:
        try:
            name = subprocess.run(
                ["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"],
                capture_output=True, text=True, timeout=5,
            ).stdout
        except Exception:
            continue
        if "electron.exe" in name.lower():
            out.append((hwnd, pid, x, y, w, h))
    return out


def main():
    wins = electron_windows()
    if not wins:
        print("no electron window")
        return 1
    for hwnd, pid, x, y, w, h in wins:
        print(f"window {w}x{h} at ({x},{y}) pid={pid} hwnd={hwnd}")

    hwnd, pid, x, y, w, h = min(wins, key=lambda t: t[4] * t[5])
    print(f"picked {w}x{h} at ({x},{y})")

    # 桌宠自己会游动，位置每帧都变。抓屏时它可能已经跑到屏幕外一半，
    # 直接按窗口矩形抓会抓到屏幕外的黑边。所以夹到屏幕范围内再抓。
    sw, sh = user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)
    x0 = max(0, x)
    y0 = max(0, y)
    x1 = min(sw, x + w)
    y1 = min(sh, y + h)
    print(f"clip to screen: ({x0},{y0})-({x1},{y1}) screen={sw}x{sh}")

    out = sys.argv[1] if len(sys.argv) > 1 else "shots/desktop-live.png"
    img = ImageGrab.grab(bbox=(x0, y0, x1, y1), all_screens=True)
    img.save(out, "PNG")
    print(f"saved {out} {img.size}")

    rgba = img.convert("RGBA")
    px = rgba.load()
    iw, ih = rgba.size
    corners = {
        "TL": px[1, 1],
        "TR": px[iw - 2, 1],
        "BL": px[1, ih - 2],
        "BR": px[iw - 2, ih - 2],
    }
    center = px[iw // 2, ih // 2]

    # 鲸鱼身上的蓝：判断「画了东西」而不只是「窗口在」
    blues = 0
    total = 0
    for yy in range(0, ih, 4):
        for xx in range(0, iw, 4):
            r, g, b, _a = px[xx, yy]
            total += 1
            if b > 150 and b > r + 60 and b > g + 40:
                blues += 1

    print("corners:", corners)
    print("center :", center)
    print(f"blue pixels: {blues}/{total} ({100.0 * blues / total:.1f}%)")
    print("VERDICT:", "transparent + 3D drawn" if blues > total * 0.02 else "NO 3D CONTENT")
    return 0


if __name__ == "__main__":
    sys.exit(main())
