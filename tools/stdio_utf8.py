# -*- coding: utf-8 -*-
"""让本目录下所有脚本的 stdout/stderr 按 UTF-8 输出。

为什么需要这个文件
==================

这些脚本都往 stdout 打一份 JSON（`json.dumps(..., ensure_ascii=False)`），
里面有界面上的中文。而 Windows 控制台代码页通常是 936，Python 建 stdout
时就按 GBK 来 —— 于是只要字符串里出现一个 GBK 编不出来的字符，写入就抛
UnicodeEncodeError，整条命令退出码 1，调用方拿不到任何结果。

真实故障（不是假设）：哔哩哔哩窗口标题是
    "哔哩哔哩 (゜-゜)つロ 干杯~-bilibili — Zen Browser"
里面夹着一个窄空格 U+200A（U+2009/U+200A 这类排版空格在网页标题里很常见）。
GBK 里没有它，`structure.py tree` 于是每次都崩，症状看起来像
「UIAutomation 读不到组件树」，其实只是输出编码。

曾经的做法及其无效原因
----------------------

以前每个脚本开头写的是：

    os.environ.setdefault("PYTHONIOENCODING", "utf-8")

这一行**没有任何作用**：环境变量只在解释器启动的那一刻读一次，用来决定
sys.stdout 的编码。脚本跑到这一行时，sys.stdout 早就按 GBK 建好了。
12 个脚本里都写着它，12 个都是摆设 —— 这种「看起来处理过了」比没写更糟，
因为它让人不再去找真正的原因。

正确做法有两道，缺一不可
------------------------

1. 调用方在**启动解释器时**传 PYTHONIOENCODING=utf-8 / PYTHONUTF8=1
   （见 structure-host.js 的 pyEnv()）。这是唯一能让 sys.stdout 一开始
   就正确的时机。

2. 脚本自己在运行时把已经建好的流**重新配置**一次（Python 3.7+
   的 sys.stdout.reconfigure）。这样单独运行、或者调用方忘了传环境变量时，
   也不会崩。

这个文件负责第 2 道。导入即生效：

    from stdio_utf8 import force_utf8_stdio
    force_utf8_stdio()
"""

import io
import sys


def _rewrap(stream):
    """把一个流换成 UTF-8 的包装层；换不了就原样返回。

    有些流（例如被重定向成裸 buffer 的）没有 reconfigure，只能包一层。
    """
    try:
        stream.reconfigure(encoding="utf-8", errors="replace")
        return stream
    except Exception:
        pass
    try:
        buf = getattr(stream, "buffer", None)
        if buf is not None:
            return io.TextIOWrapper(buf, encoding="utf-8", errors="replace",
                                    line_buffering=True)
    except Exception:
        pass
    return stream


def force_utf8_stdio():
    """把 stdout / stderr 都设成 UTF-8。重复调用无害。"""
    sys.stdout = _rewrap(sys.stdout)
    sys.stderr = _rewrap(sys.stderr)
    return sys.stdout.encoding


def emit_json(obj, stream=None):
    """把对象当一行 JSON 写出去，编码失败也不让整个命令死掉。

    优先用 UTF-8 原样输出（中文可读）；万一流仍然是 GBK/ASCII
    编不动，就退成 \\uXXXX 转义 —— 在 JSON 里两者完全等价，
    解析方拿到的对象一模一样。

    这一层是兜底：前面的 reconfigure 正常工作时根本走不到 except。
    但「输出失败 = 整个工具白跑一遍」，值得多这五行。
    """
    import json

    target = sys.stdout if stream is None else stream
    try:
        text = json.dumps(obj, ensure_ascii=False)
        target.write(text)
    except UnicodeEncodeError:
        text = json.dumps(obj, ensure_ascii=True)
        target.write(text)
    try:
        target.flush()
    except Exception:
        pass
    return text
