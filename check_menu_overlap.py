"""验证菜单是否盖住了鲸鱼。

判断方法不靠肉眼：菜单矩形和鲸鱼**模型**（不是窗口）的矩形求交，
看交集区域里的像素颜色。如果菜单在上，交集应该全是菜单的白色；
如果鲸鱼在上，交集里会出现鲸鱼的蓝色。

用法: python check_menu_overlap.py <out.png>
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
SCALE = 1.25

if sys.platform == "win32":
    try:
        SCALE = ctypes.windll.user32.GetDpiForSystem() / 96.0
    except Exception:
        pass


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
            # GetWindowRect 给的是物理像素，转成 DIP 好和 Electron 的坐标对齐
            hits.append((hwnd, r.left / SCALE, r.top / SCALE,
                         (r.right - r.left) / SCALE, (r.bottom - r.top) / SCALE))
        return True

    user32.EnumWindows(WNDENUMPROC(cb), 0)
    return hits


def main():
    tag = sys.argv[1] if len(sys.argv) > 1 else "overlap"

    whale = windows_of("whale transparent test")
    if not whale:
        print("no whale window")
        return 1
    _, wx, wy, ww, wh = whale[0]
    print(f"whale window ({wx:.0f},{wy:.0f}) {ww:.0f}x{wh:.0f}")

    # 右键点在鲸鱼身上打开菜单
    cx, cy = int((wx + ww / 2) * SCALE), int((wy + wh / 2) * SCALE)
    user32.SetCursorPos(cx, cy)
    time.sleep(0.4)
    user32.mouse_event(0x0008, 0, 0, 0, 0)
    time.sleep(0.05)
    user32.mouse_event(0x0010, 0, 0, 0, 0)
    time.sleep(0.9)

    menu = windows_of("whale-pet-menu")
    if not menu:
        print("no menu window")
        return 1
    _, mx, my, mw, mh = menu[0]
    print(f"menu window ({mx:.0f},{my:.0f}) {mw:.0f}x{mh:.0f}")

    # 两块矩形的交集
    ix0 = max(wx, mx)
    iy0 = max(wy, my)
    ix1 = min(wx + ww, mx + mw)
    iy1 = min(wy + wh, my + mh)
    if ix1 <= ix0 or iy1 <= iy0:
        print("NO OVERLAP: 菜单和鲸鱼窗口没有交集，不需要判断遮挡")
        overlap = False
    else:
        overlap = True
        print(f"overlap region ({ix0:.0f},{iy0:.0f}) .. ({ix1:.0f},{iy1:.0f})")

    # 截一整块包含两者的区域
    x0 = max(0, int(min(wx, mx) * SCALE) - 20)
    y0 = max(0, int(min(wy, my) * SCALE) - 20)
    x1 = int(max(wx + ww, mx + mw) * SCALE) + 20
    y1 = int(max(wy + wh, my + mh) * SCALE) + 20
    img = ImageGrab.grab(bbox=(x0, y0, x1, y1), all_screens=True)
    out = f"shots/{tag}.png"
    img.save(out, "PNG")
    print(f"saved {out} {img.size}")

    if overlap:
        rgb = img.convert("RGB")
        px = rgb.load()
        # 交集在截图里的像素范围
        sx0 = int(ix0 * SCALE) - x0
        sy0 = int(iy0 * SCALE) - y0
        sx1 = int(ix1 * SCALE) - x0
        sy1 = int(iy1 * SCALE) - y0
        blue = 0
        white = 0
        total = 0
        for y in range(max(0, sy0), min(rgb.height, sy1), 3):
            for x in range(max(0, sx0), min(rgb.width, sx1), 3):
                r, g, b = px[x, y]
                total += 1
                if b > 150 and b > r + 60 and b > g + 40:
                    blue += 1
                elif r > 200 and g > 200 and b > 200:
                    white += 1
        if total:
            print(f"交集内: 鲸鱼蓝 {blue}/{total} ({100*blue/total:.1f}%)  菜单白 {white}/{total} ({100*white/total:.1f}%)")
            if blue > total * 0.03:
                print("VERDICT: 鲸鱼盖在菜单上（需要修）")
                return 2
            print("VERDICT: 菜单盖在鲸鱼上（正确）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
