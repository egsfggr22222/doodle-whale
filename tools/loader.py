# -*- coding: utf-8 -*-
"""loader.py —— 插件内部依赖的唯一入口。

规则（用户要求）：插件代码**只能**跑插件内部的依赖，不准碰机器上其它环境里的库。

做法：
  1. 只认 <插件根>/runtime/vendor —— 通过「插件预配置」按钮 pip install --target
     装进来的第三方包（Pillow / numpy）。目录不存在就直接报错，绝不加载外部库。
  2. 把 sys.path 里所有 site-packages / dist-packages 剥掉，只保留 vendor +
     Python 标准库路径，从根上杜绝"偷偷借外部 site-packages"。
  3. 其它工具脚本统一 `from loader import Image, ImageDraw, numpy ...`。
"""

import os
import sys
import importlib

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.dirname(HERE)
VENDOR = os.path.join(PLUGIN, "runtime", "vendor")


def _vendor_ready():
    return os.path.isdir(VENDOR)


if not _vendor_ready():
    raise RuntimeError(
        "插件内部依赖尚未安装：找不到 %s。请在设置面板点「插件预配置」安装依赖；"
        "插件代码不允许使用外部环境的库。" % VENDOR
    )

# vendor 必须在 sys.path 最前，并剥掉一切外部 site-packages / dist-packages。
_vendor_norm = os.path.normcase(os.path.abspath(VENDOR))
sys.path[:] = [
    p for p in sys.path
    if os.path.normcase(os.path.abspath(p or os.getcwd())) != _vendor_norm
       and "site-packages" not in p.replace("\\", "/")
       and "dist-packages" not in p.replace("\\", "/")
]
sys.path.insert(0, VENDOR)


def _load(module, hint):
    try:
        return importlib.import_module(module)
    except Exception as exc:
        raise RuntimeError(
            "缺少内部依赖 %r（只能从 %s 加载，不使用外部环境的库）。"
            "请在设置面板点「插件预配置」安装依赖。原始错误：%s"
            % (hint, VENDOR, exc)
        ) from exc


# 统一从这里导出所有第三方依赖。工具脚本只认 loader，不直接 import PIL/numpy。
#
# ⚠ 关键：原来各脚本是 `from PIL import Image/ImageDraw/...` —— 拿到的是**模块**，
#   用的是 Image.new()/Image.fromarray()/ImageDraw.Draw() 这些模块级函数/类。
#   所以这里必须导出**模块本身**，不能导出 `PIL.Image.Image` 类（那个类没有
#   fromarray/new/open，曾导致画板 fatal: type object 'Image' has no attribute 'fromarray'）。
Image = _load("PIL.Image", "Pillow.Image")
ImageDraw = _load("PIL.ImageDraw", "Pillow.ImageDraw")
ImageFont = _load("PIL.ImageFont", "Pillow.ImageFont")
ImageColor = _load("PIL.ImageColor", "Pillow.ImageColor")
ImageGrab = _load("PIL.ImageGrab", "Pillow.ImageGrab")

numpy = _load("numpy", "numpy")

__all__ = [
    "VENDOR",
    "Image", "ImageDraw", "ImageFont", "ImageColor", "ImageGrab",
    "numpy",
]
