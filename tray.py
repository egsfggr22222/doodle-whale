"""托盘图标 —— 从插件 ball/deskpet.py 原样移植（Win32 Shell_NotifyIconW）。

为什么不用 .NET 的 NotifyIcon（原版注释里写过，这里保留同样的理由）：
它的 MouseClick 只能靠真鼠标点才触发，没法用 PostMessage 验证 ——
点了没反应也查不出来。Win32 这条路点击就是一条消息，测试时直接
PostMessage 就能验。

窗口：0x0、弹出式、不进任务栏，自己跑一个消息循环（独立线程）。
约定：WM_USER+20 的 lParam 低字 = 鼠标事件。

用法：主进程（Node）起这个脚本，脚本通过 stdout 回报事件，
      Node 收到一行就执行对应动作。
      tray_toggle    —— 左键点图标（显示/隐藏）
      tray_clear     —— 右键菜单里的「一键清除画板」
"""
import ctypes
import os
import sys
import threading
from ctypes import wintypes

# ---------------------------------------------------------------- Win32 声明

user32 = ctypes.windll.user32
shell32 = ctypes.windll.shell32
kernel32 = ctypes.windll.kernel32

WM_USER = 0x400
WM_CONTEXTMENU = 0x007B
NIN_SELECT = 0x400
WM_LBUTTONUP = 0x0202
WM_RBUTTONUP = 0x0205

NIM_ADD = 0
NIM_MODIFY = 1
NIM_DELETE = 2
NIF_MESSAGE = 0x1
NIF_ICON = 0x2
NIF_TIP = 0x4
NIF_SHOWTIP = 0x80
IMAGE_ICON = 1
LR_LOADFROMFILE = 0x10
MF_STRING = 0
TPM_RETURNCMD = 0x100
TPM_RIGHTBUTTON = 0x2

ID_TRAY_TOGGLE = 1
ID_TRAY_CLEAR = 3

TRAY_CALLBACK = WM_USER + 20

WS_EX_TOOLWINDOW_ = 0x00000080
WS_POPUP_ = 0x80000000

TRAY_CLASS = "WhalePetTrayWindow"


class NOTIFYICONDATA(ctypes.Structure):
    _fields_ = [
        ("cbSize", wintypes.DWORD),
        ("hWnd", wintypes.HWND),
        ("uID", wintypes.UINT),
        ("uFlags", wintypes.UINT),
        ("uCallbackMessage", wintypes.UINT),
        ("hIcon", wintypes.HICON),
        ("szTip", wintypes.WCHAR * 128),
        ("dwState", wintypes.DWORD),
        ("dwStateMask", wintypes.DWORD),
        ("szInfo", wintypes.WCHAR * 256),
        ("uVersion", wintypes.UINT),
        ("szInfoTitle", wintypes.WCHAR * 64),
        ("dwInfoFlags", wintypes.DWORD),
        ("guidItem", wintypes.BYTE * 16),
        ("hBalloonIcon", wintypes.HICON),
    ]


class WNDCLASSW(ctypes.Structure):
    _fields_ = [
        ("style", wintypes.UINT),
        ("lpfnWndProc", ctypes.c_void_p),
        ("cbClsExtra", ctypes.c_int),
        ("cbWndExtra", ctypes.c_int),
        ("hInstance", wintypes.HINSTANCE),
        ("hIcon", wintypes.HICON),
        ("hCursor", wintypes.HANDLE),
        ("hbrBackground", wintypes.HBRUSH),
        ("lpszMenuName", wintypes.LPCWSTR),
        ("lpszClassName", wintypes.LPCWSTR),
    ]


WNDPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t,
                             wintypes.HWND, wintypes.UINT,
                             wintypes.WPARAM, wintypes.LPARAM)

shell32.Shell_NotifyIconW.argtypes = [wintypes.DWORD,
                                      ctypes.POINTER(NOTIFYICONDATA)]
shell32.Shell_NotifyIconW.restype = wintypes.BOOL
user32.LoadImageW.argtypes = [wintypes.HINSTANCE, wintypes.LPCWSTR,
                              wintypes.UINT, ctypes.c_int, ctypes.c_int,
                              wintypes.UINT]
user32.LoadImageW.restype = wintypes.HANDLE
user32.LoadIconW.argtypes = [wintypes.HINSTANCE, ctypes.c_void_p]
user32.LoadIconW.restype = wintypes.HANDLE
user32.CreatePopupMenu.restype = wintypes.HMENU
user32.AppendMenuW.argtypes = [wintypes.HMENU, wintypes.UINT,
                               wintypes.UINT, wintypes.LPWSTR]
user32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
user32.TrackPopupMenu.restype = ctypes.c_int

TRAY_STATE = {"hwnd": None, "added": False}
HERE = os.path.dirname(os.path.abspath(__file__))


def emit(word):
    """往 stdout 写一行事件，Node 那边读。必须 flush，否则会卡在缓冲区。"""
    sys.stdout.write(word + "\n")
    sys.stdout.flush()


def tray_icon():
    """托盘图标：优先 whale.ico，否则退回系统图标。"""
    for folder in (HERE, os.path.dirname(HERE)):
        for name in ("whale.ico", "whale-pet.ico"):
            path = os.path.join(folder, name)
            if os.path.isfile(path):
                for size in (0, 32, 16):
                    handle = user32.LoadImageW(None, path, IMAGE_ICON,
                                               size, size, LR_LOADFROMFILE)
                    if handle:
                        return handle
    return user32.LoadIconW(None, ctypes.c_void_p(32512))  # IDI_APPLICATION


def tray_add(hwnd):
    if TRAY_STATE["added"] or not hwnd:
        return False
    nid = NOTIFYICONDATA()
    nid.cbSize = ctypes.sizeof(NOTIFYICONDATA)
    nid.hWnd = hwnd
    nid.uID = 1
    nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_SHOWTIP
    nid.uCallbackMessage = TRAY_CALLBACK
    nid.hIcon = tray_icon()
    nid.szTip = "鲸鲸（点一下显示 / 隐藏）"
    ok = shell32.Shell_NotifyIconW(NIM_ADD, ctypes.byref(nid))
    if ok:
        nid.uVersion = 4
        shell32.Shell_NotifyIconW(NIM_MODIFY, ctypes.byref(nid))
        TRAY_STATE["added"] = True
        emit("tray_ready")
    else:
        emit("tray_failed")
    return bool(ok)


def tray_menu(hwnd):
    """右键菜单：显示/隐藏、一键清除。

    没有「退出」：它和「隐藏」只差一步，误点就把鲸鱼和画板断了联系。
    """
    menu = user32.CreatePopupMenu()
    user32.AppendMenuW(menu, MF_STRING, ID_TRAY_TOGGLE, "显示 / 隐藏鲸鱼")
    user32.AppendMenuW(menu, MF_STRING, ID_TRAY_CLEAR, "一键清除画板")
    pos = wintypes.POINT()
    user32.GetCursorPos(ctypes.byref(pos))
    user32.SetForegroundWindow(hwnd)
    cmd = 0
    try:
        cmd = user32.TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON,
                                    pos.x, pos.y, 0, hwnd, None)
    finally:
        # ⚠ 这里必须传 0 而不是 None：LPARAM 是整数类型，None 会让 ctypes
        #   抛 "argument 4: TypeError: wrong type"，异常一路冒出去，
        #   后面的菜单命令就整段跳过了（原版实测：点 show 没反应）。
        user32.PostMessageW(hwnd, 0, 0, 0)
        user32.DestroyMenu(menu)

    if cmd == ID_TRAY_TOGGLE:
        emit("tray_toggle")
    elif cmd == ID_TRAY_CLEAR:
        emit("tray_clear")


def tray_proc(hwnd, msg, wparam, lparam):
    """托盘窗口消息：左键切换显示，右键弹菜单。"""
    try:
        if msg == TRAY_CALLBACK:
            event = int(lparam) & 0xFFFF
            if event in (WM_LBUTTONUP, NIN_SELECT & 0xFFFF):
                emit("tray_toggle")
                return 0
            if event in (WM_RBUTTONUP, WM_CONTEXTMENU):
                tray_menu(hwnd)
                return 0
        if msg == 0x0010:      # WM_CLOSE
            return 0
        if msg == 0x0002:      # WM_DESTROY
            user32.PostQuitMessage(0)
            return 0
    except Exception as exc:
        sys.stderr.write("[tray] proc failed: %s\n" % exc)
        sys.stderr.flush()
    return user32.DefWindowProcW(hwnd, msg, wparam, lparam)


TRAY_PROC = WNDPROC(tray_proc)


def main():
    try:
        hinst = kernel32.GetModuleHandleW(None)
        wc = WNDCLASSW()
        wc.style = 0
        wc.lpfnWndProc = ctypes.cast(TRAY_PROC, ctypes.c_void_p)
        wc.cbClsExtra = 0
        wc.cbWndExtra = 0
        wc.hInstance = hinst
        wc.hIcon = tray_icon()
        wc.hCursor = None
        wc.hbrBackground = None
        wc.lpszMenuName = None
        wc.lpszClassName = TRAY_CLASS

        atom = user32.RegisterClassW(ctypes.byref(wc))
        if not atom and ctypes.get_last_error() != 1410:  # 1410 = already exists
            emit("tray_class_failed")
            return 1

        hwnd = user32.CreateWindowExW(
            WS_EX_TOOLWINDOW_, TRAY_CLASS, "whale-pet-tray",
            WS_POPUP_, 0, 0, 0, 0, None, None, hinst, None)
        if not hwnd:
            emit("tray_window_failed")
            return 1

        TRAY_STATE["hwnd"] = hwnd
        if not tray_add(hwnd):
            return 1

        msg = wintypes.MSG()
        while True:
            ret = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
            if ret <= 0:
                break
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))
        return 0
    except Exception as exc:
        emit("tray_error " + str(exc))
        return 1


if __name__ == "__main__":
    sys.exit(main())
