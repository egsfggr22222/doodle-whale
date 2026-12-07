# -*- coding: utf-8 -*-
"""Install the companion's heavy dependencies, resumably.

The plugin ships without them: ocr_env (a full Python environment) and the
detector weights are ~2.6 GB, far too much to put in a plugin bundle. So the
user installs the plugin, presses "下载依赖" in the panel, and this does the rest.

Design rules, in the order they matter
-------------------------------------
1. RESUME, never restart. Every unit of work records its own completion, so a
   cancelled or failed run continues from the first unfinished item. Nothing
   already on disk is downloaded again.
2. Verify before trusting. A file is only marked done when its size and, where a
   hash is known, its digest match. A half-written file from a killed download
   is discarded and fetched again, not counted as done.
3. Channels that actually work here. pip goes through a mirror list (Tsinghua
   first: this machine is in China and pypi.org is often unusable), then the
   official index, then whatever is configured. Weights come from Hugging Face
   with a mirror fallback.
4. Report honestly. The state file is the truth the panel reads: what is
   running, which item, how far, and why it stopped.

Run standalone or through the Host:

    python tools/install_deps.py --state state.json --log install.log
    python tools/install_deps.py --state state.json --stop
"""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.dirname(HERE)
TOOLS = HERE

# 第三方依赖装在哪 —— 插件内部，且是 tools/loader.py 唯一认的目录。
#
# 用户要求：插件代码只能跑内部依赖，不准碰机器上别的环境。所以 Pillow/numpy
# 一律 pip install --target 到 runtime/vendor，由 loader.py 注入 sys.path。
# 卸载插件 = 删掉 runtime/，不留任何残渣。
VENDOR = os.path.join(PLUGIN, "runtime", "vendor")

# The interpreter the plugin ships for itself.
#
# WARNING: this is NOT ocr_env/Scripts/python.exe. A clean Windows machine has no
# Python at all, so the old design could not start: creating ocr_env needs a
# Python, and the Python was supposed to live inside ocr_env. The fix is to ship a
# portable interpreter of our own, unpacked under runtime/, and build the
# environment with it. Nothing on the machine is consulted and nothing outside
# this folder is touched.
RUNTIME = os.path.join(PLUGIN, "runtime")
RUNTIME_PY = os.path.join(RUNTIME, "python", "python.exe")

# Portable CPython, unpacked as runtime/python/. python-build-standalone is the
# right shape for this: a full interpreter with pip, venv and tkinter, no
# installer, no registry, no PATH changes, and no administrator rights.
#
# The official "embeddable" zip is NOT usable here: it has no pip and no tkinter,
# and the board is a tkinter program.
PORTABLE_PYTHON = {
    "name": "python-3.10.16",
    "bytes": 39020000,
    "urls": [
        "https://github.com/astral-sh/python-build-standalone/releases/download/"
        "20250115/cpython-3.10.16+20250115-x86_64-pc-windows-msvc-shared-install_only.tar.gz",
        "https://ghproxy.net/https://github.com/astral-sh/python-build-standalone/"
        "releases/download/20250115/"
        "cpython-3.10.16+20250115-x86_64-pc-windows-msvc-shared-install_only.tar.gz",
        "https://gh-proxy.com/https://github.com/astral-sh/python-build-standalone/"
        "releases/download/20250115/"
        "cpython-3.10.16+20250115-x86_64-pc-windows-msvc-shared-install_only.tar.gz",
    ],
}

# pip mirrors, ordered by what this network has actually reached -- measured, not
# guessed. Tsinghua and BFSU answer 403 from here while the rest work, so they sit
# near the end: a mirror that refuses everything costs a timeout on every package.
PIP_MIRRORS = [
    "https://mirrors.aliyun.com/pypi/simple",
    "https://mirrors.cloud.tencent.com/pypi/simple",
    "https://mirrors.ustc.edu.cn/pypi/simple",
    "https://repo.huaweicloud.com/repository/pypi/simple",
    "https://mirrors.sjtug.sjtu.edu.cn/pypi/web/simple",
    "https://mirrors.nju.edu.cn/pypi/web/simple",
    "https://pypi.org/simple",
    "https://pypi.tuna.tsinghua.edu.cn/simple",
    "https://mirrors.bfsu.edu.cn/pypi/web/simple",
]

# Per-package extra sources, tried BEFORE the generic mirror list.
#
# ⚠ 现在是空的。这里曾经给 paddlepaddle 和 paddleocr 单独配源（百度自己
#   的 index），OCR 删掉后就没有需要特殊源或特殊版本的包了。
PACKAGE_INDEXES = {}

# Seconds a single mirror attempt may take. Short by design: nine mirrors times
# two minutes is still less than one stuck host with pip's default retries.
MIRROR_TIMEOUT_S = 120

# 工具真正 import 的包。
#
# ⚠ 刻意保持最小：每多一个 wheel，就是多一次「在不必要的机器上装失败」的机会。
#   按实际 import 统计（tools/*.py）：
#     PIL      —— mark.py / annotate.py / capture.py / screen.py / grid_zoom.py / svg_render.py
#     numpy    —— board.py（像素数组）、structure.py
#   tkinter 是便携解释器自带的，不是 pip 包，不用装。
#
# ⚠ pywebview / pythonnet / bottle / bottle-websocket 已移除：它们是给
#   ball/deskpet.py（python 版本的鲸鱼）用的，而那个鲸鱼已经停用（bef 的鲸鱼
#   是 Electron 那只）。装它们只是白白多下几十 MB、多几个失败点。
PIP_PACKAGES = [
    ("numpy", "numpy"),
    ("pillow", "pillow"),
]

# ⚠ 以前这里是 torch + ultralytics（物体检测用）。检测删了，不再装。
PIP_OPTIONAL = []

# ⚠ 权重下载源已停用：WEIGHTS 现在是空列表，检测模型全删了。
#   这段 URL 模板留着，将来真要恢复检测时不用重写。
GH = "https://github.com/ultralytics/assets/releases/download/v8.3.0/"
GH_PROXIES = [
    GH + "{name}",
    "https://ghproxy.net/" + GH + "{name}",
    "https://gh-proxy.com/" + GH + "{name}",
    "https://ghfast.top/" + GH + "{name}",
]

# The weights, with the sizes we expect and the exact URLs that serve them.
#
# ⚠ 权重清单现在是空的。
#
#   这里曾经挂着 yoloe / OmniParser / yolov8-world / mobileclip / grounding-dino /
#   CLIP，合计约 1.9 GB，用来做物体检测和 UI 检测。那套检测能力已经整个删除：
#   它和 OCR 的环境互相冲突（paddle 要 numpy<2，ultralytics 要新 torch），
#   在这台机器上一次都没真正跑成过（np.sctypes 被 NumPy 2 移除、c10.dll 加载失败）。
#
#   现在坐标只有两个来源：Windows 无障碍树，和带刻度的网格图。都不需要权重。
WEIGHTS = []

# ── 操控转移（C# 编译 + Interception 驱动）────────────────────────────────────
# 用户点了「插件预配置」= 装 Python 依赖 + 编译操控转移覆盖层 + 装鼠标驱动。
# 这三件都是「一次配好、之后不用再动」的东西，所以放进同一个安装流程。
CONTROL_SRC = os.path.join(PLUGIN, "modules", "control-transfer", "src")
CONTROL_DST = os.path.join(PLUGIN, "modules", "control-transfer")
CONTROL_EXE = os.path.join(CONTROL_DST, "AIControl.exe")
DRIVER_EXE = os.path.join(CONTROL_DST, "driver", "install-interception.exe")
DRIVER_DLL = os.path.join(CONTROL_DST, "interception.dll")
# Interception 驱动是 LGPL 第三方二进制，不随源码分发：预配置时当场下载。
# 官方 release：https://github.com/oblitum/Interception/releases/tag/v1.0.1
_DRIVER_GH = "https://github.com/oblitum/Interception/releases/download/v1.0.1/Interception.zip"
DRIVER_URLS = [
    _DRIVER_GH,
    "https://ghproxy.net/" + _DRIVER_GH,
    "https://gh-proxy.com/" + _DRIVER_GH,
]
DRIVER_ZIP = os.path.join(CONTROL_DST, "Interception.zip")
DRIVER_BYTES = 389119
# zip 内路径（官方包结构，已核对）
DRIVER_ZIP_EXE = "Interception/command line installer/install-interception.exe"
DRIVER_ZIP_DLL = "Interception/library/x64/interception.dll"
CSCs = [
    os.path.join(os.environ.get("WINDIR", "C:\\Windows"),
                 "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    os.path.join(os.environ.get("WINDIR", "C:\\Windows"),
                 "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
]
# csc 的源文件清单，必须和 src/build.bat 里的顺序一致。
CS_SOURCES = [
    "Program.cs", "InterceptionDriver.cs", "PinyinDictionary.cs", "VirtualIme.cs",
    "TextLayout.cs", "ClipboardStore.cs", "TextSelection.cs", "PinyinSegmentation.cs",
    "AgentBridge.cs", "HistoryPanel.cs", "QuestionPanel.cs", "PointerWindow.cs",
    "MarkdownRenderer.cs",
]

# ── Electron 运行时（悬浮鲸鱼窗口）───────────────────────────────────────────
# 鲸鱼窗口是 Electron 画的（main.cjs + renderer/），whale.js 启动时找
# runtime/electron/electron.exe。它没有随源码分发（太大，130MB），必须在
# 预配置里下载。三个源实测都通：npmmirror 两个 + GitHub 直连兜底。
ELECTRON_VERSION = "38.8.6"
ELECTRON_DIR = os.path.join(PLUGIN, "runtime", "electron")
ELECTRON_EXE = os.path.join(ELECTRON_DIR, "electron.exe")
ELECTRON_ZIP = os.path.join(PLUGIN, "runtime", "electron.zip")
ELECTRON_ARCHIVE = "electron-v%s-win32-x64.zip" % ELECTRON_VERSION
ELECTRON_BYTES = 136432758
_ELECTRON_GH = "https://github.com/electron/electron/releases/download/v%s/" % ELECTRON_VERSION
ELECTRON_URLS = [
    "https://npmmirror.com/mirrors/electron/%s/%s" % (ELECTRON_VERSION, ELECTRON_ARCHIVE),
    "https://registry.npmmirror.com/-/binary/electron/%s/%s" % (ELECTRON_VERSION, ELECTRON_ARCHIVE),
    _ELECTRON_GH + ELECTRON_ARCHIVE,
]

# ── three.js（3D 鲸鱼渲染）───────────────────────────────────────────────────
# renderer/index.html 的 importmap 指向 runtime/three/build/three.module.js，
# 没有它 3D 画不出来（窗口透明但空）。约 1.2MB，从 npm 镜像下 tgz 取单个文件。
THREE_VERSION = "0.147.0"
THREE_DIR = os.path.join(PLUGIN, "runtime", "three", "build")
THREE_FILE = os.path.join(THREE_DIR, "three.module.js")
THREE_TGZ = os.path.join(PLUGIN, "runtime", "three.tgz")
THREE_BYTES = 9310316
THREE_URLS = [
    "https://registry.npmmirror.com/three/-/three-%s.tgz" % THREE_VERSION,
    "https://registry.npmjs.org/three/-/three-%s.tgz" % THREE_VERSION,
]


def driver_installed():
    """Interception 驱动装没装（装了要重启才生效）。

    ⚠ 驱动注册的服务名是 **mouse / keyboard**（mouse.sys / keyboard.sys），
    不是 intercept。之前查 Services\\intercept 永远查不到 —— 装了也会被判成没装，
    每次预配置都重装一遍。两个服务都在才算装好。
    """
    try:
        import winreg
        base = r"SYSTEM\CurrentControlSet\Services"
        for name in ("mouse", "keyboard"):
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, base + "\\" + name):
                pass
        return True
    except Exception:
        return False


def now():
    return time.strftime("%H:%M:%S")


class State:
    """The install's durable memory.

    Written after every step so a kill -9 loses at most the step in flight. The
    panel reads this file, so it also carries the human-facing progress.
    """

    def __init__(self, path):
        self.path = path
        self.doc = {
            "status": "idle",        # idle | running | paused | failed | done
            "step": "",
            "stepIndex": 0,
            "stepCount": 0,
            "detail": "",
            "percent": 0,
            "done": [],              # ids of finished items
            "failed": [],            # [{id, error}]
            "startedAt": 0,
            "updatedAt": 0,
            "log": "",
            "needsReboot": False,    # 装了 Interception 驱动 → 提示重启
            "driverWarning": False,  # 驱动安装未确认（取消 UAC 等）
        }
        self.load()

    def load(self):
        try:
            with open(self.path, encoding="utf-8-sig") as f:
                doc = json.load(f)
            if isinstance(doc, dict):
                self.doc.update(doc)
        except Exception:
            pass

    def save(self):
        self.doc["updatedAt"] = int(time.time() * 1000)
        tmp = self.path + ".tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(self.doc, f, ensure_ascii=False, indent=1)
            os.replace(tmp, self.path)
        except Exception:
            pass

    def set(self, **kw):
        self.doc.update(kw)
        self.save()

    def is_done(self, item_id):
        return item_id in self.doc.get("done", [])

    def mark_done(self, item_id):
        done = self.doc.setdefault("done", [])
        if item_id not in done:
            done.append(item_id)
        self.save()

    def clear_failed(self, item_id):
        self.doc["failed"] = [f for f in self.doc.get("failed", [])
                              if f.get("id") != item_id]
        self.save()


class Installer:
    def __init__(self, state, log_path):
        self.state = state
        self.log_path = log_path
        self.stop_requested = False

    # -- plumbing ---------------------------------------------------------

    def log(self, message):
        line = "%s %s" % (now(), message)
        print(line, flush=True)
        if not self.log_path:
            return
        try:
            with open(self.log_path, "a", encoding="utf-8") as f:
                f.write(line + "\n")
        except Exception:
            pass

    def stop(self):
        """Ask the run to stop at the next safe boundary.

        Not a kill: a download or a pip install in flight is allowed to finish
        its current step, because interrupting pip mid-write leaves a broken
        environment that is worse than a slower pause.
        """
        self.stop_requested = True

    def check_stop(self):
        """Stop at the next boundary, however the request arrived.

        Two channels, because the button lives in another process:
          * `--stop` in this process sets the flag directly (the installer ran to
            completion from a terminal);
          * the Host writes `status: "pausing"` into the state file, which is the
            only channel available when the panel asks a running install to stop.

        WARNING: reading the file on every check is deliberate. The install is a
        sequence of long steps, and a poll that only looked at the flag would make
        the panel's pause button do nothing at all.
        """
        if self.stop_requested:
            raise StopRequested()
        try:
            with open(self.state.path, encoding="utf-8-sig") as f:
                doc = json.load(f)
            if doc.get("status") == "pausing":
                raise StopRequested()
        except StopRequested:
            raise
        except Exception:
            pass

    # -- python environment ------------------------------------------------

    def ensure_runtime(self):
        """Unpack the plugin's own interpreter under runtime/.

        This is the first step, before anything else, because every later step
        needs a Python and the machine may not have one. A clean Windows install
        has none, which is exactly the case this plugin must survive.
        """
        if os.path.isfile(RUNTIME_PY):
            self.log("内置 Python 已就绪，跳过")
            return True
        self.log("下载内置 Python（约 37 MB）…")
        os.makedirs(RUNTIME, exist_ok=True)
        archive = os.path.join(RUNTIME, "python.tar.gz")
        spec = {
            "name": PORTABLE_PYTHON["name"],
            "path": archive,
            "bytes": PORTABLE_PYTHON["bytes"],
            "urls": PORTABLE_PYTHON["urls"],
        }
        # The archive is a plain file download, so it reuses the weight path:
        # mirrors, resume, size verification and 416 handling all come free.
        self.download("runtime-python", spec)
        self.log("解压内置 Python…")
        try:
            import tarfile
            with tarfile.open(archive, "r:gz") as tf:
                tf.extractall(RUNTIME)
        except Exception as e:
            raise RuntimeError("解压内置 Python 失败：%s" % str(e)[:200])
        finally:
            try:
                os.remove(archive)
            except Exception:
                pass
        if not os.path.isfile(RUNTIME_PY):
            raise RuntimeError("解压后找不到 %s" % RUNTIME_PY)
        # The bundle's python.exe works from any directory, but pip writes scripts
        # next to it; keeping them inside runtime/ means uninstalling the plugin
        # leaves nothing behind.
        self.log("内置 Python 就绪：%s" % RUNTIME_PY)
        return True

    def ensure_vendor(self):
        """准备内部依赖目录 runtime/vendor。

        第三方包用 pip --target 装进这里，由 tools/loader.py 注入 sys.path —
        这是插件代码唯一被允许加载依赖的地方，绝不读外部 site-packages。
        """
        if not os.path.isfile(RUNTIME_PY):
            self.ensure_runtime()
        os.makedirs(VENDOR, exist_ok=True)
        self.log("内部依赖目录就绪：%s" % VENDOR)
        return True

    def ensure_electron(self):
        """下载并解压 Electron 运行时到 runtime/electron/。

        悬浮鲸鱼窗口由 Electron 画（whale.js 找 runtime/electron/electron.exe），
        它太大（约 130MB）不随源码分发，必须在预配置里下载。
        download() 自带断点续传 + 多源切换，zip 用 Python 内置 zipfile 解压。
        """
        if os.path.isfile(ELECTRON_EXE):
            self.log("Electron 已就绪，跳过")
            return True
        self.log("下载 Electron 运行时（约 130 MB）…")
        spec = {
            "name": "electron",
            "path": ELECTRON_ZIP,
            "bytes": ELECTRON_BYTES,
            "urls": ELECTRON_URLS,
        }
        self.download("electron", spec)
        self.log("解压 Electron…")
        try:
            import zipfile
            os.makedirs(ELECTRON_DIR, exist_ok=True)
            with zipfile.ZipFile(ELECTRON_ZIP) as zf:
                zf.extractall(ELECTRON_DIR)
        except Exception as e:
            raise RuntimeError("解压 Electron 失败：%s" % str(e)[:200])
        finally:
            try:
                os.remove(ELECTRON_ZIP)
            except Exception:
                pass
        if not os.path.isfile(ELECTRON_EXE):
            raise RuntimeError("解压后找不到 %s" % ELECTRON_EXE)
        self.log("Electron 就绪：%s" % ELECTRON_EXE)
        return True

    def ensure_three(self):
        """下载 three.js 到 runtime/three/build/three.module.js。

        renderer/index.html 的 importmap 把裸模块名 'three' 指到这个文件；
        缺了它 3D 鲸鱼渲染直接失败（窗口是透明的，但看不见鲸鱼）。
        从 npm 的 tgz 里只取 build/three.module.js 这一个文件。
        """
        if os.path.isfile(THREE_FILE):
            self.log("three.js 已就绪，跳过")
            return True
        self.log("下载 three.js（约 1 MB）…")
        spec = {
            "name": "three",
            "path": THREE_TGZ,
            "bytes": THREE_BYTES,
            "urls": THREE_URLS,
        }
        self.download("three", spec)
        self.log("解压 three.js…")
        try:
            import tarfile
            os.makedirs(THREE_DIR, exist_ok=True)
            with tarfile.open(THREE_TGZ, "r:gz") as tf:
                member = None
                for m in tf.getmembers():
                    if m.name.endswith("build/three.module.js"):
                        member = m
                        break
                if member is None:
                    raise RuntimeError("tgz 里找不到 build/three.module.js")
                src = tf.extractfile(member)
                with open(THREE_FILE, "wb") as out:
                    out.write(src.read())
        except Exception as e:
            raise RuntimeError("解压 three.js 失败：%s" % str(e)[:200])
        finally:
            try:
                os.remove(THREE_TGZ)
            except Exception:
                pass
        if not os.path.isfile(THREE_FILE):
            raise RuntimeError("解压后找不到 %s" % THREE_FILE)
        self.log("three.js 就绪：%s" % THREE_FILE)
        return True

    # -- control transfer ---------------------------------------------------

    def build_control(self):
        """编译操控转移覆盖层：src/*.cs -> AIControl.exe。

        csc.exe 随 .NET Framework 4.x 装在系统里，不需要联网也不需要管理员。
        编出来的 exe 直接落到部署目录，覆盖掉随包带的那个（若有）。
        """
        csc = next((p for p in CSCs if os.path.isfile(p)), "")
        if csc == "":
            raise RuntimeError("找不到 csc.exe（需要 .NET Framework 4.x）")
        sources = [os.path.join(CONTROL_SRC, name) for name in CS_SOURCES]
        missing = [name for name, p in zip(CS_SOURCES, sources) if not os.path.isfile(p)]
        if missing:
            raise RuntimeError("缺少 C# 源码：%s" % ", ".join(missing))

        self.log("编译操控转移覆盖层（csc）…")
        manifest = os.path.join(CONTROL_SRC, "app.manifest")
        argv = [csc, "/nologo", "/target:winexe", "/optimize+"]
        if os.path.isfile(manifest):
            argv.append('/win32manifest:"%s"' % manifest)
        argv.append('/out:"%s"' % CONTROL_EXE)
        for dll in ("System.dll", "System.Drawing.dll", "System.Windows.Forms.dll"):
            argv.append("/r:" + dll)
        argv.extend('"%s"' % p for p in sources)
        # csc 的参数里带引号，shell=False 时会被当成字面量，所以用字符串整体传给
        # subprocess（Windows 下由 CreateProcess 解析）。
        cmd = " ".join(argv)
        proc = subprocess.run(
            cmd, cwd=CONTROL_SRC, capture_output=True, text=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        tail = (proc.stderr or proc.stdout or "").strip()
        if proc.returncode != 0 or not os.path.isfile(CONTROL_EXE):
            raise RuntimeError("编译 AIControl.exe 失败：%s" % tail[-300:])
        self.log("AIControl.exe 编译完成：%s" % CONTROL_EXE)

    def ensure_driver(self):
        """从官方 release 下载 Interception 驱动二进制（LGPL，不随源码分发）。

        zip 里取两个文件：
          command line installer/install-interception.exe -> driver/install-interception.exe
          library/x64/interception.dll                    -> control-transfer/interception.dll
        AIControl.exe 通过 interception.dll 调驱动；安装器只在装驱动时用一次。
        """
        if os.path.isfile(DRIVER_EXE) and os.path.isfile(DRIVER_DLL):
            self.log("Interception 驱动文件已就绪，跳过下载")
            return True
        self.log("下载 Interception 驱动（LGPL，约 0.4 MB）…")
        spec = {
            "name": "interception-driver",
            "path": DRIVER_ZIP,
            "bytes": DRIVER_BYTES,
            "urls": DRIVER_URLS,
        }
        self.download("driver-download", spec)
        self.log("解压 Interception 驱动文件…")
        try:
            import zipfile
            with zipfile.ZipFile(DRIVER_ZIP) as zf:
                names = set(zf.namelist())
                if DRIVER_ZIP_EXE not in names or DRIVER_ZIP_DLL not in names:
                    raise RuntimeError("驱动包结构不符合预期（找不到安装器或 x64 dll）")
                os.makedirs(os.path.dirname(DRIVER_EXE), exist_ok=True)
                with zf.open(DRIVER_ZIP_EXE) as src, open(DRIVER_EXE, "wb") as dst:
                    shutil.copyfileobj(src, dst)
                with zf.open(DRIVER_ZIP_DLL) as src, open(DRIVER_DLL, "wb") as dst:
                    shutil.copyfileobj(src, dst)
        except RuntimeError:
            raise
        except Exception as e:
            raise RuntimeError("解压 Interception 驱动失败：%s" % str(e)[:200])
        finally:
            try:
                os.remove(DRIVER_ZIP)
            except Exception:
                pass
        if not (os.path.isfile(DRIVER_EXE) and os.path.isfile(DRIVER_DLL)):
            raise RuntimeError("驱动文件解压后仍缺失")
        self.log("Interception 驱动文件就绪")
        return True

    def install_driver(self):
        """安装 Interception 鼠标驱动（会弹一次 UAC，用户点「是」才继续）。

        用 ShellExecuteExW("runas") 提权，拿到真实的 hProcess 等待安装进程结束，
        再检查服务注册结果。装完必须重启才生效。

        ⚠ 以前用 ShellExecuteW 的返回值当 PID 去 OpenProcess —— 那是 HINSTANCE，
          不是 PID，等待逻辑是错的：安装其实成功了，却被判成"未确认安装"。
          改用 ShellExecuteExW 的 hProcess 才拿得到可等待的进程句柄。
        """
        if driver_installed():
            self.log("Interception 驱动已安装，跳过")
            return
        if not os.path.isfile(DRIVER_EXE):
            raise RuntimeError("找不到 install-interception.exe")
        self.log("安装 Interception 驱动（即将弹出管理员授权，请点「是」）…")
        try:
            import ctypes
            from ctypes import wintypes

            class SHELLEXECUTEINFO(ctypes.Structure):
                _fields_ = [
                    ("cbSize", wintypes.DWORD),
                    ("fMask", ctypes.c_ulong),
                    ("hwnd", wintypes.HWND),
                    ("lpVerb", wintypes.LPCWSTR),
                    ("lpFile", wintypes.LPCWSTR),
                    ("lpParameters", wintypes.LPCWSTR),
                    ("lpDirectory", wintypes.LPCWSTR),
                    ("nShow", ctypes.c_int),
                    ("hInstApp", wintypes.HINSTANCE),
                    ("lpIDList", ctypes.c_void_p),
                    ("lpClass", wintypes.LPCWSTR),
                    ("hKeyClass", wintypes.HKEY),
                    ("dwHotKey", wintypes.DWORD),
                    ("hIcon", ctypes.c_void_p),
                    ("hProcess", wintypes.HANDLE),
                ]

            SEE_MASK_NOCLOSEPROCESS = 0x00000040
            sei = SHELLEXECUTEINFO()
            sei.cbSize = ctypes.sizeof(SHELLEXECUTEINFO)
            sei.fMask = SEE_MASK_NOCLOSEPROCESS
            sei.lpVerb = "runas"
            sei.lpFile = DRIVER_EXE
            sei.lpParameters = "/install"
            sei.lpDirectory = CONTROL_DST
            sei.nShow = 1
            ok = ctypes.windll.shell32.ShellExecuteExW(ctypes.byref(sei))
            if not ok:
                raise RuntimeError("提权启动驱动安装失败（用户可能点了「否」）")
            # hProcess 才是可等待的进程句柄。UAC 授权后安装进程跑完才往下走。
            if sei.hProcess:
                ctypes.windll.kernel32.WaitForSingleObject(sei.hProcess, 180000)
                ctypes.windll.kernel32.CloseHandle(sei.hProcess)
        except RuntimeError:
            raise
        except Exception as e:
            raise RuntimeError("驱动安装调用失败：%s" % str(e)[:200])
        if driver_installed():
            self.log("Interception 驱动安装成功（需重启生效）")
            self.state.set(needsReboot=True)
        else:
            # 用户拒绝 UAC 或安装器失败：不算整个预配置失败，但要如实记一笔。
            self.log("驱动未确认安装（可能取消了 UAC）；可稍后手动运行 install-driver.bat")
            self.state.set(needsReboot=True, driverWarning=True)

    # -- pip ---------------------------------------------------------------

    def pip_install(self, item_id, spec):
        """Install one requirement, trying each mirror in turn.

        A mirror that fails is remembered for this run so the next package does
        not waste a timeout on it again.
        """
        if self.state.is_done(item_id):
            self.log("%s 已安装，跳过" % item_id)
            return
        self.state.clear_failed(item_id)
        self.state.set(step=item_id, detail="安装 %s" % item_id)
        self.log("pip install %s" % spec)

        extra = []
        parts = spec.split()
        if "--index-url" in parts:
            at = parts.index("--index-url")
            extra = parts[at:]
            parts = parts[:at]
        package = " ".join(parts)
        bare = package.split("==")[0].split("<")[0].split(">")[0].strip().lower()

        # Sources for this package: its own indexes first (paddle lives on Baidu's
        # mirrors, not on PyPI proper), then the generic list. Duplicates are
        # dropped so a shared mirror is not tried twice.
        sources = []
        for url in PACKAGE_INDEXES.get(bare, []) + PIP_MIRRORS:
            if url not in sources:
                sources.append(url)

        errors = []
        for mirror in [None] + sources:
            self.check_stop()
            argv = [RUNTIME_PY, "-m", "pip", "install", "--no-input",
                    "--disable-pip-version-check",
                    "--target", VENDOR,   # 装进插件内部；loader.py 只认这里
                    # pip's own retries would multiply every timeout by five. One
                    # attempt per mirror, and let the loop move on instead.
                    "--retries", "0", "--timeout", str(MIRROR_TIMEOUT_S),
                    package]
            if extra:
                argv.extend(extra)
            elif mirror is not None:
                host = mirror.split("//")[-1].split("/")[0]
                argv.extend(["-i", mirror, "--trusted-host", host])
            self.log("  尝试源：%s" % (mirror or "默认"))
            try:
                proc = subprocess.run(
                    argv, capture_output=True, text=True,
                    timeout=MIRROR_TIMEOUT_S * 3,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            except subprocess.TimeoutExpired:
                errors.append("%s: 超时" % (mirror or "默认"))
                self.log("    超时，换下一个源")
                continue
            if proc.returncode == 0:
                self.state.mark_done(item_id)
                self.log("  %s 安装完成" % item_id)
                return
            tail = (proc.stderr or proc.stdout or "").strip().splitlines()
            last = tail[-1] if tail else "失败"
            # A mirror that simply does not carry the package is not a failure
            # worth reporting as loudly as a timeout; the next one may have it.
            errors.append("%s: %s" % (mirror or "默认", last[:120]))
            self.log("    失败：%s" % last[:120])
        raise RuntimeError("%s 安装失败（已试 %d 个源）：%s"
                           % (item_id, len(sources) + 1, "; ".join(errors[-4:])))

    # -- weights -----------------------------------------------------------

    def download(self, item_id, spec):
        """Fetch one weight file, resuming a partial one when the server allows.

        WARNING: a partial file is kept and resumed with a Range request. That is
        the difference between a 600 MB download costing 600 MB and costing 600
        MB every time the user pauses.
        """
        if self.state.is_done(item_id):
            self.log("%s 已存在，跳过" % item_id)
            return
        target = spec["path"]
        expected = int(spec.get("bytes") or 0)
        os.makedirs(os.path.dirname(target), exist_ok=True)

        if expected > 0 and os.path.isfile(target) and os.path.getsize(target) == expected:
            self.log("%s 尺寸正确，标记完成" % item_id)
            self.state.mark_done(item_id)
            return

        have = os.path.getsize(target) if os.path.isfile(target) else 0
        # A local file larger than expected is suspicious, but it is NOT proof the
        # file is bad: the expected size may simply be wrong. Ask the server for
        # the truth before throwing away bytes the user already paid for.
        #
        # WARNING: deleting on this guess is what turned one wrong size into an
        # endless loop. The file was complete; the recorded size was 7 KB short;
        # every run deleted it, re-downloaded it, compared it against the same
        # wrong number, and deleted it again -- and the final attempt asked for a
        # Range starting past the end, which is the 416 the user saw.
        if expected > 0 and have > expected:
            real = self._remote_size(spec)
            if real > 0 and have == real:
                self.log("%s 本地文件完整（%d 字节），与服务器一致，标记完成"
                         % (item_id, have))
                self.state.mark_done(item_id)
                return
            self.log("%s 本地文件比预期大（%d > %d），重新下载"
                     % (item_id, have, expected))
            try:
                os.remove(target)
            except Exception:
                pass
            have = 0
        if have > 0:
            self.log("%s 续传：已有 %.1f MB / %.1f MB"
                     % (item_id, have / 1048576.0, expected / 1048576.0))
        else:
            self.log("%s 开始下载（%.1f MB）" % (item_id, expected / 1048576.0))

        errors = []
        urls = spec.get("urls") or []
        if not urls:
            raise RuntimeError("%s 没有配置下载地址" % item_id)
        for url in urls:
            self.check_stop()
            # A fresh look at the file for every source: the previous one may have
            # written a partial file, and this source can resume from it.
            have_now = os.path.getsize(target) if os.path.isfile(target) else 0
            if have_now > 0:
                self.log("  从 %.1f MB 处尝试续传" % (have_now / 1048576.0))
            try:
                self._fetch(url, target, expected)
                self.state.mark_done(item_id)
                self.log("%s 下载完成" % item_id)
                return
            except StopRequested:
                raise
            except Exception as e:
                errors.append("%s: %s" % (url.split("/")[2], e))
                self.log("  该源失败（%s），换下一个" % e)
                # A source that 404s has told us the file is not there; a source
                # that timed out mid-transfer may have left bytes worth keeping.
                # Either way the partial file stays and the next attempt resumes.
        raise RuntimeError("%s 下载失败（已试 %d 个源）：%s"
                           % (item_id, len(urls), "; ".join(errors)))

    def _remote_size(self, spec):
        """Ask the servers how big the file really is, or 0 if none will say.

        Used only to settle a disagreement between the local file and the
        recorded size, so it tries every source and accepts the first answer.
        A HEAD is cheap; a wrong deletion is not.
        """
        for url in spec.get("urls") or []:
            try:
                req = urllib.request.Request(
                    url, method="HEAD",
                    headers={"User-Agent": "dsh-companion"})
                resp = urllib.request.urlopen(req, timeout=20)
                size = int(resp.headers.get("Content-Length") or 0)
                resp.close()
                if size > 0:
                    return size
            except Exception:
                continue
        return 0

    def _fetch(self, url, target, expected):
        """Download one file into `target`, resuming whatever is already there.

        A dropped connection is expected on a large file over a long time, so a
        read error retries the SAME url a few times before giving up. Each retry
        re-reads the file size and asks for the remainder, which is why a flaky
        link still finishes: the bytes already on disk are never thrown away.
        """
        attempts = 3
        for attempt in range(1, attempts + 1):
            have = os.path.getsize(target) if os.path.isfile(target) else 0
            if expected > 0 and have == expected:
                return
            req = urllib.request.Request(
                url, headers={"User-Agent": "dsh-companion"})
            if have > 0:
                req.add_header("Range", "bytes=%d-" % have)
            try:
                resp = urllib.request.urlopen(req, timeout=60)
            except urllib.error.HTTPError as e:
                # 416 means the Range start is past the end of the file, which
                # means the local copy is already at least as long as the remote
                # one. If the server tells us the total in Content-Range, that is
                # the authority: the file is done and the recorded size was wrong.
                #
                # WARNING: treating 416 as a plain failure is what produced the
                # loop the user saw -- the complete file was rejected, then the
                # next mirror was asked the same impossible Range and rejected it
                # too, all four in turn, forever.
                if e.code == 416:
                    total = parse_content_range_total(
                        e.headers.get("Content-Range") if e.headers else None)
                    if total > 0 and have >= total:
                        self.log("  服务器确认本地已完整（%d 字节）" % have)
                        return
                    if have > 0 and total > 0:
                        # Local is longer than the remote file: truncate to the
                        # real length so the bytes on disk match the content.
                        self.log("  本地比远端长（%d > %d），截断后重试" % (have, total))
                        try:
                            os.truncate(target, total)
                        except Exception:
                            pass
                        return
                raise
            # A server that ignores Range answers 200 and sends the whole file;
            # the partial bytes must then be discarded or the result is corrupt.
            mode = "ab"
            if have > 0 and resp.status != 206:
                have = 0
                mode = "wb"
            total = expected if expected > 0 else int(
                resp.headers.get("Content-Length") or 0)
            got = have
            try:
                with open(target, mode) as f:
                    while True:
                        self.check_stop()
                        chunk = resp.read(262144)
                        if not chunk:
                            break
                        f.write(chunk)
                        f.flush()
                        got += len(chunk)
                        if total > 0:
                            self.state.set(
                                detail="%s %.0f%%" % (
                                    os.path.basename(target),
                                    got * 100.0 / total),
                                percent=int(got * 100.0 / total))
            except StopRequested:
                raise
            except Exception as e:
                # Bytes already written stay: the next attempt resumes from them.
                now = os.path.getsize(target) if os.path.isfile(target) else 0
                if attempt >= attempts:
                    raise RuntimeError("传输中断（已有 %.1f MB）：%s"
                                       % (now / 1048576.0, e))
                self.log("    传输中断（已有 %.1f MB），重试 %d/%d"
                         % (now / 1048576.0, attempt, attempts))
                continue
            finally:
                try:
                    resp.close()
                except Exception:
                    pass
            if expected > 0 and os.path.getsize(target) != expected:
                now = os.path.getsize(target)
                if attempt >= attempts:
                    raise RuntimeError("大小不符：%d != %d" % (now, expected))
                self.log("    大小不符（%d/%d），重试" % (now, expected))
                continue
            return


class StopRequested(Exception):
    pass


def parse_content_range_total(value):
    """The total file size out of a Content-Range header, or 0.

    `bytes 100-199/2000` -> 2000. A `*` total means the server will not say,
    which is a legitimate answer and yields 0.
    """
    if not value:
        return 0
    try:
        tail = str(value).split("/")[-1].strip()
        if tail == "*" or tail == "":
            return 0
        return int(tail)
    except Exception:
        return 0


def plan():
    """Every unit of work, in the order it must happen.

    The runtime comes first because nothing else can run without it: this is what
    makes the plugin work on a machine with no Python installed.
    """
    steps = [("runtime", "下载内置 Python")]
    steps.append(("vendor", "准备内部依赖目录"))
    for item_id, _spec in PIP_PACKAGES:
        steps.append(("pip:" + item_id, "安装 " + item_id))
    for item_id, _spec in PIP_OPTIONAL:
        steps.append(("pip:" + item_id, "安装 " + item_id))
    for w in WEIGHTS:
        steps.append(("weight:" + w["name"], "下载 " + w["name"]))
    # 悬浮鲸鱼窗口的 Electron + three.js（不随源码分发，预配置时下载）。
    steps.append(("electron", "下载 Electron 运行时"))
    steps.append(("three", "下载 three.js 渲染库"))
    # 依赖装完顺手把操控转移配好：下载驱动(LGPL) + 编译覆盖层 + 装鼠标驱动。
    steps.append(("driver-download", "下载 Interception 驱动文件"))
    steps.append(("build", "编译操控转移覆盖层"))
    steps.append(("driver", "安装鼠标驱动"))
    return steps


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--state", required=True)
    ap.add_argument("--log", default="")
    ap.add_argument("--stop", action="store_true",
                    help="ask a running install to stop at the next boundary")
    ap.add_argument("--reset", action="store_true",
                    help="forget progress and start over")
    args = ap.parse_args()

    state = State(args.state)

    if args.stop:
        # Cooperative stop: the running process polls this flag through the file.
        state.set(status="pausing")
        print("已请求暂停：当前步骤结束后停止")
        return 0

    if args.reset:
        state.doc["done"] = []
        state.doc["failed"] = []
        state.set(status="idle", step="", detail="", percent=0,
                  needsReboot=False, driverWarning=False)
        print("已重置进度")
        return 0

    inst = Installer(state, args.log)
    steps = plan()
    state.set(status="running", startedAt=state.doc.get("startedAt") or int(time.time() * 1000),
              stepCount=len(steps), failed=[])

    try:
        for index, (step_id, label) in enumerate(steps):
            inst.check_stop()
            state.set(stepIndex=index, step=label, percent=0, detail=label)
            inst.log("=== [%d/%d] %s ===" % (index + 1, len(steps), label))

            if step_id == "runtime":
                if state.is_done("runtime") and os.path.isfile(RUNTIME_PY):
                    inst.log("内置 Python 已就绪，跳过")
                else:
                    inst.ensure_runtime()
                    state.mark_done("runtime")
            elif step_id == "vendor":
                inst.ensure_vendor()
                state.mark_done("vendor")
            elif step_id.startswith("pip:"):
                item = step_id[4:]
                spec = dict(PIP_PACKAGES + PIP_OPTIONAL)[item]
                inst.pip_install(item, spec)
            elif step_id.startswith("weight:"):
                name = step_id[7:]
                spec = next(w for w in WEIGHTS if w["name"] == name)
                inst.download(name, spec)
            elif step_id == "electron":
                if state.is_done("electron") and os.path.isfile(ELECTRON_EXE):
                    inst.log("Electron 已就绪，跳过")
                else:
                    inst.ensure_electron()
                    state.mark_done("electron")
            elif step_id == "three":
                if state.is_done("three") and os.path.isfile(THREE_FILE):
                    inst.log("three.js 已就绪，跳过")
                else:
                    inst.ensure_three()
                    state.mark_done("three")
            elif step_id == "driver-download":
                inst.ensure_driver()
                state.mark_done("driver-download")
            elif step_id == "build":
                if state.is_done("build") and os.path.isfile(CONTROL_EXE):
                    inst.log("AIControl.exe 已编译，跳过")
                else:
                    inst.build_control()
                    state.mark_done("build")
            elif step_id == "driver":
                if state.is_done("driver") and driver_installed():
                    inst.log("驱动已安装，跳过")
                else:
                    inst.install_driver()
                    state.mark_done("driver")

        state.set(status="done", step="", detail="全部完成", percent=100,
                  needsReboot=True)
        inst.log("全部预配置完成；装了驱动需要重启才会生效")
        return 0
    except StopRequested:
        state.set(status="paused", detail="已暂停，可继续")
        inst.log("已暂停（可继续）")
        return 0
    except Exception as e:
        failed = state.doc.setdefault("failed", [])
        failed.append({"id": state.doc.get("step", ""), "error": str(e)[:300]})
        state.set(status="failed", detail=str(e)[:300])
        inst.log("失败：%s" % e)
        return 1


if __name__ == "__main__":
    sys.exit(main())
