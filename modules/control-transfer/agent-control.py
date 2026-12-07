# -*- coding: utf-8 -*-
"""
agent-control.py —— Agent 操控计算机的工具 + 守门人（无驱动版）

放在操控转移模块目录里，用操控转移自己的 python（runtime/python/python.exe）跑，
不编译成 exe，不下载任何依赖，只用 ctypes 调 Windows 系统 API。

它是「系统光标 / 键盘注入」的唯一入口 —— 不走物理鼠标、不碰 Interception 驱动：
  · 鼠标：SetCursorPos + SendInput（MOUSEEVENTF_*）
  · 键盘：SendInput（虚拟键码 / Unicode 文本）
走的是系统输入队列，是系统级注入事件（LLKHF_INJECTED），驱动看不见也拦不住。

守门逻辑（状态以 AIControl.exe 进程为准）：
  · AIControl 在跑  = 用户进入操控转移 -> state=control-transfer, gate=running，放行指令
  · AIControl 不在  = 用户退出操控转移 -> state=user, gate=cut，立即中断一切指令
     （“操控夺回”：用户一退出，通道立刻切断，AI 再发指令一律 403）

对外 HTTP（127.0.0.1 随机端口，写进 agent-control-gate.json）：
  GET  /status              查状态
  POST /mouse               {"action": move|click|right|middle|double|drag|wheel|down|up, ...}
  POST /key                 {"vk": 13} 或 {"vks":[17,65]} 或 {"text":"中文"}
  POST /stop                 硬切断（=用户夺回）
"""
import ctypes
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

# ---------- 路径 ----------
HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.dirname(os.path.dirname(HERE))  # modules/control-transfer -> 插件根
STATE_DIR = os.path.join(
    os.environ.get('DSH_HOME') or os.path.join(os.path.expanduser('~'), '.dsh'),
    'whale-pencil',
)
STATE_FILE = os.path.join(STATE_DIR, 'agent-control-state.json')
GATE_FILE = os.path.join(STATE_DIR, 'agent-control-gate.json')
LOG_FILE = os.path.join(STATE_DIR, 'agent-control.log')
OVERLAY_EXE = 'AIControl.exe'

PROBE_MS = 300
VANISH_GRACE = 2  # 连续 2 次查不到才判定退出（~0.6s），避免重启瞬间误杀


def diag(msg):
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        with open(LOG_FILE, 'a', encoding='utf-8') as f:
            f.write('%s %s\n' % (time.strftime('%H:%M:%S', time.localtime()), msg))
    except Exception:
        pass


# ---------- 共享状态 ----------
_lock = threading.RLock()
state = {
    'version': 1,
    'gate': 'cut',               # running | cut
    'control': 'user',           # control-transfer | user
    'reason': 'overlay-not-running',
    'ownerSessionId': '',
    'updatedAt': 0,
}
_port = 0


def _write(path, obj):
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        tmp = '%s.%d.tmp' % (path, os.getpid())
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    except Exception:
        pass


def publish():
    with _lock:
        state['updatedAt'] = int(time.time() * 1000)
        snap = dict(state)
    _write(STATE_FILE, snap)


def set_state(**kw):
    with _lock:
        state.update(kw)
    publish()


def overlay_running():
    """AIControl.exe 是否活着。优先 tasklist，失败退回快照。"""
    try:
        import subprocess
        out = subprocess.run(
            ['tasklist', '/FI', 'IMAGENAME eq %s' % OVERLAY_EXE, '/NH'],
            capture_output=True, text=True, timeout=3,
            creationflags=0x08000000,
        ).stdout
        if OVERLAY_EXE.lower() in out.lower():
            return True
    except Exception:
        pass
    return _running_by_snapshot()


def _running_by_snapshot():
    try:
        k32 = ctypes.windll.kernel32
        TH32CS_SNAPPROCESS = 0x2

        class PROCESSENTRY32W(ctypes.Structure):
            _fields_ = [
                ('dwSize', ctypes.c_ulong), ('cntUsage', ctypes.c_ulong),
                ('th32ProcessID', ctypes.c_ulong), ('th32DefaultHeapID', ctypes.c_void_p),
                ('th32ModuleID', ctypes.c_ulong), ('cntThreads', ctypes.c_ulong),
                ('th32ParentProcessID', ctypes.c_ulong), ('pcPriClassBase', ctypes.c_long),
                ('dwFlags', ctypes.c_ulong), ('szExeFile', ctypes.c_wchar * 260),
            ]

        pe = PROCESSENTRY32W()
        pe.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
        if snap == -1:
            return False
        try:
            ok = k32.Process32FirstW(snap, ctypes.byref(pe))
            while ok:
                if pe.szExeFile.lower() == OVERLAY_EXE.lower():
                    return True
                ok = k32.Process32NextW(snap, ctypes.byref(pe))
        finally:
            k32.CloseHandle(snap)
    except Exception:
        pass
    return False


def monitor_loop():
    """盯 AIControl：进入操控转移放行，退出立刻切断并写‘操控夺回’。"""
    miss = 0
    was_on = False
    while True:
        on = overlay_running()
        if on:
            miss = 0
            if not was_on:
                set_state(gate='running', control='control-transfer',
                          reason='', ownerSessionId='')
                diag('进入操控转移 -> 放行')
                was_on = True
        else:
            miss += 1
            if was_on and miss >= VANISH_GRACE:
                set_state(gate='cut', control='user', reason='user-took-over',
                          ownerSessionId='')
                diag('退出操控转移 -> 操控夺回（通道切断）')
                was_on = False
        time.sleep(PROBE_MS / 1000.0)


# ---------- Windows 输入结构 ----------
user32 = ctypes.windll.user32 if sys.platform == 'win32' else None

MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_MIDDLEDOWN = 0x0020
MOUSEEVENTF_MIDDLEUP = 0x0040
MOUSEEVENTF_WHEEL = 0x0800
INPUT_MOUSE = 0
INPUT_KEYBOARD = 1
KEYEVENTF_UNICODE = 0x0004
KEYEVENTF_KEYUP = 0x0002


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ('dx', ctypes.c_long), ('dy', ctypes.c_long),
        ('mouseData', ctypes.c_ulong), ('dwFlags', ctypes.c_ulong),
        ('time', ctypes.c_ulong), ('dwExtraInfo', ctypes.c_void_p),
    ]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ('wVk', ctypes.c_ushort), ('wScan', ctypes.c_ushort),
        ('dwFlags', ctypes.c_ulong), ('time', ctypes.c_ulong),
        ('dwExtraInfo', ctypes.c_void_p),
    ]


class POINT(ctypes.Structure):
    _fields_ = [('x', ctypes.c_long), ('y', ctypes.c_long)]


class _IU(ctypes.Union):
    _fields_ = [('mi', MOUSEINPUT), ('ki', KEYBDINPUT)]


class INPUT(ctypes.Structure):
    _anonymous_ = ('u',)
    _fields_ = [('type', ctypes.c_ulong), ('u', _IU)]


def _mouse(flags, data=0):
    i = INPUT()
    i.type = INPUT_MOUSE
    i.mi = MOUSEINPUT(0, 0, ctypes.c_ulong(data & 0xFFFFFFFF) if data < 0 else data,
                      flags, 0, None)
    return i


def _key(vk, up=False, unicode_ch=None):
    i = INPUT()
    i.type = INPUT_KEYBOARD
    if unicode_ch is not None:
        i.ki = KEYBDINPUT(0, ord(unicode_ch), KEYEVENTF_UNICODE | (KEYEVENTF_KEYUP if up else 0), 0, None)
    else:
        i.ki = KEYBDINPUT(vk & 0xFFFF, 0, KEYEVENTF_KEYUP if up else 0, 0, None)
    return i


def send(*inputs):
    if user32 is None or not inputs:
        return 0
    arr = (INPUT * len(inputs))(*inputs)
    return user32.SendInput(len(inputs), arr, ctypes.sizeof(INPUT))


def move(x, y):
    return user32.SetCursorPos(int(x), int(y))


def cursor_pos():
    """回读系统光标的真实物理坐标，用于核对传入坐标有没有被 DPI 换算。"""
    if user32 is None:
        return None
    pt = POINT()
    try:
        if user32.GetCursorPos(ctypes.byref(pt)):
            return {"x": pt.x, "y": pt.y}
    except Exception:
        pass
    return None


_screen = {"w": 0, "h": 0}


def init_screen():
    """声明 DPI-aware，并用系统 API 读真实物理分辨率，作为本守门人的坐标系。

    ⚠ 不这么做：进程是非 DPI-aware，Windows 会把 SetCursorPos 的坐标按逻辑
      分辨率(如 1536x864)夹取，物理坐标 1618 被夹成 1535，点击就偏了。
    """
    global _screen
    if user32 is None:
        return
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass
    try:
        get = user32.GetSystemMetrics
        get.argtypes = [ctypes.c_int]
        get.restype = ctypes.c_int
        SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN = 76, 77
        SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN = 78, 79
        x = get(SM_XVIRTUALSCREEN); y = get(SM_YVIRTUALSCREEN)
        w = get(SM_CXVIRTUALSCREEN); h = get(SM_CYVIRTUALSCREEN)
        if w <= 0 or h <= 0:
            w, h = get(0), get(1)
        _screen = {"x": x, "y": y, "w": w, "h": h}
        diag('守门人坐标系：%dx%d (origin %d,%d)' % (w, h, x, y))
    except Exception as e:
        diag('读屏幕分辨率失败：%s' % e)


def click(x=None, y=None, which='left'):
    if x is not None and y is not None:
        move(x, y)
        time.sleep(0.05)
    down, up = {
        'left': (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        'right': (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        'middle': (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
    }[which]
    send(_mouse(down))
    time.sleep(0.03)
    send(_mouse(up))


def double_click(x=None, y=None):
    if x is not None and y is not None:
        move(x, y)
        time.sleep(0.05)
    click()
    time.sleep(0.08)
    click()


def drag(x1, y1, x2, y2, steps=16):
    move(x1, y1)
    time.sleep(0.08)
    send(_mouse(MOUSEEVENTF_LEFTDOWN))
    time.sleep(0.08)
    steps = max(1, min(100, int(steps)))
    for s in range(1, steps + 1):
        move(x1 + (x2 - x1) * s / steps, y1 + (y2 - y1) * s / steps)
        time.sleep(0.02)
    time.sleep(0.08)
    send(_mouse(MOUSEEVENTF_LEFTUP))


def wheel(x, y, delta):
    if x is not None and y is not None:
        move(x, y)
        time.sleep(0.05)
    send(_mouse(MOUSEEVENTF_WHEEL, int(delta)))


def key_press(vk):
    send(_key(int(vk)))
    time.sleep(0.02)
    send(_key(int(vk), up=True))


def key_combo(vks):
    vks = [int(v) for v in vks]
    for v in vks:
        send(_key(v))
        time.sleep(0.02)
    for v in reversed(vks):
        send(_key(v, up=True))
        time.sleep(0.02)


def type_text(text):
    """Unicode 逐字符输入，触发 React onChange。"""
    for ch in text:
        send(_key(0, unicode_ch=ch))
        time.sleep(0.005)
        send(_key(0, up=True, unicode_ch=ch))
        time.sleep(0.005)


# ---------- 校验 ----------
def _allowed():
    with _lock:
        if state['gate'] == 'cut':
            return False, 'user-took-over'
        if state['control'] != 'control-transfer':
            return False, 'not-in-control-transfer'
    return True, ''


# ---------- HTTP 守门 ----------
class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _body(self):
        try:
            n = int(self.headers.get('Content-Length', '0'))
            if n <= 0:
                return {}
            return json.loads(self.rfile.read(n).decode('utf-8'))
        except Exception:
            return {}

    def do_GET(self):
        if urlparse(self.path).path == '/status':
            with _lock:
                snap = dict(state)
            snap['screen'] = dict(_screen)
            self._json(200, snap)
            return
        self._json(404, {'ok': False, 'error': 'not-found'})

    def do_POST(self):
        p = urlparse(self.path).path
        body = self._body()
        diag('POST %s %s' % (p, body))

        if p == '/stop':
            set_state(gate='cut', control='user', reason='user-took-over', ownerSessionId='')
            self._json(200, {'ok': True, 'message': '操控夺回：通道已切断'})
            return

        ok, why = _allowed()
        if not ok:
            self._json(403, {'ok': False, 'error': why,
                             'message': '用户已夺回操控，指令无效' if why == 'user-took-over' else why})
            return

        try:
            if p == '/mouse':
                action = str(body.get('action') or '')
                x, y = body.get('x'), body.get('y')
                if action == 'move':
                    move(x, y)
                elif action == 'click':
                    click(x, y, 'left')
                elif action == 'right':
                    click(x, y, 'right')
                elif action == 'middle':
                    click(x, y, 'middle')
                elif action == 'double':
                    double_click(x, y)
                elif action == 'down':
                    send(_mouse(MOUSEEVENTF_LEFTDOWN))
                elif action == 'up':
                    send(_mouse(MOUSEEVENTF_LEFTUP))
                elif action == 'rightdown':
                    send(_mouse(MOUSEEVENTF_RIGHTDOWN))
                elif action == 'rightup':
                    send(_mouse(MOUSEEVENTF_RIGHTUP))
                elif action == 'drag':
                    drag(body.get('x1'), body.get('y1'), body.get('x2'),
                         body.get('y2'), body.get('steps', 16))
                elif action == 'wheel':
                    wheel(x, y, body.get('delta', 120))
                else:
                    self._json(400, {'ok': False, 'error': 'unknown-action'})
                    return
            elif p == '/key':
                if 'text' in body:
                    type_text(str(body['text']))
                elif 'vks' in body:
                    key_combo(body['vks'])
                elif 'vk' in body:
                    key_press(body['vk'])
                else:
                    self._json(400, {'ok': False, 'error': 'no-key'})
                    return
            else:
                self._json(404, {'ok': False, 'error': 'not-found'})
                return
        except Exception as e:
            self._json(500, {'ok': False, 'error': str(e)})
            return
        self._json(200, {'ok': True, 'cursor': cursor_pos()})


def main():
    global _port
    init_screen()   # DPI-aware + 读真实物理分辨率，作为坐标基准
    diag('==== agent-control START pid=%d ====' % os.getpid())
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    _port = server.server_address[1]
    _write(GATE_FILE, {
        'version': 1,
        'origin': 'http://127.0.0.1:%d' % _port,
        'pid': os.getpid(),
        'at': int(time.time() * 1000),
    })
    on = overlay_running()
    set_state(gate='running' if on else 'cut',
              control='control-transfer' if on else 'user',
              reason='' if on else 'overlay-not-running')
    t = threading.Thread(target=monitor_loop, daemon=True)
    t.start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        try:
            server.server_close()
        except Exception:
            pass


if __name__ == '__main__':
    main()
