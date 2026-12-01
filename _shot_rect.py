"""截指定矩形（物理像素），用于拍透明窗的真实画面。

用法: python _shot_rect.py x y w h out.png
"""
import ctypes
import sys

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    ctypes.windll.user32.SetProcessDPIAware()

from PIL import ImageGrab  # noqa: E402

x, y, w, h, out = int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]), sys.argv[5]

# Electron 的 getPosition/getSize 是 DIP，抓屏要物理像素 —— 125% 缩放要放大
scale = 1.25
try:
    dpi = ctypes.windll.user32.GetDpiForSystem()
    scale = dpi / 96.0
except Exception:
    pass

px = int(round(x * scale))
py = int(round(y * scale))
pw = int(round(w * scale))
ph = int(round(h * scale))

img = ImageGrab.grab(bbox=(px, py, px + pw, py + ph), all_screens=True)
img.save(out, "PNG")
print(f"saved {out} {img.size}")
