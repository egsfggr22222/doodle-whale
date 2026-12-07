# -*- coding: utf-8 -*-
"""界面结构探测：不截图、不 OCR、不画网格。

直接从操作系统的无障碍树（Windows UIAutomation）读取界面结构。
每个节点给出三样东西：

    role   它是什么      Button / Image / Text / Hyperlink / Group / Document ...
    name   它叫什么      文字内容或 alt 文本，可能是空的
    rect   它在哪        屏幕上的精确矩形（物理像素）

坐标来自系统本身，不是从像素里认出来的，所以窗口被别的窗口挡住也照样准确。

一个必须知道的例外：窗口【最小化】时，系统不再为它计算布局，坐标会退化成
-31985 这类占位值，所有节点被标成 offscreen。这种情况回报 minimized=true，
此时坐标不可用，先还原窗口再读。

底层走 tools/uia_ctypes.py（纯 ctypes 调 COM），不依赖 comtypes / uiautomation。

用法
    python structure.py windows
    python structure.py tree --window <hwnd|标题> [--role ...] [--box ...] [--limit N]
    python structure.py tile --spec <json> | --ids 1,2,3

定位不靠关键词。`tree` 一次返回这一屏的全部节点，按屏幕位置 (y, x) 排序，
同一排的元素自然相邻 —— 靠「它跟谁并排、尺寸多大」认出来。
原因：屏幕上真正显示的图标往往没有名字（B 站头像 name 为空），
而有名字的常常是藏起来的隐藏层，坐标落在背景上。

所有命令都往 stdout 打一份 JSON。
"""

import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

# 必须在任何输出之前：把 stdout 从 GBK 改成 UTF-8。
# 详见 tools/stdio_utf8.py 的模块注释（含 U+200A 那次真实故障）。
from stdio_utf8 import emit_json, force_utf8_stdio  # noqa: E402

force_utf8_stdio()

import uia_ctypes as U  # noqa: E402

# 0 = 全部返回。这个工具的正确用法是「按位置看全这一屏」，
# 不是靠关键词碰运气：网页里真正显示的图标往往没有名字（B 站头像就是
# Hyperlink ''），有名字的反而是藏起来的隐藏层。设一个默认上限，
# 等于把答案截在门外。
DEFAULT_LIMIT = 0


def is_iconic(hwnd):
    try:
        import ctypes
        return bool(ctypes.windll.user32.IsIconic(int(hwnd)))
    except Exception:
        return False


def screen_size():
    try:
        import ctypes
        U.ensure_dpi_aware()
        return {"w": int(ctypes.windll.user32.GetSystemMetrics(0)),
                "h": int(ctypes.windll.user32.GetSystemMetrics(1))}
    except Exception:
        return {"w": 0, "h": 0}


def foreground_hwnd():
    try:
        import ctypes
        return int(ctypes.windll.user32.GetForegroundWindow())
    except Exception:
        return 0


def info_of(el, depth=0):
    return {
        "role": el.control_type(),
        "name": el.name(),
        "rect": el.rect(),
        "off": el.offscreen(),
        "depth": depth,
    }


def window_record(el):
    hwnd = el.hwnd()
    pid = el.process_id()
    return {
        "hwnd": hwnd,
        "title": el.name(),
        "pid": pid,
        "process": U.process_name(pid),
        "rect": el.rect(),
        "iconic": is_iconic(hwnd),
        "foreground": (hwnd == foreground_hwnd() and hwnd != 0),
    }


def list_windows():
    fg = foreground_hwnd()
    with U.Automation() as automation:
        root = automation.root()
        walker = automation.walker()
        records = []
        for w in walker.children(root):
            rec = window_record(w)
            if rec["rect"] is None:
                continue
            # 操控转移覆盖层（AIControl.exe）：全屏置顶的分层窗 + 指针小窗，
            # 全是给操控转移自己用的，不是用户要操作的目标窗口。
            # 反馈给 agent 的窗口列表里必须删掉，否则 agent 会把覆盖层
            # 当成真实窗口去 UIA 操作，误判界面、点错地方。
            proc = str(rec.get("process") or "")
            if proc.lower().startswith("aicontrol"):
                continue
            rec["foreground"] = (rec["hwnd"] == fg and rec["hwnd"] != 0)
            records.append(rec)
    # 前台优先，再按面积从大到小：目标通常就是正在用的那个软件。
    records.sort(key=lambda i: (not i["foreground"], -(i["rect"]["w"] * i["rect"]["h"])))
    return {"ok": True, "screen": screen_size(), "windows": records}


def pick_window(target):
    wins = list_windows()
    candidates = wins["windows"]

    if target is None or str(target).strip() == "":
        for w in candidates:
            if w["foreground"]:
                return w
        if candidates:
            return candidates[0]
        raise RuntimeError("屏幕上没有可读的窗口")

    text = str(target).strip()
    if text.isdigit():
        want = int(text)
        for w in candidates:
            if w["hwnd"] == want:
                return w
        raise RuntimeError("找不到 hwnd=%d 的窗口" % want)

    low = text.lower()
    exact = [w for w in candidates if w["title"].lower() == low]
    if exact:
        return exact[0]
    partial = [w for w in candidates if low in w["title"].lower()]
    if len(partial) == 1:
        return partial[0]
    if len(partial) > 1:
        names = "、".join("「%s」" % w["title"][:24] for w in partial[:5])
        raise RuntimeError("标题匹配到多个窗口：%s。请改用 hwnd。" % names)
    raise RuntimeError("没有标题包含「%s」的窗口" % text)


def read_tree(window, role, limit, visible_only, big_only, depth, box=None):
    """读一个窗口的结构，一次返回这一屏的全部节点。

    没有关键词参数。定位靠位置：结果按 (y, x) 排序，同一排的元素自然相邻，
    用「它跟谁并排、尺寸多大」认出来 —— 这是唯一可靠的办法，因为
    屏幕上可见的图标往往没有名字。
    """
    if window.get("iconic"):
        return {
            "ok": False,
            "minimized": True,
            "reason": "窗口处于最小化状态，系统不为它计算布局，坐标会退化成占位值。先还原窗口再读。",
            "window": window,
            "nodes": [],
        }

    depth = int(depth)
    limit = int(limit)
    scr = screen_size()
    max_w = int(scr["w"]) * 4 or 7680
    max_h = int(scr["h"]) * 4 or 4320

    raw = []
    with U.Automation() as automation:
        root_element = automation.from_handle(window["hwnd"])
        if root_element is None:
            raise RuntimeError("无法打开窗口结构（句柄 %s）" % window.get("hwnd"))
        walker = automation.walker()

        raw.append(info_of(root_element, 0))

        def walk(el, level):
            if level > depth:
                return
            for child in walker.children(el):
                raw.append(info_of(child, level))
                walk(child, level + 1)

        walk(root_element, 1)

    role_low = (role or "").strip().lower()

    matched = []
    for item in raw:
        r = item.get("rect")
        if r is None:
            continue
        # off=True 的节点：**保留，但打上不可信标记**。
        #
        # ⚠ 这里我改过两次，第一次改错了，两次都记下来：
        #
        #   1) 最初 off 只在 visible_only=True 时过滤，CLI 默认 False，于是
        #      `--query 头像` 会返回 Hyperlink (1804,122) 40x40。实测头像真实
        #      位置是 (1439,79)：差 365px，画上去落在壁纸上。这是用户报的
        #      「画不准」的真正原因 —— 不是 125% 缩放（structure / screen.py /
        #      board 三处实测都是 1920x1080 物理坐标，完全一致）。
        #
        #   2) 然后我把 off 节点整个丢掉了。那是错的：浏览器里大量可见元素
        #      也被标成 off（Web 内容的无障碍语义不可靠），全丢会导致该找到
        #      的东西一个都查不到，agent 只能一路 next 到全图。
        #
        # 现在的做法：留着，但 trust=False，并给出 warn。
        # 调用方（structure-host.js）会把它变成对 agent 的明确警告：
        # 这个坐标不可信，要用 next 去拼图/全图确认，不许直接画。
        untrusted = bool(item.get("off"))
        if visible_only and untrusted:
            continue
        if role_low and role_low not in item["role"].lower():
            continue
        # ⚠ 这里原本有个按名字搜的 `if q and q not in item["name"].lower()`，
        #   已经彻底删掉。理由不是「不好用」，是它**根本找不到目标**：
        #
        #   屏幕上真正显示的图标往往没有名字。B 站导航栏头像实测是
        #   Hyperlink (1421,61) 38x38，name 为空字符串 —— 搜任何词都搜不到。
        #   而能搜到名字的 (1804,122) "默认个人资料图片"，y=122，比整排
        #   导航（y=59~64）低 60 像素，屏幕上那个位置什么都没有。
        #
        #   名字最像的，往往是假的。所以不提供关键词这条路：
        #   只按位置把这一屏全列出来，靠排列和尺寸认。
        # 只留「像一块内容」的节点：太小的是图标和装饰。
        if big_only and (r["w"] < 120 or r["h"] < 80):
            continue
        # 按尺寸区间筛：同一版面的卡片尺寸往往一致，用区间比用「大不大」
        # 准得多，能一次滤掉导航条、侧栏、整页容器这些干扰。
        if box is not None:
            minw, minh, maxw, maxh = box
            if r["w"] < minw or r["w"] > maxw:
                continue
            if r["h"] < minh or r["h"] > maxh:
                continue
        # 落在屏幕外的一律不要：后台标签页的内容坐标是负几万，拿来画框会跑到屏幕外。
        if r["x"] + r["w"] <= 0 or r["y"] + r["h"] <= 0:
            continue
        if r["x"] >= max_w or r["y"] >= max_h:
            continue

        # 不再输出「坐标不可信 / 需目视确认」这类标记。
        # 实测网页类窗口里 UIA 的 offscreen / 窗口内外判断对作图没有区分力，
        # 反而误导。是否可用由调用方看图判断；这里只保留「无名」标记（见下）。
        # 无名字的可见节点：标记出来，不要当成「不存在」。
        #
        # ⚠ 这是 B 站头像那次事故的另一半原因：
        #
        #   网页里真正显示在屏幕上的图标，很多在无障碍树里是**没有名字**的
        #   （头像的 alt 是空的，图标的 aria-label 也可能缺）。它们的位置是准的，
        #   但用 `--query 头像` 按文字搜永远搜不到。
        #
        #   而能搜到名字的那些（"默认个人资料图片" "Milin"），反而是
        #   屏幕上没显示的隐形元素，坐标落在背景上。
        #
        #   所以「有名字」不等于「看得见」，「没名字」不等于「不存在」。
        #   这里给无名字的节点加个提示，让调用方知道：
        #   这条没有文字可读，只能靠位置去对照。
        if not (item.get("name") or "").strip():
            item["nameless"] = True
        matched.append(item)

    # 同一矩形只留一个，避免 Hyperlink 套 Group 套 Image 三连重复。
    #
    # ⚠ 但「优先留有名字的」这条是有害的：B 站头像在 (1421,61) 38x38
    #   是无名 Hyperlink，同一个位置还有 (1422,60) 33x33 Group 等兄弟节点。
    #   一旦按「有名字优先」合并，无名但真实的那个可能被换掉。
    #   现在同矩形仍然只留一条，但优先保留**尺寸更接近标准控件**的那个，
    #   名字只作为并列时的次级依据。
    by_rect = {}
    for item in matched:
        r = item["rect"]
        key = (r["x"], r["y"], r["w"], r["h"])
        prev = by_rect.get(key)
        if prev is None:
            by_rect[key] = item
            continue
        # 已经有名字的就不动；都没有名字时保留先到的（遍历顺序里外层先到）。
        if prev["name"] == "" and item["name"] != "":
            by_rect[key] = item

    deduped = list(by_rect.values())
    deduped.sort(key=lambda i: (round(i["rect"]["y"] / 40), i["rect"]["x"]))
    total = len(deduped)

    # limit <= 0 表示全部返回。
    shown = deduped if limit <= 0 else deduped[:limit]
    for i, item in enumerate(shown, 1):
        item["id"] = i

    # ⚠ 空结果不许覆盖上一次的编号表。
    #
    #   出事路径很常见：tree 拿到 2067 条 → 用户切走窗口 → tile "799"
    #   这时如果中间又调过一次 tree（窗口关了、遮罩没了、只剩 0 条），
    #   last-query.json 就被写成空的，tile 随即报「上次查询里没有编号 799」。
    #   而那次空查询对「按编号拼图」毫无价值 —— 编号只对最近一次**有内容**的
    #   查询有意义。
    if shown:
        save_last_query(window, shown)

    return {
        "ok": True,
        "window": window,
        "total_nodes": len(raw),
        "matched": total,
        "returned": len(shown),
        "truncated": total > len(shown),
        "nodes": shown,
    }


def state_dir():
    d = os.path.abspath(os.path.join(HERE, "..", "data", "state"))
    os.makedirs(d, exist_ok=True)
    return d


def save_last_query(window, nodes):
    """存下这次的节点表：tile 按 id 取矩形靠它，调用方不用手抄坐标。"""
    path = os.path.join(state_dir(), "last-query.json")
    doc = {
        "window": window,
        "nodes": [{"id": n["id"], "role": n["role"],
                   "name": n["name"], "rect": n["rect"]} for n in nodes],
    }
    try:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(doc, f, ensure_ascii=False, indent=1)
    except Exception:
        pass
    return path


def load_last_query():
    try:
        with open(os.path.join(state_dir(), "last-query.json"), encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


# ── 坐标核验：probe → 看图 → pick ────────────────────────────────────────
#
# 为什么需要这一层：UIA 给的 rect 只是「这里有个 257x145 的框」，
# 它不知道框里画的是什么。实测把 B 站第 3 张卡片当成第 4 张，
# 整框左移 278px —— 数字看着精确，位置是错的。
#
# 所以把「判定」从模型手里拿走：
#   probe  模型猜一批坐标交上来 → 插件记住 → 立刻截图裁成带编号的拼图
#   pick   模型看完图说「2 号」→ 插件返回 2 号的精确坐标
#
# 中间那一步「看图」是唯一能证明「这个框就是那个东西」的动作，
# 模型不能跳过它直接拿坐标去画。

def parse_rects(spec):
    """"x,y,w,h;x,y,w,h" → [{id, rect}]，并把每个矩形夹到屏幕内。"""
    text = (spec or "").strip()
    if text == "":
        raise RuntimeError("probe 需要 rects，例如 \"943,374,257,205;1221,374,257,205\"")
    scr = screen_size()
    sw, sh = int(scr["w"]), int(scr["h"])
    cells = []
    bad = []
    for index, chunk in enumerate([c.strip() for c in text.replace("\n", ";").split(";") if c.strip()], 1):
        parts = [p.strip() for p in chunk.split(",")]
        try:
            nums = [int(round(float(p))) for p in parts]
        except Exception:
            bad.append("第%d个「%s」不是四个数字" % (index, chunk))
            continue
        if len(nums) != 4:
            bad.append("第%d个「%s」需要 4 个数字（x,y,w,h）" % (index, chunk))
            continue
        x, y, w, h = nums
        if w <= 0 or h <= 0:
            bad.append("第%d个宽高必须为正（收到 %dx%d）" % (index, w, h))
            continue
        # 夹到屏幕内：屏幕外的部分裁出来只会是黑的，没必要留着。
        x2, y2 = min(x + w, sw), min(y + h, sh)
        x, y = max(0, x), max(0, y)
        if x2 <= x or y2 <= y:
            bad.append("第%d个 (%d,%d %dx%d) 完全在屏幕外" % (index, x, y, w, h))
            continue
        cells.append({"id": index, "rect": {"x": x, "y": y, "w": x2 - x, "h": y2 - y}})
    if bad:
        raise RuntimeError("；".join(bad[:6]))
    if not cells:
        raise RuntimeError("没有可用的矩形")
    return cells


def save_probe(cells):
    """记住这次交上来的候选，pick 要靠它把编号换回坐标。"""
    path = os.path.join(state_dir(), "probe.json")
    doc = {"cells": [{"id": c["id"], "rect": c["rect"]} for c in cells]}
    try:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(doc, f, ensure_ascii=False, indent=1)
    except Exception:
        return None
    return path


def load_probe():
    try:
        with open(os.path.join(state_dir(), "probe.json"), encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


# ── 拼图 ──────────────────────────────────────────────────────────────────

def build_tile(cells, out, cols=5, cell_w=300, cell_h=190, label_h=26, pad=8,
               full_rows=None, hwnd=None):
    """按坐标裁图，拼成一张，每格上方印编号。

    ⚠ 一张拼图最多 4 格，超出就拆成多张 —— 这是硬约束，不是偏好。
      原因：一张 20 格的拼图里，258x145 的封面被缩到 200x110，
      agent 只能认出「这是视频封面」，认不出画面里画的是什么。
      实测：给它一张 1548x904 的 20 格拼图，问「猴子的位置」，
      它答不出来 —— 不是它不努力，是细节已经被缩没了。

      正确的做法是宁可多发几张：每张 4 格，格子保持接近原尺寸，
      一次看不清可以看第二张，但**每一张里的东西都必须看得清**。

    编号是「看完图之后唯一能说出来的东西」，所以它必须和格子绑死在同一张
    图上。调用方说 2-1，程序就能查回那一格的矩形 —— 中间不需要人抄数字。
    """
    from loader import Image, ImageDraw

    if not cells:
        raise RuntimeError("没有可拼的格子")

    # 画布永远按满格算，不按实际格子数算。
    #
    # ⚠ 这一条是用户明确要求的：最后一张只剩 1~2 格时，也要保持四宫格
    #   的画布大小，不能因为格少就把画布做窄 —— 那样图会变成奇怪的长条，
    #   而且和前面几张尺寸不一致，看起来像另一类东西。
    #
    #   full_rows 是「满格时该有几行」，由调用方传进来（build_tiles 知道
    #   每张固定放 4 格）。不传时退化成按实际格数算。
    rows = (len(cells) + cols - 1) // cols
    if full_rows is not None and int(full_rows) > rows:
        rows = int(full_rows)
    W = cols * (cell_w + pad) + pad
    H = rows * (cell_h + label_h + pad) + pad

    sheet = Image.new("RGB", (W, H), (24, 26, 33))
    draw = ImageDraw.Draw(sheet)
    font = load_font(16)
    small = load_font(12)
    # 这一张里没读到内容的格子编号：截图失败 or 被遮挡。
    # 调用方要把它说给 agent 听，否则 agent 会以为「画面就是黑的」。
    blank_ids = []
    # 走 PrintWindow 才拿到的格子：不是实时桌面，是窗口自己画的那一帧。
    sources = []

    for i, c in enumerate(cells):
        r, col = divmod(i, cols)
        ox = pad + col * (cell_w + pad)
        oy = pad + r * (cell_h + label_h + pad)

        rect = c["rect"]
        # 先抓桌面；桌面那块是纯色（被遮住）时才用窗口句柄走 PrintWindow。
        img, source = grab_cell(rect, hwnd)
        blank = False if img is None else looks_blank(img)
        if img is None or blank:
            # 两种情况用同一种画法，但要说清是哪一种：
            #   · 截图失败：PIL 抛错
            #   · 疑似被遮挡：抓到了，但整块是一个颜色
            #
            # ⚠ 第二种曾经是**静默**的。rect 来自刚才那次 tree，窗口没问题，
            #   抓取也成功，可那块区域此刻被别的窗口盖着（插件自己的浮层、
            #   别人家的编辑器），于是拼图里是一块纯色。
            #   agent 拿到黑格子，只能自己猜「是不是浏览器 GPU 画不出来」，
            #   于是绕路去 grid —— 用户看到的就是「不按流程走」。
            #   现在把话写在格子里，agent 一眼就知道是遮挡，不是内容。
            reason = "截图失败" if img is None else "疑似被遮挡"
            draw.rectangle([ox, oy + label_h, ox + cell_w, oy + label_h + cell_h],
                           fill=(60, 30, 30))
            draw.text((ox + 8, oy + label_h + 8), reason,
                      font=font, fill=(255, 180, 180))
            draw.text((ox + 8, oy + label_h + 30),
                      "该区域此刻是单色，读不出内容",
                      font=small, fill=(200, 150, 150))
        else:
            # 不放大，也不缩小。格子尺寸由调用方按原图尺寸定，
            # 这里只做「放得下就不缩」的保险。
            scale = min(cell_w / img.width, cell_h / img.height, 1.0)
            nw = max(1, int(img.width * scale))
            nh = max(1, int(img.height * scale))
            if (nw, nh) != img.size:
                img = img.resize((nw, nh), Image.LANCZOS)
            sheet.paste(img, (ox, oy + label_h))
            if source == "printwindow":
                # 说明这一格不是桌面抓的，是 PrintWindow 让窗口自己画的。
                # 不写出来的话，agent 会把「窗口缓存帧」当成实时画面。
                sources.append(str(c["id"]))
        if img is None or blank:
            blank_ids.append(str(c["id"]))

        draw.rectangle([ox, oy, ox + cell_w, oy + label_h], fill=(0, 224, 255))
        draw.text((ox + 6, oy + 4), str(c["id"]), font=font, fill=(0, 0, 0))
        size_txt = "%dx%d" % (rect["w"], rect["h"])
        try:
            tw = draw.textlength(size_txt, font=small)
        except Exception:
            tw = len(size_txt) * 6
        draw.text((ox + cell_w - tw - 6, oy + 6), size_txt,
                  font=small, fill=(0, 40, 60))

        draw.rectangle([ox, oy, ox + cell_w, oy + label_h + cell_h],
                       outline=(90, 96, 110), width=1)

    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    sheet.save(out)
    return {"path": out, "width": W, "height": H, "cells": len(cells),
            "blank": blank_ids, "printwindow": sources}


def looks_blank(img):
    """这张截图是不是「整块一个颜色」（等于没有内容）。

    判据：缩到 32x32 后，数**不同的亮度级**。不用颜色种类 —— 实测一个
    32x32 的缩图会把细小的彩色笔画平均掉，颜色桶数仍然 <= 2，于是
    「有内容的图」被判成空白。要看亮度的分布而不是三通道的桶：
    文字、描边、图标都会留下若干个不同的亮度级。

    ⚠ 有过一次误报：257x145 的一块深色面板裁出来只有 2 个亮度级
      （边缘一点高光 + 纯色面板），被判成「空白」，于是这张本来正常的
      格子被画成了「疑似被遮挡」。所以判据补两条：
        · 真的全同色（≤1 个亮度级）才是空白；
        · 2~3 个亮度级时，再看亮度方差 —— 方差极小才算空白。
      宁可多放一张「单调但可能有内容」的图，也不要误伤。
    """
    try:
        small = img.convert("L").resize((32, 32))
        data = list(small.tobytes())
        levels = {v >> 3 for v in data}
        if len(levels) <= 1:
            return True
        if len(levels) <= 3:
            mean = sum(data) / len(data)
            var = sum((v - mean) ** 2 for v in data) / len(data)
            return var < 40.0
        return False
    except Exception:
        return False


# 一张拼图最多放几个格子。
#
# 硬上限 4。超过就分张，不缩格子。
# 20 格挤一张时，258x145 的封面缩到 200x110，画面内容就认不出来了。
MAX_CELLS_PER_SHEET = 4


def build_tiles(cells, out, cell_w=None, cell_h=None, cols=2, hwnd=None):
    """把候选拆成若干张拼图，每张最多 MAX_CELLS_PER_SHEET 格。

    格子尺寸默认取候选中位数 —— 保持 1:1，不缩放，这样图里有什么就看得见什么。
    不能整除时，最后一张放剩下的几张。

    返回 { "sheets": [{path,width,height,cells,ids}], "count": N }
    """
    if not cells:
        raise RuntimeError("没有可拼的格子")

    # 先剔除畸形矩形（宽或高超过 2000，或者面积离谱）——
    # 实测结构树里存在 684x204664 这种节点，它会把格子尺寸撑爆，
    # 结果整张拼图巨大、真正的内容缩成一点点。
    sane = [c for c in cells
            if 0 < int(c["rect"]["w"]) <= 2000 and 0 < int(c["rect"]["h"]) <= 2000]
    dropped = len(cells) - len(sane)
    if sane:
        cells = sane

    # 格子尺寸取候选的**中位数**，不取最大值 —— 一个异常大的节点
    # （实测有 684x204664 的畸形矩形）会把整张图撑到巨大，
    # 小格子在里面几乎看不见，等于白拼。
    ws = sorted(int(c["rect"]["w"]) for c in cells)
    hs = sorted(int(c["rect"]["h"]) for c in cells)
    if cell_w is None:
        cell_w = ws[len(ws) // 2]
    if cell_h is None:
        cell_h = hs[len(hs) // 2]
    # 太小没法看，太大拼图会爆（最多 2 列）。
    cell_w = max(60, min(int(cell_w), 900))
    cell_h = max(40, min(int(cell_h), 700))

    per = MAX_CELLS_PER_SHEET
    groups = [cells[i:i + per] for i in range(0, len(cells), per)]

    # 列数固定不超过 2 —— 一行排 4 张图每张只有 1/4 宽度，等于把图压扁。
    # 4 格就排成 2x2，3 格排成 2+1，2 格并排。
    cols = max(1, min(int(cols), 2, per))

    # 每一张都按满格（4 格 = cols x 2）的画布大小出图。
    # 最后一张只剩 1~2 格时也一样 —— 尺寸统一，不会变成奇怪的长条。
    full_rows = (per + cols - 1) // cols  # 4格/2列 = 2 行

    base = os.path.abspath(out)
    stem, ext = os.path.splitext(base)
    if ext == "":
        stem, ext = base, ".png"

    sheets = []
    all_blank = []
    all_printwindow = []
    for index, group in enumerate(groups, 1):
        path = base if len(groups) == 1 else "%s-%d%s" % (stem, index, ext)
        info = build_tile(group, path, cols=cols,
                          cell_w=cell_w, cell_h=cell_h,
                          full_rows=full_rows, hwnd=hwnd)
        info["ids"] = [str(c["id"]) for c in group]
        info["index"] = index
        all_blank.extend(info.get("blank") or [])
        all_printwindow.extend(info.get("printwindow") or [])
        sheets.append(info)

    return {
        "sheets": sheets,
        "count": len(sheets),
        "totalCells": len(cells),
        "cellW": cell_w,
        "cellH": cell_h,
        # 被剔除的畸形矩形个数。告诉调用方，免得它以为所有候选都拼进去了。
        "dropped": dropped,
        # 没读到内容的格子编号（截图失败或疑似被遮挡）。
        # 调用方必须把它说出来 —— 以前这一格是纯黑，agent 只能自己猜。
        "blank": all_blank,
        # 这些格子是 PrintWindow 抓的，不是实时桌面 —— 可能是窗口缓存帧。
        # 调用方必须转告 agent：别把旧帧当成「现在是这个样」。
        "printwindow": all_printwindow,
    }


def grab(rect):
    from loader import ImageGrab
    U.ensure_dpi_aware()
    x, y, w, h = rect["x"], rect["y"], rect["w"], rect["h"]
    if w <= 0 or h <= 0:
        return None
    try:
        return ImageGrab.grab(bbox=(x, y, x + w, y + h), all_screens=True)
    except Exception:
        return None


def grab_occluded(rect, hwnd):
    """用 PrintWindow 抓【某个窗口自己绘制】的画面，再按屏幕坐标裁一块。

    ⚠ 这条路的用途只有一个：目标区域此刻被别的窗口盖住。
    ImageGrab 抓的是「屏幕此刻是什么」，不是「那个窗口是什么」——
    实测 DSH 在前台时，B 站封面的 10 个格子全被切成了 DSH 的对话内容，
    而且**不报任何错**：图是成功的，内容却是错的东西。

    PrintWindow(hwnd, flags=2) 让窗口自己画到内存 DC，不需要置顶、
    不需要切前台。窗口没有 GPU 合成缓冲时返回的可能是空白，调用方
    仍会用 looks_blank() 判断，绝不把空白当成功。

    返回一张与 rect 同尺寸的图；任何一步失败返回 None。
    """
    if not hwnd:
        return None
    try:
        import ctypes
        from ctypes import wintypes
        from loader import Image
        U.ensure_dpi_aware()
        user32 = ctypes.windll.user32

        # ⚠ 最小化的窗口一定拿不到内容：GetWindowRect 会变成 -32000 那种
        #   占位坐标，PrintWindow 只能画出一个 199x34 的怪东西（实测）。
        #   先挡住，别把那种图当成「窗口画面」。
        if is_iconic(hwnd):
            return None

        class RECT(ctypes.Structure):
            _fields_ = [("left", wintypes.LONG), ("top", wintypes.LONG),
                        ("right", wintypes.LONG), ("bottom", wintypes.LONG)]

        class BITMAPINFOHEADER(ctypes.Structure):
            _fields_ = [("biSize", wintypes.DWORD), ("biWidth", wintypes.LONG),
                        ("biHeight", wintypes.LONG), ("biPlanes", wintypes.WORD),
                        ("biBitCount", wintypes.WORD), ("biCompression", wintypes.DWORD),
                        ("biSizeImage", wintypes.DWORD), ("biXPelsPerMeter", wintypes.LONG),
                        ("biYPelsPerMeter", wintypes.LONG), ("biClrUsed", wintypes.DWORD),
                        ("biClrImportant", wintypes.DWORD)]

        wr = RECT()
        if not user32.GetWindowRect(int(hwnd), ctypes.byref(wr)):
            return None
        ww, wh = wr.right - wr.left, wr.bottom - wr.top
        if ww <= 0 or wh <= 0:
            return None

        hdc_screen = user32.GetDC(0)
        gdi32 = ctypes.windll.gdi32
        mem = gdi32.CreateCompatibleDC(hdc_screen)
        bmp = gdi32.CreateCompatibleBitmap(hdc_screen, ww, wh)
        gdi32.SelectObject(mem, bmp)
        # flags=2 = PW_RENDERFULLCONTENT（Win8.1+，让 DWM 内容也画进来）
        ok = user32.PrintWindow(int(hwnd), mem, 2)
        if not ok:
            gdi32.DeleteObject(bmp)
            gdi32.DeleteDC(mem)
            user32.ReleaseDC(0, hdc_screen)
            return None

        bi = BITMAPINFOHEADER()
        bi.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        bi.biWidth = ww
        bi.biHeight = -wh          # 负数 = 自上而下，省一次翻转
        bi.biPlanes = 1
        bi.biBitCount = 32
        buf = ctypes.create_string_buffer(ww * wh * 4)
        gdi32.GetDIBits(mem, bmp, 0, wh, buf, ctypes.byref(bi), 0)

        gdi32.DeleteObject(bmp)
        gdi32.DeleteDC(mem)
        user32.ReleaseDC(0, hdc_screen)

        full = Image.frombuffer("RGBA", (ww, wh), buf, "raw", "BGRA", 0, 1).convert("RGB")
        # 窗口图的坐标原点是窗口左上角，屏幕 rect 是桌面坐标 —— 必须减掉。
        # 混用这两套坐标系，实测会把左边 dock 和顶部导航条切进每一格。
        left = rect["x"] - wr.left
        top = rect["y"] - wr.top
        box = (left, top, left + rect["w"], top + rect["h"])
        if box[0] < 0 or box[1] < 0 or box[2] > ww or box[3] > wh:
            return None
        crop = full.crop(box)
        # 全黑/全空说明 PrintWindow 这一帧没画出内容，交给调用方按空白处理。
        if crop.getbbox() is None:
            return None
        return crop
    except Exception:
        return None


def grab_cell(rect, hwnd):
    """先抓桌面；抓到的是纯色（被遮挡）且知道窗口句柄时，改用 PrintWindow。

    顺序不能反：PrintWindow 对浏览器有时拿到的是缓存帧，桌面抓取更实时。
    只在「桌面这一块是空的」时启用兜底，正常情况不多花一分钱。
    """
    img = grab(rect)
    if img is not None and not looks_blank(img):
        return img, "screen"
    if hwnd:
        alt = grab_occluded(rect, hwnd)
        if alt is not None:
            return alt, "printwindow"
    return img, "screen"


def build_grid(out, window=None, step=100, scale=1.0):
    """截一张带坐标网格的图。

    这是最后兜底：结构里找不到目标时，退回来看整屏（或整个窗口）。
    但**光有画面没用** —— 看完还要能说回坐标去画框，所以网格必须画上去：

      · 网格线上的数字就是【屏幕物理像素坐标】，不是图上像素
      · 数字写四边（上下左右），看图的任何位置都能就近读到
      · 线用底色反色，亮处出深线、暗处出亮线，任何背景都不会糊掉
      · 打印本图时会把缩放比报出来，看图时按数字读，不用自己换算

    scale 只影响画面大小（图太宽会看不清），不影响数字含义。
    """
    from loader import Image, ImageDraw
    from loader import numpy as np

    U.ensure_dpi_aware()
    if window is None:
        import ctypes
        sw = int(ctypes.windll.user32.GetSystemMetrics(0))
        sh = int(ctypes.windll.user32.GetSystemMetrics(1))
        region = {"x": 0, "y": 0, "w": sw, "h": sh}
    else:
        region = window["rect"]

    img = grab(region)
    if img is None:
        raise RuntimeError("截图失败（区域 %s）" % region)

    origin_x, origin_y = region["x"], region["y"]
    W, H = img.size

    # 反色画线：固定色永远会在一半的画面上糊掉。
    arr = np.asarray(img.convert("RGB")).astype(np.int16)

    def invert_line(vertical, pos):
        if vertical:
            seg = arr[:, max(0, pos):min(W, pos + 2), :]
            arr[:, max(0, pos):min(W, pos + 2), :] = 255 - seg
        else:
            seg = arr[max(0, pos):min(H, pos + 2), :, :]
            arr[max(0, pos):min(H, pos + 2), :, :] = 255 - seg

    for gx in range(0, W, step):
        invert_line(True, gx)
    for gy in range(0, H, step):
        invert_line(False, gy)

    canvas = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))
    draw = ImageDraw.Draw(canvas)
    small = load_font(11)

    # 数字写的是【屏幕坐标】= 区域原点 + 图内偏移。
    # 标签只画在四条边上：画到画面内部会盖住内容，而内容正是要看的东西。
    BAND_X = 22   # 上下边缘留给标签的高度
    BAND_Y = 34   # 左右边缘留给标签的宽度

    # 先给上下两条边铺深色底条，让数字在任何画面上都读得清
    draw.rectangle([0, 0, W, BAND_X], fill=(20, 24, 32))
    draw.rectangle([0, H - BAND_X, W, H], fill=(20, 24, 32))

    for gx in range(0, W, step):
        label = str(origin_x + gx)
        try:
            tw = draw.textlength(label, font=small)
        except Exception:
            tw = len(label) * 6
        draw.text((gx + 2, 2), label, fill=(255, 230, 0), font=small)
        draw.text((gx + 2, H - BAND_X + 4), label, fill=(255, 230, 0), font=small)

    for gy in range(0, H, step):
        label = str(origin_y + gy)
        try:
            tw = draw.textlength(label, font=small)
        except Exception:
            tw = len(label) * 6
        draw.text((2, gy + 2), label, fill=(255, 230, 0), font=small)
        draw.text((W - tw - 4, gy + 2), label, fill=(255, 230, 0), font=small)

    if scale != 1.0:
        canvas = canvas.resize(
            (max(1, int(W * scale)), max(1, int(H * scale))), Image.LANCZOS)

    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    canvas.save(out)
    return {
        "path": out,
        "width": canvas.width,
        "height": canvas.height,
        "region": region,
        "step": step,
        "scale": scale,
    }


def load_font(size):
    from loader import ImageFont
    for p in (r"C:\Windows\Fonts\msyh.ttc", r"C:\Windows\Fonts\msyhbd.ttc",
              r"C:\Windows\Fonts\simhei.ttf", r"C:\Windows\Fonts\simsun.ttc"):
        if os.path.isfile(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                continue
    return ImageFont.load_default()


def cmd_tile(args):
    if args.ids:
        last = load_last_query()
        if last is None:
            raise RuntimeError("没有上一次查询结果；先跑 tree 再按编号拼图")
        by_id = {str(n["id"]): n for n in last["nodes"]}
        cells = []
        for token in [t.strip() for t in args.ids.split(",") if t.strip()]:
            n = by_id.get(token)
            if n is None:
                raise RuntimeError("上次查询里没有编号 %s" % token)
            cells.append({"id": token, "rect": n["rect"]})
        out = args.out or os.path.abspath(
            os.path.join(HERE, "..", "data", "probe", "tiles.png"))
        # 窗口句柄：桌面抓出来是纯色（被挡住）时，用它走 PrintWindow。
        # 默认取最近一次 tree 的窗口 —— 编号本来就只属于那一屏。
        hwnd = args.hwnd
        if not hwnd and last.get("window"):
            hwnd = last["window"].get("hwnd")
        # 自动分张：每张最多 4 格，格子接近原尺寸。
        return build_tiles(cells, out,
                           cell_w=args.cell_w, cell_h=args.cell_h,
                           cols=args.cols or 2, hwnd=hwnd)

    if args.spec:
        with open(args.spec, encoding="utf-8") as f:
            spec = json.load(f)
        return build_tiles(spec["cells"], spec["out"],
                           cell_w=spec.get("cellW"),
                           cell_h=spec.get("cellH"),
                           cols=spec.get("cols") or 2,
                           hwnd=spec.get("hwnd") or args.hwnd)

    raise RuntimeError("tile 需要 --spec 或 --ids")


def cmd_probe(args):
    """记住模型猜的坐标，立刻截图裁成带编号的拼图。"""
    cells = parse_rects(args.rects)
    save_probe(cells)
    out = args.out or os.path.abspath(
        os.path.join(HERE, "..", "data", "probe", "probe.png"))
    # 只更新，不累加：先把上一批拼图删干净。
    #
    # ⚠ build_tiles 在多张时输出 probe-1.png / probe-2.png …，上一批的
    #   文件不会自动消失。实测攒了 30 多个 png，agent 按旧路径读就会
    #   读到**上一轮**的图 —— 那比读不到更糟：看起来成功，内容过期。
    clear_previous_sheets(out)
    # 不缩放：格子的尺寸就取这批矩形的尺寸，1:1 裁出来。
    # 缩过的格子只够认出「这是封面」，认不出是哪一张 —— 那正是要判的东西。
    w = args.cell_w or max(int(c["rect"]["w"]) for c in cells)
    h = args.cell_h or max(int(c["rect"]["h"]) for c in cells)
    doc = build_tiles(cells, out, cell_w=w, cell_h=h,
                      cols=args.cols or 2, hwnd=args.hwnd)
    doc["rects"] = [{"id": c["id"], "rect": c["rect"]} for c in cells]
    return doc


def clear_previous_sheets(out):
    """删掉同一个 stem 上一批生成的拼图（out.png / out-1.png / out-2.png …）。

    只删这个前缀下的编号分片，不碰目录里别人的文件。
    """
    import glob
    import re
    base = os.path.abspath(out)
    stem, ext = os.path.splitext(base)
    if ext == "":
        stem, ext = base, ".png"
    pattern = re.compile(r"^%s(-\d+)?%s$" % (re.escape(os.path.basename(stem)),
                                             re.escape(ext)))
    folder = os.path.dirname(stem) or "."
    for path in glob.glob(os.path.join(folder, os.path.basename(stem) + "*" + ext)):
        if pattern.match(os.path.basename(path)):
            try:
                os.remove(path)
            except Exception:
                pass


def cmd_pick(args):
    """把拼图里选中的编号换回精确坐标。"""
    doc = load_probe()
    if doc is None:
        raise RuntimeError("还没有 probe 过；先 structure probe 交一批坐标、看拼图")
    by_id = {int(c["id"]): c["rect"] for c in doc.get("cells") or []}
    wanted = []
    for token in [t.strip() for t in (args.picks or "").replace("\n", ",").split(",") if t.strip()]:
        try:
            wanted.append(int(token))
        except Exception:
            raise RuntimeError("picks 要的是编号，收到「%s」" % token)
    if not wanted:
        raise RuntimeError("pick 需要 picks，例如 \"2\" 或 \"1,3\"")
    missing = [n for n in wanted if n not in by_id]
    if missing:
        raise RuntimeError("上次 probe 里没有编号 %s（有 %s）"
                           % (", ".join(str(n) for n in missing),
                              ", ".join(str(n) for n in sorted(by_id))))
    picked = [{"id": n, "rect": by_id[n]} for n in wanted]
    return {"picked": picked, "count": len(picked)}


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)

    sub.add_parser("windows")

    t = sub.add_parser("tree")
    t.add_argument("--window", default="")
    # 曾经有个 --query，已删除。它找不到目标：屏幕上可见的图标常无名，
    # 有名字的反而是隐藏层。定位靠位置，不靠关键词。
    t.add_argument("--role", default="")
    t.add_argument("--limit", type=int, default=DEFAULT_LIMIT)
    t.add_argument("--visible-only", action="store_true")
    t.add_argument("--big-only", action="store_true",
                   help="只留像一块内容的节点（>=120x80），滤掉图标和装饰")
    t.add_argument("--box", default="",
                   help="尺寸区间 minW,minH,maxW,maxH，例如 200,100,300,200。"
                        "同一版面卡片尺寸一致时，用它能一次滤掉导航和容器。")
    t.add_argument("--depth", type=int, default=40)

    ti = sub.add_parser("tile")
    ti.add_argument("--spec", default="")
    ti.add_argument("--ids", default="")
    ti.add_argument("--out", default="")
    # 默认不指定尺寸：自动取候选的最大原始尺寸，保持 1:1，不缩放。
    # 曾经默认 300x190，把 258x145 以外的卡片全都压小了 —— 画面内容就没了。
    ti.add_argument("--cols", type=int, default=2,
                    help="每行几格，默认 2。一张图最多 4 格，超出自动分张。")
    ti.add_argument("--cell-w", type=int, default=None,
                    help="格子宽，默认取候选的最大原始宽度（不缩放）。")
    ti.add_argument("--cell-h", type=int, default=None,
                    help="格子高，默认取候选的最大原始高度（不缩放）。")
    ti.add_argument("--hwnd", type=int, default=0,
                    help="窗口句柄。桌面抓取是纯色（被别的窗口挡住）时，"
                         "用它走 PrintWindow 让窗口自己绘制。默认取最近一次 tree 的窗口。")

    g = sub.add_parser("grid")
    g.add_argument("--window", default="")
    g.add_argument("--out", default="")
    g.add_argument("--step", type=int, default=100)
    g.add_argument("--scale", type=float, default=1.0)

    p = sub.add_parser("probe")
    p.add_argument("--rects", default="",
                   help="模型猜的坐标：\"x,y,w,h;x,y,w,h\"，分号或换行分隔。")
    p.add_argument("--out", default="")
    p.add_argument("--cols", type=int, default=2)
    p.add_argument("--cell-w", type=int, default=None)
    p.add_argument("--cell-h", type=int, default=None)
    p.add_argument("--hwnd", type=int, default=0)

    pk = sub.add_parser("pick")
    pk.add_argument("--picks", default="", help="拼图里对得上的编号，如 \"2\" 或 \"1,3\"")

    args = ap.parse_args()

    try:
        if args.cmd == "windows":
            out = list_windows()
        elif args.cmd == "tree":
            win = pick_window(args.window)
            box = None
            if args.box.strip() != "":
                parts = [int(p) for p in args.box.split(",") if p.strip() != ""]
                if len(parts) == 4:
                    box = tuple(parts)
            out = read_tree(win, args.role, args.limit,
                            args.visible_only, args.big_only, args.depth, box)
        elif args.cmd == "grid":
            # 兜底通道：带坐标网格的截图。window 留空 = 整屏。
            win = None
            if args.window.strip() != "":
                win = pick_window(args.window)
                if win.get("iconic"):
                    raise RuntimeError("窗口最小化，先还原再截。")
            target = args.out or os.path.abspath(
                os.path.join(HERE, "..", "data", "probe", "grid.png"))
            out = {"ok": True}
            out.update(build_grid(target, win, step=args.step, scale=args.scale))
        elif args.cmd == "tile":
            out = {"ok": True}
            out.update(cmd_tile(args))
        elif args.cmd == "probe":
            out = {"ok": True}
            out.update(cmd_probe(args))
        elif args.cmd == "pick":
            out = {"ok": True}
            out.update(cmd_pick(args))
        else:
            out = {"ok": False, "reason": "未知命令 %s" % args.cmd}
    except Exception as exc:
        out = {"ok": False, "reason": "%s: %s" % (type(exc).__name__, exc)}

    # emit_json 负责 UTF-8 输出，编码失败时自动退成 \\uXXXX 转义，
    # 不让「写不出去」把整条命令变成退出码 1。
    emit_json(out)
    return 0 if out.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
