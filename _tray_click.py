
import ctypes, ctypes.wintypes as wt, time
u = ctypes.windll.user32
u.FindWindowW.restype = wt.HWND
hwnd = u.FindWindowW("WhalePetTrayWindow", "whale-pet-tray")
print("hwnd", hwnd)
if hwnd:
    # TRAY_CALLBACK = 0x400+20，lParam 低字 = WM_LBUTTONUP(0x0202)
    u.PostMessageW(hwnd, 0x414, 0, 0x0202)
    print("posted")
