"""在鲸鱼身上右键，把弹出的菜单拍下来。

为什么要这个：菜单是独立窗口，capturePage 只能拍到单个窗口内部，
拍不到「菜单相对屏幕的位置对不对」。只有真实桌面抓屏才能同时看到
鲸鱼、菜单、以及菜单有没有压住鲸鱼。
"""
import ctypes
import subprocess
import sys
import time
from ctypes import wintypes

from PIL import ImageGrab

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    ctypes.windll.user32.SetProcessDPIAware()

user32 = ctypes.windll.user32
WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)


def windows_of(title):
    hits = []

    def cb(hwnd, _):
        if not user32.IsWindowVisible(hwnd):
            return True
        sb = ctypes.create_unicode_buffer(200)
        user32.GetWindowTextW(hwnd, sb, 200)
        if sb.value == title:
            r = wintypes.RECT()
            user32.GetWindowRect(hwnd, ctypes.byref(r))
            hits.append((hwnd, r.left, r.top, r.right - r.left, r.bottom - r.top))
        return True

    user32.EnumWindows(WNDENUMPROC(cb), 0)
    return hits


def main():
    tag = sys.argv[1] if len(sys.argv) > 1 else "menu"

    whale = windows_of("whale transparent test")
    if not whale:
        print("no whale window")
        return 1
    hwnd, wx, wy, ww, wh = whale[0]
    print(f"whale at ({wx},{wy}) {ww}x{wh}")

    # 右键点在鲸鱼正中
    cx = wx + ww // 2
    cy = wy + wh // 2
    user32.SetCursorPos(cx, cy)
    time.sleep(0.5)
    # 右键按下+抬起
    user32.mouse_event(0x0008, 0, 0, 0, 0)
    time.sleep(0.05)
    user32.mouse_event(0x0010, 0, 0, 0, 0)
    time.sleep(0.9)

    menu = windows_of("whale-pet-menu")
    print(f"menu windows: {menu}")

    # 截一块包含鲸鱼和菜单的区域
    x0 = min(wx, menu[0][1]) - 40 if menu else wx - 40
    y0 = min(wy, menu[0][2]) - 40 if menu else wy - 40
    x1 = max(wx + ww, (menu[0][1] + menu[0][3]) if menu else wx + ww) + 40
    y1 = max(wy + wh, (menu[0][2] + menu[0][4]) if menu else wy + wh) + 40
    sw, sh = user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)
    x0, y0 = max(0, x0), max(0, y0)
    x1, y1 = min(sw, x1), min(sh, y1)

    img = ImageGrab.grab(bbox=(x0, y0, x1, y1), all_screens=True)
    out = f"shots/{tag}.png"
    img.save(out, "PNG")
    print(f"saved {out} {img.size}")

    if menu:
        mx, my, mw, mh = menu[0][1], menu[0][2], menu[0][3], menu[0][4]
        # 菜单是否盖住锚点（右键点）
        covered = mx <= cx < mx + mw and my <= cy < my + mh
        print(f"menu at ({mx},{my}) {mw}x{mh}  covers anchor({cx},{cy}): {covered}")
        print(f"menu offscreen: left={mx < 0} top={my < 0} right={mx + mw > sw} bottom={my + mh > sh}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
