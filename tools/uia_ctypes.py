# -*- coding: utf-8 -*-
"""零依赖的 UIA 读取：只用 ctypes 调 COM。

为什么不 import comtypes / uiautomation：
插件跑在自己的 ocr_env 里，那个环境只有 pillow。为了读结构给用户的虚拟环境
装一堆东西不值得。UIA 是 COM 接口，ctypes 按 vtable 调就能拿到同样的数据。

⚠ 下面的序号是从 UIAutomationCore 的类型库里【实查】出来的，不是猜的。
猜序号会访问到不存在的 vtable 槽，直接 access violation 打死进程
（exit -1073741819），所以每一个都核过：

  IUIAutomation          (前 0/1/2 = QI/AddRef/Release)
      +5   GetRootElement
      +6   ElementFromHandle
     +14   _get_ControlViewWalker

  IUIAutomationElement
     +20   _get_CurrentProcessId
     +21   _get_CurrentControlType
     +23   _get_CurrentName              (BSTR)
     +36   _get_CurrentNativeWindowHandle
     +38   _get_CurrentIsOffscreen
     +43   _get_CurrentBoundingRectangle (RECT)

  IUIAutomationTreeWalker
      +4   GetFirstChildElement
      +6   GetNextSiblingElement

  IUIAutomationElementArray
      +3   _get_Length
      +4   GetElement
"""

import ctypes
from ctypes import wintypes

CLSID_CUIAutomation = "{FF48DBA4-60EF-4201-AA87-54103EEF594E}"
IID_IUIAutomation = "{30CBE57D-D9D0-452A-AB13-7AC5AC4825EE}"

CONTROL_TYPES = {
    50000: "Button", 50001: "Calendar", 50002: "CheckBox", 50003: "ComboBox",
    50004: "Edit", 50005: "Hyperlink", 50006: "Image", 50007: "ListItem",
    50008: "List", 50009: "Menu", 50010: "MenuBar", 50011: "MenuItem",
    50012: "ProgressBar", 50013: "RadioButton", 50014: "ScrollBar",
    50015: "Slider", 50016: "Spinner", 50017: "StatusBar", 50018: "Tab",
    50019: "TabItem", 50020: "Text", 50021: "ToolBar", 50022: "ToolTip",
    50023: "Tree", 50024: "TreeItem", 50025: "Custom", 50026: "Group",
    50027: "Thumb", 50028: "DataGrid", 50029: "DataItem", 50030: "Document",
    50031: "SplitButton", 50032: "Window", 50033: "Pane", 50034: "Header",
    50035: "HeaderItem", 50036: "Table", 50037: "TitleBar", 50038: "Separator",
}

IDX_AUTO_ROOT = 5
IDX_AUTO_FROM_HANDLE = 6
IDX_AUTO_CONTROL_WALKER = 14

IDX_ELEM_PID = 20
IDX_ELEM_CONTROL_TYPE = 21
IDX_ELEM_NAME = 23
IDX_ELEM_HWND = 36
IDX_ELEM_OFFSCREEN = 38
IDX_ELEM_RECT = 43

IDX_WALK_FIRST_CHILD = 4
IDX_WALK_NEXT_SIBLING = 6


class GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", wintypes.DWORD),
        ("Data2", wintypes.WORD),
        ("Data3", wintypes.WORD),
        ("Data4", ctypes.c_ubyte * 8),
    ]


def _guid(text):
    text = text.strip("{}")
    parts = text.split("-")
    g = GUID()
    g.Data1 = int(parts[0], 16)
    g.Data2 = int(parts[1], 16)
    g.Data3 = int(parts[2], 16)
    tail = parts[3] + parts[4]
    for i in range(8):
        g.Data4[i] = int(tail[i * 2:i * 2 + 2], 16)
    return g


class RECT(ctypes.Structure):
    _fields_ = [
        ("left", wintypes.LONG),
        ("top", wintypes.LONG),
        ("right", wintypes.LONG),
        ("bottom", wintypes.LONG),
    ]


def _slot(ptr, index):
    vtable = ctypes.cast(ptr, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
    return vtable[index]


def _release(ptr):
    if not ptr:
        return
    try:
        ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)(_slot(ptr, 2))(ptr)
    except Exception:
        pass


class Element:
    """包一个 IUIAutomationElement 指针。"""

    __slots__ = ("ptr",)

    def __init__(self, ptr):
        self.ptr = ptr

    def release(self):
        _release(self.ptr)
        self.ptr = None

    def rect(self):
        r = RECT()
        fn = ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p,
                                ctypes.POINTER(RECT))(_slot(self.ptr, IDX_ELEM_RECT))
        if fn(self.ptr, ctypes.byref(r)) != 0:
            return None
        w, h = r.right - r.left, r.bottom - r.top
        if w <= 0 or h <= 0:
            return None
        return {"x": int(r.left), "y": int(r.top), "w": int(w), "h": int(h)}

    def _int(self, index):
        out = ctypes.c_int()
        fn = ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p,
                                ctypes.POINTER(ctypes.c_int))(_slot(self.ptr, index))
        return int(out.value) if fn(self.ptr, ctypes.byref(out)) == 0 else None

    def control_type(self):
        ct = self._int(IDX_ELEM_CONTROL_TYPE)
        return CONTROL_TYPES.get(ct, "Custom") if ct is not None else ""

    def offscreen(self):
        v = self._int(IDX_ELEM_OFFSCREEN)
        return bool(v) if v is not None else False

    def process_id(self):
        v = self._int(IDX_ELEM_PID)
        return v if v is not None else 0

    def hwnd(self):
        ptr = ctypes.c_void_p()
        fn = ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p,
                                ctypes.POINTER(ctypes.c_void_p))(
            _slot(self.ptr, IDX_ELEM_HWND))
        return int(ptr.value) if fn(self.ptr, ctypes.byref(ptr)) == 0 and ptr.value else 0

    def name(self):
        bstr = ctypes.c_void_p()
        fn = ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p,
                                ctypes.POINTER(ctypes.c_void_p))(
            _slot(self.ptr, IDX_ELEM_NAME))
        if fn(self.ptr, ctypes.byref(bstr)) != 0 or not bstr.value:
            return ""
        try:
            text = ctypes.wstring_at(bstr.value)
        except Exception:
            text = ""
        try:
            ctypes.windll.oleaut32.SysFreeString(bstr)
        except Exception:
            pass
        return text or ""


class Walker:
    """IUIAutomationTreeWalker。"""

    __slots__ = ("ptr",)

    def __init__(self, ptr):
        self.ptr = ptr

    def first_child(self, element):
        out = ctypes.c_void_p()
        fn = ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p, ctypes.c_void_p,
                                ctypes.POINTER(ctypes.c_void_p))(
            _slot(self.ptr, IDX_WALK_FIRST_CHILD))
        if fn(self.ptr, element.ptr, ctypes.byref(out)) != 0 or not out.value:
            return None
        return Element(out)

    def next_sibling(self, element):
        out = ctypes.c_void_p()
        fn = ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p, ctypes.c_void_p,
                                ctypes.POINTER(ctypes.c_void_p))(
            _slot(self.ptr, IDX_WALK_NEXT_SIBLING))
        if fn(self.ptr, element.ptr, ctypes.byref(out)) != 0 or not out.value:
            return None
        return Element(out)

    def children(self, element):
        """一次取完直接子节点。"""
        result = []
        child = self.first_child(element)
        guard = 0
        while child is not None and guard < 50000:
            result.append(child)
            child = self.next_sibling(child)
            guard += 1
        return result


class Automation:
    """一个 IUIAutomation 实例 + ControlViewWalker。"""

    def __init__(self):
        # DPI 感知必须在这里做：UIA 返回的矩形是按进程 DPI 感知级别折算过的。
        # 进程若不是 per-monitor aware，读到的就是被压缩后的逻辑坐标
        # （1920 的屏读成 1536），而截图和画笔用物理像素 —— 差一个缩放比。
        ensure_dpi_aware()
        ole32 = ctypes.windll.ole32
        ole32.CoInitializeEx(None, 2)  # COINIT_APARTMENTTHREADED
        clsid = _guid(CLSID_CUIAutomation)
        iid = _guid(IID_IUIAutomation)
        ptr = ctypes.c_void_p()
        hr = ole32.CoCreateInstance(ctypes.byref(clsid), None, 1,
                                    ctypes.byref(iid), ctypes.byref(ptr))
        if hr != 0 or not ptr.value:
            raise RuntimeError("无法创建 UIAutomation（HRESULT=0x%08X）" % (hr & 0xFFFFFFFF))
        self._ptr = ptr
        self._root = None
        self._walker = None

    def close(self):
        if self._root is not None:
            self._root.release()
            self._root = None
        if self._walker is not None:
            _release(self._walker.ptr)
            self._walker = None
        if self._ptr is not None:
            _release(self._ptr)
            self._ptr = None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def root(self):
        if self._root is not None:
            return self._root
        out = ctypes.c_void_p()
        fn = ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p,
                                ctypes.POINTER(ctypes.c_void_p))(
            _slot(self._ptr, IDX_AUTO_ROOT))
        if fn(self._ptr, ctypes.byref(out)) != 0 or not out.value:
            raise RuntimeError("无法读取桌面根元素")
        self._root = Element(out)
        return self._root

    def from_handle(self, hwnd):
        out = ctypes.c_void_p()
        fn = ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p, wintypes.HWND,
                                ctypes.POINTER(ctypes.c_void_p))(
            _slot(self._ptr, IDX_AUTO_FROM_HANDLE))
        if fn(self._ptr, wintypes.HWND(int(hwnd)), ctypes.byref(out)) != 0 or not out.value:
            return None
        return Element(out)

    def walker(self):
        if self._walker is not None:
            return self._walker
        out = ctypes.c_void_p()
        fn = ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p,
                                ctypes.POINTER(ctypes.c_void_p))(
            _slot(self._ptr, IDX_AUTO_CONTROL_WALKER))
        if fn(self._ptr, ctypes.byref(out)) != 0 or not out.value:
            raise RuntimeError("无法取得 ControlViewWalker")
        self._walker = Walker(out)
        return self._walker


def ensure_dpi_aware():
    """让本进程按物理像素读坐标。

    UIA 返回的矩形受进程 DPI 感知级别影响：不声明感知时，系统按缩放比把
    坐标压过（1920 的屏读成 1536）。截图和桌面画笔用的都是物理像素，
    两者差一个倍数，框就会整体偏移、大小也不对。
    """
    global _DPI_DONE
    if _DPI_DONE:
        return
    _DPI_DONE = True
    try:
        # 2 = PROCESS_PER_MONITOR_DPI_AWARE
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
        return
    except Exception:
        pass
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass


_DPI_DONE = False


def process_name(pid):
    import os
    if not pid:
        return ""
    try:
        from ctypes import wintypes as wt
        k32 = ctypes.windll.kernel32
        h = k32.OpenProcess(0x1000, False, int(pid))
        if not h:
            return ""
        try:
            buf = ctypes.create_unicode_buffer(1024)
            size = wt.DWORD(1024)
            if k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
                return os.path.basename(buf.value)
            return ""
        finally:
            k32.CloseHandle(h)
    except Exception:
        return ""
