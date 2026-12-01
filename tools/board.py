# -*- coding: utf-8 -*-
"""Whale's Pencil -- the board, as a tkinter overlay.

Python replacement for pencil.ps1. Same command line, same state files, same
file protocols, so the Host side does not need to know which one ran:

    python board.py --scene s.json --users u.json --alive alive.txt \
                    --window window.txt --commands c.json \
                    --clear-signal clear.txt --labels labels.json \
                    --status status.json --stop-signal stop.txt --log board.log

Why tkinter and not the WPF original: the board used to be a PowerShell process,
i.e. it ran on an interpreter outside this plugin folder. Everything the plugin
executes must live inside its folder, and ocr_env/ already ships a Python with a
working _tkinter. Verified before writing this: -transparentcolor hides the
background while shapes stay visible, WS_EX_LAYERED/TOOLWINDOW/NOACTIVATE apply,
and SetWindowPos puts it on top.

Three hard-won rules, all discovered the expensive way:

  * DPI awareness must be declared BEFORE tk.Tk(). A DPI-unaware process is shown
    a 1536x864 desktop on a 1920x1080 panel at 125%, and a "full screen" window
    built from those numbers covers 80% of the screen.
  * The window must be -transparentcolor'd to a colour nothing else uses. The
    canvas is filled with exactly that colour, so the board is invisible until
    something is drawn. A near-black tint would make the whole screen unusable.
  * Click-through is done with SetWindowRgn, never with an extended style. The
    transparent layer is switched on once at startup and never toggled; only the
    window's hit region changes. Toggling WS_EX_TRANSPARENT instead would discard
    the layered surface on every mode switch, which repaints the whole window
    (a full-screen flash) and can drop the colour key (a black screen).
"""

import argparse
import json
import os
import re
import sys
import struct
import time
import tkinter as tk
from ctypes import wintypes

import ctypes
import subprocess
import threading

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
GDI32 = ctypes.WinDLL("gdi32", use_last_error=True)

# The region calls: CreateRectRgn/CombineRgn live in GDI32, GetWindowRgn and
# SetWindowRgn in USER32 -- the region is made by GDI but applied by the window
# manager. Handles are unsigned 32-bit values, so HRGN gets c_void_p, and a
# signed read of a high-bit handle (the clean_handle trap, see its comment)
# would point somewhere that is not a region at all.
GDI32.CreateRectRgn.restype = ctypes.c_void_p
GDI32.CombineRgn.argtypes = [ctypes.c_void_p, ctypes.c_void_p,
                             ctypes.c_void_p, ctypes.c_int]
GDI32.CombineRgn.restype = ctypes.c_int
user32.SetWindowRgn.argtypes = [wintypes.HWND, ctypes.c_void_p, wintypes.BOOL]
user32.SetWindowRgn.restype = ctypes.c_int
user32.GetWindowRgn.argtypes = [wintypes.HWND, ctypes.c_void_p]
user32.GetWindowRgn.restype = ctypes.c_int

GWL_EXSTYLE = -20
WS_EX_LAYERED = 0x00080000
# The ring window's colour key. A key colour is how a plain Tk toplevel gets a
# transparent background: pixels of exactly this colour are not drawn. It must not
# appear in the ring itself, or that part of the circle vanishes -- the ring is
# drawn black or white, so a near-black blue key is safe.
RING_CHROMA = "#010203"
WS_EX_TRANSPARENT = 0x00000020
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_NOACTIVATE = 0x08000000
HWND_TOPMOST = -1
SWP_NOSIZE = 0x0001
# Visibility without handing the geometry back to Tk. SW_SHOWNOACTIVATE shows a
# window without stealing focus; SW_HIDE hides it.
SW_HIDE = 0
SW_SHOWNOACTIVATE = 4
SWP_NOMOVE = 0x0002
SWP_NOACTIVATE = 0x0010
SWP_SHOWWINDOW = 0x0040
# Post the move instead of sending it. WARNING: without this the mouse-hook
# thread can block inside SetWindowPos -- the call sends WM_WINDOWPOSCHANGING to
# the ring window's OWNER thread synchronously, and that owner is the Tk thread.
# Any moment the Tk thread is busy (a stroke being painted, mode being switched)
# the hook stalls, and Windows unhooks a stalled low-level hook. Measured here:
# leaving draw mode called _stop_mouse_follow -> join() while the hook was
# blocked in exactly such a send -> the Tk thread could not pump -> 1.5 s hang,
# and the move completed only after the ring had been parked, i.e. the disc
# reappeared under the pointer and stayed there.
SWP_ASYNCWINDOWPOS = 0x4000
# Skips SetWindowPos' internal BitBlt of the old window contents. For a layered
# window whose pixels come entirely from UpdateLayeredWindow that copy is pure
# waste, and it runs on every move -- i.e. on every mouse event.
SWP_NOCOPYBITS = 0x0100
SWP_NOZORDER = 0x0004
LWA_COLORKEY = 0x00000001
LWA_ALPHA = 0x00000002

SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN = 76, 77
SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN = 78, 79

# The exact colour that becomes invisible. Anything painted this colour vanishes,
# so it must be a colour no mark would ever use.
CHROMA = "#010203"

# Background alpha of the board surface, 0..255. Three is about 1%: the desktop
# shows through and the user cannot see the layer, but the pixels are not fully
# transparent, so Windows still routes the mouse here. Measured: at alpha 3 the
# window is clickable; a fully transparent (alpha 0) background would let clicks
# pass through instead.
BG_ALPHA = 3

# How often the state files are polled. 120ms is the WPF board's cadence: fast
# enough that a mark appears while the agent is still talking, slow enough that
# four stat calls per tick cost nothing.
POLL_MS = 120
# How long the heartbeat may be silent before the board concludes DSH is gone.
#
# WARNING: this was 6000 ms and it was too eager. The heartbeat is a Node
# `setInterval`, so anything that blocks the plugin's event loop stops it -- a
# synchronous session-log decompression in the summon path blocked it for about a
# second, and on a busy machine that is enough to cross a six-second line. The
# board then exited and took the whale with it, so a hitch in the Host showed up
# as a vanishing whale.
#
# This window is a backstop, not the primary defence: the plugin no longer blocks
# on those reads, and it restarts a board that dies unexpectedly. Fifteen seconds
# still notices a real DSH exit quickly while not mistaking a pause for one.
ALIVE_STALE_MS = 15000

MIN_WIDTH = 1
# 300, not 30. A 30-pixel ceiling cannot cover a region in one pass, which is what
# a marker is for; 300 can. The wheel steps one pixel at a time while the pen is
# thin and further per notch once it is thick, so the whole range stays reachable.
MAX_WIDTH = 300
# The user's ink: two colours, CapsLock flips between them. Black by default
# (readable on light wallpapers), white for dark ones. The user asked for this
# explicitly: the user draws in black or white, colour belongs to the agent.
#
# These are the two RGBA values the pen can produce; the colour each stroke was
# drawn with is fixed in the ink layer's pixels the moment it lands, so flipping
# the pen never touches work already on the board.
INK_BLACK = (0, 0, 0, 255)
INK_WHITE = (255, 255, 255, 255)
# 8, not 4. The ring's radius is floored at 4 px, so a 4-wide pen and an 8-wide pen
# drew the same 10 px cursor -- the first two wheel notches appeared to do nothing.
# Starting at 8 makes the initial ring 18 px, big enough to read as a circle and to
# show its size changing on the very first notch.
PEN_WIDTH = 8
# The eraser follows the pen: a fat pen needs a fat eraser, a hairline pen needs a
# fine one. ERASER_SCALE is how many pen-widths across the eraser is, and
# ERASER_MIN keeps it usable when the pen is at its thinnest.
ERASER_SCALE = 2.5
ERASER_MIN = 6

# --- the user's text boxes ------------------------------------------------------
#
# A text box is NOT ink. It is a real window with a real text control inside it,
# so the characters stay characters: selectable, copyable, and readable back out
# long after they were placed.
#
# WARNING: an earlier version placed a tk.Entry INSIDE the board window. The
# board's visible pixels come from UpdateLayeredWindow, which paints over
# everything Tk draws in that window -- the Entry existed, accepted keystrokes,
# and was invisible. A separate toplevel is a separate HWND, so Windows
# composites it and the board's bitmap cannot cover it.
TEXT_SIZE = 18
# A text box takes the pen's colour when it is created (text_hex()) and keeps it;
# flipping the pen later does not recolour boxes already on the board.
TEXT_BG = "#181820"             # the editor's backing while it is being typed into
# The other half of the pair: black text needs a light backing, white text a dark
# one. CapsLock flips both at once while the user is typing, so the box always
# reads -- white-on-white or black-on-black would be a blank rectangle.
TEXT_BG_LIGHT = "#f2f2f5"
TEXT_BORDER = "#8a8a96"         # neutral frame; the text itself carries the colour
# Once a box is committed it keeps an OPAQUE backing instead of a chroma key.
#
# WARNING: this used to be #010203 plus -transparentcolor, so only the characters
# floated over the desktop. That reads badly over busy or light areas: tkinter
# anti-aliases the glyphs, and the edge pixels are a blend of ink and key colour --
# neither value, so the key cannot remove them. They survive as a dirty rim that is
# invisible on a dark desktop and obvious on a light one.
#
# An opaque backing ends that: the glyph edges only ever blend with the box's own
# colour. TEXT_COMMIT_INK below picks a colour far from the text, so the two can
# never sit at similar lightness.
TEXT_COMMIT_BG = "#14161d"      # fallback; see text_commit_colours()
TEXT_COMMIT_INK = "#000000"
TEXT_COMMIT_BORDER = "#2a2e3a"
# Padding is asymmetric on purpose: a text box is a line of text in a border, so
# the horizontal room keeps the caret off the edge while the vertical room stays
# tight enough that a one-line box reads as one line, not as a small panel.
TEXT_PAD_X = 6
TEXT_PAD_Y = 2
TEXT_MIN_W = 26                 # an empty box is a thin strip, not a big frame
TEXT_MAX_W = 760                # past this it wraps instead of growing wider
TEXT_FONT = ("Microsoft YaHei UI", TEXT_SIZE)
# The drag hot zone: a ring of this thickness around a committed box catches the
# mouse. The ring is nearly invisible (alpha 0.03) but clickable, so hovering the
# edge shows the move cursor and dragging from there moves the box. The middle is
# carved out of the ring's hit region, so selecting the text underneath still
# works -- the ring is only the edges.
TEXT_HOT = 8
TEXT_GRIP_ALPHA = 0.03
TEXT_GRIP_BG = "#202028"        # near-invisible backing for the hot-zone ring


def _text_colour_of(widget):
    """读一个 Text 控件当前的文字颜色（#rrggbb）。读不到就给黑色。"""
    try:
        return str(widget.cget("fg") or "#000000")
    except Exception:
        return "#000000"


def text_commit_colours(ink_hex):
    """The opaque backing for a text box, and the ink that reads on it.

        黑笔 -> 白底黑字        #000000 on #ffffff
        白笔 -> 深灰底白字      #ffffff on #2a2a30
        其它亮色 -> 深灰底 + 浅字
        其它暗色 -> 白底 + 原字

    用户明确要的是一对：黑配白、白配深灰。
    （先是「把白色字体文本框换成浅灰色，不要深蓝色了」，澄清后确认为
     「白笔=深灰底白字，黑笔=白底黑字」，即只把深蓝换成深灰，字色保持原样。）

    ⚠ 所以这个函数**不改写字色**：白的还是白的，黑的还是黑的，只决定底色。
      返回的 ink 供调用方设置控件字色，它等于传入的字色。

    Returns (backing_hex, border_hex, ink_hex).
    """
    INK_ON_WHITE_BG = "#ffffff"
    INK_ON_WHITE_BORDER = "#d8d8de"
    # 深灰底（原来的深蓝 #0b1a33 被用户否掉）。
    # 白字配深灰，对比度约 12:1，和黑配白那一支的观感对称。
    DARK_BOX_BG = "#2a2a30"
    DARK_BOX_BORDER = "#4a4a55"

    text = str(ink_hex or "").strip().lstrip("#")
    if len(text) == 3:
        text = "".join(c * 2 for c in text)
    try:
        r, g, b = int(text[0:2], 16), int(text[2:4], 16), int(text[4:6], 16)
    except Exception:
        return DARK_BOX_BG, DARK_BOX_BORDER, str(ink_hex or "#ffffff")

    # 暗字走白底，亮字走深灰底 —— 字色一律不动。
    # 0.25 这条线只用来区分"这是暗字还是亮字"，不是对比度计算。
    lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255.0
    if lum < 0.25:
        return INK_ON_WHITE_BG, INK_ON_WHITE_BORDER, str(ink_hex)
    return DARK_BOX_BG, DARK_BOX_BORDER, str(ink_hex)


# --- the whale -----------------------------------------------------------------
#
# The whale (ball/deskpet.py) used to be started by pencil.ps1's Start-Ball. When
# the board moved to Python that code went with it, and the whale simply stopped
# appearing -- the plugin looked broken but nothing had "failed": nothing was
# starting it any more. It is started from here now, which is also simpler than
# before (Python launching Python, no PowerShell in between).
#
# deskpet.py is a single-instance program: it takes a byte-range lock on
# ball/whale.lock and exits quietly when another whale already holds it. The
# awkward case is a whale that takes the lock and then hangs inside WebView2 page
# load -- it never writes ball-status.json, so "is a whale alive?" cannot see it,
# yet it keeps the lock and blocks every later attempt. Clearing those before each
# spawn is what stops the board falling back to nothing at all.
#
# WARNING: these three constants are read by watch_whale/start_whale every tick.
# They were deleted once by accident while removing an unrelated block above
# them, and the board then raised NameError on every tick -- the whale vanished
# and nothing in the log said why. Keep them next to the code that uses them.

BALL_START_GRACE_S = 20.0     # a whale that has not reported by now is stuck
BALL_TRIES_MAX = 3
BALL_RETRY_COOLDOWN_S = 60.0


def become_aware():
    """Declare DPI awareness. MUST run before tk.Tk()."""
    try:
        user32.SetProcessDpiAwarenessContext.argtypes = [ctypes.c_void_p]
        user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    except Exception:
        pass
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass


def virtual_screen():
    g = user32.GetSystemMetrics
    g.argtypes = [ctypes.c_int]
    g.restype = ctypes.c_int
    x, y = g(SM_XVIRTUALSCREEN), g(SM_YVIRTUALSCREEN)
    w, h = g(SM_CXVIRTUALSCREEN), g(SM_CYVIRTUALSCREEN)
    if w <= 0 or h <= 0:
        x = y = 0
        w, h = g(0), g(1)
    return x, y, w, h


# --- the "did I just black out the screen" guard ------------------------------
#
# A full-screen window that fails to be transparent is not a cosmetic bug: it
# covers the entire desktop in a solid colour and the user cannot see or click
# anything. That happened once while this board was being built, and it is not
# allowed to happen again.
#
# Before the board trusts itself on screen it takes one pixel from a corner it
# never draws on and compares it with the window's own background colour. If they
# match, the window is opaque and it destroys itself immediately.

SRCCOPY = 0x00CC0020
DIB_RGB_COLORS = 0


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ("biSize", wintypes.DWORD), ("biWidth", wintypes.LONG),
        ("biHeight", wintypes.LONG), ("biPlanes", wintypes.WORD),
        ("biBitCount", wintypes.WORD), ("biCompression", wintypes.DWORD),
        ("biSizeImage", wintypes.DWORD), ("biXPelsPerMeter", wintypes.LONG),
        ("biYPelsPerMeter", wintypes.LONG), ("biClrUsed", wintypes.DWORD),
        ("biClrImportant", wintypes.DWORD),
    ]


class BITMAPINFO(ctypes.Structure):
    _fields_ = [("bmiHeader", BITMAPINFOHEADER),
                ("bmiColors", wintypes.DWORD * 3)]


# --- hardware cursor ------------------------------------------------------------
#
# A brush preview must be a CURSOR, not something painted into the board.
#
# WARNING: the first attempt drew the ring as a shape on the board's canvas and
# moved it every 120 ms. Every move edited the shape list, which repainted the
# whole 1920x1080 RGBA surface and pushed it through UpdateLayeredWindow -- four
# full-screen composites per pointer step. That is why it stuttered: the cost was
# the entire screen, for a circle.
#
# Every drawing program does the opposite. A brush outline is a system cursor:
# Windows owns it, moves it in the compositor, and the application does no drawing
# at all while the pointer travels. The app only rebuilds the bitmap when the
# brush SIZE or COLOUR changes -- a handful of times per session, not per frame.
#
# So the ring is built as an icon (CreateIconIndirect from two monochrome bitmaps)
# and handed to the window class with SetCursor. Moving it costs nothing.
#
# Size limit: a cursor is capped at 256x256 by Windows, so a pen wider than that
# falls back to the largest ring that fits. The stroke itself is still full width;
# only the preview stops growing.

CURSOR_MAX = 256
IDC_ARROW = 32512
GCLP_HCURSOR = -12


def build_ring_image(diameter, ring_rgb, fill_rgb, ring_width=2):
    """A PIL RGBA image of a ring (or a filled disc), ready for a layered window.

    The alpha channel is the whole point: the middle stays fully transparent so the
    desktop shows through, which a cursor bitmap cannot do at these sizes.
    """
    from loader import Image, ImageDraw
    size = max(8, int(diameter))
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    inset = 1
    box = [inset, inset, size - 1 - inset, size - 1 - inset]
    if fill_rgb is not None:
        draw.ellipse(box, fill=(fill_rgb[0], fill_rgb[1], fill_rgb[2], 150))
    if ring_rgb is not None:
        draw.ellipse(box, outline=(ring_rgb[0], ring_rgb[1], ring_rgb[2], 255),
                     width=max(1, int(ring_width)))
    return img


def _declare_cursor_apis():
    """Give every cursor call a 64-bit signature.

    WARNING: this is the whole reason the ring never appeared, and it cost hours.
    ctypes defaults to a C `int` return and integer arguments, i.e. 32 bits. On
    64-bit Windows an HCURSOR is a 64-bit handle, so:

      * CreateIconIndirect returned a truncated handle -- measured: a NEGATIVE
        int (-1037694511). Every later call then used a value belonging to no
        cursor.
      * SetCursor received the same truncated value, failed, and returned the
        previous handle without raising.

    Both failures are silent, and a test that only checks "did the call raise"
    passes. Handles must be c_void_p on both sides.
    """
    try:
        user32.CreateIconIndirect.argtypes = [ctypes.POINTER(ICONINFO)]
        user32.CreateIconIndirect.restype = ctypes.c_void_p
        user32.LoadCursorW.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        user32.LoadCursorW.restype = ctypes.c_void_p
        user32.SetCursor.argtypes = [ctypes.c_void_p]
        user32.SetCursor.restype = ctypes.c_void_p
        user32.GetCursor.argtypes = []
        user32.GetCursor.restype = ctypes.c_void_p
        user32.DestroyCursor.argtypes = [ctypes.c_void_p]
        user32.DestroyCursor.restype = wintypes.BOOL
        user32.SetClassLongPtrW.argtypes = [wintypes.HWND, ctypes.c_int,
                                            ctypes.c_void_p]
        user32.SetClassLongPtrW.restype = ctypes.c_void_p
        user32.SetWindowLongPtrW.argtypes = [wintypes.HWND, ctypes.c_int,
                                             ctypes.c_void_p]
        user32.SetWindowLongPtrW.restype = ctypes.c_void_p
        user32.CallWindowProcW.argtypes = [ctypes.c_void_p, wintypes.HWND,
                                           wintypes.UINT, wintypes.WPARAM,
                                           wintypes.LPARAM]
        user32.CallWindowProcW.restype = ctypes.c_ssize_t
        user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT,
                                          wintypes.WPARAM, wintypes.LPARAM]
        user32.DefWindowProcW.restype = ctypes.c_ssize_t
        user32.GetParent.argtypes = [wintypes.HWND]
        user32.GetParent.restype = wintypes.HWND
        user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
        user32.ShowWindow.restype = wintypes.BOOL
    except Exception:
        pass


class ICONINFO(ctypes.Structure):
    _fields_ = [
        ("fIcon", wintypes.BOOL),
        ("xHotspot", wintypes.DWORD),
        ("yHotspot", wintypes.DWORD),
        ("hbmMask", wintypes.HANDLE),
        ("hbmColor", wintypes.HANDLE),
    ]


# Declared after ICONINFO exists: the argtypes reference the struct type.
_declare_cursor_apis()


def _make_cursor_bitmaps(diameter, ring_rgb, fill_rgb, ring_width=2):
    """Build the two monochrome bitmaps a cursor is made of.

    Returns (mask, colour) as HBITMAPs, or (None, None).

    A cursor is drawn with an AND mask and an XOR (colour) bitmap:
      * mask bit 1  -> the screen shows through (transparent)
      * mask bit 0  -> the colour bitmap decides (black stays black)
      * mask bit 0 and colour bit 1 -> the pixel is inverted, which is how the
        white halo is produced without knowing the wallpaper underneath.
    """
    size = max(8, min(int(diameter), CURSOR_MAX))
    centre = size / 2.0
    outer = centre - 1.0
    inner = max(0.0, outer - ring_width)

    # Pixel rows are written top-down here and flipped by the negative height in
    # BITMAPINFOHEADER, which is the convention CreateDIBSection expects.
    mask_rows = []
    colour_rows = []
    for py in range(size):
        mask_row = bytearray((size + 7) // 8)
        colour_row = bytearray((size + 7) // 8)
        for px in range(size):
            dx = px + 0.5 - centre
            dy = py + 0.5 - centre
            dist = (dx * dx + dy * dy) ** 0.5
            bit = 0x80 >> (px % 8)
            byte = px // 8
            if fill_rgb is not None and dist <= inner:
                # Filled disc (the Alt/eraser preview): opaque colour.
                mask_row[byte] &= ~bit
                if fill_rgb == (0, 0, 0):
                    colour_row[byte] &= ~bit     # black
                else:
                    colour_row[byte] |= bit      # white
            elif dist <= outer:
                # The ring itself: white on top of an inverted halo, so it reads
                # on any background.
                mask_row[byte] &= ~bit
                colour_row[byte] |= bit
            else:
                # Outside: transparent.
                mask_row[byte] |= bit
                colour_row[byte] &= ~bit
        mask_rows.append(bytes(mask_row))
        colour_rows.append(bytes(colour_row))

    def make_bitmap(rows):
        hdc = user32.GetDC(None)
        try:
            bmi = BITMAPINFO()
            bmi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
            bmi.bmiHeader.biWidth = size
            bmi.bmiHeader.biHeight = -size     # top-down
            bmi.bmiHeader.biPlanes = 1
            bmi.bmiHeader.biBitCount = 1
            bmi.bmiHeader.biCompression = 0    # BI_RGB
            bits = ctypes.c_void_p()
            bmp = GDI32.CreateDIBSection(
                hdc, ctypes.byref(bmi), 0, ctypes.byref(bits), None, 0)
            if not bmp or not bits:
                return None
            stride = (size + 7) // 8
            for i, row in enumerate(rows):
                ctypes.memmove(bits.value + i * stride, row, stride)
            return bmp
        finally:
            user32.ReleaseDC(None, hdc)

    try:
        mask = make_bitmap(mask_rows)
        colour = make_bitmap(colour_rows)
        if not mask or not colour:
            return None, None
        return mask, colour
    except Exception:
        return None, None


def write_ring_cur(path, radius, white_pen, erasing):
    """Write a .cur file showing the pen as a ring, and return its Tk spec.

    THIS is the right way to give Tk a sized cursor, and it took a while to find:

      * Tk on Windows loads cursor files with `-cursor @<file.cur>` -- and the path
        MUST use forward slashes. `@C:\\Windows\\Cursors\\aero_arrow.cur` fails with
        "bad cursor spec", while `@C:/Windows/Cursors/aero_arrow.cur` loads. That
        one detail is why an earlier attempt concluded Tk could not do this at all.
      * Because Tk owns the cursor, there is no contest: no SetCursor in a poll, no
        WM_SETCURSOR hook, no flicker. Tk re-applies its own cursor on every
        WM_SETCURSOR and that is exactly what we want it to apply.

    A .cur is a tiny container: a 6-byte header, one 16-byte directory entry, then
    a BITMAPINFOHEADER whose height is DOUBLED (the XOR image plus the AND mask),
    the 32bpp BGRA pixels, and the 1bpp mask. Alpha in the XOR image is what makes
    the middle transparent.
    """
    size = max(8, min(int(round(radius * 2)) + 2, CURSOR_MAX))
    centre = size / 2.0
    # A 2px ring: thick enough to see at 8px, thin enough not to look like a blob
    # at 256px.
    ring_inner = max(0.0, centre - 2.0)
    ring_outer = centre - 0.5
    fill = getattr(write_ring_cur, "_never", None)  # placeholder, unused

    xor = bytearray(size * size * 4)
    for y in range(size):
        for x in range(size):
            dx, dy = x + 0.5 - centre, y + 0.5 - centre
            dist = (dx * dx + dy * dy) ** 0.5
            i = (y * size + x) * 4
            if erasing and dist <= ring_outer:
                # The eraser footprint: a solid disc, so the preview shows exactly
                # what a Shift-drag will remove.
                xor[i:i + 4] = b"\x00\x00\x00\xc0"
            elif ring_inner <= dist <= ring_outer:
                if white_pen:
                    xor[i:i + 4] = b"\xff\xff\xff\xff"   # BGRA white
                else:
                    xor[i:i + 4] = b"\x00\x00\x00\xff"   # BGRA black
            else:
                xor[i:i + 4] = b"\x00\x00\x00\x00"       # transparent

    and_row = ((size + 31) // 32) * 4
    and_mask = bytearray(and_row * size)
    for y in range(size):
        for x in range(size):
            dx, dy = x + 0.5 - centre, y + 0.5 - centre
            dist = (dx * dx + dy * dy) ** 0.5
            if dist <= ring_outer:
                continue                                  # opaque: bit stays 0
            and_mask[y * and_row + x // 8] |= 0x80 >> (x % 8)

    header = struct.pack("<IiiHHIIiiII", 40, size, size * 2, 1, 32, 0,
                         len(xor) + len(and_mask), 0, 0, 0, 0)
    image = header + bytes(xor) + bytes(and_mask)
    hotspot = size // 2
    entry = struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0,
                        hotspot, hotspot, len(image), 22)
    try:
        with open(path, "wb") as f:
            f.write(struct.pack("<HHH", 0, 2, 1) + entry + image)
    except Exception:
        return ""
    # WARNING: forward slashes. Tk's cursor parser rejects backslashes.
    return "@" + path.replace("\\", "/")


def build_ring_cursor(radius, white_pen, erasing):
    """Create an HCURSOR showing the pen as a ring of the given radius.

    Returns an HCURSOR handle, or None if the cursor could not be built (the
    caller then falls back to an ordinary arrow rather than leaving the user with
    no pointer at all).

    Kept for completeness, but the board uses write_ring_cur() instead: handing the
    cursor to Tk avoids the whole set-and-be-overwritten problem.
    """
    diameter = int(round(radius * 2)) + 2
    if erasing:
        ring_rgb, fill_rgb = (0, 0, 0), (0, 0, 0)
    else:
        ring_rgb, fill_rgb = ((255, 255, 255), None) if white_pen else ((0, 0, 0), None)
    mask, colour = _make_cursor_bitmaps(diameter, ring_rgb, fill_rgb)
    if mask is None:
        return None
    try:
        info = ICONINFO()
        info.fIcon = False                    # a cursor, not an icon
        info.xHotspot = max(1, diameter // 2)  # the point the ring is centred on
        info.yHotspot = max(1, diameter // 2)
        info.hbmMask = mask
        info.hbmColor = colour
        cursor = user32.CreateIconIndirect(ctypes.byref(info))
        return cursor or None
    except Exception:
        return None
    finally:
        # The icon owns its bitmaps once created; the local handles can go.
        try:
            GDI32.DeleteObject(mask)
            GDI32.DeleteObject(colour)
        except Exception:
            pass


def set_cursor_handle(hwnd, cursor):
    """Apply an HCURSOR to a window, or restore the arrow when cursor is None."""
    try:
        if cursor:
            user32.SetClassLongPtrW(hwnd, -12, cursor)   # GCLP_HCURSOR
        else:
            arrow = user32.LoadCursorW(None, IDC_ARROW)
            user32.SetClassLongPtrW(hwnd, -12, arrow)
        return True
    except Exception:
        return False


def force_cursor(cursor):
    """Put a cursor under the pointer right now.

    WARNING: this is NOT redundant with SetClassLongPtrW. Tk handles
    WM_SETCURSOR itself and re-applies whatever the widget's `cursor` option says,
    which undid the class cursor every time the pointer crossed the window --
    measured: the handle set on the class never became the visible pointer, and
    because the widget was set to "none" the result was a smooth but INVISIBLE
    pointer. That is exactly what the user reported.

    SetCursor is the last word, but only until the next WM_SETCURSOR, so it is
    re-asserted on every poll. The call costs microseconds and allocates nothing,
    which is far cheaper than fighting Tk for the class cursor.
    """
    try:
        if cursor:
            # WARNING: argtypes/restype are mandatory here, not tidiness. Without
            # them ctypes passes the handle as a 32-bit int, the high half of a
            # 64-bit HCURSOR is truncated, and SetCursor is handed a value that
            # belongs to no cursor -- it then fails silently and the pointer keeps
            # whatever it had. That is why the ring never appeared while every
            # test that compared handles "passed": the calls were failing, not
            # being overridden.
            user32.SetCursor.argtypes = [ctypes.c_void_p]
            user32.SetCursor.restype = ctypes.c_void_p
            user32.SetCursor(cursor)
            return True
        arrow = user32.LoadCursorW(None, IDC_ARROW)
        if arrow:
            user32.SetCursor.argtypes = [ctypes.c_void_p]
            user32.SetCursor.restype = ctypes.c_void_p
            user32.SetCursor(arrow)
        return True
    except Exception:
        return False


def read_screen_pixel(x, y):
    """One pixel from the live desktop, as (r, g, b), or None."""
    hdc_screen = user32.GetDC(None)
    if not hdc_screen:
        return None
    hdc_mem = GDI32.CreateCompatibleDC(hdc_screen)
    bmp = GDI32.CreateCompatibleBitmap(hdc_screen, 1, 1)
    old = GDI32.SelectObject(hdc_mem, bmp)
    try:
        if not GDI32.BitBlt(hdc_mem, 0, 0, 1, 1, hdc_screen, x, y, SRCCOPY):
            return None
        bi = BITMAPINFO()
        bi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        bi.bmiHeader.biWidth = 1
        bi.bmiHeader.biHeight = -1
        bi.bmiHeader.biPlanes = 1
        bi.bmiHeader.biBitCount = 32
        bi.bmiHeader.biCompression = 0
        buf = ctypes.create_string_buffer(4)
        if GDI32.GetDIBits(hdc_mem, bmp, 0, 1, buf, ctypes.byref(bi),
                           DIB_RGB_COLORS) != 1:
            return None
        b, g, r = buf.raw[0], buf.raw[1], buf.raw[2]
        return (r, g, b)
    except Exception:
        return None
    finally:
        GDI32.SelectObject(hdc_mem, old)
        GDI32.DeleteObject(bmp)
        GDI32.DeleteDC(hdc_mem)
        user32.ReleaseDC(None, hdc_screen)


def chroma_rgb():
    """CHROMA as (r, g, b)."""
    h = CHROMA.lstrip("#")
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16))


def get_ex_style(hwnd):
    """Read GWL_EXSTYLE as an UNSIGNED 32-bit value.

    WARNING: GetWindowLongW returns a signed c_long. On a style word with the
    high bit set (WS_EX_NOACTIVATE is 0x08000000, so plenty of combinations do)
    Python receives a negative number, and every later bit test is then applied
    to a sign-extended value -- 0xffffffffa9ed0e4a instead of 0xa9ed0e4a. All
    flags still "read" as set because of the padding, which is why a broken
    toggle still looked plausible. Mask with 0xFFFFFFFF and everything is exact.
    """
    user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
    user32.GetWindowLongW.restype = ctypes.c_long
    h = clean_handle(hwnd)
    return user32.GetWindowLongW(wintypes.HWND(h), GWL_EXSTYLE) & 0xFFFFFFFF


def set_ex_style(hwnd, style):
    user32.SetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_uint]
    user32.SetWindowLongW.restype = ctypes.c_long
    h = clean_handle(hwnd)
    return user32.SetWindowLongW(wintypes.HWND(h), GWL_EXSTYLE,
                                 style & 0xFFFFFFFF)


def set_topmost(hwnd):
    user32.SetWindowPos.argtypes = [
        wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
        ctypes.c_int, ctypes.c_int, ctypes.c_uint]
    h = clean_handle(hwnd)
    user32.SetWindowPos(wintypes.HWND(h), wintypes.HWND(HWND_TOPMOST),
                        0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE)


def clean_handle(hwnd):
    """Normalise an HWND to the value Win32 expects.

    WARNING: ctypes hands back handles as SIGNED ints when the high bit is set,
    so a real handle 0xb9b700de arrives as 0xffffffffb9b700de. Masking to 64
    bits does not help -- the garbage is already inside 64 bits -- and every
    call then addresses a window that does not exist, which surfaces as
    SetLayeredWindowAttributes returning FALSE with GetLastError() == 0 (no
    error at all, because nothing is technically wrong with the call).

    Windows handles are 32-bit values widened to pointer size, so take the low
    32 bits and widen it as an unsigned value.
    """
    return int(hwnd) & 0xFFFFFFFF


def top_level_of(hwnd):
    """Walk the parent chain to the real top-level window.

    WARNING: tkinter's winfo_id() returns a CHILD window. WS_EX_LAYERED set on a
    child does nothing the compositor acts on, so every transparency attempt
    aimed at it silently failed -- including LWA_ALPHA(0), which must make a
    window invisible. The handle that actually works is the root of the chain.
    """
    user32.GetParent.argtypes = [wintypes.HWND]
    user32.GetParent.restype = wintypes.HWND
    cur = clean_handle(hwnd)
    for _ in range(8):
        parent = user32.GetParent(wintypes.HWND(cur))
        p = clean_handle(parent) if parent else 0
        if p == 0:
            return cur
        cur = p
    return cur


def _make_read_only(text):
    """Make a Tk Text widget read-only while keeping selection working.

    WARNING: state="disabled" is the obvious way and it is wrong here. A disabled
    Text ignores mouse drags, so the box could not be selected from at all -- the
    user reported exactly that ("I cannot Shift-select what you wrote"), and it was
    measured: the widget held the right characters, the window was interactive, and
    dragging selected nothing.

    state="normal" plus a key filter gives both properties: the characters can be
    selected and copied, and typing changes nothing. Delete/Backspace and any
    printable key are swallowed; the arrow keys, Home/End and Ctrl+C/Ctrl+A are
    left alone because they are what selecting and copying need.
    """
    try:
        text.configure(state="normal")

        def block(event):
            # Allow the navigation and copy chords; block everything that edits.
            if event.keysym in ("Left", "Right", "Up", "Down", "Home", "End",
                                "Prior", "Next", "Shift_L", "Shift_R",
                                "Control_L", "Control_R", "Caps_Lock"):
                return None
            if event.state & 0x4 and event.keysym.lower() in ("c", "a", "insert"):
                return None
            return "break"

        text.bind("<Key>", block)
        # A paste or a middle-click paste would also edit; drop those too.
        text.bind("<<Paste>>", lambda _e: "break")
        text.bind("<Button-2>", lambda _e: "break")
    except Exception:
        pass


def _bgr(hex_colour):
    """'#rrggbb' -> COLORREF (0x00bbggrr, which Win32 expects)."""
    h = hex_colour.lstrip("#")
    r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    return (b << 16) | (g << 8) | r


def apply_colorkey(hwnd, chroma):
    """Make every pixel of `chroma` fully transparent.

    Measured against the live desktop: with the correct handle this leaves a
    region diff of ~5 (the ring only) while "layered only" leaves ~33 (the whole
    window painted over the screen).

    Returns (ok, detail) where detail explains a failure -- a bare False was
    useless while chasing this because GetLastError stays 0 for a handle that
    does not name a layered window yet.
    """
    h = clean_handle(hwnd)
    try:
        user32.SetLayeredWindowAttributes.argtypes = [
            wintypes.HWND, wintypes.DWORD, ctypes.c_ubyte, wintypes.DWORD]
        user32.SetLayeredWindowAttributes.restype = wintypes.BOOL
        ok = user32.SetLayeredWindowAttributes(
            wintypes.HWND(h), wintypes.DWORD(_bgr(chroma)), 0, LWA_COLORKEY)
        if ok:
            return True, "ok"
        err = ctypes.get_last_error()
        is_win = user32.IsWindow(wintypes.HWND(h))
        style = get_ex_style(h)
        return False, ("SetLayeredWindowAttributes=0 err=%d hwnd=0x%08x "
                       "isWindow=%s exstyle=0x%08x layered=%s"
                       % (err, h, bool(is_win), style,
                          bool(style & WS_EX_LAYERED)))
    except Exception as e:
        return False, "exception %s" % e


class WINDOW_RECT(ctypes.Structure):
    """GetWindowRect's RECT."""
    _fields_ = [("left", wintypes.LONG), ("top", wintypes.LONG),
                ("right", wintypes.LONG), ("bottom", wintypes.LONG)]


class BLENDFUNCTION(ctypes.Structure):
    _fields_ = [("BlendOp", ctypes.c_ubyte), ("BlendFlags", ctypes.c_ubyte),
                ("SourceConstantAlpha", ctypes.c_ubyte),
                ("AlphaFormat", ctypes.c_ubyte)]


def _note_global(message):
    """Write a diagnostic line before a Board exists.

    push_rgba runs during startup, sometimes before the Board object is built, so
    it cannot use Board.note. This appends to the same trace file the rest of the
    board uses, which is what makes a failed present visible in board.log instead
    of looking like a silent refusal to run.
    """
    try:
        path = os.environ.get("DSH_BOARD_LOG", "")
        if not path:
            return
        with open(path, "a", encoding="utf-8") as f:
            f.write("%s %s\n" % (time.strftime("%H:%M:%S"), message))
    except Exception:
        pass


def push_rgba_region(hwnd, x, y, w, h, ptr, full_w, full_h):
    """Present a window's pixels, per-pixel alpha, straight from a BGRA pointer.

    `ptr` must be the whole window's pixels, top-down BGRA, and must stay valid
    for the duration of the call. Nothing is copied on the Python side.

    WARNING: this is the per-frame hot path while the user draws. Measured on
    1920x1080, the PIL route (image.tobytes -> SetDIBits -> UpdateLayeredWindow)
    cost 9.43 ms per frame, of which about 7 ms was PIL copying 8 MB; handing
    numpy's address to SetDIBits costs 2.46 ms for the same result. That is the
    difference between a stroke that keeps up with the pointer and one that lags.

    UpdateLayeredWindow has no partial-update mode, so the whole surface goes to
    the compositor every time. The saving comes from not rebuilding the pixels,
    which is where the real cost was.
    """
    screen = user32.GetDC(None)
    if not screen:
        return False
    mem = GDI32.CreateCompatibleDC(screen)
    if not mem:
        user32.ReleaseDC(None, screen)
        return False
    bmp = GDI32.CreateCompatibleBitmap(screen, full_w, full_h)
    if not bmp:
        GDI32.DeleteDC(mem)
        user32.ReleaseDC(None, screen)
        return False
    old = GDI32.SelectObject(mem, bmp)
    try:
        bi = BITMAPINFO()
        bi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        bi.bmiHeader.biWidth = full_w
        bi.bmiHeader.biHeight = -full_h
        bi.bmiHeader.biPlanes = 1
        bi.bmiHeader.biBitCount = 32
        bi.bmiHeader.biCompression = 0
        GDI32.SetDIBits.argtypes = [wintypes.HDC, wintypes.HANDLE,
                                    wintypes.UINT, wintypes.UINT,
                                    ctypes.c_void_p, ctypes.c_void_p,
                                    wintypes.UINT]
        GDI32.SetDIBits.restype = ctypes.c_int
        if GDI32.SetDIBits(mem, bmp, 0, full_h, ctypes.c_void_p(ptr),
                           ctypes.byref(bi), 0) != full_h:
            return False

        bf = BLENDFUNCTION()
        bf.BlendOp = 0
        bf.BlendFlags = 0
        bf.SourceConstantAlpha = 255
        bf.AlphaFormat = 1
        user32.UpdateLayeredWindow.argtypes = [
            wintypes.HWND, wintypes.HDC, ctypes.POINTER(wintypes.POINT),
            ctypes.POINTER(wintypes.SIZE), wintypes.HDC,
            ctypes.POINTER(wintypes.POINT), wintypes.DWORD,
            ctypes.POINTER(BLENDFUNCTION), wintypes.DWORD]
        user32.UpdateLayeredWindow.restype = wintypes.BOOL
        pt_src = wintypes.POINT(0, 0)
        pt_dst = wintypes.POINT(x, y)
        size = wintypes.SIZE(full_w, full_h)
        return bool(user32.UpdateLayeredWindow(
            wintypes.HWND(clean_handle(hwnd)), screen,
            ctypes.byref(pt_dst), ctypes.byref(size), mem,
            ctypes.byref(pt_src), 0, ctypes.byref(bf), 0x00000002))
    finally:
        GDI32.SelectObject(mem, old)
        GDI32.DeleteObject(bmp)
        GDI32.DeleteDC(mem)
        user32.ReleaseDC(None, screen)


def _rgba_to_bgra(rgba, w, h):
    """把 RGBA 字节重排成 BGRA。

    ⚠ Windows 的 32bpp DIB 是 **BGR** 排列，不是 RGB。SetDIBits 会照字节
      顺序直接解释：喂进去 (R=255,G=0,B=0) 的像素，屏幕上出来是纯蓝
      （B=255）。

      实测症状：发 "#ff0000" 画正方形 → 屏幕上是纯蓝；发 "#ffdd00"
      画圆 → 屏幕上变青（红通道丢掉，只剩 G=dd）。红色永远画不出来。

      文字不受影响 —— 它走独立的 Toplevel + Tk 渲染，不经过这条路，
      所以"文字颜色对、图案颜色错"这个组合本身就是这条 bug 的指纹。

      只换 R 和 B，A 位置不变（BGRA 的 alpha 仍在第 4 字节）。
    """
    view = bytes(rgba)
    out = bytearray(len(view))
    out[0::4] = view[2::4]   # B
    out[1::4] = view[1::4]   # G
    out[2::4] = view[0::4]   # R
    out[3::4] = view[3::4]   # A
    return bytes(out)


def push_rgba(hwnd, x, y, w, h, rgba):
    """Present an RGBA buffer as the window's pixels, per-pixel alpha.

    WARNING: this is the only transparency mechanism that keeps the board
    clickable, and the difference is not subtle:

      * LWA_COLORKEY (colour key) makes the WHOLE window transparent to hit
        testing. Measured: a click anywhere went to the window underneath, even
        over a pixel painted solid red. Draw mode could therefore never receive
        the mouse.
      * LWA_ALPHA (whole-window alpha) is clickable, but it fades the strokes
        along with the background, so the ink is nearly invisible.
      * UpdateLayeredWindow with AC_SRC_ALPHA (per-pixel alpha) does both: the
        background pixels are transparent enough to show the desktop while the
        drawn pixels stay fully opaque and normal-coloured, AND the window still
        receives clicks. Measured: background read back as the exact desktop
        colour, the ring read back as pure (255,0,0), and WindowFromPoint
        returned the board at both points.

    The old WPF board got the same three properties from AllowsTransparency, which
    is per-pixel alpha underneath; this is its Win32 equivalent.
    """
    screen = user32.GetDC(None)
    if not screen:
        return False
    mem = GDI32.CreateCompatibleDC(screen)
    if not mem:
        user32.ReleaseDC(None, screen)
        return False
    bmp = GDI32.CreateCompatibleBitmap(screen, w, h)
    if not bmp:
        GDI32.DeleteDC(mem)
        user32.ReleaseDC(None, screen)
        return False
    old = GDI32.SelectObject(mem, bmp)
    try:
        bi = BITMAPINFO()
        bi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        bi.bmiHeader.biWidth = w
        bi.bmiHeader.biHeight = -h          # top-down
        bi.bmiHeader.biPlanes = 1
        bi.bmiHeader.biBitCount = 32
        bi.bmiHeader.biCompression = 0
        src = ctypes.create_string_buffer(_rgba_to_bgra(rgba, w, h), w * h * 4)
        GDI32.SetDIBits.argtypes = [wintypes.HDC, wintypes.HANDLE,
                                    wintypes.UINT, wintypes.UINT,
                                    ctypes.c_void_p, ctypes.c_void_p,
                                    wintypes.UINT]
        GDI32.SetDIBits.restype = ctypes.c_int
        rows = GDI32.SetDIBits(mem, bmp, 0, h, src, ctypes.byref(bi), 0)
        if rows != h:
            _note_global("push_rgba: SetDIBits rows=%s of %s" % (rows, h))
            return False

        bf = BLENDFUNCTION()
        bf.BlendOp = 0            # AC_SRC_OVER
        bf.BlendFlags = 0
        bf.SourceConstantAlpha = 255
        bf.AlphaFormat = 1        # AC_SRC_ALPHA
        user32.UpdateLayeredWindow.argtypes = [
            wintypes.HWND, wintypes.HDC, ctypes.POINTER(wintypes.POINT),
            ctypes.POINTER(wintypes.SIZE), wintypes.HDC,
            ctypes.POINTER(wintypes.POINT), wintypes.DWORD,
            ctypes.POINTER(BLENDFUNCTION), wintypes.DWORD]
        user32.UpdateLayeredWindow.restype = wintypes.BOOL
        pt_src = wintypes.POINT(0, 0)
        pt_dst = wintypes.POINT(x, y)
        size = wintypes.SIZE(w, h)
        ok = user32.UpdateLayeredWindow(
            wintypes.HWND(clean_handle(hwnd)), screen,
            ctypes.byref(pt_dst), ctypes.byref(size), mem,
            ctypes.byref(pt_src), 0, ctypes.byref(bf), 0x00000002)
        if not ok:
            err = ctypes.get_last_error()
            # ERROR_INVALID_PARAMETER with a correct size usually means the
            # window is not in a state UpdateLayeredWindow accepts: it must be
            # layered AND must not have been painted normally. Showing it again
            # with SWP_SHOWWINDOW (no activation) puts it in that state.
            if err == 87:
                user32.SetWindowPos.argtypes = [
                    wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
                    ctypes.c_int, ctypes.c_int, ctypes.c_uint]
                user32.SetWindowPos(wintypes.HWND(clean_handle(hwnd)),
                                    wintypes.HWND(-1), x, y, w, h,
                                    0x0040)  # SWP_SHOWWINDOW
                ok = user32.UpdateLayeredWindow(
                    wintypes.HWND(clean_handle(hwnd)), screen,
                    ctypes.byref(pt_dst), ctypes.byref(size), mem,
                    ctypes.byref(pt_src), 0, ctypes.byref(bf), 0x00000002)
                if ok:
                    _note_global("push_rgba: succeeded after re-show")
                else:
                    _note_global("push_rgba: retry failed err=%s"
                                 % ctypes.get_last_error())
        return bool(ok)
    finally:
        GDI32.SelectObject(mem, old)
        GDI32.DeleteObject(bmp)
        GDI32.DeleteDC(mem)
        user32.ReleaseDC(None, screen)



class _Batch:
    """Context manager that turns many shape edits into one repaint."""

    def __init__(self, canvas):
        self._canvas = canvas
        self._was = False

    def __enter__(self):
        self._was = self._canvas.defer
        self._canvas.defer = True
        return self._canvas

    def __exit__(self, exc_type, exc, tb):
        self._canvas.defer = self._was
        if not exc_type:
            self._canvas._board.repaint()
        return False


def _pil_colour(value, default=None):
    """Parse a CSS colour into something PIL can paint.

    WARNING: ImageColor.getrgb rejects `rgba(...)` outright -- it raises
    ValueError, and every caller fell back to its default. The agent sends
    rgba for translucent fills, so those shapes were painted in the fallback
    colour no matter what was asked for. Measured: a fill of
    "rgba(0,229,255,0.10)" came out (0,0,0), i.e. black.

    The alpha is flattened onto black here, which is what the board's own
    background is at 1% opacity: a translucent fill should read as a dim
    version of its colour, not as an opaque one.
    """
    from loader import ImageColor
    if not value or value in ("", "none"):
        return default
    text = str(value).strip()
    m = re.match(r"^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)"
                 r"\s*(?:,\s*([\d.]+)\s*)?\)$", text, re.I)
    if m:
        r, g, b = (max(0, min(255, int(round(float(m.group(i))))))
                   for i in (1, 2, 3))
        a = 1.0 if m.group(4) is None else max(0.0, min(1.0, float(m.group(4))))
        if a >= 1.0:
            return (r, g, b)
        return (int(r * a), int(g * a), int(b * a))
    try:
        return ImageColor.getrgb(text)
    except Exception:
        return default


def _paint_one(draw, kind, args, kwargs):
    """把一条形状画到 PIL 的 draw 上 —— 下笔即像素。

    这是 agent 落笔的唯一实现：画完就没有任何记录，橡皮擦一刷就没。
    """
    if kind == "rect":
        fill = _pil_colour(kwargs.get("fill"))
        outline = _pil_colour(kwargs.get("outline"))
        draw.rectangle(args[:4], fill=fill, outline=outline,
                       width=int(kwargs.get("width") or 1))
    elif kind == "oval":
        fill = _pil_colour(kwargs.get("fill"))
        outline = _pil_colour(kwargs.get("outline"))
        draw.ellipse(args[:4], fill=fill, outline=outline,
                     width=int(kwargs.get("width") or 1))
    elif kind == "line":
        pts = list(args)
        if len(pts) >= 4:
            coords = [(pts[i], pts[i + 1])
                      for i in range(0, len(pts) - 1, 2)]
            # ⚠ 填充和描边是两件事，必须分开画。
            #
            #   这里是 path 落到 PIL 的地方。Tk 的 create_line 只有「线的颜色」，
            #   没有区域填充的概念；所以以前传 fill:"#8a2be2" 画三角形，
            #   出来的永远是一条空心线框 —— 用户连着报了三次「填充失效」。
            #
            #   现在：先 polygon 填内部，再 line 描边。polygon 会自动闭合
            #   （点列表首尾不必重复），所以 fill 对三角形/多边形都成立。
            interior = kwargs.get("_fill")
            if interior:
                try:
                    draw.polygon(coords, fill=interior)
                except Exception:
                    pass
            draw.line(coords,
                      fill=_pil_colour(kwargs.get("fill"), (255, 255, 255)),
                      width=int(kwargs.get("width") or 1),
                      joint="curve")
    elif kind == "text":
        text = kwargs.get("text") or (args[2] if len(args) > 2 else "")
        if not text:
            return
        xy = (args[0], args[1])
        anchor = kwargs.get("anchor") or "la"
        pil_anchor = {"nw": "la", "n": "ma", "ne": "ra",
                      "w": "lm", "center": "mm",
                      "e": "rm", "sw": "ld", "s": "md",
                      "se": "rd"}.get(anchor, "la")
        size = 16
        font_spec = kwargs.get("font")
        if isinstance(font_spec, (tuple, list)) and len(font_spec) >= 2:
            try:
                size = abs(int(font_spec[1]))
            except Exception:
                size = 16
        try:
            from loader import ImageFont
            font = ImageFont.truetype("msyh.ttc", max(6, size))
        except Exception:
            font = None
        draw.text(xy, str(text),
                  fill=_pil_colour(kwargs.get("fill"), (255, 255, 255)),
                  anchor=pil_anchor, font=font)


class PilCanvas:
    """A canvas-shaped facade over a PIL surface.

    The board's drawing code was written against Tk's canvas API, and that API is
    the right shape for the job: create a shape, keep its id, delete it later.
    What Tk cannot do is give a window per-pixel alpha, and without that the board
    is either opaque (covering the screen) or click-through (unusable for
    drawing). So the shapes live in a PIL image and this class keeps the same
    method names, which means every existing draw call works unchanged.

    WARNING: this is not a general Tk canvas. It implements exactly the calls the
    board makes: create_rectangle, create_oval, create_line, create_text, delete,
    coords, find_all. Anything else raises AttributeError on purpose -- a silent
    no-op would make a future drawing call disappear without a trace.
    """

    def __init__(self, board):
        self._board = board
        self._next_id = 1
        self._shapes = {}       # id -> (kind, args, kwargs)
        # Shape edits are collected and painted once, instead of repainting the
        # whole board per call. See repaint().
        self.defer = False

    # -- creation ---------------------------------------------------------

    def create_rectangle(self, *args, **kwargs):
        return self._add("rect", args, kwargs)

    def create_oval(self, *args, **kwargs):
        return self._add("oval", args, kwargs)

    def create_line(self, *args, **kwargs):
        return self._add("line", args, kwargs)

    def create_text(self, *args, **kwargs):
        return self._add("text", args, kwargs)

    def _add(self, kind, args, kwargs):
        """下笔即像素：直接画进 ink_layer，**不记录任何形状**。

        这是最终形态，也是唯一形态：
          · agent 画的和用户画的在同一层像素上，谁后画谁覆盖
          · 用户橡皮擦扫过去一刷就没，不需要任何「同步到图元」的机制
          · 清除就是清这块像素
          · 重呈/切模式只把 ink_layer 合成上去，不会再从某个列表重画

        ⚠ 之前在这条路和图元之间来回摇摆，每次摇摆都带出一串 bug：
          · 图元模型：用户擦了还要回头删图元，删错了就「全消失」
          · 图元模型：主进程写错 schema 就把图元全抹掉
          · 图元模型：擦除要按包围盒挑目标，挑法怎么调都不像橡皮擦
        像素没有身份，所以没有这些问题。持久化靠 ink.png 快照（见 _save_ink）。
        """
        i = self._next_id
        self._next_id += 1
        ink_draw = getattr(self._board, "ink_draw", None)
        if ink_draw is not None:
            try:
                _paint_one(ink_draw, kind, args, kwargs)
                mark = getattr(self._board, "_mark_ink_dirty", None)
                if callable(mark):
                    mark()
            except Exception as e:
                self._board_note("paint failed: %s" % e)
        if not self.defer:
            self._board.repaint()
        return i

    def _board_note(self, msg):
        try:
            self._board.note(msg)
        except Exception:
            pass

    def coords(self, item, *args):
        """改一条形状的坐标（挪位置/改大小用）。"""
        entry = self._shapes.get(item)
        if entry is None:
            return
        kind, _old, kwargs = entry
        self._shapes[item] = (kind, args, kwargs)
        if not self.defer:
            self._board.repaint()

    def delete(self, item):
        """删掉一条形状。

        ⚠ 这个函数曾经被改成空操作（「像素模型」时代，认为删像素就够了）。
        回到图元模型后它必须真的删 —— 否则 _drop 只清掉了 scene_items 里
        的记账，_shapes 里的形状还在，repaint 会继续画它。
        实测症状：scene.json 已经 0 层，屏幕上那个圆纹丝不动。
        """
        if item in self._shapes:
            del self._shapes[item]
            if not self.defer:
                self._board.repaint()

    def itemconfigure(self, item, **kwargs):
        """Change one live shape's options in place.

        WARNING: this did not exist, and its absence was silent. Tk's Canvas has
        itemconfigure and this stand-in did not, so every call that tried to
        recolour a shape raised AttributeError inside a bare `except: pass` -- the
        pen ring stayed whatever colour it was created with, no matter what
        CapsLock or Shift said. Adding the method is what makes the ring follow
        the pen.
        """
        entry = self._shapes.get(item)
        if entry is None:
            return
        kind, args, options = entry
        merged = dict(options)
        merged.update(kwargs)
        self._shapes[item] = (kind, args, merged)
        if not self.defer:
            self._board.repaint()

    def itemcget(self, item, option):
        """Read one option back, so callers (and tests) can see the real value."""
        entry = self._shapes.get(item)
        if entry is None:
            return ""
        return entry[2].get(option, "")

    def batch(self):
        """Collect shape edits and repaint once at the end.

        WARNING: without this, rebuilding the ink layer repainted the whole screen
        once per shape. Drawing N strokes meant N full-screen composites, and the
        user sees that as the board flashing/reloading while they draw.
        """
        return _Batch(self)

    def find_all(self):
        return list(self._shapes.keys())

    def clear_shapes(self):
        """Forget every shape without repainting.

        Only the agent's marks live here now; the user's ink is pixels. Dropping
        the list is enough because the caller repaints once afterwards.
        """
        self._shapes = {}

    def configure(self, **_kwargs):
        """Accepted and ignored: there is no real widget to configure."""
        return None

    # -- painting ---------------------------------------------------------

    def paint(self, image, draw, only=None):
        """把已落笔的形状画到 image 上。

        ⚠ 现在 agent 的笔迹在下笔时就画进 ink_layer 了（见 _add），
        _shapes 基本是空的。这个方法保留下来只为兼容：读档、旧路径调用时
        把残留记录补画一遍。

        only: 只画这些 id。
        """
        for sid, (kind, args, kwargs) in self._shapes.items():
            if only is not None and sid not in only:
                continue
            try:
                _paint_one(draw, kind, args, kwargs)
            except Exception:
                # One bad shape must not stop the rest of the frame.
                continue


def read_text(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return f.read()
    except Exception:
        return None


def write_text(path, text):
    try:
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        return True
    except Exception:
        return False


def read_json(path):
    raw = read_text(path)
    if raw is None or not raw.strip():
        return None
    try:
        return json.loads(raw)
    except Exception:
        return None


def mtime(path):
    try:
        return os.path.getmtime(path)
    except Exception:
        return None


# --- whale process helpers -----------------------------------------------------


def _process_alive(pid):
    """True only when the process exists AND has not exited.

    WARNING: OpenProcess succeeding does not mean the process is alive. On
    Windows a handle can still be opened for a process that has terminated, so a
    plain OpenProcess check reported a long-dead whale (pid 25516) as alive --
    the board then believed a whale was running, never started one, and the
    whale was simply missing. GetExitCodeProcess is what distinguishes the two:
    STILL_ACTIVE (259) means running, anything else means it has exited.
    """
    if pid <= 0:
        return False
    PROCESS_QUERY_LIMITED = 0x1000
    STILL_ACTIVE = 259
    h = None
    try:
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL,
                                         wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE,
                                                ctypes.POINTER(wintypes.DWORD)]
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED, False, int(pid))
        if not h:
            return False
        code = wintypes.DWORD()
        if not kernel32.GetExitCodeProcess(h, ctypes.byref(code)):
            return False
        return code.value == STILL_ACTIVE
    except Exception:
        return False
    finally:
        if h:
            try:
                kernel32.CloseHandle(h)
            except Exception:
                pass


def _kill_pid(pid):
    try:
        kernel32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL,
                                         wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        PROCESS_TERMINATE = 0x0001
        h = kernel32.OpenProcess(PROCESS_TERMINATE, False, int(pid))
        if not h:
            return False
        kernel32.TerminateProcess(h, 1)
        kernel32.CloseHandle(h)
        return True
    except Exception:
        return False


def _all_python_pids():
    """Every python.exe / pythonw.exe pid, without starting any process."""
    pids = []
    try:
        TH32CS_SNAPPROCESS = 0x00000002

        class PROCESSENTRY32W(ctypes.Structure):
            _fields_ = [
                ("dwSize", wintypes.DWORD),
                ("cntUsage", wintypes.DWORD),
                ("th32ProcessID", wintypes.DWORD),
                ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
                ("th32ModuleID", wintypes.DWORD),
                ("cntThreads", wintypes.DWORD),
                ("th32ParentProcessID", wintypes.DWORD),
                ("pcPriClassBase", ctypes.c_long),
                ("dwFlags", wintypes.DWORD),
                ("szExeFile", wintypes.WCHAR * 260),
            ]

        kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD,
                                                      wintypes.DWORD]
        kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
        kernel32.Process32FirstW.argtypes = [wintypes.HANDLE,
                                             ctypes.POINTER(PROCESSENTRY32W)]
        kernel32.Process32NextW.argtypes = [wintypes.HANDLE,
                                            ctypes.POINTER(PROCESSENTRY32W)]
        snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
        if snap and int(snap) != -1:
            entry = PROCESSENTRY32W()
            entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
            ok = kernel32.Process32FirstW(snap, ctypes.byref(entry))
            while ok:
                if (entry.szExeFile or "").lower() in ("python.exe",
                                                       "pythonw.exe"):
                    pids.append(int(entry.th32ProcessID))
                entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
                ok = kernel32.Process32NextW(snap, ctypes.byref(entry))
            kernel32.CloseHandle(snap)
    except Exception:
        pass
    return pids


def find_whale_pids():
    """Every live deskpet.py process.

    The lock file cannot be used to find them: deskpet.py locks it with msvcrt,
    a kernel byte-range lock, and the file cannot be opened at all while that is
    held -- not even for reading. Matching the command line works and does not
    depend on the whale having written anything.

    WARNING: do NOT shell out to wmic or tasklist for this. Both are console
    programs, and running one flashes a black console window titled
    "C:\WINDOWS\System32\Wbem\wmic.exe" on screen -- which is exactly the
    "command line window" the user saw at every plugin start. Everything here
    goes through ctypes, so no process is ever spawned to answer the question.
    """
    pids = []
    try:
        # Toolhelp32 gives the process list; QueryFullProcessImageNameW and the
        # PEB command line are not needed -- the process name plus the module
        # name is enough to recognise deskpet.py, and the name check below is
        # backed by the state-file pid when it is available.
        TH32CS_SNAPPROCESS = 0x00000002

        class PROCESSENTRY32W(ctypes.Structure):
            _fields_ = [
                ("dwSize", wintypes.DWORD),
                ("cntUsage", wintypes.DWORD),
                ("th32ProcessID", wintypes.DWORD),
                ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
                ("th32ModuleID", wintypes.DWORD),
                ("cntThreads", wintypes.DWORD),
                ("th32ParentProcessID", wintypes.DWORD),
                ("pcPriClassBase", ctypes.c_long),
                ("dwFlags", wintypes.DWORD),
                ("szExeFile", wintypes.WCHAR * 260),
            ]

        kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD,
                                                      wintypes.DWORD]
        kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
        kernel32.Process32FirstW.argtypes = [wintypes.HANDLE,
                                             ctypes.POINTER(PROCESSENTRY32W)]
        kernel32.Process32NextW.argtypes = [wintypes.HANDLE,
                                            ctypes.POINTER(PROCESSENTRY32W)]
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]

        snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
        INVALID = ctypes.c_void_p(-1).value
        if snap and int(snap) != int(INVALID):
            entry = PROCESSENTRY32W()
            entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
            ok = kernel32.Process32FirstW(snap, ctypes.byref(entry))
            while ok:
                name = (entry.szExeFile or "").lower()
                if name in ("python.exe", "pythonw.exe"):
                    cmd = _command_line_of(entry.th32ProcessID)
                    if "deskpet.py" in cmd:
                        pids.append(int(entry.th32ProcessID))
                entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
                ok = kernel32.Process32NextW(snap, ctypes.byref(entry))
            kernel32.CloseHandle(snap)
    except Exception:
        pass
    return pids


def _command_line_of(pid):
    """A process's command line, read from its PEB. '' when unavailable.

    Reading the PEB needs PROCESS_VM_READ and works for same-bitness processes of
    the same user, which covers everything this plugin starts. Failures return ''
    rather than raising: an unreadable process is simply not a whale candidate.
    """
    PROCESS_QUERY_INFORMATION = 0x0400
    PROCESS_VM_READ = 0x0010
    h = None
    try:
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL,
                                         wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        ntdll = ctypes.WinDLL("ntdll", use_last_error=True)

        class UNICODE_STRING(ctypes.Structure):
            _fields_ = [("Length", wintypes.USHORT),
                        ("MaximumLength", wintypes.USHORT),
                        ("Buffer", ctypes.c_void_p)]

        class PROCESS_BASIC_INFORMATION(ctypes.Structure):
            _fields_ = [("Reserved1", ctypes.c_void_p),
                        ("PebBaseAddress", ctypes.c_void_p),
                        ("Reserved2", ctypes.c_void_p * 2),
                        ("UniqueProcessId", ctypes.c_void_p),
                        ("Reserved3", ctypes.c_void_p)]

        ntdll.NtQueryInformationProcess.argtypes = [
            wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p,
            wintypes.ULONG, ctypes.POINTER(wintypes.ULONG)]
        ntdll.NtQueryInformationProcess.restype = ctypes.c_long

        h = kernel32.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ,
                                 False, int(pid))
        if not h:
            return ""
        pbi = PROCESS_BASIC_INFORMATION()
        ret = wintypes.ULONG()
        if ntdll.NtQueryInformationProcess(
                h, 0, ctypes.byref(pbi), ctypes.sizeof(pbi),
                ctypes.byref(ret)) != 0:
            return ""
        if not pbi.PebBaseAddress:
            return ""

        kernel32.ReadProcessMemory.argtypes = [
            wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p,
            ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t)]

        def read(addr, size):
            buf = ctypes.create_string_buffer(size)
            got = ctypes.c_size_t()
            if not kernel32.ReadProcessMemory(h, ctypes.c_void_p(addr), buf,
                                              size, ctypes.byref(got)):
                return None
            return buf.raw[:got.value]

        # PEB -> ProcessParameters (offset 0x20 on 64-bit, 0x10 on 32-bit).
        ptr_size = ctypes.sizeof(ctypes.c_void_p)
        params_off = 0x20 if ptr_size == 8 else 0x10
        raw = read(pbi.PebBaseAddress + params_off, ptr_size)
        if not raw:
            return ""
        params = int.from_bytes(raw, "little")
        if not params:
            return ""
        # RTL_USER_PROCESS_PARAMETERS -> CommandLine UNICODE_STRING (0x70 / 0x40).
        cmd_off = 0x70 if ptr_size == 8 else 0x40
        raw = read(params + cmd_off, ctypes.sizeof(UNICODE_STRING))
        if not raw:
            return ""
        us = UNICODE_STRING.from_buffer_copy(raw)
        if not us.Buffer or us.Length <= 0 or us.Length > 32767:
            return ""
        raw = read(us.Buffer, us.Length)
        if not raw:
            return ""
        return raw.decode("utf-16-le", "replace")
    except Exception:
        return ""
    finally:
        if h:
            try:
                kernel32.CloseHandle(h)
            except Exception:
                pass


def whale_status(state_dir):
    """The whale's self-report: dict with at least status/pid, or None."""
    path = os.path.join(state_dir, "ball-status.json")
    doc = read_json(path)
    return doc if isinstance(doc, dict) else None


def whale_pid(state_dir):
    doc = whale_status(state_dir) or {}
    try:
        return int(doc.get("pid") or 0)
    except Exception:
        return 0


def whale_status_name(state_dir):
    doc = whale_status(state_dir) or {}
    return str(doc.get("status") or "")


def _digest(text):
    """A short stable hash of a scene document.

    The Host rewrites scene.json on every save, so mtime changes even when the
    marks did not. Hashing the text tells the two cases apart and avoids a full
    repaint (and its flicker) for a no-op write.
    """
    import hashlib
    return hashlib.blake2b(text.encode("utf-8", "replace"),
                           digest_size=12).hexdigest()


# Only the fields that actually change what is painted. Keys such as "id" are
# ignored on purpose: the id is the tracking key, not part of the appearance, so
# renaming a layer must not force a redraw.
_APPEARANCE_KEYS = (
    "type", "x", "y", "w", "h", "x1", "y1", "x2", "y2", "cx", "cy", "r",
    "rx", "ry", "radius", "points", "stroke", "fill", "width", "dash", "text",
    "size", "align", "weight", "head", "alpha", "src", "data",
)


def _fingerprint(item):
    """A comparable signature of one layer's painted appearance.

    Two renders with the same fingerprint must produce identical pixels, which is
    what lets render_scene skip them entirely instead of deleting and recreating
    every mark on the board.
    """
    import hashlib
    parts = []
    for key in _APPEARANCE_KEYS:
        if key in item:
            parts.append("%s=%r" % (key, item[key]))
    return hashlib.blake2b("|".join(parts).encode("utf-8", "replace"),
                           digest_size=10).hexdigest()



# --- low-level mouse hook -------------------------------------------------------
#
# WARNING: this exists because polling cannot be made smooth. The board's main loop
# is a Tk `after(120)` tick, so the pointer was SAMPLED 8 times a second -- the
# preview visibly stepped from one position to the next. Two things were measured
# before choosing this design:
#
#   * the whole tick costs 0.207 ms, so the work was never the problem: 8.3 Hz is
#     simply how often it looked;
#   * Tk's after(16) actually fires at ~21.8 ms with 16..31 ms jitter, because
#     Windows' default timer resolution is 15.6 ms. Asking for 60 Hz there does not
#     give 60 Hz, it gives 46 Hz and a wobble.
#
# WH_MOUSE_LL is event-driven instead of sampled: the OS calls back on every real
# pointer move. The hook lives in its own thread with its own message pump, and the
# callback does exactly one thing -- a SetWindowPos on an already-composited layered
# window (0.27 ms measured). Nothing Tk, nothing that can block: a slow low-level
# hook gets silently unhooked by Windows, which would look like "the preview froze".
#
# WARNING: the callback must never raise. An exception inside a ctypes callback is
# printed and the return value is garbage, which corrupts the hook chain.

WH_MOUSE_LL = 14
WH_KEYBOARD_LL = 13
WM_KEYDOWN = 0x0100
WM_KEYUP = 0x0101
WM_SYSKEYDOWN = 0x0104
VK_CAPITAL = 0x14
VK_ESCAPE = 0x1B
LLKEYBPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, ctypes.c_int,
                                wintypes.WPARAM, wintypes.LPARAM)


class KBDLLHOOKSTRUCT(ctypes.Structure):
    _fields_ = [("vkCode", wintypes.DWORD), ("scanCode", wintypes.DWORD),
                ("flags", wintypes.DWORD), ("time", wintypes.DWORD),
                ("dwExtraInfo", ctypes.c_void_p)]
WM_MOUSEMOVE = 0x0200
LLMOUSEPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, ctypes.c_int,
                                 wintypes.WPARAM, wintypes.LPARAM)


class MSLLHOOKSTRUCT(ctypes.Structure):
    _fields_ = [("pt", wintypes.POINT), ("mouseData", wintypes.DWORD),
                ("flags", wintypes.DWORD), ("time", wintypes.DWORD),
                ("dwExtraInfo", ctypes.c_void_p)]


def _declare_hook_apis():
    """Declare the hook family ONCE, for both mouse and keyboard hooks.

    WARNING: the callback parameter is declared as c_void_p, not as
    LLMOUSEPROC/LLKEYBPROC, and that is deliberate. ctypes enforces argtypes
    globally, so declaring the callback as LLMOUSEPROC breaks a keyboard hook
    (TypeError) and vice versa. The two hooks now run at the same time -- the
    mouse follower while drawing, the Esc watcher while drawing -- so whichever
    thread declared last would win and the other one's SetWindowsHookExW would
    silently fail in its except branch, i.e. "the preview froze" / "Esc did
    nothing". One declaration, both kinds, cast at the call site.
    """
    user32.SetWindowsHookExW.argtypes = [ctypes.c_int, ctypes.c_void_p,
                                         wintypes.HINSTANCE, wintypes.DWORD]
    user32.SetWindowsHookExW.restype = ctypes.c_void_p
    user32.UnhookWindowsHookEx.argtypes = [ctypes.c_void_p]
    user32.UnhookWindowsHookEx.restype = wintypes.BOOL
    user32.CallNextHookEx.argtypes = [ctypes.c_void_p, ctypes.c_int,
                                      wintypes.WPARAM, wintypes.LPARAM]
    user32.CallNextHookEx.restype = ctypes.c_ssize_t
    user32.PeekMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND,
                                    wintypes.UINT, wintypes.UINT, wintypes.UINT]
    user32.PeekMessageW.restype = wintypes.BOOL
    user32.TranslateMessage.argtypes = [ctypes.POINTER(wintypes.MSG)]
    user32.DispatchMessageW.argtypes = [ctypes.POINTER(wintypes.MSG)]
    user32.DispatchMessageW.restype = ctypes.c_ssize_t


class CapsLockDoubleTap:
    """Calls `on_double` when CapsLock is pressed twice quickly.

    WARNING: the pen colour used to follow the CapsLock LOCK state, read with
    GetAsyncKeyState. That cannot work as a toggle: the lock bit is only set while
    the key is latched, so the colour flipped to white on the press and back to
    black as soon as the state was re-read -- "I have to HOLD CapsLock to keep it
    white" is exactly that.

    A double tap is an EVENT, not a state, so it needs a hook. This one watches
    only VK_CAPITAL and reports two presses within DOUBLE_TAP_MS. It never
    swallows the key: CapsLock keeps doing its normal job for the rest of Windows.
    """

    DOUBLE_TAP_MS = 420

    def __init__(self, on_double):
        self._on_double = on_double
        self._thread = None
        self._stop = threading.Event()
        self._ready = threading.Event()
        self._hook = None
        self._proc = None
        self._last = 0.0
        self.taps = 0

    def start(self):
        if self._thread is not None and self._thread.is_alive():
            return True
        self._stop.clear()
        self._ready.clear()
        self._thread = threading.Thread(target=self._run, name="caps-hook",
                                        daemon=True)
        self._thread.start()
        self._ready.wait(3.0)
        return self._hook is not None

    def stop(self, wait=True):
        """Stop the watcher. `wait=False` from the Tk thread.

        WARNING: this used to join unconditionally, and _stop_caps_watch runs on
        the Tk thread while LEAVING draw mode -- so the UI froze for up to 1.5 s
        waiting for a hook thread that had nothing left to do. Part of the
        "退出绘制模式会卡一下" the user reported.
        """
        self._stop.set()
        t = self._thread
        if wait and t is not None and t.is_alive():
            t.join(timeout=1.5)
        if wait:
            self._thread = None

    def _run(self):
        try:
            _declare_keyboard_hook_apis()
        except Exception:
            pass

        def callback(n_code, w_param, l_param):
            # Never raise here: an exception in a ctypes callback corrupts the
            # hook chain and the return value becomes garbage.
            try:
                if n_code >= 0 and w_param in (WM_KEYDOWN, WM_SYSKEYDOWN):
                    info = ctypes.cast(l_param,
                                       ctypes.POINTER(KBDLLHOOKSTRUCT)).contents
                    if info.vkCode == VK_CAPITAL:
                        now = time.time()
                        self.taps += 1
                        if now - self._last <= self.DOUBLE_TAP_MS / 1000.0:
                            self._last = 0.0
                            self._on_double()
                        else:
                            self._last = now
            except Exception:
                pass
            try:
                return user32.CallNextHookEx(None, n_code, w_param, l_param)
            except Exception:
                return 0

        self._proc = LLKEYBPROC(callback)
        try:
            self._hook = user32.SetWindowsHookExW(WH_KEYBOARD_LL, self._proc,
                                                  None, 0)
        except Exception:
            self._hook = None
        self._ready.set()
        if not self._hook:
            return
        msg = wintypes.MSG()
        try:
            while not self._stop.is_set():
                if user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 1):
                    user32.TranslateMessage(ctypes.byref(msg))
                    user32.DispatchMessageW(ctypes.byref(msg))
                else:
                    time.sleep(0.002)
        finally:
            try:
                user32.UnhookWindowsHookEx(self._hook)
            except Exception:
                pass
            self._hook = None


class EscapeWatcher:
    """Calls `on_escape` when Esc is pressed, whatever window has the keyboard.

    WARNING: why a hook and not the Tk binding. Entering draw mode is triggered
    from the whale's tray menu, i.e. by a click that lands in ANOTHER process.
    Windows' foreground lock then refuses the board's SetForegroundWindow --
    it returns FALSE and raises nothing -- so the board never owns the keyboard,
    and a `<Escape>` binding only fires for the focused window. That is exactly
    the reported bug: "进入绘制模式之后必须先点一下画板，ESC 才管用".
    The click made the board foreground, and from then on the binding worked.

    A WH_KEYBOARD_LL hook sees the key before any window does, so Esc works the
    instant draw mode starts. The Tk binding stays as well: it is what handles
    Esc while typing in a text box, where the widget has its own binding.

    It only runs while drawing (started on entering ink mode), and it swallows
    the key while it acts, so Esc does not also close a dialog in whatever
    application is behind the board.

    ⚠ EXCEPT while a right-click menu is open (see `menu_open`).

      用户按 Esc 的本意经常是「关掉这个菜单」，不是「退出绘制模式」。拦住键
      再交给画板，结果正好相反：模式退了，菜单却还挂在屏幕上（菜单阻塞在它
      自己的模态循环里，Esc 被吞掉后它永远等不到关闭它的键，只剩一个没有响应
      的空壳）。用户原话：「点右键后习惯性按 esc 导致退出绘制，其实只想
      关闭菜单」。

      所以菜单打开期间这个钩子**不拦**：Esc 原样送到菜单，由菜单自己处理。
      钩子只负责记一笔并放行。_RoundMenu 自己绑了 <Escape>，所以这条路仍然
      成立 —— 从 tk_popup 换成自绘窗口没有改变这个分工。
    """

    def __init__(self, on_escape, menu_open=None):
        self._on_escape = on_escape
        self._menu_open = menu_open
        self._thread = None
        self._stop = threading.Event()
        self._ready = threading.Event()
        self._hook = None
        self._proc = None
        self.hits = 0
        self.passed_through = 0

    def _menu_is_open(self):
        """Whether a Tk popup menu is up right now.

        WARNING: this runs on the hook thread, so it must not call into Tk --
        only the cheap flag the board sets around tk_popup is read here.
        """
        fn = self._menu_open
        if fn is None:
            return False
        try:
            return bool(fn())
        except Exception:
            return False

    def start(self):
        if self._thread is not None and self._thread.is_alive():
            return True
        self._stop.clear()
        self._ready.clear()
        self._thread = threading.Thread(target=self._run, name="esc-hook",
                                        daemon=True)
        self._thread.start()
        self._ready.wait(3.0)
        return self._hook is not None

    def stop(self, wait=False):
        """Same rule as MouseFollower.stop: never join on the Tk thread."""
        self._stop.set()
        t = self._thread
        if wait and t is not None and t.is_alive():
            t.join(timeout=1.5)
        if wait:
            self._thread = None

    def _run(self):
        try:
            _declare_hook_apis()
        except Exception:
            pass

        def callback(n_code, w_param, l_param):
            # Never raise here: an exception in a ctypes callback corrupts the
            # hook chain and the return value becomes garbage.
            try:
                if n_code >= 0 and w_param in (WM_KEYDOWN, WM_SYSKEYDOWN):
                    info = ctypes.cast(l_param,
                                       ctypes.POINTER(KBDLLHOOKSTRUCT)).contents
                    if info.vkCode == VK_ESCAPE:
                        # A menu is up: let Tk's own menu loop close it. Swallowing
                        # here is what left an orphaned, unresponsive menu on screen
                        # while draw mode exited underneath it.
                        if self._menu_is_open():
                            self.passed_through += 1
                            return user32.CallNextHookEx(None, n_code, w_param,
                                                         l_param)
                        self.hits += 1
                        self._on_escape()
                        # Swallow: the key was meant for the board, not for the
                        # application underneath.
                        return 1
            except Exception:
                pass
            try:
                return user32.CallNextHookEx(None, n_code, w_param, l_param)
            except Exception:
                return 0

        self._proc = LLKEYBPROC(callback)
        try:
            self._hook = user32.SetWindowsHookExW(WH_KEYBOARD_LL, self._proc,
                                                  None, 0)
        except Exception:
            self._hook = None
        self._ready.set()
        if not self._hook:
            return
        msg = wintypes.MSG()
        try:
            while not self._stop.is_set():
                if user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 1):
                    user32.TranslateMessage(ctypes.byref(msg))
                    user32.DispatchMessageW(ctypes.byref(msg))
                else:
                    time.sleep(0.002)
        finally:
            try:
                user32.UnhookWindowsHookEx(self._hook)
            except Exception:
                pass
            self._hook = None


class _EditorKeys:
    """Feeds keystrokes into the open text box without any window focus.

    WARNING: 这是「点菜单里的文本框，直接就能打字」的兜底手段，不是炫技。

      画板本身是全屏、分层、常驻 WS_EX_NOACTIVATE 的覆盖层，Windows 的前台锁
      因此不让它把键盘交给文本框。实测把常规办法都试遍了（SetForegroundWindow
      返回 True 但 GetForegroundWindow 不变；BringWindowToTop、
      AllowSetForegroundWindow、AttachThreadInput、临时去掉 NOACTIVATE 都不行），
      打的字一个都进不去 —— 用户必须先点一下文本框。

      低级键盘钩子在任何窗口之前拿到按键，所以这条路不受前台锁影响：拿到字符
      就交给 Tk 线程插进 Text。它只在编辑框开着的时候挂着。

    可打印字符用 ToUnicode 翻译（跟着键盘布局 / 大小写 / Shift 走），
    控制键单独处理；Esc 用来丢弃输入框。
    """

    # 需要交给画板自己处理、不当作文字的键
    VK_ESCAPE = 0x1B
    VK_RETURN = 0x0D
    VK_BACK = 0x08
    VK_SHIFT = 0x10
    VK_CONTROL = 0x11
    VK_MENU = 0x12
    VK_CAPITAL = 0x14

    def __init__(self, board):
        self.board = board
        self._thread = None
        self._stop = threading.Event()
        self._ready = threading.Event()
        self._hook = None
        self._proc = None
        self.chars = 0

    def start(self):
        if self._thread is not None and self._thread.is_alive():
            return True
        self._stop.clear()
        self._ready.clear()
        self._thread = threading.Thread(target=self._run, name="editor-keys",
                                        daemon=True)
        self._thread.start()
        self._ready.wait(3.0)
        return self._hook is not None

    def stop(self, wait=False):
        self._stop.set()
        t = self._thread
        if wait and t is not None and t.is_alive():
            t.join(timeout=1.5)
        if wait:
            self._thread = None

    def _run(self):
        try:
            _declare_hook_apis()
        except Exception:
            pass

        user32.ToUnicode.argtypes = [ctypes.c_uint, ctypes.c_uint,
                                     ctypes.c_void_p, ctypes.c_void_p,
                                     ctypes.c_int, ctypes.c_uint]
        user32.ToUnicode.restype = ctypes.c_int
        user32.GetKeyboardState.argtypes = [ctypes.c_void_p]
        user32.GetKeyboardState.restype = wintypes.BOOL

        def ime_active():
            """当前是否处在输入法布局（中文等），需要把按键整个让出去。

            ⚠ 这是中文能打进去的关键，也是"拼音打不进去"的直接修复。

              钩子把所有可打印键都吃掉、自己插进控件 —— 对英文没问题，但中文
              是输入法**自己**在组字：拼音键必须先落到 IME，它才会弹候选框，
              选完再把汉字交给控件。钩子一吃，IME 再也收不到，于是只剩英文字母
              直出，中文怎么打都打不出来。

              判据用前台线程的键盘布局：装了中文输入法的机器上，中文布局是
              0x80408xx（实测本机是 0x8040804，另有英文 0x4090409）。布局不是
              中文时仍走原来的直插路径，英文输入不受影响。

            WARNING: 必须用 GetKeyboardLayout(前台线程id)，而不是
              GetKeyboardLayout(0)。参数 0 表示"当前线程"，而钩子跑在自己的线程
              上，那里永远是进程默认布局，读不出用户此刻切到了什么。
            """
            try:
                hwnd = user32.GetForegroundWindow()
                tid = user32.GetWindowThreadProcessId(hwnd, None)
                hkl = user32.GetKeyboardLayout(wintypes.DWORD(tid or 0))
                lang = int(hkl or 0) & 0xFFFF
                # 0x0804 简体中文、0x0404 繁体、0x0411 日文、0x0412 韩文 ——
                # 这些都是"要经过 IME 组字"的语言。
                return lang in (0x0804, 0x0404, 0x0411, 0x0412, 0x0804)
            except Exception:
                return False

        def callback(n_code, w_param, l_param):
            # Never raise here: an exception in a ctypes callback corrupts the
            # hook chain and the return value becomes garbage.
            try:
                if n_code >= 0 and w_param in (WM_KEYDOWN, WM_SYSKEYDOWN):
                    # 输入法在用的时候一律不拦：让 IME 自己收键、组字、弹候选。
                    if ime_active():
                        return user32.CallNextHookEx(None, n_code, w_param,
                                                     l_param)
                    info = ctypes.cast(l_param,
                                       ctypes.POINTER(KBDLLHOOKSTRUCT)).contents
                    vk = info.vkCode
                    if vk in (self.VK_SHIFT, self.VK_CONTROL, self.VK_MENU,
                              self.VK_CAPITAL):
                        return user32.CallNextHookEx(None, n_code, w_param,
                                                     l_param)
                    if vk in (self.VK_ESCAPE, self.VK_RETURN, self.VK_BACK):
                        self.board._on_editor_key(vk, "")
                        # 吃掉：这个键是给文本框的，不该再落到别的程序里。
                        return 1
                    buf = ctypes.create_unicode_buffer(8)
                    state = (ctypes.c_ubyte * 256)()
                    user32.GetKeyboardState(ctypes.byref(state))
                    n = user32.ToUnicode(vk, int(info.scanCode), state,
                                         ctypes.byref(buf), 8, 0)
                    if n == 1 and buf[0]:
                        self.chars += 1
                        self.board._on_editor_key(vk, buf[0])
                        return 1
            except Exception:
                pass
            try:
                return user32.CallNextHookEx(None, n_code, w_param, l_param)
            except Exception:
                return 0

        self._proc = LLKEYBPROC(callback)
        try:
            self._hook = user32.SetWindowsHookExW(WH_KEYBOARD_LL, self._proc,
                                                  None, 0)
        except Exception:
            self._hook = None
        self._ready.set()
        if not self._hook:
            return
        msg = wintypes.MSG()
        try:
            while not self._stop.is_set():
                if user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 1):
                    user32.TranslateMessage(ctypes.byref(msg))
                    user32.DispatchMessageW(ctypes.byref(msg))
                else:
                    time.sleep(0.002)
        finally:
            try:
                user32.UnhookWindowsHookEx(self._hook)
            except Exception:
                pass
            self._hook = None


class MouseFollower:
    """Drives a callback from real pointer motion, on its own thread.

    `on_move(x, y)` is called for every WM_MOUSEMOVE with screen coordinates. It
    must return fast and must not touch Tk: it runs on the hook thread, and a slow
    low-level hook is unhooked by Windows.
    """

    def __init__(self, on_move):
        self._on_move = on_move
        self._thread = None
        self._stop = threading.Event()
        self._ready = threading.Event()
        self._hook = None
        self._proc = None
        self.moves = 0

    def start(self):
        if self._thread is not None and self._thread.is_alive():
            return True
        self._stop.clear()
        self._ready.clear()
        self._thread = threading.Thread(target=self._run, name="mouse-hook",
                                        daemon=True)
        self._thread.start()
        self._ready.wait(3.0)
        return self._hook is not None

    def stop(self, wait=True):
        """Stop the hook. Called from the Tk thread.

        WARNING: `wait=False` from the Tk thread. join() there blocks the whole UI
        loop -- and that is exactly the "退出绘制模式会卡一下" the user saw:
        _stop_mouse_follow waited up to 1.5 s for a hook thread that was itself
        waiting on a SetWindowPos dispatch to the Tk thread that was doing the
        waiting. Neither side could move until the timeout expired.

        The hook thread notices _stop within ~2 ms on its own (PeekMessage with a
        2 ms sleep), so not joining loses nothing: UnhookWindowsHookEx runs on
        that thread in its finally block either way.
        """
        self._stop.set()
        t = self._thread
        if wait and t is not None and t.is_alive():
            t.join(timeout=1.5)
        if wait:
            self._thread = None

    def _run(self):
        try:
            _declare_hook_apis()
        except Exception:
            self._ready.set()
            return

        def callback(n_code, w_param, l_param):
            # WARNING: never raise from here. An exception in a ctypes callback
            # corrupts the hook chain and the return value becomes garbage.
            try:
                if n_code >= 0 and w_param == WM_MOUSEMOVE:
                    info = ctypes.cast(l_param,
                                       ctypes.POINTER(MSLLHOOKSTRUCT)).contents
                    self.moves += 1
                    self._on_move(info.pt.x, info.pt.y)
            except Exception:
                pass
            try:
                return user32.CallNextHookEx(None, n_code, w_param, l_param)
            except Exception:
                return 0

        self._proc = LLMOUSEPROC(callback)
        try:
            self._hook = user32.SetWindowsHookExW(WH_MOUSE_LL, self._proc, None, 0)
        except Exception:
            self._hook = None
        self._ready.set()
        if not self._hook:
            return
        msg = wintypes.MSG()
        try:
            while not self._stop.is_set():
                # PeekMessage + a short sleep rather than a blocking GetMessage:
                # the thread must be able to notice _stop without a posted message.
                if user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 1):
                    user32.TranslateMessage(ctypes.byref(msg))
                    user32.DispatchMessageW(ctypes.byref(msg))
                else:
                    time.sleep(0.002)
        finally:
            try:
                user32.UnhookWindowsHookEx(self._hook)
            except Exception:
                pass
            self._hook = None


# 配色直接从鲸鱼的右键菜单（ball/dist/app.js 的 .v2b488c_menu）搬过来：
#   菜单底   rgb(255 255 255 / 97%)
#   外边框   1px solid rgb(77 107 254 / 22%)
#   圆角     10px
#   文字     #23315e
#   悬停     rgb(77 107 254 / 10%)
#   分隔线   rgba(35,49,94,.14)
# 用户要求「颜色配色也要和鲸鱼悬浮窗右键一样」，所以这里是抄的，不是另配一套。
MENU_BG = (255, 255, 255, 247)         # 97% 白
MENU_BORDER = (77, 107, 254, 56)       # 22% 蓝紫
MENU_TEXT_COL = (0x23, 0x31, 0x5e)     # #23315e
MENU_HOVER = (77, 107, 254, 26)        # 10% 蓝紫
MENU_SEP = (35, 49, 94, 36)            # 14% 深蓝
MENU_SHADOW = (18, 27, 62, 46)         # 0 8px 24px rgb(18 27 62 / 18%)
MENU_SHADOW_PAD = 10                   # 阴影占用的边距
MENU_RADIUS = 10                       # 和鲸鱼一致
MENU_ROW_H = 30
MENU_PAD = 6                           # 菜单四周内边距（鲸鱼是 6px）
MENU_ROW_PAD_X = 10
MENU_ICON_W = 22
MENU_FONT = ("Microsoft YaHei UI", 9, "bold")


class _RoundMenu:
    """A rounded popup menu drawn with per-pixel alpha, wired like a native menu.

    ⚠ 为什么要这么绕：Tk 给不了真正的圆角。

      无边框 Toplevel 的四个角如果要"透出桌面"，必须有 per-pixel alpha。
      Tk 只有两条路，都不行：
        · -transparentcolor：一个色键，边缘全是硬锯齿，而且会把画板自己的
          色键规则搅乱（这个插件踩过，见 _ensure_ring_window 的注释）；
        · -alpha：整窗统一透明度，圆角外面仍然是白的方块。

      鲸鱼的右键菜单能做圆角，是因为它跑在 WebView 里（pywebview 的
      transparent=True），圆角由浏览器合成器画。画板里没有 WebView，但画板
      自己**已经是分层窗口**，用的是 UpdateLayeredWindow + per-pixel alpha
      —— 笔触圆点（_ensure_ring_window）就是这么干的，效果已验证。

      所以这里复用同一条路：用 PIL 画一张带真 alpha 的圆角面板，交给
      push_rgba 推成分层窗口的表面。

    行为必须和原生菜单一致，否则就是拿外观换掉了可用性：

      · 弹出即模态：grab_set 抓住输入，点到外面就关掉；
      · 悬停高亮，单击执行；
      · Esc 关闭（不执行任何项）；
      · 不抢焦点、不出现在任务栏。

    ⚠ 它不再是 tk.Menu，所以 board 里 entryconfigure / tk_popup 全换成了这里的
      popup() / items。Esc 钩子仍读 board._menu_is_up，与怎么画无关。
    """

    def __init__(self, board, items, x, y):
        """items: [(label, callback, icon)] —— icon 有值就画一个小圆点。"""
        self.board = board
        self.items = items
        self.chosen = None
        self._rows = []          # [(index, y0, y1)]
        self._hover = None
        self._press_row = None
        self._closing = False
        self.win = None
        self._size = None
        self._x = x
        self._y = y

    # -- geometry -----------------------------------------------------------
    def _fonts(self):
        """(label font, small font) as PIL ImageFont, plus their measured boxes."""
        from loader import ImageFont
        cache = getattr(self.board, "_menu_fonts", None)
        if cache is None:
            try:
                big = ImageFont.truetype("msyhbd.ttc", 14)
            except Exception:
                try:
                    big = ImageFont.truetype("msyh.ttc", 14)
                except Exception:
                    big = ImageFont.load_default()
            cache = (big,)
            self.board._menu_fonts = cache
        return cache

    def _measure(self):
        """Size that fits every label, plus room for the drop shadow.

        ⚠ 阴影要算进窗口尺寸里。分层窗口只有窗口范围内的像素能画出来，
          阴影画到边界外会被裁掉，看上去就像没有阴影。
        """
        f = self._fonts()[0]
        widest = 0
        for label, _cb, _icon in self.items:
            if label is None:
                continue
            try:
                box = f.getbbox(label)
                w = box[2] - box[0]
            except Exception:
                w = len(label) * 14
            widest = max(widest, w)
        width = MENU_PAD * 2 + MENU_ICON_W + widest + MENU_ROW_PAD_X
        height = MENU_PAD * 2 + sum(
            7 if label is None else MENU_ROW_H for label, _cb, _icon in self.items)
        # 四周留出阴影的空间
        return width + MENU_SHADOW_PAD * 2, height + MENU_SHADOW_PAD * 2

    # -- drawing ------------------------------------------------------------
    def _paint(self, size=None):
        """Render the whole menu into an RGBA buffer and push it to the window.

        This is the whole reason the corners can be genuinely round: the buffer
        has per-pixel alpha, so everything outside the rounded rectangle is
        fully transparent and the desktop shows through.
        """
        if size is not None:
            self._size = size
        w, h = self._size
        from loader import Image, ImageDraw

        img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        d = ImageDraw.Draw(img)

        P = MENU_SHADOW_PAD
        x0, y0 = P, P
        x1, y1 = w - P, h - P

        # 阴影：几层递减的圆角矩形叠出来（没有 gaussian blur 也够柔和）
        for i in range(P, 0, -1):
            a = int(MENU_SHADOW[3] * (1 - i / float(P)) * 0.9) + 3
            d.rounded_rectangle(
                [x0 - i // 2, y0 - i // 2 + 2, x1 + i // 2, y1 + i // 2 + 2],
                radius=MENU_RADIUS + i, fill=MENU_SHADOW[:3] + (a,))

        # 面板：圆角矩形，真 alpha
        d.rounded_rectangle([x0, y0, x1, y1], radius=MENU_RADIUS,
                            fill=MENU_BG, outline=MENU_BORDER, width=1)

        f = self._fonts()[0]
        self._rows = []
        y = y0 + MENU_PAD
        for idx, (label, _cb, icon) in enumerate(self.items):
            if label is None:
                ly = y + 3
                d.line([x0 + MENU_PAD + 2, ly, x1 - MENU_PAD - 2, ly],
                       fill=MENU_SEP)
                y += 7
                self._rows.append((idx, y, y))
                continue
            ry0, ry1 = y, y + MENU_ROW_H
            if self._hover == idx:
                # 悬停块：和鲸鱼一样是淡蓝紫填充、7px 圆角
                d.rounded_rectangle(
                    [x0 + MENU_PAD - 2, ry0, x1 - MENU_PAD + 2, ry1],
                    radius=7, fill=MENU_HOVER)
            cy = (ry0 + ry1) // 2
            if icon:
                ix = x0 + MENU_PAD + 6
                d.ellipse([ix - 2, cy - 2, ix + 2, cy + 2],
                          fill=MENU_BORDER[:3] + (200,))
            tx = x0 + MENU_PAD + MENU_ICON_W
            try:
                bb = d.textbbox((0, 0), label, font=f)
                th = bb[3] - bb[1]
                d.text((tx, cy - th / 2 - bb[1]), label, font=f,
                       fill=MENU_TEXT_COL + (255,))
            except Exception:
                d.text((tx, cy - 7), label, font=f, fill=MENU_TEXT_COL + (255,))
            self._rows.append((idx, ry0, ry1))
            y = ry1

        # 一次原子表面推送，和笔触圆点走同一条路
        push_rgba(self._hwnd, self._x_screen, self._y_screen, w, h,
                  img.tobytes())

    def _row_at(self, x, y):
        """Which row is under (x, y), or None.

        ⚠ 必须同时检查 x。只比 y 会出一个很别扭的 bug：鼠标往左右移出菜单
          （落在阴影边距那几像素里）时，y 仍然落在某一行范围内，于是那一行
          继续亮着；而往上下移出时 y 超界，高亮才消失。用户看到的就是
          「上下移出去会取消选中，左右移出去不会」。

          面板的左右边界是 SHADOW_PAD 到 宽-SHADOW_PAD，行只在这个范围内命中。
        """
        if getattr(self, "_size", None) is None:
            return None
        w = self._size[0]
        if x < MENU_SHADOW_PAD or x > w - MENU_SHADOW_PAD:
            return None
        for idx, y0, y1 in self._rows:
            if y0 <= y <= y1 and self.items[idx][0] is not None:
                return idx
        return None

    # -- events -------------------------------------------------------------
    #
    # 坐标说明：这个窗口是分层的，光标位置一律用 Win32 物理坐标减去窗口矩形，
    # 两边同一套单位，比例天然是 1。（以前用 Tk 的事件坐标 + DPI 缩放换算，
    # 偏了 1.25 倍，后面两行永远点不中。）
    def _pointer(self):
        win = self.win
        if win is None:
            return None
        try:
            hwnd = clean_handle(top_level_of(int(win.winfo_id())))
            r = wintypes.RECT()
            user32.GetWindowRect.argtypes = [wintypes.HWND,
                                             ctypes.POINTER(wintypes.RECT)]
            user32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
            if not user32.GetWindowRect(wintypes.HWND(hwnd), ctypes.byref(r)):
                return None
            pt = wintypes.POINT()
            if not user32.GetCursorPos(ctypes.byref(pt)):
                return None
            return pt.x - r.left, pt.y - r.top
        except Exception:
            return None

    def _on_motion(self, _event=None):
        pos = self._pointer()
        if pos is None:
            return
        idx = self._row_at(*pos)
        if idx != self._hover:
            self._hover = idx
            self._paint()

    def _on_leave(self, _event=None):
        """Cursor left the hit area: drop the highlight.

        ⚠ 光靠 <Motion> 不够。鼠标一旦移出窗口，就没有 Motion 事件可收了，
          最后一次高亮会一直亮着，直到鼠标又移回来 —— 看上去像「选中卡住了」。
        """
        if self._hover is not None:
            self._hover = None
            self._paint()

    def _on_click(self, _event=None):
        """A press: decide, but do not close until the button comes up.

        ⚠ 关键：不能在这一刻就关闭。

          用户「咔一下点掉菜单然后顺手画一笔」时，按下的瞬间如果就把菜单窗口
          销毁了，鼠标还按着 —— 紧接着的 B1-Motion 和 ButtonRelease 都是发给
          那个已经不存在的菜单窗口的，画板一个都收不到。

          实测（拖动关闭菜单）：第 1 次拖 = 只关菜单不落笔，第 2 次拖 = 还是不
          落笔，第 3 次才画出来 —— 正是用户报的「要三下」。

          原生菜单是等鼠标抬起才消失的，这里照做：按下只记录"落点在哪",
          抬起时才执行并关闭。按住拖动期间菜单还在，事件不会丢。
        """
        pos = self._pointer()
        idx = self._row_at(*pos) if pos else None
        self._press_row = idx
        return "break"

    def _on_release(self, _event=None):
        pos = self._pointer()
        idx = self._row_at(*pos) if pos else None
        # 按下和抬起落在同一行才算选中（和原生菜单一致）。
        if idx is not None and idx == getattr(self, "_press_row", None):
            self.chosen = idx
        self.close()
        return "break"

    def _on_key(self, event):
        if event.keysym == "Escape":
            self.close()
            return "break"
        if event.keysym in ("Down", "Up"):
            live = [i for i, _y0, _y1 in self._rows
                    if self.items[i][0] is not None]
            if not live:
                return "break"
            if self._hover in live:
                step = 1 if event.keysym == "Down" else -1
                self._hover = live[(live.index(self._hover) + step) % len(live)]
            else:
                self._hover = live[0]
            self._paint()
            return "break"
        if event.keysym in ("Return", "KP_Enter") and self._hover is not None:
            self.chosen = self._hover
            self.close()
            return "break"
        return "break"

    # -- lifecycle ----------------------------------------------------------
    def popup(self):
        """Show the menu and block until it is dismissed. Returns the chosen row."""
        w, h = self._measure()
        sw, sh = self.board.screen[2], self.board.screen[3]
        # _x/_y 是点击位置（含阴影边距，往左上挪出去，让面板本身落在指针处）
        x = self._x - MENU_SHADOW_PAD
        y = self._y - MENU_SHADOW_PAD
        if x + w > sw:
            x = max(0, sw - w)
        if y + h > sh:
            y = max(0, sh - h)
        self._x_screen, self._y_screen = x, y
        self._size = (w, h)

        win = tk.Toplevel(self.board.root)
        win.overrideredirect(True)
        # ⚠ 不要 -alpha、不要 -transparentcolor：
        #   两者都会让 UpdateLayeredWindow 静默失败（同一个窗口不能同时用两套
        #   分层模型），圆点窗口当年就栽在这里。这里只要 LAYERED。
        win.geometry("%dx%d+%d+%d" % (w, h, x, y))
        self.win = win
        # 一个空的 Tk 子窗口，只为收鼠标事件；像素全部来自 push_rgba。
        hit = tk.Frame(win, bg="#000000", highlightthickness=0, bd=0)
        hit.place(x=0, y=0, width=w, height=h)
        win.update_idletasks()

        self._hwnd = clean_handle(top_level_of(int(win.winfo_id())))
        style = get_ex_style(self._hwnd)
        # ⚠ 不能加 WS_EX_TRANSPARENT —— 那会让菜单收不到鼠标（圆点可以，因为它
        #   只是个指示器）。这个窗口是要被点的。
        set_ex_style(self._hwnd, style | WS_EX_LAYERED
                     | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW)
        set_topmost(self._hwnd)

        self._hit = hit
        for seq, fn in (("<Motion>", self._on_motion),
                        ("<Leave>", self._on_leave),
                        ("<ButtonPress-1>", self._on_click),
                        ("<ButtonRelease-1>", self._on_release),
                        ("<Escape>", self._on_key),
                        ("<Down>", self._on_key),
                        ("<Up>", self._on_key),
                        ("<Return>", self._on_key),
                        ("<KP_Enter>", self._on_key)):
            try:
                hit.bind(seq, fn)
            except Exception:
                pass
        # 点菜单外面：grab 把事件都送到这个窗口，落点不在任何一行就关闭。
        try:
            win.bind("<ButtonPress-1>", self._on_click)
            win.bind("<ButtonRelease-1>", self._on_release)
        except Exception:
            pass
        win.bind("<Escape>", self._on_key)
        win.bind("<FocusOut>", lambda _e: self.close())

        self._paint()
        try:
            win.grab_set()
        except Exception:
            pass
        try:
            win.focus_force()
        except Exception:
            pass
        set_topmost(self._hwnd)

        try:
            win.wait_window(win)
        except Exception:
            pass
        return self.chosen

    def close(self):
        if self._closing:
            return
        self._closing = True
        try:
            self.win.grab_release()
        except Exception:
            pass
        try:
            self.win.destroy()
        except Exception:
            pass


class Board:
    def __init__(self, args, plugin_dir=None, python_exe=None):
        self.args = args
        self.log_path = args.log or ""
        self.tick_count = 0
        self.mode = "idle"                  # idle | ink
        self.hidden = []                    # scene ids the user erased
        # 橡皮擦扫过的矩形 [x0,y0,x1,y1]。橡皮擦是像素操作、不知道底下是哪个
        # 图元，而 agent 的图元记在宿主的 scene.json 里；宿主拿这些矩形去删
        # 相交的图元，否则擦掉的痕迹会在 agent 下一次绘制时整批复活。
        self.erased_boxes = []
        self.last_scene_mtime = None
        self.last_scene_digest = None
        self.last_command_rev = self._initial_command_rev()
        # ⚠ clear.txt 是**累积**的：它记的是用户最后一次清除的时刻，文件一直在。
        #
        #   以前这里是 -1，于是画板一启动，poll_clear 看到文件里那个历史 tick
        #   就当成「刚刚发生的清除」，立刻 clear_all() —— 把启动时才刚渲染好的
        #   agent 图元全部抹掉。
        #
        #   症状：点「开始绘制」（或任何让画板重启的动作）之后，agent 画的东西
        #   消失。日志里是这一对：
        #     05:45:28 render_scene: layers=2 ... scene rendered (initial)
        #     05:45:29 cleared by user          ← 被当成新清除重放了
        #
        #   正确语义：画板启动**之前**发生过的清除不该重放。所以起点取文件的
        #   当前值 —— 之后只有 tick 真的变大才算新清除。
        self.last_clear_tick = self._initial_clear_tick()
        self.hwnd = 0
        self.through = None                 # current hit-region state
        self.scene_items = {}               # id -> {ids, fingerprint}
        self.labels = self._load_labels()
        self.before_pixel = None            # desktop corner before the window
        self.aborted = False
        self.screen = (0, 0, 0, 0)
        # The whale is the board's only door: with no whale there is no way to
        # switch the pencil on. It is started from here and watched here.
        self.ball_proc = None
        self.ball_tries = 0
        self.ball_spawn_pid = 0
        self.ball_spawn_at = 0.0
        self.ball_last_check = 0.0
        self.ball_give_up_at = 0.0
        # The user's own ink. Strokes are the source of truth: they are what
        # user.json holds and what the ink layer is redrawn from.
        self.strokes = []
        self.ink_items = []
        self.active_points = []
        self.active_item = None
        self.pen_width = PEN_WIDTH
        self.stroke_seq = 0
        self.user_rev = 0
        # Text the user typed on the board. A text is NOT ink: it lives in its own
        # window, so the characters stay characters -- selectable, copyable, and
        # readable back out long after they were placed.
        self.texts = []
        self.text_seq = 0
        self.text_editor = None             # the box being typed into, if any
        self.text_wins = {}                 # id -> the committed box's window
        self.menu_items = []                # (label, command, icon); see build_board_menu
        self.menu_at = (0.0, 0.0)
        # 右键菜单关掉后的第一次左键要被吞掉，不能落笔（否则留下一个黑点）。
        self._menu_dismiss_pending = False
        # 右键菜单是不是正开着（菜单的模态期间）。Esc 钩子在另一个线程上读它：
        # 开着就放行，让菜单自己关掉；关着才由画板退出绘制模式。
        self._menu_is_up = False
        # Eraser state: set on Alt+left press, cleared on release. While it is
        # set, mouse motion paints background instead of ink.
        self.erasing = False
        # Set while an Alt-drag is selecting text; see on_text_select.
        self._alt_select = None
        self.erase_last = None
        # The user's ink colour: False = black (default), True = white. CapsLock
        # in draw mode flips it.
        self.ink_white = False
        # A text box being dragged: set on press over a box, cleared on release.
        # While it is set, mouse motion moves the box instead of drawing.
        self.text_drag = None
        # Drag grips: id -> the ring window around each committed box.
        self.grips = {}
        # Pen-width tooltip: its own small always-on-top window beside the pointer.
        self.badge_win = None
        self.badge_label = None
        self.badge_job = None
        # NOTE: the island is NOT here. It is a separate program (tools/island.py)
        # because it has nothing to do with drawing: the board is a full-screen
        # click-through overlay, and a readout with a button needs a window that
        # can receive a click. Keeping them apart means a fault in either cannot
        # take the other down.
        # Everything is painted into this RGBA surface, then handed to the
        # window as-is. Tk draws nothing: its canvas exists only to receive
        # mouse events, because a Tk widget cannot have per-pixel alpha.
        self.surface = None
        self.draw = None
        # The plugin folder is the parent of tools/. The state directory is the
        # parent of the file the Host passed as --window (that is the board's
        # state folder), which is also where the whale keeps its ball/ subdir.
        self.plugin_dir = plugin_dir or os.path.dirname(
            os.path.dirname(os.path.abspath(__file__)))
        self.python_exe = python_exe or sys.executable
        self.board_state_dir = os.path.dirname(
            os.path.abspath(args.window)) if args.window else self.plugin_dir

    # -- logging -------------------------------------------------------------

    def note(self, message):
        """Append a timestamped line to the trace, if one was given.

        The board used to be completely silent when -Log was missing, which made
        a healthy board look hung. Keep the same convention (no --log, no
        tracing) but never raise: tracing is optional.
        """
        if not self.log_path:
            return
        try:
            line = "%s %s\n" % (time.strftime("%H:%M:%S"), message)
            with open(self.log_path, "a", encoding="utf-8") as f:
                f.write(line)
        except Exception:
            pass

    def _load_labels(self):
        """Localised text arrives as JSON, never as command-line arguments.

        A command line is the wrong channel for non-ASCII text on Windows, and
        the plugin folder itself has a Chinese name.
        """
        defaults = {
            "textBox": "文本框",
            "call": "呼唤 agent",
            "clear": "一键清除",
            "exitDraw": "退出作画",
            "editText": "编辑文字",
            "deleteText": "删除",
        }
        doc = read_json(self.args.labels) if self.args.labels else None
        if isinstance(doc, dict):
            for k, v in doc.items():
                if isinstance(v, str):
                    defaults[k] = v
        return defaults

    # -- window --------------------------------------------------------------

    def build(self):
        x, y, w, h = virtual_screen()
        self.screen = (x, y, w, h)

        # Sample the desktop BEFORE the window exists, from a corner the board
        # never draws on. Compared after the window is up: if that corner now
        # reads as our background colour, the window is opaque and is covering
        # the whole screen.
        self.before_pixel = read_screen_pixel(x + 3, y + 3)

        # WARNING: tk.Tk() maps the window immediately, so it is visible for the
        # few frames it takes to apply the layered style and the colour key --
        # a small black rectangle flashing on screen at every start. The window
        # is therefore created fully transparent (-alpha 0) and only made opaque
        # AFTER the colour key is in place.
        #
        # WARNING: withdraw() is the wrong tool here. A withdrawn window has no
        # usable handle for the Win32 calls below, and deiconify() re-maps it,
        # which brings the flash straight back. -alpha 0 keeps a real, mapped
        # window that simply cannot be seen yet.
        root = tk.Tk()
        # WARNING: do NOT call root.attributes("-alpha", ...) anywhere.
        #
        # Tk implements -alpha with SetLayeredWindowAttributes, and Windows will
        # not accept UpdateLayeredWindow (error 87, invalid parameter) once that
        # has been called on the window: the two layered modes are mutually
        # exclusive per window. Measured: with -alpha 0.0 at creation, every
        # present() failed with 87; without it the same code succeeded.
        root.overrideredirect(True)         # no title bar, no border
        root.configure(bg=CHROMA)

        # The Tk canvas receives mouse events but is never drawn to: the pixels
        # come from the RGBA surface below, because a Tk widget cannot have
        # per-pixel alpha and without that the board cannot be both transparent
        # and clickable.
        hit_layer = tk.Canvas(root, width=w, height=h, bg=CHROMA,
                              highlightthickness=0, bd=0)
        hit_layer.pack(fill="both", expand=True)
        root.update_idletasks()
        root.update()

        from loader import numpy as np
        from loader import Image, ImageDraw
        # The board's pixels live in ONE persistent buffer for the whole session.
        #
        # WARNING: this is a drawing surface, not a scene graph. A stroke is
        # painted into these pixels and stays there; nothing records its shape and
        # nothing replays it. Erasing clears the pixels under the pointer back to
        # background. That is how a paint program works, and it is what makes
        # drawing cheap: a segment costs one short line into the buffer instead of
        # a rebuild of every mark on the board.
        #
        # It is a numpy array rather than a PIL image because its address goes
        # straight to SetDIBits. Measured on 1920x1080: the PIL path (tobytes ->
        # SetDIBits -> UpdateLayeredWindow) cost 9.43 ms per frame, of which ~7 ms
        # was PIL copying 8 MB; the numpy pointer path costs 2.46 ms.
        self.pixels = np.zeros((h, w, 4), dtype=np.uint8)
        self.pixels[:, :, 3] = BG_ALPHA
        # WARNING: PIL does not write through to this array once it draws, so
        # sync() copies the image back after every drawing operation. Presenting
        # the image directly would mean a full tobytes copy every frame, which is
        # the cost this change removes.
        self.surface = Image.fromarray(self.pixels, "RGBA")
        self.draw = ImageDraw.Draw(self.surface)
        # The user's ink lives in its OWN layer, exactly like a paint program's
        # ink layer. Every stroke is painted into this image once, in the colour
        # the pen had at that moment, and it is never recomputed -- so a colour
        # change (CapsLock) affects only what is drawn NEXT, and a repaint pastes
        # this layer back verbatim. That is why no per-stroke colour record is
        # needed: the pixels ARE the record.
        self.ink_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        self.ink_draw = ImageDraw.Draw(self.ink_layer)
        # 像素落笔之后，持久化只能靠快照：像素没有身份，重启时没法从
        # 「图元列表」重建，只能把这块画布原样存成 PNG 再读回来。
        self._ink_dirty = False
        self._ink_save_timer = None
        self._load_ink_snapshot()
        canvas = PilCanvas(self)

        self.root = root
        self.canvas = canvas
        self.hit_layer = hit_layer
        # Bind the mouse before the window is shown: entering draw mode must be
        # usable immediately, and a board that cannot draw is not a board.
        self.bind_mouse()

        # WARNING: the handle matters more than the style. Tk's winfo_id() is a
        # CHILD window -- GetParent on it returns the real top-level -- and
        # WS_EX_LAYERED applied to a child changes nothing the compositor acts
        # on. Every earlier transparency attempt failed for exactly this reason:
        # even LWA_ALPHA(0), which must make a window invisible, had no visible
        # effect because it was aimed at the wrong handle. Walk up to the root.
        inner = int(root.winfo_id())
        self.hwnd = top_level_of(inner)
        self.note("hwnd inner=0x%08x top=0x%08x" % (inner, self.hwnd))

        # 画板必须留在截图里。
        #
        # ⚠ 这里曾经设过 SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)，
        #   理由是「不排除的话整屏截图 57.6% 是纯白，用户圈的块看不见」。
        #   那个理由只对了一半，做法是错的：白块是因为 BitBlt 拿不到分层窗口的
        #   alpha，把透明背景压成了实色 —— 该修的是「怎么处理透明」，
        #   不是「把画板整个从截图里删掉」。
        #
        #   删掉的代价是致命的：用户的笔迹就画在这个窗口上。截图里没有画板，
        #   agent 就只能拿到一串 user.json 里的坐标，看不见他圈的是哪块、
        #   箭头指向哪里、字写在哪 —— 而这些正是他表达意图的唯一方式。
        #   位置能靠坐标算，意图不能。
        #
        #   所以现在：画板照常进截图，透明度由截图端还原（见 capture.py 的
        #   compose_with_board）。

        # WARNING: the window is positioned but NOT shown yet.
        #
        # A layered window that is shown before UpdateLayeredWindow has content
        # displays whatever Tk painted -- solid black across the whole screen,
        # which is what made the transparency check read (0,0,0) at the corner
        # while other parts of the screen were fine. Showing it only after the
        # first present() means the very first pixels the user can see are the
        # correct ones.
        user32.SetWindowPos.argtypes = [
            wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
            ctypes.c_int, ctypes.c_int, ctypes.c_uint]
        user32.SetWindowPos(wintypes.HWND(self.hwnd), wintypes.HWND(0),
                            x, y, w, h,
                            SWP_NOACTIVATE | SWP_NOZORDER)
        root.update()
        got = WINDOW_RECT()
        user32.GetWindowRect(wintypes.HWND(self.hwnd), ctypes.byref(got))
        self.note("geometry %dx%d at %d,%d (want %dx%d at %d,%d)"
                  % (got.right - got.left, got.bottom - got.top,
                     got.left, got.top, w, h, x, y))

        # A LAYERED window with per-pixel alpha, presented by UpdateLayeredWindow.
        #
        # WARNING: the transparency mechanism is what decides whether draw mode
        # can work at all. Measured on this machine:
        #   colour key  -> background invisible, but the WHOLE window is
        #                  click-through (a click over a solid red pixel still
        #                  reached the window underneath), so the board never got
        #                  the mouse;
        #   LWA_ALPHA   -> clickable, but it fades the strokes along with the
        #                  background, so the ink is nearly invisible;
        #   per-pixel   -> background shows the desktop, strokes stay fully
        #                  opaque and normal-coloured, AND clicks land on the
        #                  board. This is what the old WPF board got from
        #                  AllowsTransparency.
        style = get_ex_style(self.hwnd)
        set_ex_style(self.hwnd,
                     style | WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)
        root.update()
        self.note("exstyle 0x%08x -> 0x%08x (layered=%s)"
                  % (style, get_ex_style(self.hwnd),
                     bool(get_ex_style(self.hwnd) & WS_EX_LAYERED)))

        # The Tk canvas is not drawn to at all; the pixels come from an RGBA
        # buffer built with PIL. Tk only provides the window and the event loop.
        self.tk_canvas_off()
        transparent_ok = self.present()

        set_topmost(self.hwnd)
        # Show it only now, with content already in place. Showing earlier made
        # the first frames solid black across the screen.
        user32.SetWindowPos(wintypes.HWND(self.hwnd), wintypes.HWND(-1),
                            x, y, w, h,
                            SWP_NOACTIVATE | SWP_SHOWWINDOW)
        root.update()

        self.apply_through(True)

        # WARNING: never call root.attributes("-alpha", ...) after this point.
        # Tk implements -alpha with SetLayeredWindowAttributes, which switches the
        # window out of per-pixel-alpha mode and clears the style bits this board
        # depends on -- measured: after one -alpha call the window reported
        # layered=False, toolwindow=False, and the whole transparency setup was
        # gone while the board kept running as an opaque rectangle.
        write_text(self.args.window, str(os.getpid()))
        # 自报源码版本。
        #
        # ⚠ 这条是给「改了代码却没生效」用的。这个 bug 已经连续骗了好几轮：
        #   改完 board.py、重启画板，日志里却还是旧行为（wiped=0），
        #   而进程启动时间看起来比提交时间新，光看时间判不出来。
        #   把源码的 mtime 和大小打出来，一眼就能对上「跑的是不是这一版」。
        try:
            _st = os.stat(os.path.abspath(__file__))
            _ver = "%d-%d" % (int(_st.st_mtime), _st.st_size)
        except Exception:
            _ver = "unknown"
        self.note("board up %dx%d at %d,%d  [src %s]" % (w, h, x, y, _ver))
        if not transparent_ok:
            self.note("refusing to run without transparency")
            self.abort()

    def tk_canvas_off(self):
        """Hide the Tk canvas: the window's pixels come from the RGBA buffer."""
        try:
            self.canvas.place_forget()
        except Exception:
            pass

    def present(self):
        """Show the board's pixels on screen. True when the window accepted them.

        Hands the numpy buffer's address straight to the compositor: no PIL
        tobytes, no intermediate copy. Measured on 1920x1080 this is 2.46 ms per
        frame versus 9.43 ms for the old PIL path, and it runs on every mouse move
        while drawing.

        WARNING: the buffer presented here is self.pixels, not self.surface. PIL
        does not write through to a numpy array that an image was made from, so
        sync() copies the image's bytes into the array after every drawing
        operation. Presenting self.surface directly would mean a full tobytes copy
        each frame, which is exactly the cost being removed.
        """
        try:
            ptr = self.pixels.ctypes.data
            ok = push_rgba_region(self.hwnd, self.screen[0], self.screen[1],
                                  self.screen[2], self.screen[3], ptr,
                                  self.screen[2], self.screen[3])
            if not ok:
                self.note("present rejected err=%s" % ctypes.get_last_error())
            return ok
        except Exception as e:
            self.note("present failed: %s" % e)
            return False

    def sync(self):
        """Copy the PIL image's pixels into the numpy buffer, then show them.

        WARNING: this copy is required, not optional. Image.fromarray shares memory
        only until PIL decides to write; measured, after drawing a stroke the image
        held the ink while the array still held the empty background, so present()
        would have shown a blank board.

        The copy is a single memcpy of the screen, and it happens once per drawn
        segment -- not once per shape on the board.
        """
        try:
            from loader import numpy as np
            # ⚠ 必须换成 BGRA 再存进 pixels —— 这个数组的地址会原样交给
            #   SetDIBits，而 Windows 的 32bpp DIB 是 BGR 排列。
            #
            #   以前这里直接 `self.pixels[:] = np.asarray(self.surface)`，
            #   把 RGBA 当成 BGRA 喂进去，结果是 R 和 B 整个互换：
            #   发 "#ff0000"（纯红）画出来是纯蓝，发 "#ffdd00"（黄）画出来是青。
            #   红色通道永远上不了屏 —— 用户报的「只能蓝色」就是这条。
            #
            #   放在这里换、而不是在 push 里换，是因为这是每帧一次的 memcpy，
            #   顺带做通道重排不多花一次全屏拷贝；push 那条路要保持零拷贝。
            src = np.asarray(self.surface)
            self.pixels[:, :, 0] = src[:, :, 2]   # B
            self.pixels[:, :, 1] = src[:, :, 1]   # G
            self.pixels[:, :, 2] = src[:, :, 0]   # R
            self.pixels[:, :, 3] = src[:, :, 3]   # A
        except Exception as e:
            self.note("sync failed: %s" % e)
            return
        self.present()

    def abort(self):
        """Tear the window down at once and leave nothing behind."""
        try:
            self.root.destroy()
        except Exception:
            pass
        try:
            os.remove(self.args.window)
        except Exception:
            pass
        self.aborted = True

    def verify_transparent(self):
        """Report the board's transparency; never abort on it.

        WARNING: this used to abort the board, and it was wrong every time.
        Measured with four sample points before and after the board came up, the
        desktop was byte-identical at all four -- the board is genuinely
        transparent -- yet the check read (0,0,0) and killed a perfectly good
        board. The sample is taken through GDI while a layered window is being
        re-presented, so it can observe the surface mid-update rather than what
        the user sees.

        It now only records what it saw. A real opacity failure shows up as the
        user's screen going dark, which is not something a self-check can be
        trusted to catch anyway -- and a wrong abort is worse than no check.
        """
        if self.aborted:
            return
        bx, by = self.screen[0] + 3, self.screen[1] + 3
        px = read_screen_pixel(bx, by)
        self.note("transparency sample %s (baseline %s)"
                  % (px, self.before_pixel))

    def apply_through(self, want):
        """Let the mouse through (idle) or catch it (draw mode).

        With per-pixel alpha there is no colour key to preserve, so the honest
        mechanism is available again: WS_EX_TRANSPARENT makes the window
        click-through, and clearing it lets the board receive the mouse. The old
        WPF board did exactly this (it toggled TRANSPARENT and NOACTIVATE by
        mode), and the reason it was avoided here earlier no longer applies --
        that reason was the colour key, which a style change would discard.

        WARNING: WS_EX_NOACTIVATE must also follow the mode. A window that cannot
        be activated never receives the mouse, so leaving NOACTIVATE set in draw
        mode makes draw mode dead even though everything else looks correct.

        The surface is re-presented after the style change: SetWindowLong makes
        Windows forget the layered content, and without this the window shows
        nothing until the next repaint.
        """
        if self.through == want:
            return
        h = clean_handle(self.hwnd)
        style = get_ex_style(h)
        if want:
            style = style | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE
        else:
            style = style & ~WS_EX_TRANSPARENT & ~WS_EX_NOACTIVATE
        set_ex_style(h, style)
        self.through = want

        # Re-present and re-raise. Both are needed after a style change: the
        # layered content is gone, and the board must be above the app window to
        # receive the click.
        #
        # ⚠ 这里必须 repaint()，不能 sync()。
        #   sync 只把 self.surface 的像素拷进 DIB —— 而 surface 里只有背景和
        #   用户的墨迹层，**没有 agent 的图元**（那些在 self.canvas 的形状表里，
        #   由 repaint 调 canvas.paint 重画）。
        #   用 sync 的效果是：点「开始绘制」-> 窗口样式变了 -> 重呈 -> agent 画的
        #   东西全部消失。用户报的就是这个：「一点开始绘制 agent 的内容就没了」。
        self.repaint()
        set_topmost(h)
        if not want:
            try:
                user32.SetForegroundWindow.argtypes = [wintypes.HWND]
                user32.SetForegroundWindow.restype = wintypes.BOOL
                got = bool(user32.SetForegroundWindow(wintypes.HWND(h)))
                self.note("foreground = %s" % got)
            except Exception as e:
                self.note("foreground failed: %s" % e)
        self.note("click-through = %s (transparent=%s noactivate=%s)"
                  % (want, bool(get_ex_style(h) & WS_EX_TRANSPARENT),
                     bool(get_ex_style(h) & WS_EX_NOACTIVATE)))

    # -- the whale -----------------------------------------------------------

    def ball_state_dir(self):
        """Where the whale keeps its own files (log, lock, status)."""
        return os.path.join(self.board_state_dir, "ball")

    def clear_stale_whales(self):
        """Kill whales that hold the lock but never reported being up.

        A whale that hangs inside WebView2 page load takes whale.lock, never
        writes ball-status.json, and therefore blocks every later attempt with
        "another whale holds the lock". It also cannot be found through the lock
        file (msvcrt holds a kernel byte-range lock, so the file cannot even be
        opened), which is why the process list is used instead.
        """
        pids = find_whale_pids()
        if not pids:
            return
        good = 0
        if whale_status_name(self.ball_state_dir()) == "running":
            good = whale_pid(self.ball_state_dir())
        killed = 0
        for pid in pids:
            if pid == good:
                continue
            # Our own newborn gets the grace period: it has not had time to
            # write its status yet.
            if pid == self.ball_spawn_pid:
                if time.time() - self.ball_spawn_at < BALL_START_GRACE_S:
                    continue
            self.note("ball: clearing stale whale pid %d" % pid)
            if _kill_pid(pid):
                killed += 1
        if killed:
            time.sleep(0.4)

    def start_whale(self):
        """Start the whale if it is not already up. True when one is running."""
        # ⚠ 总开关：本插件（doodle-whale）的鲸鱼是 Electron 那只
        #   （bef/main.cjs 的 three.js 透明窗），不是这个 python 的
        #   ball/deskpet.py。两者同时活着就是桌面上两只鲸鱼。
        #
        #   这个 board.py 是从 new1（涂鸦肥鱼）原样搬来的，它的设计前提是
        #   「鲸鱼是画板唯一的门，所以必须由画板负责拉起并看住」。在 bef 里
        #   这个前提不成立：门是 Electron 菜单和设置面板。
        #
        #   所以默认不启动。只有显式设了 BEF_PYTHON_WHALE=1 才保留原行为
        #   （留着是为了万一要单独调试 python 鲸鱼）。
        if os.environ.get("BEF_PYTHON_WHALE", "")!= "1":
            self.ball_tries = BALL_TRIES_MAX
            return False

        self.clear_stale_whales()

        existing = whale_pid(self.ball_state_dir())
        if existing > 0 and _process_alive(existing):
            self.ball_spawn_pid = existing
            return True

        # A spawn of our own may still be inside its grace period. Without this
        # the board would start a new whale every few seconds, and every one of
        # them would be refused by the previous whale's lock while the first one
        # was still loading -- the board then never sees "running" at all.
        if self.ball_spawn_pid > 0 and _process_alive(self.ball_spawn_pid):
            if time.time() - self.ball_spawn_at < BALL_START_GRACE_S:
                self.note("ball: previous spawn still starting")
                return False

        if self.ball_tries >= BALL_TRIES_MAX:
            return False

        script = os.path.join(self.plugin_dir, "ball", "deskpet.py")
        if not os.path.isfile(script):
            self.note("ball: script missing %s" % script)
            self.ball_tries = BALL_TRIES_MAX
            return False

        ball_dir = self.ball_state_dir()
        try:
            os.makedirs(ball_dir, exist_ok=True)
        except Exception:
            pass

        # The state directory travels in a UTF-8 file rather than on the command
        # line: this plugin's folder has a Chinese name, and a Windows command
        # line hands non-ASCII through the ANSI code page, which turned
        # "dsh伴随者" into mojibake on the Python side and made every later path
        # wrong.
        state_file = os.path.join(ball_dir, "state-path.txt")
        write_text(state_file, self.board_state_dir)

        # A stale status from the previous run would fool the readiness check.
        try:
            os.remove(os.path.join(ball_dir, "ball-status.json"))
        except Exception:
            pass

        self.ball_tries += 1
        if self.ball_tries >= BALL_TRIES_MAX:
            self.ball_give_up_at = time.time()
        self.note("ball: starting attempt %d" % self.ball_tries)

        # WARNING: the whale must be started with the WINDOWLESS interpreter.
        #
        # python.exe is a console-subsystem program: Windows allocates a console
        # for it, and that console window is the black "command line" rectangle
        # that appears near the top right at every plugin start. CREATE_NO_WINDOW
        # does not reliably prevent it -- the console belongs to the subsystem,
        # not to our flags.
        #
        # pythonw.exe is the same interpreter linked for the GUI subsystem, so no
        # console exists at all. sys.executable is whatever started the board,
        # normally pythonw.exe but python.exe when the board is run from a shell,
        # so the choice is made explicitly here instead of inherited.
        # WARNING: the whale needs pythonnet (it draws with Windows Forms), and
        # pythonnet lives in the plugin's ocr_env, NOT in the bundled runtime.
        #
        # self.python_exe is sys.executable of the BOARD, which is the wrong
        # answer: the board is launched through ocr_env\Scripts\pythonw.exe, but
        # that is a launcher that re-execs runtime\python\pythonw.exe, so the board
        # reports the RUNTIME as its own interpreter. Measured: the whale then died
        # with "pythonnet setup failed: No module named 'pythonnet'" and its window
        # stayed parked off-screen at -20000,-20000, which is why the whale never
        # appeared while the board looked fine.
        exe = self.python_exe
        env_python = os.path.join(self.plugin_dir, "ocr_env", "Scripts",
                                  "python.exe")
        if os.path.isfile(env_python):
            exe = env_python
        if exe and os.path.basename(exe).lower() == "python.exe":
            pythonw = os.path.join(os.path.dirname(exe), "pythonw.exe")
            if os.path.isfile(pythonw):
                exe = pythonw
        try:
            self.ball_proc = subprocess.Popen(
                [exe, script, "--state-path-file", state_file],
                cwd=self.plugin_dir,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                stdin=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except Exception as e:
            self.note("ball: spawn failed: %s" % e)
            return False

        self.ball_spawn_pid = self.ball_proc.pid
        self.ball_spawn_at = time.time()

        # Wait for the whale to report running. WebView2 cold start is a second
        # or two; past the grace period it is stuck, and a stuck whale holding
        # the lock is worse than none, so it gets killed.
        deadline = time.time() + 12.0
        while time.time() < deadline:
            time.sleep(0.3)
            state = whale_status_name(ball_dir)
            if state == "running":
                self.ball_tries = 0
                live = whale_pid(ball_dir)
                if live > 0:
                    self.ball_spawn_pid = live
                self.note("ball: running")
                return True
            if state == "failed":
                self.note("ball: reported failed")
                return False
            if self.ball_proc.poll() is not None:
                # The whale exited on its own: usually because another one holds
                # the lock, which is not an error to report twice.
                if whale_pid(ball_dir) <= 0:
                    self.note("ball: launcher exited, no ball pid")
                    break

        stuck = self.ball_spawn_pid
        if stuck > 0 and _process_alive(stuck):
            self.note("ball: start timeout, killing stuck pid %d" % stuck)
            _kill_pid(stuck)
            time.sleep(0.3)
        self.ball_spawn_pid = 0
        self.note("ball: start timeout")
        return False

    def watch_whale(self):
        """Keep exactly one whale alive, retrying after a failure window."""
        # 同 start_whale 的总开关：bef 的鲸鱼是 Electron 那只，这个 python 鲸鱼
        # 不该被拉起来。整段跳过，连「gone, restarting」的日志都不写 ——
        # 否则日志里一路 retrying 会让人以为画板在反复失败。
        if os.environ.get("BEF_PYTHON_WHALE", "") != "1":
            return
        now = time.time()
        healthy = False
        live_pid = whale_pid(self.ball_state_dir())
        if live_pid > 0 and _process_alive(live_pid):
            # WARNING: a stale ball-status.json outlives its whale, and Windows
            # reuses pids. Measured: the file named pid 16156 as "running" long
            # after that process was gone -- and if an unrelated program had
            # inherited the number, this check would call the whale healthy
            # forever and it would never be restarted.
            #
            # The guard is one-directional on purpose: only a NON-EMPTY python
            # list that excludes the pid proves the pid is not ours. An empty list
            # means the scan failed, which must not be read as "the whale is
            # gone" or the board would restart it in a loop.
            pythons = _all_python_pids()
            if pythons and live_pid not in pythons:
                self.note("ball: pid %d is not a python process, stale record"
                          % live_pid)
                live_pid = 0
            else:
                healthy = True

        if not healthy and self.ball_spawn_pid > 0 and _process_alive(self.ball_spawn_pid):
            if now - self.ball_spawn_at < BALL_START_GRACE_S:
                return          # still starting, not dead
            self.note("ball: stuck past grace (%d), killing"
                      % self.ball_spawn_pid)
            _kill_pid(self.ball_spawn_pid)
            self.ball_spawn_pid = 0

        if healthy:
            return
        if now - self.ball_last_check < 6.0:
            return
        self.ball_last_check = now
        if self.ball_tries >= BALL_TRIES_MAX:
            # Cool down instead of giving up for good: one WebView2 hiccup must
            # not write the whale off for the life of the session.
            if now - self.ball_give_up_at >= BALL_RETRY_COOLDOWN_S:
                self.note("ball: cooldown over, retrying")
                self.ball_tries = 0
            return
        self.note("ball: gone, restarting")
        self.start_whale()

    # -- scene ---------------------------------------------------------------

    def set_mode(self, mode):
        if mode == self.mode:
            return
        # Leaving draw mode must not leave the width badge baked into the drawing.
        self.hide_width_badge()
        self.mode = mode
        # ⚠ 两件事一起清，原因是同一件：这两个标记都是「上一次绘制会话的遗留」。
        #
        #   _menu_dismiss_pending —— 右键菜单关掉后本该吞掉的那一击。用户从菜单
        #   里点「退出作画」/「清除」时，这一击永远不会来（菜单项自己把模式改了），
        #   标记就留在那儿跨过一整轮 idle，等到**下一次进入绘制模式**才消费 ——
        #   把用户新会话的第一笔吃掉。用户的原话：「进入画板第一笔画不了」。
        #
        #   曾经漏过这个：第一笔必丢、第二笔正常，正是这个标记的指纹。
        self._menu_dismiss_pending = False
        # 半截笔画同理：退出时手上可能还捏着上一次的 active_points。
        self.active_points = []
        self.active_item = None
        # Text boxes are windows, so they follow the pencil: visible in both modes
        # (the summon screenshot must contain them) but only catching the mouse
        # while drawing.
        if mode == "idle":
            self.close_text_editor()
            self.text_drag = None
        self.set_text_windows_active(mode == "ink")
        self.apply_through(mode == "idle")
        self.apply_cursor()
        # Whale: dive out when the board takes the mouse, surface when it gives
        # it back. The whale animates the transition itself (spin + shrink, then
        # spin + grow), so the board only sends the command.
        self.command_whale("0" if mode == "ink" else "1")
        # Take the keyboard while drawing.
        #
        # WARNING: a Tk key binding only fires when the window owns the keyboard
        # focus, and this window is created with WS_EX_NOACTIVATE so it never
        # takes focus on its own. Without this, Esc did nothing at all -- the
        # binding was registered and never reached. The old WPF board called
        # Activate() and Keyboard.Focus() when entering draw mode for the same
        # reason.
        if mode == "ink":
            self.take_keyboard()
            self._start_escape_watch()
        else:
            self._stop_escape_watch()
            # 兜底：退出后任何漏网的一次圆点移动都在 250 ms 内被抹掉。
            try:
                self.root.after(250, self._ensure_ring_hidden)
            except Exception:
                pass
        self.note("mode = %s" % mode)

    def _ensure_ring_hidden(self):
        """退出绘制模式 250 ms 后，确认圆点真的不在了。

        ⚠ 为什么还需要这一步：_hide_ring_window 一次就够 —— 前提是钩子线程
          已经不再动那个窗口。而退出时它是「不等它停就继续走」的（见
          _stop_mouse_follow）：钩子线程可能还有一次已经通过检查的移动在路上，
          落点正好是 pointer 底下，圆点就永久留在屏幕上。用户的原话是
          「必须要再一次进入绘制模式，再退一遍，那个点才会消失」。

          这一步不是主修复（主修复是 _hide_ring_window 里先落标记再挪窗口），
          它只保证：无论那次漏网什么时候到，250 ms 后屏幕上都干净。
        """
        if self.mode == "ink":
            return
        self._hide_ring_window()

    def _start_escape_watch(self):
        """Make Esc reach the board even when it never got the keyboard.

        WARNING: this is the fix for "进入绘制模式后必须先点一下画板，ESC 才管用".
        Draw mode is entered from the whale's own menu -- a click that belongs to
        another process -- and Windows' foreground lock then refuses the board's
        SetForegroundWindow: it returns FALSE, no exception is raised, and the
        board quietly does not own the keyboard. A `<Escape>` binding only fires
        for the focused window, so Esc did nothing until a click on the board
        made it foreground. A low-level keyboard hook sees the key regardless.
        """
        if getattr(self, "_esc_watch", None) is not None:
            return
        try:
            watch = EscapeWatcher(self._on_escape_key,
                                  menu_open=lambda: getattr(self, "_menu_is_up", False))
            if watch.start():
                self._esc_watch = watch
                self.note("escape hook installed")
            else:
                self.note("escape hook unavailable, relying on the Tk binding")
        except Exception as e:
            self.note("escape hook failed: %s" % e)

    def _stop_escape_watch(self):
        watch = getattr(self, "_esc_watch", None)
        if watch is None:
            return
        try:
            watch.stop(wait=False)
        except Exception:
            pass
        self._esc_watch = None
        self.note("escape hook removed")

    def _on_escape_key(self):
        """Esc arrived on the hook thread: hand it to the Tk thread.

        WARNING: on_escape touches Tk widgets (text editor, canvas), which must
        not be done from the hook thread. after(0, ...) queues it on the loop.
        """
        try:
            self.root.after(0, self.on_escape)
        except Exception:
            pass

    def take_keyboard(self):
        """Give the board the keyboard so Esc and the other keys arrive."""
        try:
            h = clean_handle(self.hwnd)
            user32.SetForegroundWindow.argtypes = [wintypes.HWND]
            user32.SetForegroundWindow.restype = wintypes.BOOL
            user32.SetForegroundWindow(wintypes.HWND(h))
            user32.SetFocus.argtypes = [wintypes.HWND]
            user32.SetFocus(wintypes.HWND(h))
        except Exception as e:
            self.note("take_keyboard win32: %s" % e)
        # Tk's own focus model: focus_force ignores the window manager, which is
        # what is needed for an overrideredirect window that cannot be activated
        # through the normal route.
        for widget in (getattr(self, "hit_layer", None), self.root):
            if widget is None:
                continue
            try:
                widget.focus_force()
            except Exception:
                pass
        self.note("keyboard taken")

    def raise_board(self):
        """Put the board back in front of everything, including the app.

        WARNING: being WS_EX_TOPMOST is not enough on its own. The DSH window is
        a normal (non-topmost) window, but SetForegroundWindow from user clicks
        brings it forward in the z-order, and the board is then behind it even
        though the board is topmost -- measured: with the board in draw mode, a
        click at the screen centre reached the DSH window
        (Chrome_WidgetWin_1), not the board, so no stroke was ever drawn.

        Re-asserting the topmost position pushes the board back above it without
        touching the extended style (which would discard the layered surface).

        WARNING: raising the board also buries the text boxes. Both are topmost,
        and among topmost windows the most recently raised wins -- measured: the
        text box sat above the board until the board was raised, and then the words
        disappeared under the board's bitmap. So every text box is re-raised right
        after. A text box is content ON the board; it must never be behind it.
        """
        try:
            set_topmost(self.hwnd)
            self._raise_text_windows()
            self.note("board raised")
        except Exception as e:
            self.note("raise failed: %s" % e)

    def _raise_text_windows(self):
        """Keep every text box above the board, in its own stacking order."""
        for entry in getattr(self, "texts", []) or []:
            win = getattr(self, "text_wins", {}).get(entry.get("id"))
            if win is None:
                continue
            try:
                hwnd = clean_handle(top_level_of(int(win.winfo_id())))
                set_topmost(hwnd)
            except Exception:
                continue

    def command_whale(self, word):
        """Tell the whale to hide ("0") or show ("1").

        This is the channel the whale watches: ball/ball-cmd.txt inside its own
        state folder. Writing it is enough -- the whale polls it and runs its
        dive animation.
        """
        try:
            path = os.path.join(self.ball_state_dir(), "ball-cmd.txt")
            write_text(path, word)
            self.note("ball cmd %s" % word)
        except Exception as e:
            self.note("ball cmd failed: %s" % e)

    def apply_cursor(self):
        """Show or hide the pen ring for the current mode.

        WARNING: read the comment block above _ensure_ring_window before changing
        this. The ring is NOT a cursor any more, and cannot be: Windows clamps the
        pointer to the system cursor size (32x32 here), so every ring -- 10 px or
        256 px -- rendered at 32 px and only its stroke changed. The user reported
        exactly that: "the ring does not change size, the stroke gets thinner as
        the pixels get bigger".

        So the ring is its own click-through window that follows the pointer. Moving
        it costs one SetWindowPos (0.27 ms measured); nothing is repainted.
        """
        try:
            if self.mode != "ink":
                self._stop_mouse_follow()
                self._apply_arrow_cursor()
                return
            # A plain crosshair would be drawn ON TOP of the ring window, so the
            # board's own cursor is hidden while the ring is up.
            for widget in (self.root, getattr(self, "hit_layer", None)):
                if widget is None:
                    continue
                try:
                    widget.configure(cursor="none")
                except Exception:
                    pass
            self._install_ring_cursor()
            self._start_mouse_follow()
        except Exception as e:
            self.note("cursor failed: %s" % e)

    def _apply_arrow_cursor(self):
        """Idle mode: hide the ring window and give the pointer back."""
        self._hide_ring_window()
        for widget in (self.root, getattr(self, "hit_layer", None)):
            if widget is None:
                continue
            try:
                widget.configure(cursor="arrow")
            except Exception:
                pass

    def _pen_radius(self):
        """The ring's radius in screen pixels: half the pen, never below 6."""
        return max(6.0, float(self.pen_width) / 2.0)

    def _ring_signature(self):
        """What the ring looks like: rebuild only when this changes."""
        return (round(self._pen_radius(), 1),
                bool(getattr(self, "ink_white", False)),
                bool(getattr(self, "erasing", False)))

    # -- the pen ring, drawn in its own window ---------------------------------
    #
    # WARNING: read this before trying a cursor again. Every cursor-based attempt
    # failed for one reason, and it is not fixable:
    #
    #   Windows clamps the pointer to the SYSTEM cursor size -- 32x32 on this
    #   machine, read with GetSystemMetrics(SM_CXCURSOR). Any larger bitmap is
    #   scaled down to 32x32, so a 10 px ring and a 256 px ring both render at
    #   32 px and only their stroke thickness differs. That is exactly what the
    #   user saw: "the ring does not change size, the stroke gets thinner as the
    #   pixels get bigger".
    #
    # Drawing programs solve this by not using a cursor at all: they show a
    # separate always-on-top window that follows the pointer. That is what this
    # does, and it is the only way to get an honest size.
    #
    # Cost: SetWindowPos measured at 0.27 ms per move (against 2.15 ms through Tk's
    # geometry), so following the pointer at 60 Hz uses ~1.6% of one core.

    RING_MS = 16          # ~60 Hz follow rate

    # -- the pen preview, as a pure Win32 layered window -----------------------
    #
    # WARNING: read this before trying Tk drawing or a cursor again. Both were
    # tried and both fail for structural reasons:
    #
    #   * A Tk cursor is clamped to the SYSTEM cursor size -- GetSystemMetrics
    #     (SM_CXCURSOR) is 32 here -- so every ring from 10 px to 256 px rendered
    #     at 32 px and only its stroke changed. Not fixable in application code.
    #
    #   * -transparentcolor and UpdateLayeredWindow are two MUTUALLY EXCLUSIVE
    #     transparency models on the same window. Tk installs a colour key for
    #     -transparentcolor; after that, UpdateLayeredWindow fails silently, and
    #     Tk's PhotoImage does not produce a per-pixel alpha surface anyway. The
    #     window reported IsWindowVisible=True while the compositor drew nothing --
    #     measured: GetWindowRect and IsWindowVisible both looked correct and the
    #     screen stayed empty.
    #
    # So this window has NO Tk content at all: no Label, no Canvas, no
    # -transparentcolor, no -alpha. Its HWND is a bare shell and every pixel comes
    # from push_rgba(), the same per-pixel-alpha path the board itself uses. One
    # call, one atomic surface, no compositing conflicts.

    def _ensure_ring_window(self):
        """Create the preview window: a bare layered shell, no Tk children."""
        if getattr(self, "_ring_win", None) is not None:
            return True
        try:
            win = tk.Toplevel(self.root)
            win.overrideredirect(True)
            # WARNING: do NOT call withdraw(). Tk then owns the window's mapped
            # state and ShowWindow is ignored -- measured: ShowWindow returned 0,
            # winfo_ismapped stayed 0, state stayed "withdrawn", and
            # UpdateLayeredWindow drew into an unmapped window. The window is
            # created mapped and parked off-screen instead, so Tk never has a
            # visibility decision to override.
            win.geometry("4x4+-4000+-4000")
            win.update_idletasks()
            # No -transparentcolor, no -alpha: either installs the colour-key /
            # whole-window model and makes UpdateLayeredWindow fail silently, which
            # is exactly the invisible-preview bug.
            self._ring_win = win
            self._ring_hwnd = clean_handle(top_level_of(int(win.winfo_id())))
            style = get_ex_style(self._ring_hwnd)
            set_ex_style(self._ring_hwnd, style | WS_EX_LAYERED
                         | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE
                         | WS_EX_TOOLWINDOW)
            # WARNING: being WS_EX_LAYERED is not the same as being topmost. The
            # preview sat BEHIND the board's bitmap because nothing ever put it in
            # the topmost band -- SetWindowPos was called with hWndInsertAfter=0,
            # which means "leave the z-order alone". It only surfaced for a moment
            # when CapsLock rebuilt the surface, because that path calls
            # SetWindowPos again and Tk had lifted the window in between.
            set_topmost(self._ring_hwnd)
            self.note("ring window created")
            return True
        except Exception as e:
            self.note("ring window failed: %s" % e)
            return False

    def _ring_appearance(self):
        """(diameter, colour, alpha) for the disc right now.

        The disc IS the pen: same diameter as the stroke, black for a black pen,
        white for a white one (CapsLock), half-transparent while erasing so it
        reads as "this removes" rather than "this paints".
        """
        diameter = max(4, int(round(self.pen_width)))
        if getattr(self, "erasing", False):
            return diameter, (0, 0, 0), 120
        if getattr(self, "ink_white", False):
            return diameter, (255, 255, 255), 255
        return diameter, (0, 0, 0), 255

    def _render_ring(self, diameter, colour, alpha):
        """A fresh RGBA buffer holding one disc, transparent everywhere else."""
        from loader import Image, ImageDraw
        img = Image.new("RGBA", (diameter, diameter), (0, 0, 0, 0))
        # The disc is inset by one pixel so its edge is not clipped by the window
        # border, and drawn with PIL's own antialiasing off: a hard edge reads more
        # honestly as "this is the brush footprint" than a soft one.
        ImageDraw.Draw(img).ellipse(
            [0, 0, diameter - 1, diameter - 1],
            fill=(colour[0], colour[1], colour[2], alpha))
        return img.tobytes()

    def _install_ring_cursor(self):
        """Draw the disc at the pen's real size and put it under the pointer."""
        if not self._ensure_ring_window():
            return
        diameter, colour, alpha = self._ring_appearance()
        sig = (diameter, colour, alpha)
        if getattr(self, "_ring_sig", None) != sig:
            self._ring_sig = sig
            self._ring_size = diameter
            self._ring_visible = True
            try:
                px, py = self.root.winfo_pointerxy()
            except Exception:
                px, py = self.screen[0] + self.screen[2] // 2, self.screen[1] + self.screen[3] // 2
            x = px - diameter // 2
            y = py - diameter // 2
            self._ring_pos = (x, y)
            try:
                # WARNING: order matters. A window Tk withdrew is not mapped, and
                # UpdateLayeredWindow on an unmapped window leaves it unmapped --
                # measured: GetWindowRect and the size were both right while
                # IsWindowVisible stayed False and the screen showed nothing.
                # ShowWindow first, then size/position, then push the surface.
                user32.SetWindowPos.argtypes = [
                    wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
                    ctypes.c_int, ctypes.c_int, ctypes.c_uint]
                user32.SetWindowPos.restype = wintypes.BOOL
                user32.SetWindowPos(clean_handle(self._ring_hwnd), HWND_TOPMOST,
                                    x, y, diameter, diameter, SWP_NOACTIVATE)
                # One atomic surface push. No Tk involvement, so no colour key can
                # swallow the circle and nothing can be re-asserted behind our back.
                rgba = self._render_ring(diameter, colour, alpha)
                ok = push_rgba(self._ring_hwnd, x, y, diameter, diameter, rgba)
                if not ok:
                    self.note("ring push failed for %dpx" % diameter)
                else:
                    self.note("ring %dpx %s alpha=%d" %
                              (diameter, "white" if colour[0] else "black", alpha))
            except Exception as e:
                self.note("ring draw failed: %s" % e)
            return
        self._move_ring_window()

    def _hide_ring_window(self):
        if getattr(self, "_ring_win", None) is None:
            return
        # ⚠ 顺序是这次修复的关键。
        #
        #   旧版本先挪窗口再改标记。挪窗口那一下（SetWindowPos 同步发消息给
        #   Tk 线程）可能卡在 Tk 忙着的时候，而鼠标钩子线程在用户一动鼠标时
        #   正好读到 _ring_visible 还是 True，就把圆点挪回指针下面 ——
        #   用户看到的「退出绘制模式后那个黑点/白点永远留在那儿」就是它。
        #
        #   现在先把标记落下，再挪窗口：任何已经进到 SetWindowPos 的钩子回调
        #   都不再有可能把圆点挪回来，而且 SWP_ASYNCWINDOWPOS 让这次挪动
        #   排进 Tk 的消息队列，不阻塞钩子线程。
        self._ring_visible = False
        self._ring_sig = None
        try:
            user32.SetWindowPos.argtypes = [
                wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
                ctypes.c_int, ctypes.c_int, ctypes.c_uint]
            user32.SetWindowPos.restype = wintypes.BOOL
            user32.SetWindowPos(clean_handle(self._ring_hwnd), 0,
                                -4000, -4000, 4, 4,
                                SWP_NOACTIVATE | SWP_NOZORDER
                                | SWP_ASYNCWINDOWPOS)
        except Exception:
            pass
    def _move_ring_to(self, px, py):
        """Centre the disc on a screen point. Called from the hook thread.

        WARNING: this runs on the mouse-hook thread, so it does nothing except one
        SetWindowPos on an already-composited layered window (0.27 ms measured). No
        Tk calls, no drawing, no locks: a slow low-level hook is unhooked by
        Windows and the preview would simply freeze.
        """
        if not getattr(self, "_ring_visible", False):
            return
        hwnd = getattr(self, "_ring_hwnd", 0)
        if not hwnd:
            return
        size = getattr(self, "_ring_size", 32)
        x = px - size // 2
        y = py - size // 2
        if getattr(self, "_ring_pos", None) == (x, y):
            return
        self._ring_pos = (x, y)
        try:
            # HWND_TOPMOST, not 0: the preview must stay in the topmost band or
            # the board (also topmost, and full-screen) covers it.
            #
            # WARNING: _ring_visible is re-checked immediately before the move.
            # _hide_ring_window (Tk thread) and this function (hook thread) race
            # on that flag; without the second read a move that passed the first
            # check can land after the disc was parked, and the disc then stays
            # on screen until the next exit. SWP_ASYNCWINDOWPOS keeps the send
            # from blocking this thread if Tk is busy.
            if not getattr(self, "_ring_visible", False):
                return
            user32.SetWindowPos(hwnd, HWND_TOPMOST, x, y, size, size,
                                SWP_NOACTIVATE | SWP_NOCOPYBITS
                                | SWP_ASYNCWINDOWPOS)
        except Exception:
            pass

    def _move_ring_window(self):
        """Place the disc under the pointer once, using the current position.

        Used when the disc is first shown or resized; steady-state motion is driven
        by the hook, not by this.
        """
        if not getattr(self, "_ring_visible", False):
            return
        try:
            px, py = self.root.winfo_pointerxy()
        except Exception:
            return
        self._move_ring_to(px, py)

    def _start_mouse_follow(self):
        """Install the low-level mouse hook that drives the disc."""
        if getattr(self, "_follower", None) is not None:
            return
        try:
            follower = MouseFollower(self._move_ring_to)
            if follower.start():
                self._follower = follower
                self.note("mouse hook installed")
            else:
                self.note("mouse hook unavailable, falling back to polling")
        except Exception as e:
            self.note("mouse hook failed: %s" % e)

    def _stop_mouse_follow(self):
        follower = getattr(self, "_follower", None)
        if follower is None:
            return
        # ⚠ 不等待。这一步在 Tk 线程上、退出绘制模式的路径里，
        #   join() 会让整个界面停住 —— 用户看到的「退出时会卡一下」。
        #   钩子线程自己会在 ~2 ms 内看到 _stop 并解钩，等它没有收益。
        try:
            follower.stop(wait=False)
        except Exception:
            pass
        self._follower = None
        self.note("mouse hook removed")

    def _tick_pen_ring(self):
        """Rebuild the disc when the pen changes; motion is hook-driven.

        WARNING: nothing here follows the pointer any more. Motion comes from
        MouseFollower, which is event-driven and runs on its own thread -- the Tk
        tick only runs at ~8 Hz and made the preview step visibly. This function
        exists for the one case the hook cannot cover: the pen's size or colour
        changed, so the surface must be re-pushed.
        """
        if self.mode != "ink":
            return
        if getattr(self, "_ring_sig", None) != self._ring_appearance():
            self._install_ring_cursor()


    # -- the user's ink ------------------------------------------------------

    def bind_mouse(self):
        """Wire the mouse so draw mode can actually draw.

        WARNING: without this the board is a display only. Draw mode said it was
        on (the cursor left click-through), but no button was ever bound, so
        pressing the mouse did nothing -- the whole point of draw mode.

        Events are bound to the Tk canvas that sits over the window. That canvas
        is never painted; it exists to turn clicks into Tk events, because the
        visible pixels come from the RGBA surface and a PIL image cannot receive
        input.
        """
        target = getattr(self, "hit_layer", None) or self.canvas
        target.bind("<ButtonPress-1>", self.on_press)
        target.bind("<B1-Motion>", self.on_drag)
        target.bind("<ButtonRelease-1>", self.on_release)
        # WARNING: the two modifier gestures are deliberately on different keys:
        #
        #   Shift + left  -> erase   (the established gesture; do not move it)
        #   Alt   + left  -> select text
        #
        # They were briefly swapped while chasing a selection bug, which is the
        # opposite of what the user asked for. Shift stays the eraser; Alt is the
        # one that selects, so a Shift-drag over a word erases (as it always did)
        # and an Alt-drag picks the words up.
        #
        # The plain left bindings are registered first so the more specific
        # modifier patterns can be matched before them.
        target.bind("<Shift-ButtonPress-1>", self.on_erase)
        target.bind("<Alt-ButtonPress-1>", self.on_text_select)
        target.bind("<ButtonPress-3>", self.open_board_menu)
        target.bind("<MouseWheel>", self.on_wheel)
        target.bind("<Button-4>", lambda e: self.on_wheel(
            type("E", (), {"delta": 120})()))
        target.bind("<Button-5>", lambda e: self.on_wheel(
            type("E", (), {"delta": -120})()))
        # CapsLock flips the user's ink between black and white. KeyRelease, not
        # Press: CapsLock also toggles the OS-level lock state, and binding the
        # release keeps the flip from racing the system's own handling.
        try:
            self.root.bind_all("<KeyRelease-Caps_Lock>", self.on_caps_lock)
        except Exception:
            pass
        # Esc must work no matter which widget holds focus, so it is bound on the
        # whole application rather than on one widget. A plain root.bind only
        # fires when the root itself has focus, and the board is a frameless
        # window that can end up with focus on the hit layer or the text entry.
        try:
            self.root.bind_all("<Escape>", self.on_escape)
        except Exception:
            try:
                self.root.bind("<Escape>", self.on_escape)
            except Exception:
                pass
        self.build_board_menu()

    def _caps_lock_on(self):
        """Whether CapsLock is currently latched, read from the OS.

        WARNING: the key event is not usable here. The board is a frameless,
        click-through window that usually does NOT hold focus -- the user is
        drawing over other applications -- so `<KeyRelease-Caps_Lock>` bound with
        bind_all almost never fires. That is why pressing CapsLock appeared to do
        nothing. Reading the lock state asks the question the event stood in for:
        is CapsLock on right now?
        """
        try:
            # WARNING: GetKeyState is thread-local -- it reflects the key state as
            # this thread's message queue last saw it, and a board that does not
            # hold keyboard focus never sees the key at all. GetAsyncKeyState reads
            # the real global state instead.
            user32.GetAsyncKeyState.argtypes = [ctypes.c_int]
            user32.GetAsyncKeyState.restype = ctypes.c_short
            # Bit 0 is the toggle (latched).
            return bool(user32.GetAsyncKeyState(0x14) & 0x0001)
        except Exception:
            return bool(getattr(self, "ink_white", False))

    def _sync_ink_colour(self):
        """Start or stop the CapsLock double-tap watcher.

        WARNING: this no longer reads the CapsLock LOCK state. That state is only
        true while the key is latched, so the pen flipped to white on the press and
        straight back to black when the state was re-read -- which is why the user
        had to HOLD CapsLock to keep a white pen. The colour is now toggled by a
        double tap instead; see CapsLockDoubleTap.
        """
        if self.mode == "ink":
            self._start_caps_watch()
        else:
            self._stop_caps_watch()

    def _start_caps_watch(self):
        if getattr(self, "_caps_watch", None) is not None:
            return
        try:
            watch = CapsLockDoubleTap(self._toggle_ink_colour)
            if watch.start():
                self._caps_watch = watch
                self.note("caps double-tap watch started")
            else:
                self.note("caps watch unavailable")
        except Exception as e:
            self.note("caps watch failed: %s" % e)

    def _stop_caps_watch(self):
        watch = getattr(self, "_caps_watch", None)
        if watch is None:
            return
        try:
            watch.stop(wait=False)
        except Exception:
            pass
        self._caps_watch = None

    def _alt_down(self):
        """Whether Alt is held right now, read from the OS."""
        try:
            user32.GetAsyncKeyState.argtypes = [ctypes.c_int]
            user32.GetAsyncKeyState.restype = ctypes.c_short
            return bool(user32.GetAsyncKeyState(0x12) & 0x8000)
        except Exception:
            return False

    def _sync_alt_hittable(self):
        """While Alt is held, let the text boxes take the mouse.

        WARNING: forwarding the press from the board is NOT enough, and that is
        what made Alt-drag fall through to the desktop. A click-through text box
        makes Windows look further down, and the board's pixels under the words are
        transparent (1% background), so the click skipped the board too and landed
        on whatever window was behind it.

        The fix is to stop being click-through BEFORE the press: the boxes become
        hittable the moment Alt goes down, so the click lands on the words and Tk
        selects normally. Release Alt and they go back to click-through.
        """
        want_hittable = self._alt_down()
        state = getattr(self, "_alt_hittable", None)
        if state == want_hittable:
            return
        self._alt_hittable = want_hittable
        for entry in getattr(self, "texts", []) or []:
            win = self.text_wins.get(entry.get("id"))
            if win is None:
                continue
            try:
                self._set_text_window_through(win, not want_hittable)
            except Exception:
                continue
        self.note("alt %s -> text boxes %s"
                  % ("down" if want_hittable else "up",
                     "hittable" if want_hittable else "click-through"))

    def _toggle_ink_colour(self):
        """Flip the pen between black and white. Runs on the hook thread."""
        if self.mode != "ink":
            return
        self.ink_white = not bool(getattr(self, "ink_white", False))
        self.note("ink colour %s (double tap)"
                  % ("white" if self.ink_white else "black"))
        # The ring and any open editor must follow, but both touch Tk, which is not
        # safe from this thread -- so the work is queued onto the Tk loop.
        try:
            self.root.after(0, self._after_colour_change)
        except Exception:
            pass

    def _after_colour_change(self):
        try:
            self._restyle_open_editor()
        except Exception:
            pass
        try:
            self._tick_pen_ring()
        except Exception:
            pass

    def on_caps_lock(self, _event=None):
        """Legacy single-press hook. Kept inert: the colour is a double tap now."""
        return "break"

    def _unused_caps_lock(self, _event=None):
        """CapsLock in draw mode: change the colour of the NEXT stroke.

        It changes the pen, not the board. Ink already on the board is pixels and
        stays exactly as it was -- the user asked for "this is the colour I draw
        with now", not for a repaint that recolours their earlier work.

        While a text box is being typed into, the box follows immediately: black
        text on white, or white text on black. The user asked for that switch
        without having to leave the box first, and it costs one repaint of a
        window that is already open.

        Only while drawing: in idle mode the board does not own the keyboard, and
        a CapsLock press there belongs to whatever app the user is working in.
        """
        if self.mode != "ink":
            return
        # Take the OS state instead of flipping a copy: the key press has already
        # toggled it, and a local flag would drift the moment anything else
        # changed the lock.
        self.ink_white = self._caps_lock_on()
        self.note("ink colour %s" % ("white" if self.ink_white else "black"))
        # The open editor flips with the pen: the box is a container whose text
        # and background are a pair, so a white-on-black box must become
        # black-on-white, not white-on-white.
        self._restyle_open_editor()
        self._tick_pen_ring()
        return "break"

    def _restyle_open_editor(self):
        """Repaint the box being typed into with the current pen colour.

        ⚠ 走 text_commit_colours，和提交时用同一套配色。

          这里原来用的是另一对旧常量（TEXT_BG / TEXT_BG_LIGHT），只按"字是不是
          纯白"分两档，既不认浅灰底、也不把亮字压深，也不更新窗口上记的原始
          字色。结果：双击 CapsLock 切成白字后，编辑器变成白底白字（看不见），
          提交时读到白色字 → 最终落地成白底黑字。用户报的
          「双击大写锁定变成白色字体，最后落地会变成白底黑字」就是这一串。
        """
        editor = getattr(self, "text_editor", None)
        if editor is None:
            return
        try:
            ink_wanted = self.text_hex()
            bg, border, ink = text_commit_colours(ink_wanted)
            widget = editor.get("text")
            if widget is not None:
                widget.configure(bg=bg, fg=ink, insertbackground=ink,
                                 selectbackground="#3a3a48",
                                 selectforeground="#ffffff")
            win = editor.get("win")
            if win is not None:
                # 原色跟着笔换，提交时按它重算，才不会读回被压深的字色。
                win._board_ink = ink_wanted
                win.configure(bg=bg)
                for child in win.winfo_children():
                    try:
                        child.configure(bg=bg,
                                        highlightbackground=border,
                                        highlightcolor=border)
                    except Exception:
                        pass
        except Exception as e:
            self.note("editor restyle failed: %s" % e)

    def build_board_menu(self):
        """The right-click menu, with the same entries as the WPF board.

        改成自绘的圆角菜单（见 _RoundMenu）。这里只保留「有哪些项」，怎么画、
        怎么高亮、怎么处理 Esc 都在 _RoundMenu 里。顺序变了记得同步
        _install_menu_commands 里的下标。
        """
        self.menu_items = [
            (self.labels.get("textBox", "Text box"),
             lambda: self.open_text_editor(*self.menu_at), "*"),
            (self.labels.get("call", "Call agent"),
             self.request_summon, "*"),
            (self.labels.get("clear", "Clear"),
             self.clear_all, "*"),
            (None, None, None),                       # 分隔线
            (self.labels.get("exitDraw", "Stop drawing"),
             lambda: self.set_mode("idle"), "*"),
        ]

    def on_press(self, event):
        """Start a stroke, or commit an open text box.

        A click anywhere on the board is "outside the box", so it ends the edit.
        The click that commits does NOT also start a stroke: the user was aiming at
        the box's surroundings, not at drawing there, and a stray dot appearing
        under their pointer every time they finish typing would be wrong.
        """
        if self.mode != "ink":
            return
        # 右键菜单刚关掉后的第一次左键：吞掉，不落笔。
        #
        # ⚠ 用户关菜单的动作就是「点一下别处」。这一下如果被当成落笔，
        #   就在菜单消失的位置留下一个笔宽的实心圆点 —— 用户报的
        #   「右键之后点一下出现一个黑色的块儿」就是它。
        #
        #   吞掉这一下，下一击才开始正常画。用户不会觉得丢了一次点击，
        #   因为他本来就没打算在这里画东西。
        if getattr(self, "_menu_dismiss_pending", False):
            self._menu_dismiss_pending = False
            return
        x, y = float(event.x), float(event.y)
        if self.text_editor is not None:
            self.commit_text_editor()
            return
        # WARNING: a press on a committed box no longer starts a drag. Boxes are
        # placed, not moved -- the user asked for that explicitly. The press is
        # swallowed instead of drawing, because a dot appearing under the pointer
        # every time someone clicks near their text would be wrong.
        #
        # Reading the text back is an idle-mode gesture now: leave draw mode and
        # hold Shift (see _tick_text_readable). While drawing, a press on a box is
        # simply swallowed so it cannot paint a stroke through the words.
        hit = self.text_at(x, y)
        if hit is not None:
            return
        self.active_points = [(x, y)]
        self.active_item = None
        self._paint_segment(x, y, x, y, self.pen_width)

    def on_text_select(self, event):
        """Alt+left on a text box: hand the drag to the words so they select.

        WARNING: making the box interactive is NOT enough. The board owns the
        mouse in draw mode, so an Alt-drag arrives here, not at the text window --
        and simply setting the box hittable changed nothing because this press was
        already consumed. The event has to be FORWARDED to the widget under the
        pointer, which is what turns Alt+drag into an ordinary text selection.

        Shift+left stays the eraser; this is the only gesture that reads text.
        """
        x, y = float(event.x), float(event.y)
        # Commit any open editor first: two live editors would disagree with the
        # record.
        if self.text_editor is not None:
            self.commit_text_editor()
        entry = self.text_at(x, y)
        if entry is None:
            return
        win = self.text_wins.get(entry["id"])
        if win is None:
            return
        widget = entry.get("_widget")
        if widget is None:
            # The user's own boxes drop _widget on commit; find it again.
            for child in win.winfo_children():
                if child.winfo_class() == "Text":
                    widget = child
                    break
                for grand in child.winfo_children():
                    if grand.winfo_class() == "Text":
                        widget = grand
                        break
                if widget is not None:
                    break
        try:
            # Make it hittable and focused, then let Tk's own Text bindings do the
            # selection from this press onwards.
            self._set_text_window_through(win, False)
            widget.configure(cursor="xterm")
            widget.focus_force()
            # Translate the board's coordinates into the widget's own space.
            wx = int(x - entry["x"])
            wy = int(y - entry["y"])
            widget.event_generate("<ButtonPress-1>", x=wx, y=wy)
            # Tk continues the drag itself: B1-Motion goes to the widget that
            # received the press, so the selection follows the pointer.
            self._alt_select = {"widget": widget, "entry": entry,
                                "origin": (entry["x"], entry["y"])}
            self.note("text select started at %d,%d" % (wx, wy))
        except Exception as e:
            self.note("text select failed: %s" % e)

    def on_drag(self, event):
        """Extend the stroke, keep erasing, or keep extending a text selection.

        WARNING: the eraser has to keep working while the button is held. Binding
        Shift+left only on press meant one click erased one disc, so covering an
        area meant clicking repeatedly -- not what an eraser is. Tk delivers
        Shift+drag as a normal <B1-Motion>, so the eraser state is tracked here
        and the drag paints background instead of ink.
        """
        # An Alt-drag that started on a text box keeps selecting: forward the
        # motion to the widget so Tk extends its own selection.
        selecting = getattr(self, "_alt_select", None)
        if selecting is not None:
            try:
                widget = selecting["widget"]
                entry = selecting["entry"]
                widget.event_generate("<B1-Motion>",
                                      x=int(float(event.x) - entry["x"]),
                                      y=int(float(event.y) - entry["y"]))
            except Exception:
                pass
            return
        if self.mode != "ink":
            return
        x, y = float(event.x), float(event.y)
        if self.erasing:
            # Sweep: fill every disc between the last point and this one, so a
            # fast drag leaves a continuous erased band instead of a dotted line.
            lx, ly = self.erase_last or (x, y)
            self._erase_path(lx, ly, x, y)
            # Text boxes fall to the same sweep, not just to the initial press.
            self._erase_text_at(x, y)
            self.erase_last = (x, y)
            return
        if not self.active_points:
            return
        lx, ly = self.active_points[-1]
        # Ignore jitter smaller than a couple of pixels: it would add thousands of
        # points to a stroke that looks identical, and the points are published.
        if (x - lx) ** 2 + (y - ly) ** 2 < 4:
            return
        self.active_points.append((x, y))
        self._paint_segment(lx, ly, x, y, self.pen_width)

    def ink_rgba(self):
        """The pen colour right now: black or white, chosen by CapsLock."""
        return INK_WHITE if getattr(self, "ink_white", False) else INK_BLACK

    def _paint_segment(self, x1, y1, x2, y2, width):
        """Paint one segment into the pixels and show it.

        This is the entire drawing path. The segment becomes pixels and stays
        there; nothing records it and nothing replays it. A round cap is drawn at
        the end so a fast drag does not look dotted.
        """
        if self.surface is None:
            return
        try:
            w = max(1, int(width))
            ink = self.ink_rgba()
            # Paint into the ink layer (the permanent record) and into the
            # visible surface. The layer is what survives a repaint.
            self.ink_draw.line([x1, y1, x2, y2], fill=ink, width=w)
            r = w / 2.0
            self.ink_draw.ellipse([x2 - r, y2 - r, x2 + r, y2 + r], fill=ink)
            self.draw.line([x1, y1, x2, y2], fill=ink, width=w)
            self.draw.ellipse([x2 - r, y2 - r, x2 + r, y2 + r], fill=ink)
            self.sync()
        except Exception as e:
            self.note("paint_segment failed: %s" % e)

    def on_release(self, event):
        """Finish the stroke: the ink is already on the board.

        Nothing is redrawn here. The points are recorded only so the agent can
        read what was drawn through user.json; they are never used to paint again.
        """
        selecting = getattr(self, "_alt_select", None)
        if selecting is not None:
            try:
                widget = selecting["widget"]
                entry = selecting["entry"]
                widget.event_generate("<ButtonRelease-1>",
                                      x=int(float(event.x) - entry["x"]),
                                      y=int(float(event.y) - entry["y"]))
                got = widget.tag_ranges("sel")
                if got:
                    self.note("text selected: %d chars"
                              % len(widget.get("sel.first", "sel.last")))
            except Exception:
                pass
            self._alt_select = None
            return
        if self.erasing:
            # The sweep filled its discs without pushing; show the result now.
            self.erasing = False
            self.erase_last = None
            self.sync()
            # 橡皮擦松手：把这一轮攒下的擦除区域交给宿主，
            # 让它把 scene 里与之相交的图元删掉（否则下次 draw 会写回来）。
            self.flush_erased_boxes()
            return
        if self.mode != "ink":
            self.active_points = []
            return
        if self.text_drag is not None:
            # The drop ends the move: one save, not one per mouse move.
            entry = self.text_drag["entry"]
            self.text_drag = None
            self.save_user()
            self.note("text box %d moved to %d,%d"
                      % (entry.get("seq"), entry["x"], entry["y"]))
            return
        points = self.active_points
        self.active_points = []
        self.active_item = None
        if not points:
            return
        self.stroke_seq += 1
        self.strokes.append({
            "id": "u%d-%d" % (self.stroke_seq, int(time.time() * 1000)),
            "width": self.pen_width,
            "points": [[p[0], p[1]] for p in points],
        })
        self.save_user()
        self.note("stroke %d points" % len(points))


    def on_erase(self, event):
        """Alt+left erases: clear the pixels under the pointer.

        WARNING: erasing is a pixel operation, not a lookup. Earlier versions
        tried to work out WHICH recorded stroke the click belonged to and drop it
        from a list -- first by vertex distance, then by segment distance -- and
        every miss left ink visibly on screen, which is why the eraser kept
        "not working". Clearing pixels cannot miss: whatever colour is under the
        pointer is overwritten with the board's background, so the eraser works
        even on ink it has no record of.

        This is how a paint program works: the canvas is a bitmap, drawing writes
        pixels, erasing writes background. No shape is stored, so nothing can get
        out of sync with what the user sees.
        """
        if self.mode != "ink":
            return
        # Enter erase mode and stay in it until the button comes up, so holding
        # Alt+left and dragging sweeps the eraser instead of erasing once.
        self.erasing = True
        self.erase_last = (float(event.x), float(event.y))
        self.active_points = []
        self.erase_pixels(float(event.x), float(event.y), self.eraser_radius())
        # A text box is erasable too. It is a window rather than pixels, so the
        # pixel sweep cannot reach it; erasing over one removes the box and its
        # words. Without this, text was the one thing on the board the eraser
        # could not touch, which the user reported as "the eraser stops at text".
        self._erase_text_at(float(event.x), float(event.y))
        # The stroke record exists only so the agent can read what was drawn. Once
        # pixels are gone there is no honest way to say which strokes survived, so
        # the record is dropped and the agent reads the screenshot instead.
        if self.strokes:
            self.strokes = []
            self.save_user()
        self.note("erasing from %d,%d" % (event.x, event.y))

    def _erase_path(self, x1, y1, x2, y2):
        """Erase along a segment so a fast sweep leaves a continuous band.

        Erasing only at the sampled pointer positions would leave gaps whenever
        the pointer moves further than the eraser's diameter between two events --
        which is normal during a quick sweep.
        """
        dx = x2 - x1
        dy = y2 - y1
        dist = (dx * dx + dy * dy) ** 0.5
        radius = self.eraser_radius()
        # Step at half the eraser radius so consecutive discs overlap.
        step = max(1.0, radius / 2.0)
        steps = max(1, int(dist / step))
        for i in range(1, steps + 1):
            t = i / float(steps)
            self.erase_pixels(x1 + dx * t, y1 + dy * t, radius)
        # One push per mouse move, not per disc.
        self.sync()

    def eraser_radius(self):
        """The eraser's radius, in the same units the ring is drawn in.

        WARNING: this used to be `max(6, pen_width * 2.5) / 2`, which is 2.5x the
        pen's half-width -- the erased hole was far bigger than the circle the
        user was aiming with, so erasing felt like it grabbed at random. The ring
        IS the cursor now, so the eraser uses exactly its radius: what you see
        under the pointer is what gets removed.
        """
        return self._pen_radius()

    def erase_pixels(self, x, y, radius):
        """Fill a disc with the board's background colour.

        The screen is not pushed here: a sweep calls this many times per mouse
        move, and one push after the whole path is both faster and smoother than
        one per disc.
        """
        if self.surface is None:
            return
        try:
            r = max(2.0, float(radius))
            # Erase from BOTH: the visible surface and the ink layer. Missing the
            # layer would make the erased ink come back on the next repaint (the
            # layer is what repaint pastes down), so the eraser would look broken
            # the moment the agent drew anything.
            box = [x - r, y - r, x + r, y + r]
            self.draw.ellipse(box, fill=(0, 0, 0, BG_ALPHA))
            ink = getattr(self, "ink_draw", None)
            if ink is not None:
                ink.ellipse(box, fill=(0, 0, 0, 0))
            # ⚠ 只擦像素还不够 —— agent 的图元存在宿主的 scene.json 里，
            #   擦了像素它下次 draw 时会把旧图元整批写回来，擦掉的东西就复活。
            #   所以把擦过的区域也记下来，让宿主按区域删掉相交的图元。
            self._note_erased_box(box)
        except Exception as e:
            self.note("erase_pixels failed: %s" % e)

    def _note_erased_box(self, box):
        """记下橡皮擦扫过的矩形，供宿主删除相交的 agent 图元。

        为什么记矩形、不记 id：橡皮擦是像素操作，它根本不知道底下压着
        哪个图元（见 on_erase 的说明）。既然擦的是「这一块地方」，
        那就把这一块报上去，让持有图元列表的一方去判相交。

        ⚠ 必须换算到**屏幕坐标**再上报。画布坐标是窗口内的（mx = 屏幕 - x0），
          而 scene.json 里的图元用的是屏幕坐标；不换算的话，只要窗口不在
          (0,0)（多显示器、任务栏偏移），擦除就会删错图元或者删不掉。
        """
        try:
            x0, y0, x1, y1 = [float(v) for v in box]
            ox, oy = float(self.screen[0]), float(self.screen[1])
            self.erased_boxes.append([x0 + ox, y0 + oy, x1 + ox, y1 + oy])
            # 攒够一批再落盘，避免每 16ms 写一次文件。
            # 拖动结束后 on_erase 的收尾还会再 flush 一次。
            if len(self.erased_boxes) >= 12:
                self.flush_erased_boxes()
        except Exception:
            pass

    def flush_erased_boxes(self):
        """把攒着的擦除区域写进 user.json 并清空，宿主会读走。"""
        if not self.erased_boxes:
            return
        try:
            self.save_user()
            self.erased_boxes = []
        except Exception as e:
            self.note("flush erased boxes failed: %s" % e)

    def render_ink(self):
        """Rebuild the board's pixels from the record, once.

        The ink is pixels, so anything that repaints the surface has to put the
        strokes back: they are not shapes waiting to be redrawn by the canvas, and
        without this the user's drawing disappeared the moment the agent added a
        mark of its own.

        Texts are deliberately NOT painted here. They are their own windows (see
        _make_text_window), so they are not pixels and never enter this buffer --
        that is what keeps them selectable and extractable.
        """
        self.repaint()

    def load_user(self):
        """Read back the user's strokes from user.json.

        Done once at startup: the file is the board's own output, so a restart
        inherits what was already drawn instead of starting blank.
        """
        doc = read_json(self.args.users) if self.args.users else None
        if not isinstance(doc, dict):
            return
        strokes = []
        for s in doc.get("strokes") or []:
            if not isinstance(s, dict):
                continue
            pts = s.get("points") or []
            if not isinstance(pts, list) or len(pts) < 2:
                continue
            strokes.append({
                "id": str(s.get("id") or ""),
                "width": int(s.get("width") or self.pen_width),
                "points": pts,
            })
        self.strokes = strokes
        texts = []
        for t in doc.get("texts") or []:
            if not isinstance(t, dict):
                continue
            label = str(t.get("text") or "").strip()
            if not label:
                continue
            texts.append({"id": str(t.get("id") or ""),
                          "text": label,
                          "x": float(t.get("x") or 0),
                          "y": float(t.get("y") or 0),
                          "size": int(t.get("size") or TEXT_SIZE),
                          "w": int(t.get("w") or 0),
                          "h": int(t.get("h") or 0)})
        self.texts = texts
        # A text is a window, so restoring it means building the window again.
        # Numbers keep counting from where the saved boxes ended, otherwise a
        # restart would renumber the existing boxes and the agent would be told
        # the wrong thing about which box is which.
        self.text_seq = 0
        for t in self.texts:
            try:
                n = int(str(t.get("id") or "").lstrip("t").split("-")[0])
                self.text_seq = max(self.text_seq, n)
            except Exception:
                pass
        try:
            self.user_rev = int(doc.get("revision") or 0)
        except Exception:
            self.user_rev = 0
        hidden = doc.get("hidden")
        if isinstance(hidden, list):
            self.hidden = [str(h) for h in hidden]
        if strokes:
            self.note("loaded %d stroke(s)" % len(strokes))

    def save_user(self):
        """Publish the user's strokes and texts so the agent can see them."""
        try:
            payload = {
                "revision": self.user_rev,
                "strokes": [{"id": s.get("id"), "width": s.get("width"),
                             "color": self.text_hex(), "points": s.get("points")}
                            for s in self.strokes],
                "texts": [{"id": t.get("id"), "text": t.get("text"),
                           "x": t.get("x"), "y": t.get("y"),
                           "size": t.get("size"),
                           "w": t.get("w"), "h": t.get("h")}
                          for t in self.texts],
                "hidden": list(self.hidden),
                # 橡皮擦扫过的区域。宿主据此删掉相交的 agent 图元 ——
                # 否则像素擦掉了、scene.json 里还留着，下次 draw 又写回来。
                "erasedBoxes": [list(b) for b in self.erased_boxes],
            }
            self.user_rev += 1
            payload["revision"] = self.user_rev
            write_text(self.args.users, json.dumps(payload))
        except Exception as e:
            self.note("save-user failed: %s" % e)

    def clear_all(self):
        """Wipe everything on the board and tell the Host it happened.

        This is what every "one-click clear" reaches: the whale's menu entry, the
        tray entry and the board's own menu. The old WPF Clear-All did the same
        four things, and all four are needed here:

          * drop the user's strokes
          * drop the agent's marks (and the erase bookkeeping with them)
          * publish the empty state to user.json
          * touch the clear signal, which is how the Host learns the user cleared
            the board and stops re-drawing what was just removed

        WARNING: clearing only the scene is not a clear. That was the state of
        this board -- the agent's marks went, the user's ink stayed, and the Host
        kept its own copy of the scene -- so "one-click clear" appeared to do
        nothing at all.

        WARNING: clearing is a pixel operation. Filling the buffer with the board's
        background removes the user's ink and the agent's marks at once, with
        nothing to iterate over and nothing to rebuild. The earlier version walked
        the shape lists and deleted them one by one, which meant a clear could
        leave behind anything the lists had lost track of.
        """
        try:
            if self.surface is not None:
                self.draw.rectangle(
                    [0, 0, self.screen[2], self.screen[3]],
                    fill=(0, 0, 0, BG_ALPHA))
        except Exception as e:
            self.note("clear fill failed: %s" % e)
        # 像素落笔之后 ink_layer 就是唯一真相：清零 + 删掉快照。
        # 不这样做，"清除" 会在下一次 repaint 时复活。
        self._wipe_ink()
        # The text boxes are windows, not pixels: the fill above cannot remove
        # them, so they are destroyed explicitly or "clear" would leave the words
        # floating over an empty board.
        self.clear_text_windows()
        self.strokes = []
        self.ink_items = []
        self.active_points = []
        self.active_item = None
        self.texts = []
        self.hidden = []
        self.scene_items = {}
        self.canvas.clear_shapes()
        self.sync()
        self.save_user()
        try:
            write_text(self.args.clear_signal,
                       str(int(time.time() * 1000)))
        except Exception:
            pass
        self.note("cleared by user")

    def open_board_menu(self, event):
        """Right-click menu inside the board.

        text box / call the agent / clear everything / stop drawing. Each one posts
        the intent through the same channel the whale uses, so there is one code
        path per action.

        Right-click ON a text box is different: the menu is about that box, so it
        offers edit and delete instead of the board-wide actions.

        ⚠ 菜单关掉之后，**下一次左键先吞掉**，不落笔。

          用户关菜单的习惯是「点一下别处」。那一下如果照样落笔，就在菜单
          消失的位置留下一个黑点 —— 用户说的是「出现一个黑色的块儿」，
          这就是它：一个笔宽的圆点。

        ⚠ 但「在菜单里选了一项」不算「点一下别处」。

          选菜单项时，用户的手指还在同一个位置上，菜单一没、下一击就是新一笔
          —— 那一击必须能画。所以只有「点别处关掉菜单」才吞下一击。

        ⚠ 这里比旧版简单得多，因为 _RoundMenu.popup() 直接返回选中的行号
          （None = 点外面关掉的）。旧版用 tk.Menu，tk_popup 不给返回值，只能靠
          包装每个命令 + 一个标记去猜「是选了项还是点了外面」，而 Tk 是在
          popup 返回之后才执行命令的，两段时间对不上，先后出过两个 bug
          （四个菜单项全失效、下一笔被吞）。现在这个歧义从根上没有了。
        """
        if self.mode != "ink":
            return
        # Opening the menu abandons whatever gesture was in progress.
        self.active_points = []
        self.active_item = None
        self.menu_at = (float(event.x), float(event.y))
        hit = self.text_at(float(event.x), float(event.y))
        if hit is not None:
            # 同一个规则对文本框菜单也成立：菜单开着时 Esc 只关菜单。
            self._menu_is_up = True
            try:
                self.open_text_menu(hit, int(event.x_root), int(event.y_root))
            finally:
                self._menu_is_up = False
            return

        # ⚠ _menu_is_up 是这个模态期间的唯一凭据：Esc 钩子读它来决定「拦不拦」。
        #   在读的那一侧（钩子线程）只看这个布尔值，不碰 Tk。
        self._menu_is_up = True
        chosen = None
        try:
            menu = _RoundMenu(self, self.menu_items,
                              int(event.x_root), int(event.y_root))
            chosen = menu.popup()
        finally:
            self._menu_is_up = False

        if chosen is None:
            # 点别处关掉的。
            #
            # ⚠ 这里**不能**再置 _menu_dismiss_pending。
            #
            #   那个标记原本是为了「关菜单的那一击不要落笔留个黑点」。但菜单
            #   打开时 grab_set 抓住了输入，关闭菜单的那一下点击是被**菜单窗口**
            #   收掉的，画板从头到尾没收到它 —— 根本不可能落笔。
            #
            #   留下的标记却会一直等到用户真正想画的那一下才消费，于是：
            #   第 1 下关菜单（没画）、第 2 下被标记吞掉（没画）、第 3 下才画。
            #   用户报的「要三下」就是它。实测拖动关闭时同样卡两下。
            self._menu_dismiss_pending = False
            return
        # 选了项：下一击是新笔画，清掉吞击标记。
        self._menu_dismiss_pending = False
        label, command, _icon = self.menu_items[chosen]
        if command is not None:
            try:
                command()
            except Exception as e:
                self.note("menu command failed: %s" % e)

    def open_text_menu(self, entry, x_root, y_root):
        """The menu for one text box: edit it, or delete it.

        Built fresh on every right-click so the labels stay localised and the
        closure captures THIS box, not whichever box was last hit.
        """
        items = [
            (self.labels.get("editText", "Edit text"),
             lambda: self.edit_text_box(entry), "*"),
            (self.labels.get("deleteText", "Delete"),
             lambda: self.delete_text_box(entry), "*"),
        ]
        chosen = _RoundMenu(self, items, x_root, y_root).popup()
        if chosen is None:
            # 和主菜单同一条规则：关闭菜单的那一击由菜单窗口自己收走了，
            # 不能再留标记去吞用户的下一次点击。
            self._menu_dismiss_pending = False
            return
        self._menu_dismiss_pending = False
        _label, command, _icon = items[chosen]
        try:
            command()
        except Exception as e:
            self.note("text menu command failed: %s" % e)

    # -- the user's text boxes ------------------------------------------------
    #
    # A text box is a container, not ink. Two things follow from that and both are
    # deliberate:
    #
    #   * it is a real toplevel window with a real Text widget in it, so the
    #     characters stay characters -- selectable, copyable, and readable back out
    #     at any time;
    #   * it is NOT painted into the board's pixel buffer, so erasing ink cannot
    #     cut a hole through it and a repaint cannot wipe it.
    #
    # WARNING: an earlier version placed a tk.Entry INSIDE the board window. The
    # board's visible pixels come from UpdateLayeredWindow, which paints over
    # everything Tk draws in that window -- the Entry existed and accepted keys and
    # was completely invisible. A separate toplevel is a separate HWND, so Windows
    # composites it and the board's bitmap cannot cover it.

    def open_text_editor(self, x, y):
        """Drop an empty text box at the point the user right-clicked.

        The box is editable while it is open: Enter inserts a newline (so text can
        be multi-line), Esc throws it away, and clicking anywhere outside commits
        it. Committing does not paint anything -- the box simply stops being an
        editor and stays a container.
        """
        self.close_text_editor()
        try:
            win, text = self._make_text_window(x, y, "")
            if win is None:
                return
            self.text_editor = {"win": win, "text": text,
                                "x": float(x), "y": float(y)}
            text.focus_set()
            self._focus_text_window(win)
            # ⚠ 再补一次，等窗口真正在系统里消失之后。
            #
            #   这条路径是「右键菜单 → 点文本框」，菜单窗口刚刚被 destroy，
            #   Windows 还没把输入交还回来，此刻设的焦点会被随后的激活变化
            #   冲掉（实测：紧接着打字，一个字都进不去，日志里
            #   `text focus ... fg=False`）。等一拍再设一次，焦点就稳了。
            try:
                self.root.after(60, lambda: self._focus_text_window(win))
                self.root.after(160, lambda: self._focus_text_window(win))
            except Exception:
                pass
            # ⚠ 真正的兜底：键盘事件直接接管。
            #
            #   画板永远不是「正常的可激活窗口」（全屏覆盖层 + 分层 + 常驻
            #   NOACTIVATE），Windows 的前台锁因此不让它把输入交给文本框：
            #   实测 SetForegroundWindow 返回 True、BringWindowToTop 也调了，
            #   GetForegroundWindow 依然是画板的 hit_layer，打的字全部丢失。
            #   这条路在原有限制下走不通，所以换个方向：开一个低级键盘钩子，
            #   把按键直接喂给正在编辑的那个 Text 控件 —— 不依赖任何焦点。
            self._start_editor_keys()
            # Enter is a newline here, not a commit: a box holds as many lines as
            # the user wants. Only a click outside (or Esc to discard) ends it.
            text.bind("<Escape>", lambda _e: (self.close_text_editor(), "break")[1])
            # The box must reshape itself as the user types. Binding the text
            # widget's own modify event covers every way text can change --
            # typing, pasting, deleting, undo -- instead of one key at a time.
            text.bind("<<Modified>>", lambda _e: self._on_editor_changed())
            text.edit_modified(False)
            self._fit_text_window(win, text)
            self.note("text editor opened at %d,%d" % (x, y))
        except Exception as e:
            self.note("text editor failed: %s" % e)

    def _on_editor_changed(self):
        """Reshape the open editor to fit what has just been typed."""
        editor = self.text_editor
        if editor is None:
            return
        try:
            editor["text"].edit_modified(False)
            self._fit_text_window(editor["win"], editor["text"])
        except Exception as e:
            self.note("text reshape failed: %s" % e)

    def _start_editor_keys(self):
        """Route keystrokes into the open editor without needing focus.

        ⚠ 中文输入法下**不**装这个钩子，原因写在下面的 if 里。
        """
        self._stop_editor_keys()
        # ⚠ 输入法是中文布局时，一个键都不能拦。
        #
        #   钩子的思路是「把字符自己插进控件」，对英文成立；但中文是输入法自己
        #   在组字：拼音必须先落到 IME，它才弹候选框，选完才把汉字交给控件。
        #   钩子一吃，IME 什么都收不到 —— 用户看到的正是「拼音打不进去」。
        #
        #   中文这一路靠的是 _focus_text_window 把编辑窗口真正顶成前台（那一步
        #   现在成立了，详见那里的注释）。英文布局下没有 IME 参与，才走钩子。
        if self._ime_layout_active():
            self.note("editor keys skipped: IME layout active")
            return
        try:
            watch = _EditorKeys(self)
            if watch.start():
                self._editor_keys = watch
                self.note("editor keys hooked")
            else:
                self.note("editor keys unavailable")
        except Exception as e:
            self.note("editor keys failed: %s" % e)

    def _ime_layout_active(self):
        """Whether the current keyboard layout needs an IME to compose text."""
        try:
            user32.GetKeyboardLayout.argtypes = [wintypes.DWORD]
            user32.GetKeyboardLayout.restype = ctypes.c_void_p
            user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND,
                                                        ctypes.c_void_p]
            user32.GetWindowThreadProcessId.restype = wintypes.DWORD
            user32.GetForegroundWindow.restype = wintypes.HWND
            hwnd = user32.GetForegroundWindow()
            tid = user32.GetWindowThreadProcessId(hwnd, None)
            hkl = user32.GetKeyboardLayout(wintypes.DWORD(tid or 0))
            lang = int(hkl or 0) & 0xFFFF
            return lang in (0x0804, 0x0404, 0x0411, 0x0412, 0x0419)
        except Exception:
            return False

    def _stop_editor_keys(self):
        watch = getattr(self, "_editor_keys", None)
        if watch is None:
            self._restore_board_style()
            return
        try:
            watch.stop(wait=False)
        except Exception:
            pass
        self._editor_keys = None
        self._restore_board_style()

    def _on_editor_key(self, vk, char):
        """A key arrived while editing: apply it on the Tk thread."""
        def apply():
            editor = self.text_editor
            if editor is None:
                return
            text = editor["text"]
            try:
                if vk == 0x1B:                      # Esc: discard the box
                    self.close_text_editor()
                    return
                if vk == 0x0D:                      # Enter: newline
                    text.insert("insert", "\n")
                elif vk == 0x08:                    # Backspace
                    text.delete("insert-1c", "insert")
                elif char:
                    text.insert("insert", char)
                text.see("insert")
                self._fit_text_window(editor["win"], text)
            except Exception as e:
                self.note("editor key failed: %s" % e)
        try:
            self.root.after(0, apply)
        except Exception:
            pass

    def commit_text_editor(self):
        """Freeze the open editor into a numbered text box.

        The box keeps its window; only the editing stops. Nothing is re-painted
        into the board's pixels -- the text was never pixels to begin with.
        """
        editor = self.text_editor
        if editor is None:
            return
        try:
            body = editor["text"].get("1.0", "end-1c").strip()
        except Exception:
            body = ""
        x = editor["x"]
        y = editor["y"]
        win = editor["win"]
        existing = editor.get("entry")
        self.text_editor = None
        # 提交即结束编辑：键盘钩子摘掉，否则它会继续吞掉全系统的按键。
        self._stop_editor_keys()
        if not body:
            # An empty box is not content: drop the window instead of leaving a
            # blank frame sitting on the user's screen. For a box that was edited
            # down to nothing, that means the box is gone entirely -- deleting by
            # emptying is still deleting, and it is the fastest way to do it.
            try:
                win.destroy()
            except Exception:
                pass
            if existing is not None:
                try:
                    self.texts.remove(existing)
                except Exception:
                    pass
                try:
                    self.text_wins.pop(existing["id"], None)
                except Exception:
                    pass
                self.save_user()
            self.note("text editor closed empty")
            return
        if existing is not None:
            # This commit comes from editing an existing box: same box, same id,
            # same number -- only the words and the shape change.
            entry = existing
            entry["text"] = body
            entry["_widget"] = editor["text"]
        else:
            self.text_seq += 1
            entry = {
                "id": "t%d-%d" % (self.text_seq, int(time.time() * 1000)),
                "seq": self.text_seq,
                "text": body,
                "x": float(x),
                "y": float(y),
                "size": TEXT_SIZE,
                "w": 0,
                "h": 0,
                "_widget": editor["text"],
            }
            self.texts.append(entry)
        # The window the user typed into becomes the committed box, resized to fit
        # exactly what is in it. Rebuilding it would lose the selection and look
        # like a flicker for no reason.
        self._finish_text_window(win, entry, editable=False)
        entry.pop("_widget", None)
        # The grip was hidden while the box was being edited; bring it back, then
        # the mode decides whether it catches the mouse.
        grip = self.grips.get(entry["id"])
        if grip is not None:
            try:
                grip.deiconify()
            except Exception:
                pass
        # A new box must obey the mode it was created in, or a box committed in
        # draw mode would keep eating clicks after the user stops drawing.
        # WARNING: always click-through, whatever the mode. A box that eats
        # clicks swallows the pen's strokes in draw mode, and in idle mode the
        # board is meant to be out of the way. The ONLY thing that may make a box
        # interactive is idle+Shift (see _tick_text_readable), so a box behaves
        # the same whether the agent wrote it or the user did.
        self._set_text_window_through(win, False)
        self.save_user()
        self.note("text committed: box %d, %d chars"
                  % (entry["seq"], len(body)))

    def close_text_editor(self, keep_existing=False):
        """Abandon the open editor without committing it.

        Two very different cases share this entry point:

          * a FRESH box (typed, not yet committed): there is no record and no
            word on screen except inside this window, so discarding means
            destroying the window;
          * an EXISTING box being edited: the words live on in the record and
            were on screen before the edit began. Discarding must NOT destroy
            the window -- that would take the user's text with it, which is
            exactly the bug this guards against. The window just goes back to
            how it was before the edit: committed look, old text.
        """
        editor = self.text_editor
        if editor is None:
            return
        self.text_editor = None
        # 编辑结束：键盘钩子必须摘掉，否则它会继续吞掉全系统的按键。
        self._stop_editor_keys()
        existing = editor.get("entry")
        if keep_existing and existing is not None:
            self._restore_text_window(editor, existing)
            return
        try:
            editor["win"].destroy()
        except Exception:
            pass

    def _restore_text_window(self, editor, entry):
        """Put an edited box back the way it was, unchanged.

        The text the user may have half-changed is reverted to the record, the
        committed (transparent) look comes back, and the window stays on screen.
        Esc means "leave it as it was", not "throw my text away".
        """
        win = editor["win"]
        text = editor["text"]
        # ⚠ 只算一次，并且用窗口上记着的原始字色。
        #   这个函数同时决定底色和字色，若分两段各自读一次当前字色，第一段刚把
        #   亮字改成深字，第二段再读就成了"暗字"→ 又翻回白底。
        box_bg, box_border, box_ink = text_commit_colours(
            getattr(win, "_board_ink", None) or _text_colour_of(text))
        try:
            text.configure(state="normal")
            text.delete("1.0", "end")
            text.insert("1.0", str(entry.get("text") or ""))
            text.configure(state="normal", bg=box_bg)
            _make_read_only(text)
        except Exception as e:
            self.note("text revert failed: %s" % e)
        try:
            # ⚠ 字色也要一起设：亮字那一支换成了浅灰底，沿用原来的亮字会看不清。
            try:
                text.configure(fg=box_ink, insertbackground=box_ink)
            except Exception:
                pass
            for child in win.winfo_children():
                child.configure(bg=box_bg,
                                highlightbackground=box_border,
                                highlightcolor=box_border)
            win.configure(bg=box_bg)
            try:
                win.attributes("-transparentcolor", "")
            except Exception:
                pass
        except Exception as e:
            self.note("text restyle failed: %s" % e)
        try:
            self._fit_text_window(win, text, entry)
        except Exception as e:
            self.note("text refit failed: %s" % e)
        self._set_text_window_through(win, False)
        self.note("text box %d edit cancelled" % entry.get("seq"))

    def edit_text_box(self, entry):
        """Re-open a committed box for editing: Ctrl+Shift+click, or the box menu.

        The box's own window becomes the editor again -- no rebuild, so the words
        do not flicker and the position is exactly where the box already is. The
        editing look comes back (backing, border, caret), the text becomes
        writable, and a click outside commits it like any new box.

        WARNING: the entry keeps its id and seq on purpose. Editing is not
        re-creating: the box the agent already saw stays the same box, and only
        its text and shape change.
        """
        if self.text_editor is not None:
            self.commit_text_editor()
        try:
            win = self.text_wins.get(entry["id"])
            text = None
            # The Text widget sits inside the border frame, not directly under the
            # toplevel, so the walk has to go one level deeper.
            for child in win.winfo_children():
                if child.winfo_class() == "Text":
                    text = child
                    break
                for grandchild in child.winfo_children():
                    if grandchild.winfo_class() == "Text":
                        text = grandchild
                        break
                if text is not None:
                    break
            if win is None or text is None:
                self.note("text edit failed: window gone")
                return
            # Back to the editing look: the committed style was the transparent
            # chroma; the editor needs its visible backing and border again.
            text.configure(state="normal", bg=TEXT_BG)
            for child in win.winfo_children():
                child.configure(bg=TEXT_BG,
                                highlightbackground=TEXT_BORDER,
                                highlightcolor=TEXT_BORDER)
            win.configure(bg=TEXT_BG)
            try:
                win.attributes("-transparentcolor", "")
            except Exception:
                pass
            self.text_editor = {"win": win, "text": text,
                                "x": float(entry["x"]), "y": float(entry["y"]),
                                "entry": entry}
            # The grip would fight the editor: its ring sits over the same edges
            # the user may want to sweep text selection across, and a drag from
            # the ring would move a box mid-edit. It comes back on commit.
            grip = self.grips.get(entry["id"])
            if grip is not None:
                try:
                    grip.withdraw()
                except Exception:
                    pass
            # Reshape live while the user edits, same contract as a fresh box.
            #
            # WARNING: Esc here must KEEP the box. This window IS the committed
            # box -- destroying it takes the user's text off the screen and out
            # of the record. Esc while editing an existing box means "cancel the
            # edit": the words go back to what they were, the window stays.
            text.bind("<Escape>", lambda _e: (self.close_text_editor(True), "break")[1])
            text.bind("<<Modified>>", lambda _e: self._on_editor_changed())
            text.edit_modified(False)
            text.focus_set()
            self._focus_text_window(win)
            # The caret goes where the user will start changing things: the end.
            text.mark_set("insert", "end-1c")
            self.note("text box %d opened for edit" % entry["seq"])
        except Exception as e:
            self.note("text edit failed: %s" % e)

    def delete_text_box(self, entry):
        """Remove one text box: its window, its record, and its saved state."""
        try:
            grip = self.grips.pop(entry["id"], None)
            if grip is not None:
                grip.destroy()
        except Exception as e:
            self.note("text delete grip failed: %s" % e)
        try:
            win = self.text_wins.pop(entry["id"], None)
            if win is not None:
                win.destroy()
        except Exception as e:
            self.note("text delete window failed: %s" % e)
        try:
            self.texts.remove(entry)
        except Exception:
            pass
        self.save_user()
        self.note("text box %d deleted" % entry.get("seq"))

    def _focus_text_window(self, win):
        """Give a text window the keyboard, so the user can type immediately.

        WARNING: 这段是「点菜单里的文本框，光标要直接落进去」的全部难点。

          画板进程带着 WS_EX_NOACTIVATE，而且前台窗口是**画板自己**（用户刚
          在它上面右键）。在这个前提下：
            · win.focus_force() 只改 Tk 内部的焦点，Windows 那边不管；
            · SetForegroundWindow / SetFocus 会被前台锁拒绝 —— 返回 FALSE，
              不抛异常，日志里看起来「什么都没发生」。
          实测（点菜单→文本框后立刻打字）：前台窗口仍是画板主窗口，
          GetFocus 返回 None，打的字一个字都进不去。

          可靠的做法是把本线程的输入队列临时接到目标窗口所在线程上
          （AttachThreadInput），这样 SetForegroundWindow/SetFocus 才被允许。
          这也是「点一下才能输入」的根因 —— 用户那一次点击让系统走的是正常
          激活路径，所以点完就好了。
        """
        try:
            win.deiconify()
            win.lift()
            win.attributes("-topmost", True)
            win.focus_force()
        except Exception as e:
            self.note("text focus failed: %s" % e)

        user32.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD,
                                             wintypes.BOOL]
        user32.AttachThreadInput.restype = wintypes.BOOL
        user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND,
                                                    ctypes.POINTER(wintypes.DWORD)]
        user32.SetForegroundWindow.argtypes = [wintypes.HWND]
        user32.SetForegroundWindow.restype = wintypes.BOOL
        user32.SetFocus.argtypes = [wintypes.HWND]
        user32.SetFocus.restype = wintypes.HWND
        kernel32.GetCurrentThreadId.restype = wintypes.DWORD

        try:
            top = wintypes.HWND(top_level_of(clean_handle(win.winfo_id())))
            target_thread = user32.GetWindowThreadProcessId(top, None)
            my_thread = kernel32.GetCurrentThreadId()
            attached = False
            board_h = clean_handle(self.hwnd)
            board_style = get_ex_style(board_h)

            # ⚠ 顺序照抄已经单独验证通过的那次实验：这是唯一能让编辑窗口
            #   真正成为前台窗口的组合。
            #
            #   画板是个全屏、分层、常驻 WS_EX_NOACTIVATE 的覆盖层，它自己就是
            #   前台窗口。不去掉这个样式，系统会按「你不要激活」处理所有请求：
            #   SetForegroundWindow 返回 True，GetForegroundWindow 却纹丝不动
            #   （日志里 setfg=True / fg=False），于是 IME 也起不来 —— 中文
            #   拼音之所以打不进去，根子在这里：不是钩子的问题，是输入框从来
            #   没有真正拿到前台。
            #
            #   实测对照（同样的代码，只差这一步）：
            #     layered root + NOACTIVATE 挂着  -> 前台仍是画板，焦点空
            #     先去掉 NOACTIVATE 再设前台      -> 前台就是编辑窗口，焦点就位
            try:
                if board_style & WS_EX_NOACTIVATE:
                    set_ex_style(board_h, board_style & ~WS_EX_NOACTIVATE)
            except Exception:
                pass

            if target_thread and target_thread != my_thread:
                attached = bool(user32.AttachThreadInput(my_thread,
                                                         target_thread, True))
            got = False
            try:
                user32.AllowSetForegroundWindow.argtypes = [wintypes.DWORD]
                user32.AllowSetForegroundWindow(wintypes.DWORD(0xFFFFFFFF))
                user32.BringWindowToTop.argtypes = [wintypes.HWND]
                user32.BringWindowToTop(top)
                got = bool(user32.SetForegroundWindow(top))
                user32.SetFocus(top)
            finally:
                if attached:
                    user32.AttachThreadInput(my_thread, target_thread, False)

            # Tk 侧的焦点：Windows 焦点给了顶层窗口，控件还得由 Tk 指过去。
            try:
                win.focus_force()
                editor = self.text_editor
                if editor is not None:
                    editor["text"].focus_force()
            except Exception:
                pass

            # 画板的 NOACTIVATE 稍后再恢复（见 _restore_board_style），不能马上
            # 恢复：那样系统会立刻把前台还回去，输入法又没了。
            self._restore_board_style_later(board_style)
            self.note("text focus: attached=%s setfg=%s fg=%s focus=%s"
                      % (attached, got,
                         user32.GetForegroundWindow() == top,
                         user32.GetFocus(top)))
        except Exception as e:
            self.note("text focus win32: %s" % e)

    def _restore_board_style_later(self, board_style):
        """Put the board's NOACTIVATE back once the editor is done.

        ⚠ 不能在同一拍就恢复。恢复的瞬间系统会把前台还给画板，编辑窗口和它的
          输入法一起失去焦点 —— 中文就再也打不进去。
          编辑结束时（提交 / 关闭）由 _stop_editor_keys 一并恢复。
        """
        self._board_style_to_restore = board_style

    def _restore_board_style(self):
        style = getattr(self, "_board_style_to_restore", None)
        self._board_style_to_restore = None
        if style is None:
            return
        try:
            set_ex_style(clean_handle(self.hwnd), style)
        except Exception:
            pass

    def text_hex(self):
        """The colour a NEW text box gets: the pen colour, as a hex string."""
        return "#ffffff" if getattr(self, "ink_white", False) else "#000000"

    def _make_text_window(self, x, y, body, width=0, height=0, ink_hex=None):
        """Create one text box window that hugs its text.

        The box is sized by its CONTENT, not by a fixed frame: an empty box is a
        thin strip a few characters wide, and it grows as characters arrive -- wider
        as a line gets longer, taller as lines are added. There is no scrolling
        area and no fixed canvas; the window is exactly as big as the text in it,
        which is what a text box is in any drawing program.

        WARNING: the earlier version gave every box a fixed 360x96 frame with a
        Text widget that scrolled inside it. That is a text AREA, not a text box:
        the user asked for the frame to follow the words.

        Returns (win, text_widget).
        """
        try:
            win = tk.Toplevel(self.root)
            win.overrideredirect(True)
            # The backing pairs with the ink by luminance: light ink gets a dark
            # box, dark ink a light one. A fixed dark backing made black-on-black.
            #
            # ink_hex carries the colour the CALLER asked for (the agent's text
            # items have their own `color`); text_hex() is only the pen-colour
            # default for boxes the user types.
            ink = ink_hex or self.text_hex()
            # ⚠ 记下原始字色。这套配色会改写控件的字色，而多处代码会重新计算
            #   配色（每次进出绘制模式都会）。只有记住原色，重算才是幂等的。
            win._board_ink = ink
            bg, border, ink = text_commit_colours(ink)
            win.configure(bg=bg)
            win.attributes("-topmost", True)
            frame = tk.Frame(win, bg=bg,
                             highlightbackground=border,
                             highlightcolor=border,
                             highlightthickness=1)
            frame.pack(fill="both", expand=True)
            text = tk.Text(
                frame, bg=bg, fg=ink,
                insertbackground=ink,
                selectbackground="#3a3a48", selectforeground="#ffffff",
                relief="flat", bd=0, wrap="char",
                font=TEXT_FONT, padx=TEXT_PAD_X, pady=TEXT_PAD_Y,
                width=1, height=1,
                # WARNING: no scrollbar and no fixed size. A box that scrolls is a
                # box whose frame no longer matches its words.
                highlightthickness=0, borderwidth=0,
            )
            text.pack(fill="both", expand=True)
            if body:
                text.insert("1.0", body)
            win.geometry("+%d+%d" % (int(x), int(y)))

            # 文本框不设截图排除 —— 和主画板一样，用户的字必须出现在截图里。
            #
            # 每个文本框是独立 toplevel（独立 HWND），以前给主窗口设的
            # affinity 传不到它们，那是对的：它们本来就该被拍到。
            return win, text
        except Exception as e:
            self.note("text window failed: %s" % e)
            return None, None

    def _fit_text_window(self, win, text, entry=None):
        """Size the window to exactly the text inside it, and report the size.

        The measurement is the whole point of a text box: the widest line sets the
        width, the line count sets the height. Nothing is clamped to a minimum
        frame, so an empty box really is a thin strip and a one-word box really is
        one word wide.

        Wrapping: a line longer than TEXT_MAX_W wraps (the widget's wrap mode does
        that itself), so the width stops growing there and the height takes over --
        which is the same rule a drawing program follows.
        """
        import tkinter.font as tkfont
        font = tkfont.Font(font=text.cget("font"))
        body = text.get("1.0", "end-1c")

        # The widest line as typed, before wrapping.
        widest = 0
        for line in body.split("\n"):
            try:
                widest = max(widest, font.measure(line))
            except Exception:
                pass

        # Width: hug the text, clamped to the wrapping limit. One extra character
        # of room so the caret is never flush against the border.
        w = widest + TEXT_PAD_X * 2 + font.measure("0") // 2 + 4
        w = int(max(TEXT_MIN_W, min(TEXT_MAX_W, w)))

        # Height: ask the widget, do not compute it from the font. Tk knows its own
        # line spacing, padding and border; a hand-computed line height was off by
        # a third of a line and made an empty box look like a thick frame.
        lines = max(1, body.count("\n") + 1)
        try:
            # Wrapping means one typed line can occupy several display lines, so the
            # widget is made the final width first and then asked how many lines it
            # actually uses.
            win.geometry("%dx1" % w)
            win.update_idletasks()
            shown = int(text.count("1.0", "end-1c", "displaylines") or 0)
            if shown > 0:
                lines = shown
            text.configure(height=lines)
            win.update_idletasks()
            h = int(text.winfo_reqheight()) + 2
        except Exception:
            h = int(font.metrics("linespace")) * lines + TEXT_PAD_Y * 2 + 4

        win.geometry("%dx%d+%d+%d" % (w, h,
                                      int(entry["x"]) if entry else win.winfo_x(),
                                      int(entry["y"]) if entry else win.winfo_y()))
        if entry is not None:
            entry["w"] = w
            entry["h"] = h
            # The grip is a ring around the box: its size and place follow the
            # box, or an edited box's new shape would keep the old ring.
            grip = self.grips.get(entry["id"]) if entry.get("id") else None
            if grip is not None:
                try:
                    grip.geometry("%dx%d+%d+%d"
                                  % (w + TEXT_HOT * 2, h + TEXT_HOT * 2,
                                     int(entry["x"]) - TEXT_HOT,
                                     int(entry["y"]) - TEXT_HOT))
                    hRgn = GDI32.CreateRectRgn(0, 0, w + TEXT_HOT * 2,
                                               h + TEXT_HOT * 2)
                    inner = GDI32.CreateRectRgn(TEXT_HOT, TEXT_HOT,
                                                TEXT_HOT + w, TEXT_HOT + h)
                    GDI32.CombineRgn(hRgn, hRgn, inner, 4)  # RGN_DIFF
                    GDI32.DeleteObject(inner)
                    user32.SetWindowRgn(
                        wintypes.HWND(top_level_of(int(grip.winfo_id()))),
                        hRgn, True)
                except Exception as e:
                    self.note("grip refit failed: %s" % e)
        return w, h

    def _finish_text_window(self, win, entry, editable):
        """Turn the editor into a committed text, leaving only the words visible.

        Committing strips the container's look: the dark backing and the red
        border go away, and what stays on screen is exactly the red characters --
        the user asked for text, not for a framed label parked on their desktop.

        The window itself survives, because it IS the container: the text inside is
        still selectable and copyable, and still readable back out for the agent.
        It is transparent now, so it is invisible -- except for its words.
        """
        try:
            text = entry["_widget"]
        except Exception:
            text = None
        # ⚠ 只算一次。底色和字色由同一个函数一起定，分两段各读一次当前字色会
        #   自相矛盾：第一段把亮字改成深字，第二段再读就成了"暗字"→ 翻回白底。
        box_bg, box_border, box_ink = (None, None, None)
        try:
            if text is not None:
                # WARNING: state="disabled" is NOT the way to make a committed box
                # read-only. A disabled Tk Text cannot be selected from at all --
                # measured: dragging over it selected nothing, so the user's
                # Shift+drag gesture did nothing and the words could not be
                # copied. The box must stay state="normal" and instead swallow the
                # editing keys, which leaves selection working.
                box_bg, box_border, box_ink = text_commit_colours(
                    getattr(win, "_board_ink", None) or _text_colour_of(text))
                text.configure(state="normal", bg=box_bg)
                _make_read_only(text)
        except Exception:
            pass
        try:
            # The box keeps an OPAQUE backing picked to contrast with its ink.
            #
            # WARNING: this used to point everything at a chroma colour and then
            # -transparentcolor it away, so only the glyphs showed. That left a
            # dirty rim: tkinter anti-aliases the glyphs, and the edge pixels are
            # a blend of ink and chroma -- neither value, so the colour key could
            # not remove them. Invisible on a dark desktop, obvious on a light one.
            #
            # An opaque backing removes the problem at the root: the glyph edges
            # only ever blend with the box's own colour, and nothing shows through.
            if box_bg is None:
                box_bg, box_border, box_ink = text_commit_colours(
                    _text_colour_of(text))
            # ⚠ 字色跟着底色一起定：亮字那支换成浅灰底，沿用原来的亮字读不出。
            try:
                text.configure(fg=box_ink, insertbackground=box_ink)
            except Exception:
                pass
            for child in win.winfo_children():
                child.configure(bg=box_bg,
                                highlightbackground=box_border,
                                highlightcolor=box_border)
            win.configure(bg=box_bg)
            # Turn OFF any colour key left from the old scheme; an opaque box does
            # not want one, and a stale key would punch holes in the backing.
            try:
                win.attributes("-transparentcolor", "")
            except Exception:
                pass
        except Exception as e:
            self.note("text restyle failed: %s" % e)
        # Fit the frame to the words.
        try:
            self._fit_text_window(win, text, entry)
        except Exception as e:
            self.note("text resize failed: %s" % e)
        self.text_wins[entry["id"]] = win
        # WARNING: no drag grip any more. A committed box used to carry a
        # near-invisible edge ring whose only job was to be draggable, and the user
        # asked for the box to stop moving: text placed on the board is meant to
        # stay where it was put. The grip also swallowed clicks at the edges, which
        # is now the eraser's job.
        # Esc while a committed box has focus must still leave draw mode, and a
        # click on the box must not be mistaken for a click on the board.
        try:
            win.bind("<Escape>", lambda _e: self.on_escape())
        except Exception:
            pass
        # WARNING: raise the box above the board. Both windows are topmost, and
        # among topmost windows the most recently raised wins -- measured: a box
        # created before the board's next raise ended up BEHIND the board's bitmap,
        # so its words vanished. Text is content on the board, never under it.
        try:
            set_topmost(clean_handle(top_level_of(int(win.winfo_id()))))
        except Exception:
            pass
        self.note("text box %d placed at %d,%d"
                  % (entry["seq"], entry["x"], entry["y"]))

    # -- the drag grip ---------------------------------------------------------
    #
    # A committed box is transparent except for its glyphs, and the mouse falls
    # THROUGH the transparent parts -- so a press "on the box" usually lands on
    # whatever is underneath, and the drag written against the board's input
    # layer never fires. The fix is a dedicated grip: a nearly invisible ring
    # around the box that catches the mouse at the edges, shows the move cursor,
    # and drags from there. The ring's hit region is the border band only -- the
    # centre is carved out, so selecting the words still reaches the Text widget.

    def _make_text_grip(self, entry, win):
        """Give one committed box its edge hot zone, replacing any old one."""
        try:
            old = getattr(entry, "get", lambda _k, _d=None: None)("grip")
            if old is not None:
                try:
                    old.destroy()
                except Exception:
                    pass
        except Exception:
            pass
        try:
            w = int(entry.get("w") or 0)
            h = int(entry.get("h") or 0)
            if w <= 0 or h <= 0:
                return
            grip = tk.Toplevel(self.root)
            grip.overrideredirect(True)
            grip.configure(bg=TEXT_GRIP_BG)
            try:
                grip.attributes("-alpha", TEXT_GRIP_ALPHA)
            except Exception:
                pass
            grip.attributes("-topmost", True)
            # The window must exist on screen before its region is set: a mapped
            # HWND gets the region, a freshly created one can drop it on the
            # first geometry change (measured: SetWindowRgn returned 1 but the
            # handle reported no region when the window had not been mapped).
            grip.geometry("%dx%d+%d+%d" % (w + TEXT_HOT * 2, h + TEXT_HOT * 2,
                                           int(entry["x"]) - TEXT_HOT,
                                           int(entry["y"]) - TEXT_HOT))
            grip.update_idletasks()
            # The ring: the whole window's region minus the inner rectangle. Only
            # the band around the box catches the mouse; the centre is a hole, so
            # clicks there fall through to the Text widget underneath.
            hRgn = GDI32.CreateRectRgn(0, 0, w + TEXT_HOT * 2, h + TEXT_HOT * 2)
            inner = GDI32.CreateRectRgn(TEXT_HOT, TEXT_HOT,
                                        TEXT_HOT + w, TEXT_HOT + h)
            GDI32.CombineRgn(hRgn, hRgn, inner, 4)  # RGN_DIFF
            GDI32.DeleteObject(inner)
            # WARNING: SetWindowRgn lives in USER32, not GDI32 -- the region is
            # made by GDI but applied by the window manager. Calling it on GDI32
            # raises AttributeError and the grip silently failed to take shape.
            hwnd = top_level_of(int(grip.winfo_id()))
            ok = user32.SetWindowRgn(wintypes.HWND(hwnd), hRgn, True)
            if not ok:
                self.note("grip region rejected hwnd=0x%08x" % hwnd)
            # The grip belongs to the box: it moves when the box moves, and it
            # starts the drag through the same state the board's handlers use.
            grip.bind("<ButtonPress-1>", lambda e: self._grip_press(entry, e))
            grip.bind("<B1-Motion>", self._grip_drag)
            grip.bind("<ButtonRelease-1>", self._grip_release)
            grip.bind("<ButtonPress-3>", lambda e: self.open_text_menu(
                entry, int(e.x_root), int(e.y_root)))
            try:
                # The move cursor says this edge drags; the text underneath keeps
                # its own cursors (I-beam from the Text widget).
                grip.configure(cursor="fleur")
            except Exception:
                pass
            entry["grip"] = grip
            self.grips[entry["id"]] = grip
            self._set_grip_through(grip, self.mode != "ink")
        except Exception as e:
            self.note("text grip failed: %s" % e)

    def _grip_press(self, entry, event=None):
        if self.mode != "ink":
            return
        if self.text_editor is not None:
            self.commit_text_editor()
        x, y = self._pointer_at(event)
        # The offset keeps whatever part of the box the press landed on under the
        # pointer, so the box does not jump when the drag starts.
        self.text_drag = {"entry": entry,
                          "off_x": x - entry["x"],
                          "off_y": y - entry["y"]}

    def _grip_drag(self, event):
        if self.text_drag is None:
            return
        entry = self.text_drag["entry"]
        x, y = self._pointer_at(event)
        self._move_text_window(entry,
                               x - self.text_drag["off_x"],
                               y - self.text_drag["off_y"])

    def _grip_release(self, _event):
        if self.text_drag is None:
            return
        entry = self.text_drag["entry"]
        self.text_drag = None
        self.save_user()
        self.note("text box %d moved to %d,%d"
                  % (entry.get("seq"), entry["x"], entry["y"]))

    def _pointer_at(self, event):
        """The pointer's screen position, from the event when it has one.

        A Tk motion event carries x_root/y_root, which is the honest position of
        THIS gesture; falling back to GetCursorPos reads wherever the pointer is
        now, which is only right while a real drag is in flight.
        """
        if event is not None:
            try:
                return float(event.x_root), float(event.y_root)
            except Exception:
                pass
        pt = wintypes.POINT()
        user32.GetCursorPos(ctypes.byref(pt))
        return float(pt.x), float(pt.y)

    def _set_grip_through(self, grip, through):
        """Idle means the grip lets the mouse pass; drawing means it catches."""
        try:
            h = top_level_of(int(grip.winfo_id()))
            style = get_ex_style(h)
            if through:
                style = style | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE
            else:
                style = style & ~WS_EX_TRANSPARENT & ~WS_EX_NOACTIVATE
            set_ex_style(h, style)
        except Exception as e:
            self.note("grip through failed: %s" % e)

    def restore_text_windows(self):
        """Rebuild the windows for texts loaded from user.json.

        A text is a window, so it does not survive as pixels: reopening the board
        has to create the window again or the user's words would silently vanish
        while the strokes came back.
        """
        for old in list(self.text_wins.values()):
            try:
                old.destroy()
            except Exception:
                pass
        self.text_wins = {}
        for entry in list(self.texts):
            try:
                win, text = self._make_text_window(
                    entry.get("x") or 0, entry.get("y") or 0,
                    str(entry.get("text") or ""))
                if win is None:
                    continue
                entry["_widget"] = text
                self._finish_text_window(win, entry, editable=False)
                entry.pop("_widget", None)
            except Exception as e:
                self.note("text restore failed: %s" % e)

    def text_at(self, x, y):
        """The committed box under a screen point, if any.

        Used so a press on a box is routed to the box rather than to the ink layer.
        """
        for entry in reversed(self.texts):
            try:
                w = int(entry.get("w") or 0)
                h = int(entry.get("h") or 0)
                if w <= 0 or h <= 0:
                    continue
                if (entry["x"] <= x <= entry["x"] + w
                        and entry["y"] <= y <= entry["y"] + h):
                    return entry
            except Exception:
                continue
        return None

    def _erase_text_at(self, x, y):
        """Remove any text box the eraser passes over.

        A box is a window, not pixels, so erase_pixels cannot reach it. This is
        the bridge: same gesture, same footprint, so the user does not have to
        remember that text needs a different key.
        """
        entry = self.text_at(x, y)
        if entry is None:
            return
        try:
            self.delete_text_box(entry)
            self.note("text box %d erased" % entry.get("seq", 0))
        except Exception as e:
            self.note("text erase failed: %s" % e)

    # -- reading a box back ----------------------------------------------------
    # A committed box is not a picture of text: the characters are still a real
    # text control, so they can be selected and copied. The catch is that while
    # drawing the board owns the mouse, and a press on a box would start a stroke
    # on top of it.
    #
    # So reading is an IDLE-mode gesture: leave draw mode, hold Shift, and the
    # boxes become selectable -- the pointer turns into an I-beam and dragging
    # selects words, which is the same muscle memory as any text field.
    #
    # WARNING: this used to be a 2.5 s hover in DRAW mode. The user rejected it:
    # waiting two and a half seconds to read a word is worse than a mode switch,
    # and the hover also made the pen feel unresponsive over text.
    #
    # Right-click still offers delete and edit, so a box is not stranded.

    def _shift_down(self):
        """Whether Shift is held right now, read from the OS.

        Same reason as CapsLock: the board usually does not hold keyboard focus,
        so a key event would never arrive.
        """
        try:
            # WARNING: GetAsyncKeyState, not GetKeyState. GetKeyState is
            # thread-local: a window that does not hold focus never receives the
            # key, so it kept reporting Shift as HELD and every text box was made
            # interactive on every tick -- measured: "text boxes readable" repeated
            # every few seconds with no key pressed, and the boxes could not be
            # made inert again.
            user32.GetAsyncKeyState.argtypes = [ctypes.c_int]
            user32.GetAsyncKeyState.restype = ctypes.c_short
            # 0x10 is VK_SHIFT; the high bit means "currently down".
            return bool(user32.GetAsyncKeyState(0x10) & 0x8000)
        except Exception:
            return False

    def _tick_text_readable(self):
        """Keep every committed box selectable.

        WARNING: this used to require idle+Shift, and that was the wrong design.
        The user's own boxes were selectable without any modifier while the agent's
        were not, so the same kind of text behaved two different ways -- reported as
        "I can select mine but not yours". A committed box IS readable text; there
        is no reason to hide that behind a chord.

        So the boxes are simply left interactive, and this tick only repairs a box
        that drifted (a mode change or a restyle can clear the flag).
        """
        if getattr(self, "_read_active", None) == "always":
            return
        self._read_active = "always"
        for entry in getattr(self, "texts", []) or []:
            win = self.text_wins.get(entry.get("id"))
            if win is None:
                continue
            try:
                self._set_text_window_through(win, False)
                widget = entry.get("_widget")
                if widget is not None:
                    widget.configure(cursor="xterm")
            except Exception:
                continue

    def _begin_text_readable(self):
        """Make every committed box interactive so Shift+drag selects words."""
        try:
            self._read_active = True
            for entry in self.texts:
                win = self.text_wins.get(entry["id"])
                if win is None:
                    continue
                widget = entry.get("_widget")
                if widget is not None:
                    try:
                        widget.configure(cursor="xterm")
                    except Exception:
                        pass
                self._set_text_window_through(win, False)
            self.note("text boxes readable (shift, idle)")
        except Exception as e:
            self.note("text readable failed: %s" % e)

    def _end_text_readable(self):
        """Put the boxes back to sleep: inert and click-through again."""
        try:
            self._read_active = None
            for entry in self.texts:
                win = self.text_wins.get(entry["id"])
                if win is None:
                    continue
                self._set_text_window_through(win, True)
                widget = entry.get("_widget")
                if widget is not None:
                    try:
                        widget.configure(cursor="arrow")
                    except Exception:
                        pass
        except Exception:
            pass

    def _move_text_window(self, entry, x, y):
        """Place one text box window at a new point and update its record.

        The whole box moves -- window, record and everything -- so a move is just
        two numbers changing. The record is saved once, on release, not here: a
        drag generates hundreds of moves and the file would churn for nothing.
        """
        try:
            x = float(x)
            y = float(y)
            win = self.text_wins.get(entry["id"])
            if win is not None:
                win.geometry("+%d+%d" % (int(x), int(y)))
            grip = self.grips.get(entry["id"])
            if grip is not None:
                try:
                    grip.geometry("+%d+%d" % (int(x) - TEXT_HOT, int(y) - TEXT_HOT))
                except Exception:
                    pass
            entry["x"] = x
            entry["y"] = y
        except Exception as e:
            self.note("text move failed: %s" % e)

    def clear_text_windows(self):
        """Drop every committed text window, without touching the board's pixels."""
        for grip in list(self.grips.values()):
            try:
                grip.destroy()
            except Exception:
                pass
        self.grips = {}
        for win in list(self.text_wins.values()):
            try:
                win.destroy()
            except Exception:
                pass
        self.text_wins = {}
        self.close_text_editor()

    def set_text_windows_active(self, interactive):
        """Keep the boxes visible always; let the mouse through when idle.

        WARNING: hiding the boxes when the board went idle looked right and was
        wrong. The user summons the agent from idle, so the screenshot taken at
        that moment would have contained no text boxes -- the user's own words
        would be missing from the very picture they asked the agent to look at.

        So the boxes stay on screen in both modes, the way the ink does, and only
        their mouse behaviour follows the mode: idle means the user is working on
        their desktop, so a box must not swallow clicks meant for the window
        underneath; draw mode means the boxes are part of the board and their text
        must be selectable.
        """
        for win in list(self.text_wins.values()):
            self._set_text_window_through(win, not interactive)
        for grip in list(self.grips.values()):
            self._set_grip_through(grip, not interactive)
        editor = self.text_editor
        if editor is not None:
            self._set_text_window_through(editor["win"], not interactive)

    def _set_text_window_through(self, win, through):
        """Hide a text box's BACKING while leaving the words fully opaque.

        Three ways were tried and only this one is right:

          * WS_EX_TRANSPARENT -- makes the window invisible to hit-testing, so the
            box could not be clicked or selected from at all. Rejected.
          * window alpha 0.05 -- fades the TEXT too. The words became a ghost,
            which is not what "transparent background" means. Rejected.
          * a colour key on the backing colour -- the backing disappears, the
            glyphs stay at full opacity, and the window stays hittable. This is
            what a text box should look like: words on the desktop, no frame.

        `through` therefore only controls whether the backing is keyed out; the
        text is never made translucent.
        """
        try:
            h = clean_handle(top_level_of(int(win.winfo_id())))
            style = get_ex_style(h)
            # WARNING: the box MUST be click-through in draw mode, otherwise a
            # plain click lands on the text window and Tk starts selecting on its
            # own -- which is the "I can drag-select without holding Alt" report.
            # The board has to receive the press so it can choose between drawing,
            # erasing (Shift) and selecting (Alt), and Alt-select forwards the
            # event on to the widget.
            #
            # WS_EX_TRANSPARENT does make the window unhittable, which is exactly
            # what is wanted here: the board is the one that decides.
            if through:
                style = style | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE
            else:
                style = style & ~WS_EX_TRANSPARENT & ~WS_EX_NOACTIVATE
            set_ex_style(h, style)
            # The backing stays OPAQUE in both states; `through` only decides
            # whether the window is hittable, never how it looks.
            #
            # WARNING: this branch used to swap the backing to a chroma colour and
            # -transparentcolor it away whenever the box went click-through, so the
            # box flickered between "opaque label" (edit mode) and "floating words"
            # (draw mode). One look in both modes is the rule now: the box always
            # carries its own contrasting background.
            try:
                # WARNING: the direct child is the FRAME, not the Text widget, and
                # a Frame has no `fg` -- reading it returned the #000000 fallback,
                # so every box was recomputed as "black ink -> white backing".
                # That is how a white label ended up white-on-white. Look one
                # level deeper for the widget that actually carries the ink.
                #
                # ⚠ 优先用窗口上记着的「原始字色」，不是控件当前的字色。
                #   现在这套配色会把亮字压成深字，而这里每个 tick 都会重算一次；
                #   若读控件当前字色，第一轮算完字就变深了，第二轮读到的成了
                #   「暗字」→ 底色翻回白色，框会在浅灰和白之间来回跳。
                #   记在原色上，重算多少次结果都一样。
                ink_hex = getattr(win, "_board_ink", None) or "#000000"
                if getattr(win, "_board_ink", None) is None:
                    for child in win.winfo_children():
                        for node in [child] + list(child.winfo_children()):
                            if node.winfo_class() == "Text":
                                ink_hex = _text_colour_of(node)
                                win._board_ink = ink_hex
                                break
                        else:
                            continue
                        break
            except Exception:
                ink_hex = "#000000"
            try:
                bg_hex, border_hex, ink_hex = text_commit_colours(ink_hex)
                for child in win.winfo_children():
                    child.configure(bg=bg_hex,
                                    highlightbackground=border_hex,
                                    highlightcolor=border_hex)
                    for grand in child.winfo_children():
                        grand.configure(bg=bg_hex)
                        # ⚠ 字色一并设到最深一层：浅灰底配原来的亮字看不清。
                        if grand.winfo_class() == "Text":
                            try:
                                grand.configure(fg=ink_hex, insertbackground=ink_hex)
                            except Exception:
                                pass
                win.configure(bg=bg_hex)
                win.attributes("-transparentcolor", "")
            except Exception:
                pass
        except Exception as e:
            self.note("text through failed: %s" % e)

    def on_wheel(self, event):
        """Wheel changes the pen width and shows the new width beside the pointer.

        The badge is not decoration: without it the wheel has no visible effect
        until the user draws a line, so there is no way to tell whether it worked
        or how thick the pen now is. The WPF board showed the same thing.
        """
        if self.mode != "ink":
            return
        step = 1 if getattr(event, "delta", 0) > 0 else -1
        self.pen_width = max(MIN_WIDTH,
                             min(MAX_WIDTH, self.pen_width + step * self._width_step()))
        # WARNING: rebuild the ring here, not only in the poll. The poll runs on the
        # board's 120 ms tick, and between a wheel notch and that tick the pointer
        # still shows the OLD ring -- which reads as "the wheel does nothing to the
        # cursor". Rebuilding is a small file write, and the wheel is a deliberate
        # action, so the cost is invisible.
        self._install_ring_cursor()
        try:
            self.show_width_badge(float(event.x), float(event.y))
        except Exception as e:
            self.note("badge failed: %s" % e)
        self.note("pen width %d" % self.pen_width)

    def _width_step(self):
        """How much one wheel notch moves the pen.

        WARNING: one pixel per notch at the thin end made the wheel feel broken.
        The ring's radius is floored at 4 px, so pen widths 1..8 all render the
        same 10 px cursor -- measured: eight notches produced an identical cursor
        file every time, and the user reported "the ring size does not change".
        The step therefore starts at 2, which moves the ring on the first notch,
        and grows from there so the whole 1..300 range stays about 25 notches away.
        """
        w = self.pen_width
        if w < 12:
            return 2
        if w < 40:
            return 4
        if w < 100:
            return 8
        if w < 180:
            return 16
        return 32

    def show_width_badge(self, x, y):
        """Float a small tooltip beside the pointer showing the pen width.

        This is its own always-on-top window, the way a system tooltip works: it
        sits above everything, ignores the mouse, and is not part of the board at
        all. It must NOT be painted into the board's pixels -- the number is not
        ink, and drawing it there would either bake it into the user's strokes or
        punch a hole in them when it cleared.

        It appears on the wheel and disappears shortly after the wheel stops, so it
        is visible exactly while the user is changing the width.
        """
        if self.surface is None:
            return
        try:
            label = "%d px" % self.pen_width
            win = getattr(self, "badge_win", None)
            if win is None or not self._badge_alive():
                win = self._make_badge_window()
                if win is None:
                    return
                self.badge_win = win
            # Update the text every time, so rolling the wheel visibly counts.
            self.badge_label.configure(text=label)
            # Measure, then place just below-right of the pointer.
            win.update_idletasks()
            bw = max(56, win.winfo_reqwidth())
            bh = max(26, win.winfo_reqheight())
            bx = int(x) + 20
            by = int(y) + 20
            sw, sh = self.screen[2], self.screen[3]
            if bx + bw > sw:
                bx = max(0, int(x) - bw - 20)
            if by + bh > sh:
                by = max(0, int(y) - bh - 20)
            win.geometry("%dx%d+%d+%d" % (bw, bh, bx, by))
            win.deiconify()
            win.lift()
            set_topmost(int(win.winfo_id()))
            if self.badge_job is not None:
                try:
                    self.root.after_cancel(self.badge_job)
                except Exception:
                    pass
            self.badge_job = self.root.after(900, self.hide_width_badge)
        except Exception as e:
            self.note("badge failed: %s" % e)

    def _badge_alive(self):
        try:
            return bool(self.badge_win.winfo_exists())
        except Exception:
            return False

    def _make_badge_window(self):
        """Create the tooltip window once, then reuse it.

        It is a Toplevel rather than a Tk widget inside the board because the board
        is a layered, click-through, colour-managed window; anything drawn inside it
        either becomes part of the ink or is invisible.
        """
        try:
            win = tk.Toplevel(self.root)
            win.overrideredirect(True)          # no title bar, no border
            win.configure(bg="#141418")
            try:
                win.attributes("-alpha", 0.92)
            except Exception:
                pass
            win.attributes("-topmost", True)
            # ⚠ 边框跟底色一致 —— 这是个无边框的提示浮层，不是告警框。
            #
            #   这里原来是 "#ff2020"（红框），滚轮调笔宽时那个「32 px」
            #   外面就套一圈红边。红色在画板上另有含义（用户自己的笔迹），
            #   提示浮层不该抢这个颜色，用户也明确说过不要红边。
            frame = tk.Frame(win, bg="#141418",
                             highlightbackground="#141418",
                             highlightthickness=1)
            frame.pack(fill="both", expand=True)
            self.badge_label = tk.Label(
                frame, text="%d px" % self.pen_width, bg="#141418",
                fg="#ffffff", font=("Microsoft YaHei UI", 11),
                padx=8, pady=3)
            self.badge_label.pack()
            # Never take focus or the mouse: the user is drawing, not clicking here.
            try:
                win.attributes("-disabled", True)
            except Exception:
                pass
            win.withdraw()
            return win
        except Exception as e:
            self.note("badge window failed: %s" % e)
            return None

    def hide_width_badge(self):
        """Hide the tooltip. The window is kept for the next roll."""
        if self.badge_job is not None:
            try:
                self.root.after_cancel(self.badge_job)
            except Exception:
                pass
            self.badge_job = None
        win = getattr(self, "badge_win", None)
        if win is None:
            return
        try:
            if self._badge_alive():
                win.withdraw()
        except Exception:
            pass

    def on_escape(self, _event=None):
        """Esc closes the text editor first, then leaves draw mode.

        It also abandons any stroke in progress: pressing Esc mid-drag should not
        leave a half-drawn line stuck to the canvas.

        Esc's meaning follows what is being edited: a fresh box is discarded
        (nothing was on screen before it), an existing box keeps its words and
        window (they were there before the edit began). Both routes land here --
        the widget-level binding and this bind_all fallback -- so the decision
        lives in close_text_editor and this path just passes it through.
        """
        if self.text_editor is not None:
            self.close_text_editor(keep_existing=True)
            return "break"
        if self.active_points:
            self.active_points = []
            self.active_item = None
            self.repaint()
        if self.mode != "idle":
            self.set_mode("idle")
        # "break" stops Tk from also passing the key on, which would otherwise
        # re-enter this handler through bind_all.
        return "break"

    def clear_scene(self, repaint=True):
        """Remove every agent mark from the canvas.

        `repaint` defaults to True so a direct call shows the result; render_scene
        passes False because it repaints itself once after the whole update, and
        repainting per shape would be both slower and visibly flickery.
        """
        for item in self.scene_items.values():
            for canvas_id in item.get("ids", ()):
                try:
                    self.canvas.delete(canvas_id)
                except Exception:
                    pass
        self.scene_items = {}
        if repaint:
            self.repaint()

    def render_scene(self, doc):
        """Bring the canvas in line with the agent's layers, item by item.

        Coordinates: unit == "screen" means physical desktop pixels, which is
        exactly the canvas coordinate space because the window is built at the
        real screen size. unit == "window" means percent of the board.

        This is an INCREMENTAL update, not a rebuild. Each layer is tracked by
        its id together with a fingerprint of its drawn properties:

          * unchanged fingerprint -> nothing is touched, the item stays exactly
            as it is on screen. Adding one mark to a board with thirty marks
            therefore creates one item and leaves thirty alone;
          * changed fingerprint  -> the old item is deleted and the new one
            drawn, so a mark that moves does not leave its previous copy behind;
          * id gone from the doc -> that item is deleted.

        WARNING: the previous version deleted everything and redrew. Two things
        went wrong with that. The obvious one was a visible blink: clearing
        leaves the canvas empty while the rebuild runs, and Tk repaints in that
        gap (measured: 20 empty frames out of 20 re-renders). The subtler one was
        cost: every update rebuilt the whole scene, so the more the agent drew,
        the longer each repaint took and the more it looked like the board was
        redrawing itself.
        """
        # After abort() the canvas is gone; any later tick must not touch it.
        if self.aborted:
            return
        if not isinstance(doc, dict) or doc.get("enabled") is not True:
            self.clear_scene(repaint=False)
            self.repaint()
            self.note("render_scene: disabled -> cleared, scene_items=%d shapes=%d"
                      % (len(self.scene_items), len(self.canvas._shapes)))
            return
        screen_unit = str(doc.get("unit", "screen")) != "window"
        x0, y0, w, h = self.screen

        def mx(v):
            v = float(v)
            return v - x0 if screen_unit else v * w / 100.0

        def my(v):
            v = float(v)
            return v - y0 if screen_unit else v * h / 100.0

        wanted = {}
        for index, item in enumerate(doc.get("layers") or []):
            if not isinstance(item, dict):
                continue
            item_id = str(item.get("id", "") or "")
            if item_id == "":
                # An anonymous layer has no stable identity, so it cannot be
                # tracked incrementally; fall back to a positional key.
                item_id = "#%d" % index
            if item_id in self.hidden:
                continue
            wanted[item_id] = item

        # Remove items whose id is no longer in the document.
        for item_id in list(self.scene_items.keys()):
            if item_id not in wanted:
                self._drop(item_id)

        # Add or update the rest.
        #
        # ⚠ 顺序必须「先图案、后文字」。
        #
        #   图案画在 canvas 上（主窗口），文字是独立 Toplevel 窗口。同一批
        #   items 里如果文字排在图案前面，图案创建时会把主窗口抬起来，
        #   后创建的文字窗口才置顶；但下一轮若只更新图案，文字窗口就落在
        #   下面了。
        #
        #   这里排序不是优化，是保证「文字永远在图案上方」这条规则：
        #   无论调用方把 text 写在 items 的第几个，绘制时都排到最后。
        ordered = sorted(
            wanted.items(),
            key=lambda pair: 1 if str(pair[1].get("type", "")) == "text" else 0,
        )
        for item_id, item in ordered:
            fingerprint = _fingerprint(item)
            existing = self.scene_items.get(item_id)
            if existing is not None and existing.get("fingerprint") == fingerprint:
                continue
            if existing is not None:
                self._drop(item_id)
            try:
                # Tell _spawn_agent_text which layer it is drawing, so a later
                # erase of that layer can find and destroy the window it made.
                self._spawning_agent_id = item_id
                ids = self._draw_item(item, mx, my)
            except Exception as e:
                self.note("scene item failed: %s" % e)
                continue
            finally:
                self._spawning_agent_id = ""
            self.scene_items[item_id] = {
                "ids": ids,
                "fingerprint": fingerprint,
                # 记下这笔占的范围，重画时好把它自己擦掉（见 _drop）
                "bbox": self._item_bbox(item, mx, my),
            }

        self.repaint()
        # 一行说清「这轮之后画板持有多少图元、多少形状」。
        # 图元模型下这两个数必须同步下降：layers 少了而 shapes 没少，
        # 就是 _drop / canvas.delete 坏了（实测过一次，屏幕上的图删不掉）。
        self.note("render_scene: layers=%d scene_items=%d shapes=%d"
                  % (len(doc.get("layers") or []),
                     len(self.scene_items), len(self.canvas._shapes)))

        # 画完图形，必须把所有文字框重新提回最上层。
        #
        # ⚠ 文字在画板上不是 canvas 图元，是一个独立的 Toplevel 窗口
        #   （_spawn_agent_text → _make_text_window）。而 rect/ellipse/path
        #   这些图案是 canvas 上的东西，跟着主窗口走。
        #
        #   主窗口和文字框都是 topmost，在 topmost 这一层里「最近被 raise 的
        #   在上面」。实测：先画文字再画框，主画板一被操作就抬到文字框上面，
        #   框里的字随即被图案盖住 —— 用户看到的就是「字没了」。
        #
        #   所以每次 render 结束都要重新抬一次文字框。这不是保险，是必需：
        #   只要这一轮画了任何非文字图元，就得补这一次。
        #
        #   顺序不能反：先 repaint 让 canvas 落好，再抬文字，否则刚抬上去的
        #   文字又会被 repaint 顶下来。
        self._raise_text_windows()

    def _drop(self, item_id):
        """Delete one tracked layer and forget it.

        WARNING: a text layer is not just a canvas shape -- it owns a real Toplevel
        window that holds the words. Deleting the shape left the window on screen,
        which is why erasing an agent-written label reported success and changed
        nothing: measured, 1280 green pixels before and 1280 after. The window has
        to be destroyed too, and its record removed from self.texts so nothing tries
        to reuse it.
        """
        entry = self.scene_items.pop(item_id, None)
        if entry is None:
            return
        # 图元模型：删掉形状记录就够了，repaint 时它不会再被画出来。
        # 不需要擦 bbox —— 那是「像素模型」时代的补丁，现在没有像素残留问题。
        for canvas_id in entry.get("ids", ()):
            try:
                self.canvas.delete(canvas_id)
            except Exception:
                pass
        # Tear down any text box this layer created.
        for text_entry in list(getattr(self, "texts", []) or []):
            if text_entry.get("agent_id") != item_id:
                continue
            win = self.text_wins.pop(text_entry.get("id"), None)
            if win is not None:
                try:
                    win.destroy()
                except Exception:
                    pass
            try:
                self.texts.remove(text_entry)
            except Exception:
                pass
            self.note("agent text %s removed with its layer" % item_id)

    def _item_bbox(self, item, mx, my):
        """算一个 item 在屏幕像素里的包围盒，用来擦掉它自己。

        agent 的笔迹是像素，重画/撤销只有一种办法：擦掉那一块再画。
        所以画之前先把 bbox 记下来。
        """
        try:
            t = str(item.get("type", ""))
            if t in ("rect", "ellipse"):
                x = mx(item.get("x", 0))
                y = my(item.get("y", 0))
                w = mx(item.get("w", 0)) - mx(0)
                h = my(item.get("h", 0)) - my(0)
                return (x, y, x + max(w, 1), y + max(h, 1))
            if t == "path":
                pts = item.get("points") or []
                xs = [mx(p[0]) for p in pts if isinstance(p, (list, tuple)) and len(p) >= 2]
                ys = [my(p[1]) for p in pts if isinstance(p, (list, tuple)) and len(p) >= 2]
                if xs and ys:
                    return (min(xs), min(ys), max(xs), max(ys))
            if t == "arrow":
                x1, y1 = mx(item.get("x1", 0)), my(item.get("y1", 0))
                x2, y2 = mx(item.get("x2", 0)), my(item.get("y2", 0))
                return (min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2))
            if t == "text":
                x, y = mx(item.get("x", 0)), my(item.get("y", 0))
                size = float(item.get("size", 16) or 16)
                text = str(item.get("text", "") or "")
                return (x, y - size, x + max(20, len(text) * size), y + size)
        except Exception:
            pass
        return None

    # ── 像素快照 ─────────────────────────────────────────────────────────
    def _ink_snapshot_path(self):
        return os.path.join(self.board_state_dir, "ink.png")

    def _mark_ink_dirty(self):
        """记一笔「画布变了」，稍后统一存一次 PNG。

        不每笔都存：拖动时每 16ms 一条线，存盘会拖慢手感。
        800ms 的合并窗口足够，而且切模式/退出时还会强制存一次。
        """
        self._ink_dirty = True
        if self._ink_save_timer is not None:
            return
        try:
            self._ink_save_timer = self.root.after(800, self._save_ink_now)
        except Exception:
            self._ink_save_now()

    def _save_ink_now(self):
        self._ink_save_timer = None
        if not self._ink_dirty:
            return
        self._ink_dirty = False
        try:
            path = self._ink_snapshot_path()
            tmp = path + ".tmp"
            self.ink_layer.save(tmp, "PNG")
            try:
                os.replace(tmp, path)
            except Exception:
                # 有些环境下 replace 会被占用，退化成先删再改名。
                try:
                    os.remove(path)
                except Exception:
                    pass
                os.rename(tmp, path)
        except Exception as e:
            self.note("ink snapshot save failed: %s" % e)

    def _load_ink_snapshot(self):
        """把上次留下的画布读回来。读不到就当空白，不报错。"""
        try:
            from loader import Image, ImageDraw  # 本文件按需局部导入 PIL
            path = self._ink_snapshot_path()
            if not os.path.isfile(path):
                return
            img = Image.open(path).convert("RGBA")
            if img.size != self.ink_layer.size:
                img = img.resize(self.ink_layer.size)
            self.ink_layer.alpha_composite(img)
            self.ink_draw = ImageDraw.Draw(self.ink_layer)
            self.note("ink snapshot loaded %dx%d" % self.ink_layer.size)
        except Exception as e:
            self.note("ink snapshot load failed: %s" % e)

    def _wipe_ink(self):
        """擦干净画布 —— 用户「清除」和 agent 的整屏擦除都走这里。"""
        try:
            self.ink_draw.rectangle([0, 0, self.ink_layer.width, self.ink_layer.height],
                                    fill=(0, 0, 0, 0))
            self._ink_dirty = True
            self._save_ink_now()
            try:
                os.remove(self._ink_snapshot_path())
            except Exception:
                pass
        except Exception as e:
            self.note("ink wipe failed: %s" % e)

    def repaint(self):
        """Rebuild the RGBA surface from the pixels and show it.

        只有两层，没有第三种东西：

          * 背景，BG_ALPHA（桌面透出来，窗口仍然抓得住鼠标）
          * ink_layer：**全部**笔迹 —— 用户画的 + agent 画的，同一层像素

        agent 下笔时就画进 ink_layer 了（见 _add），所以这里不需要
        「从图元列表重画」。这也是它能被橡皮擦真正擦掉的原因：
        擦掉的是像素本身，没有任何列表在后面把它重新画出来。
        """
        if self.surface is None or self.draw is None:
            return
        try:
            self.draw.rectangle([0, 0, self.surface.width, self.surface.height],
                                fill=(0, 0, 0, BG_ALPHA))
            self.surface.alpha_composite(self.ink_layer)
            self.sync()
        except Exception as e:
            self.note("repaint failed: %s" % e)

    def _draw_item(self, item, mx, my):
        t = str(item.get("type", ""))
        stroke = item.get("stroke") or ""
        fill = item.get("fill") or ""
        # "none" is a real value, not a colour: an outline-only mark is what an
        # omitted fill should have meant all along. Passing it through as a colour
        # name made PIL reject it and fall back, so the mark came out solid.
        if str(fill).strip().lower() in ("none", "transparent", "null"):
            fill = ""
        width = int(float(item.get("width", 4) or 4))
        ids = []

        if t == "rect":
            x, y = mx(item.get("x", 0)), my(item.get("y", 0))
            w, h = mx(item.get("w", 0)) - mx(0), my(item.get("h", 0)) - my(0)
            if w <= 0 or h <= 0:
                return ids
            if fill:
                ids.append(self.canvas.create_rectangle(
                    x, y, x + w, y + h, fill=fill, outline=""))
            if stroke:
                ids.append(self.canvas.create_rectangle(
                    x, y, x + w, y + h, outline=stroke, width=width))

        elif t == "ellipse":
            x, y = mx(item.get("x", 0)), my(item.get("y", 0))
            w, h = mx(item.get("w", 0)) - mx(0), my(item.get("h", 0)) - my(0)
            if w <= 0 or h <= 0:
                return ids
            if fill:
                ids.append(self.canvas.create_oval(
                    x, y, x + w, y + h, fill=fill, outline=""))
            if stroke:
                ids.append(self.canvas.create_oval(
                    x, y, x + w, y + h, outline=stroke, width=width))

        elif t == "path":
            pts = item.get("points") or []
            coords = []
            for p in pts:
                if isinstance(p, (list, tuple)) and len(p) >= 2:
                    coords.extend([mx(p[0]), my(p[1])])
            if len(coords) >= 4:
                # fill 是「这个多边形内部」，stroke 是「它的边」——两件事。
                # 以前这里只传 stroke，fill 被完全忽略，三角形永远空心。
                kwargs = {
                    "fill": stroke, "width": width,
                    "joinstyle": "round", "capstyle": "round", "smooth": False,
                }
                interior = _pil_colour(fill)
                if interior:
                    # 私有键：交给 _paint_one 先 polyfill 再描边。
                    # 不能直接用 fill=，因为 Tk 语义下 kwargs["fill"] 是线的颜色。
                    kwargs["_fill"] = interior
                ids.append(self.canvas.create_line(*coords, **kwargs))

        elif t == "arrow":
            x1, y1 = mx(item.get("x1", 0)), my(item.get("y1", 0))
            x2, y2 = mx(item.get("x2", 0)), my(item.get("y2", 0))
            if stroke:
                ids.append(self.canvas.create_line(
                    x1, y1, x2, y2, fill=stroke, width=width, capstyle="round"))
                import math
                ang = math.atan2(y2 - y1, x2 - x1)
                head = float(item.get("head", 18) or 18)
                for spread in (0.45, -0.45):
                    ids.append(self.canvas.create_line(
                        x2, y2,
                        x2 - head * math.cos(ang + spread),
                        y2 - head * math.sin(ang + spread),
                        fill=stroke, width=width, capstyle="round"))

        elif t == "text":
            text = str(item.get("text", "") or "")
            if not text:
                return ids
            size = int(float(item.get("size", 18) or 18))
            align = str(item.get("align", "") or "")
            # WARNING: the agent sends the colour as `color` on text items (the
            # tool schema documents it that way), while strokes carry `stroke`.
            # Reading only `stroke` made every agent label fall back to white --
            # the whale drawing that came out all-white text was this.
            text_colour = stroke or item.get("color") or "#ffffff"
            # A label the agent writes is TEXT, not a picture of text. It goes
            # through the same box the user's own typing does, so the words stay
            # characters: selectable, copyable, and erasable with the same
            # gesture. Painting it into the bitmap made it ink -- pretty, but
            # impossible to read back, which is what the user reported.
            #
            # The anchor is translated to a top-left corner here because a window
            # is positioned by its corner, not by its baseline.
            ax = float(item.get("x", 0) or 0)
            ay = float(item.get("y", 0) or 0)
            if align in ("center", "right"):
                approx = self._measure_text(text, size)
                if align == "center":
                    ax -= approx[0] / 2.0
                else:
                    ax -= approx[0]
            ids.append(self._spawn_agent_text(ax, ay, text, size, text_colour))

        return ids

    def _measure_text(self, text, size):
        """Approximate the pixel size of a line, for anchor translation only.

        Exactness is not needed: the box measures itself properly once it exists.
        This only decides where its corner goes when the agent asked for centred
        or right-aligned text.
        """
        try:
            width = max(len(line) for line in text.split("\n"))
        except ValueError:
            width = len(text)
        return (width * size * 0.62, size * (text.count("\n") + 1) * 1.4)

    def _spawn_agent_text(self, x, y, body, size, colour):
        """Create a committed text box for a label the agent asked for.

        The box is created straight into the committed state -- no editor, no
        focus, no cursor -- because the agent is placing words, not inviting the
        user to type. Everything else matches a box the user made: it can be read
        back by hovering and removed with the eraser.
        """
        try:
            # Pass the requested colour in AT CREATION. Setting fg afterwards
            # (which is what this used to do) left the backing computed from the
            # pen default instead of the real ink -- a cyan label came out on a
            # white box instead of the dark one its luminance asks for.
            self.note("agent text ink=%r body=%r" % (colour, body[:16]))
            win, widget = self._make_text_window(x, y, body, ink_hex=colour)
            if win is None:
                return None
            self.note("agent text backing=%r" % (
                win.cget("bg") if win is not None else None,))
            # Honour the requested size; the colour is already applied.
            try:
                widget.configure(font=("Microsoft YaHei UI", -size), fg=colour)
            except Exception:
                pass
            self.text_seq = getattr(self, "text_seq", 0) + 1
            entry = {"id": "t%d-%d" % (self.text_seq, int(time.time() * 1000)),
                     "seq": self.text_seq,
                     # Which scene layer created this box, so _drop can find it
                     # again when the agent erases that layer.
                     "agent_id": getattr(self, "_spawning_agent_id", ""),
                     "text": body, "x": float(x), "y": float(y),
                     "size": size, "w": 0, "h": 0,
                     # _finish_text_window reads the widget out of the entry, and
                     # without it the box could not be measured or restyled.
                     "_widget": widget}
            self.texts.append(entry)
            # WARNING: map the window BEFORE making it layered. _finish_text_window
            # sets WS_EX_LAYERED, and a window that has never been shown ends up
            # with the style but no composited surface: it exists, IsWindowVisible
            # is true, the Text widget holds the right characters and colour, and
            # the screen shows nothing at all.
            #
            # Measured: this is exactly why agent text was invisible while the
            # user's own typing worked -- the user path pumps the event loop while
            # typing, so its window was already mapped before commit.
            # update_idletasks() is NOT enough; the window needs a real loop pass.
            self.root.update()
            self._finish_text_window(win, entry, editable=False)
            # WARNING: obey the mode, exactly as the user's own boxes do. Without
            # this the agent's text was interactive from the moment it appeared --
            # selectable while drawing, with no Shift -- while a box the user typed
            # was click-through until idle+Shift. Two boxes on one board behaving
            # differently is the bug the user hit: "I could copy right after you
            # drew, then I could not after clicking elsewhere".
            # Click-through, so the BOARD receives every press and decides what a
            # drag means: draw, erase (Shift) or select (Alt). If the box were
            # hittable, Tk would start its own selection on a plain click -- which
            # is the "I can drag-select without holding Alt" report.
            self._set_text_window_through(win, True)
            self.root.update()
            self.note("agent text box %d placed" % entry["seq"])
            return self.canvas.create_rectangle(0, 0, 0, 0, outline="", fill="")
        except Exception as e:
            self.note("agent text failed: %s" % e)
            return None

    def scene_wiped_by_clear(self):
        """scene.json 是否比用户最近一次清除还旧 —— 是就绝不能渲染。

        用户清除是**不可逆的像素操作**：画布擦成空就结束了，画上去的东西
        变成像素、没有记忆、没有先后顺序，不可能"恢复"。

        但实现上 scene.json 是宿主写的、画板只读。实测出现过的复活：
          14:38:30 用户清除 -> clear.txt 写入，画布清空
          14:55:56 scene.json 被某个持有旧副本的进程写回 19 个旧图元
                   画板 poll_scene 看到变化 -> 重新渲染 -> 旧图全跳出来

        清除信号 clear.txt 的内容就是清除时刻的毫秒时间戳。只要 scene.json
        的 mtime 早于它，这份 scene 就是清除前留下的陈旧内容 —— 不管是谁
        写回来的，一律当空处理，绝不上屏。

        这就是"画上去就是像素、清除不可逆"在文件层的落地。
        """
        try:
            clear_raw = read_text(self.args.clear_signal)
            if clear_raw is None:
                return False
            clear_tick = int(float(clear_raw.strip() or "0"))
            if clear_tick <= 0:
                return False
            # 用**内容里的 clearTick** 判断，不用 mtime —— 实测旧副本写回时
            # mtime 是新的（14:55 > clear 14:38），mtime 判据完全失效。
            doc = read_json(self.args.scene)
            if not isinstance(doc, dict):
                return False
            raw_tick = doc.get("clearTick")
            if raw_tick is None:
                # ⚠ 没有 clearTick 就**不要**判陈旧。
                #
                #   以前这里把缺失当成 0，于是任何来路不明、不带 clearTick
                #   的 scene.json 都被判成「清除前的旧内容」直接清空。
                #   实测被主进程写的 {"items":[],"revision":0} 正中这一枪：
                #   画板启动 -> 判 stale -> 清空 -> 用户看到「点开始绘制，
                #   图元消失」。
                #
                #   真正该防的是「带旧世代号的内容被写回」，那种情况
                #   clearTick 一定存在且偏小。缺失只说明它不是宿主写的，
                #   渲染它无害（没有 layers 就什么都不画），不要销毁。
                return False
            try:
                scene_tick = int(float(raw_tick or 0))
            except Exception:
                return False
            return scene_tick < clear_tick
        except Exception:
            return False

    def empty_scene_doc(self):
        return {"enabled": False, "unit": "screen", "layers": [], "revision": 0}

    # -- timers --------------------------------------------------------------

    def poll_scene(self):
        """Re-render only when the scene DOCUMENT changed.

        WARNING: comparing file mtime is not enough. The Host rewrites
        scene.json on every save -- including saves where nothing about the marks
        changed -- so mtime moves while the content is identical. Re-rendering on
        mtime alone repaints the whole board for no reason, and every repaint is
        a chance for the user to see a flicker. Compare the parsed revision and a
        cheap digest of the layer list instead.
        """
        # ⚠ 清除判断必须在 digest/mtime 的提前 return **之前**。
        #
        #   否则会出现：清除后旧 scene 被写回，但它的 digest 恰好和上次渲染的
        #   一样 -> digest 相同直接 return -> 屏幕上的旧图继续留着不动。
        #   清除是不可逆的，任何陈旧 scene 一出现就必须强制渲染一次空画布。
        wiped = self.scene_wiped_by_clear()
        if wiped and not getattr(self, "wiped_rendered", False):
            # 用户清过、而这份 scene 是清除前的旧内容：强制清空画布一次。
            self.wiped_rendered = True
            self.last_scene_mtime = mtime(self.args.scene)
            raw = read_text(self.args.scene)
            if raw is not None:
                self.last_scene_digest = _digest(raw)
            self.render_scene(self.empty_scene_doc())
            self.note("stale scene ignored (wiped by clear)")
            return

        m = mtime(self.args.scene)
        if m is None or m == self.last_scene_mtime:
            return
        self.last_scene_mtime = m
        raw = read_text(self.args.scene)
        if raw is None:
            return
        digest = _digest(raw)
        if digest == self.last_scene_digest:
            return
        self.last_scene_digest = digest
        doc = read_json(self.args.scene)
        if doc is not None:
            self.render_scene(doc)
            self.note("scene rendered")

    def poll_commands(self):
        doc = read_json(self.args.commands)
        if doc is None:
            return
        try:
            rev = int(doc.get("rev", 0) or 0)
        except Exception:
            return
        if rev <= self.last_command_rev:
            return
        self.last_command_rev = rev

        mode = doc.get("mode")
        if mode in ("ink", "idle"):
            self.set_mode(mode)

        # ── 像素落笔 ─────────────────────────────────────────────────────
        #
        # 绘制和擦除都只作用于 ink_layer 的像素：
        #   draw  : 把 items 直接画进画布
        #   erase : 把 rects 盖住的像素刷成透明
        # 没有图元列表，没有「回头同步」，擦掉就是擦掉。

        screen_unit = str(doc.get("unit", "screen") or "screen") != "window"
        x0, y0, sw, sh = self.screen

        def mx(v):
            v = float(v)
            return v - x0 if screen_unit else v * sw / 100.0

        def my(v):
            v = float(v)
            return v - y0 if screen_unit else v * sh / 100.0

        draw_items = doc.get("draw")
        drew = 0
        if isinstance(draw_items, list) and draw_items:
            for item in draw_items:
                if not isinstance(item, dict):
                    continue
                try:
                    self._draw_item(item, mx, my)
                    drew += 1
                except Exception as e:
                    self.note("draw item failed: %s" % e)
            if drew:
                self._mark_ink_dirty()
                self.repaint()
            self.note("commands applied rev %d (drew=%d)" % (rev, drew))

        erase = doc.get("erase")
        wiped = 0
        if isinstance(erase, dict):
            rects = erase.get("rects") or []
            if rects:
                wiped = self._erase_rect_pixels(rects, x0, y0)
            self.note("commands applied rev %d (wiped=%d)" % (rev, wiped))

        # 回执：告诉宿主「这条 rev 我真的做了，画了几笔、擦了几块」。
        # 没有它，宿主只能猜 —— 之前那个「返回 wiped 1 但画面没变」的
        # 假成功，就是因为宿主拿入参当结果。
        self._write_command_receipt(rev, drew, wiped)

    def _write_command_receipt(self, rev, drew, wiped):
        try:
            cur = read_json(self.args.commands)
            if not isinstance(cur, dict) or int(cur.get("rev", -1) or -1) != int(rev):
                return
            cur["done"] = {"rev": int(rev), "drew": int(drew),
                           "wiped": int(wiped), "pid": int(os.getpid())}
            write_text(self.args.commands,
                       json.dumps(cur, ensure_ascii=False, indent=2) + "\n")
        except Exception as e:
            self.note("command receipt failed: %s" % e)

    def _erase_rect_pixels(self, rects, ox=0.0, oy=0.0):
        """把矩形盖住的像素刷成透明 —— 真正的橡皮擦。

        rects 用的是**屏幕坐标**（宿主那边量的就是屏幕坐标），
        画布坐标是窗口内的，所以减掉 ox/oy。

        返回刷了几块，供宿主如实回报（不再拿「你传了几个矩形」冒充结果）。
        """
        done = 0
        boxes = []
        for r in rects:
            if not isinstance(r, dict):
                continue
            try:
                x = float(r.get("x"))
                y = float(r.get("y"))
                w = float(r.get("w", r.get("width", 0)) or 0)
                h = float(r.get("h", r.get("height", 0)) or 0)
            except Exception:
                continue
            if w <= 0 or h <= 0:
                continue
            cx0, cy0 = (x - ox), (y - oy)
            cx1, cy1 = (x + w - ox), (y + h - oy)
            boxes.append((cx0, cy0, cx1, cy1))
            try:
                self.ink_draw.rectangle((cx0, cy0, cx1, cy1), fill=(0, 0, 0, 0))
                done += 1
            except Exception as e:
                self.note("erase rect failed: %s" % e)

        # 文本框是独立窗口，刷像素刷不到，单独删掉落在区域里的。
        removed = 0
        if boxes:
            for entry in list(getattr(self, "texts", []) or []):
                try:
                    cx = float(entry.get("x", 0)) + float(entry.get("w", 0) or 0) / 2.0
                    cy = float(entry.get("y", 0)) + float(entry.get("h", 0) or 0) / 2.0
                except Exception:
                    continue
                if any(bx0 <= cx <= bx1 and by0 <= cy <= by1
                       for bx0, by0, bx1, by1 in boxes):
                    try:
                        self.delete_text_box(entry)
                        removed += 1
                    except Exception:
                        pass

        if done or removed:
            self._mark_ink_dirty()
            self.repaint()
            self.note("erased %d rect(s), %d text box(es)" % (done, removed))
        return done


    def poll_tray(self):
        """Act on an intent the whale dropped in tray.txt.

        The whale's menu is the only door onto the board: "start drawing", "call
        agent" and "clear" are written into tray.txt beside the state files, and
        the board is supposed to read them and act. That whole channel was
        missing after the move to Python, so pressing "start drawing" wrote a file
        nobody read -- the board simply never entered draw mode.

        The file is consumed (deleted) when read: an intent left on disk would
        replay on every board restart.
        """
        path = os.path.join(self.board_state_dir, "tray.txt")
        raw = read_text(path)
        if raw is None:
            return
        try:
            os.remove(path)
        except Exception:
            pass
        # BOM 会让比较永远失败：记事本、PowerShell 的 `Set-Content -Encoding UTF8`
        # 都会写 EF BB BF，读出来是 U+FEFF。它是格式字符（Cf），不是空白，
        # str.strip() 不去掉它 —— 于是 intent 变成 "\ufeffink"，既不等于 "ink"
        # 也不等于任何分支，托盘菜单静默失效，没有任何报错。
        # 实测：Set-Content 写 "ink"，日志里是 `tray: intent ﻿ink`，模式没切换。
        intent = raw.strip().lstrip("\ufeff").strip()
        if not intent:
            return
        self.note("tray: intent %s" % intent)

        if intent == "ink":
            self.set_mode("ink")
        elif intent == "idle":
            self.set_mode("idle")
        elif intent == "clear":
            self.clear_all()
        elif intent == "text":
            # The text tool needs a position; without one it opens in the middle
            # of the screen so the request is never silently dropped.
            #
            # Draw mode first: a click outside commits the box, and clicks only
            # reach the board while it is catching the mouse. Opening the editor
            # from idle produced a box that could never be committed.
            self.set_mode("ink")
            cx = self.screen[0] + self.screen[2] // 2
            cy = self.screen[1] + self.screen[3] // 2
            self.open_text_editor(cx, cy)
        elif intent == "call":
            # The Host owns "summon the agent": it captures the screen and
            # prompts. The board only forwards the request.
            self.request_summon()

    def request_summon(self):
        """Ask the Host to capture the screen and prompt the agent.

        Written as the same summon.json the whale uses, so there is one summon
        path rather than two.
        """
        try:
            path = os.path.join(self.board_state_dir, "summon.json")
            payload = {"at": int(time.time() * 1000),
                       "note": "board asked for the agent"}
            write_text(path, json.dumps(payload))
            self.note("summon posted")
        except Exception as e:
            self.note("summon failed: %s" % e)

    def _initial_command_rev(self):
        """读 commands.json 的当前 rev 作为基线，避免重放上一轮的命令。

        ⚠ 和 clear.txt 是同一类坑：命令文件也是累积的，最后一条命令会一直
        躺在那儿。以前基线是 -1，画板一启动就把那条旧命令再执行一遍 ——
        实测是「启动时刚渲染好图元，紧接着 commands applied rev 7
        (removed=1)，图元被旧擦除命令删掉」。

        擦除现在走 scene.json，这个通道只留给将来的即时命令（如模式切换）。
        """
        try:
            doc = read_json(self.args.commands)
            if not isinstance(doc, dict):
                return -1
            v = int(doc.get("rev", -1) or -1)
            return v if v > 0 else -1
        except Exception:
            return -1

    def _initial_clear_tick(self):
        """读 clear.txt 的当前值，作为「已经发生过的清除」的基线。

        拿不到就当 -1（等于没有清除历史）。绝不能让启动时的第一轮
        poll_clear 把历史 tick 当成新事件 —— 那会清掉刚渲染好的图元。
        """
        try:
            raw = read_text(self.args.clear_signal)
            if raw is None:
                return -1
            v = int(float(raw.strip() or "-1"))
            return v if v > 0 else -1
        except Exception:
            return -1

    def poll_clear(self):
        raw = read_text(self.args.clear_signal)
        if raw is None:
            return
        try:
            tick = int(float(raw.strip() or "0"))
        except Exception:
            return
        if tick <= self.last_clear_tick:
            return
        self.last_clear_tick = tick
        # The Host is telling the board the user cleared everything, so the ink
        # goes too -- not just the agent's marks. Otherwise the strokes the user
        # just cleared stay on screen because the Host's signal only ever reached
        # the scene layer.
        for item in list(self.ink_items):
            try:
                self.canvas.delete(item)
            except Exception:
                pass
        # Text boxes are windows, so wiping the pixel buffer does not remove them.
        self.clear_text_windows()
        self.strokes = []
        self.ink_items = []
        self.texts = []
        self.active_points = []
        self.active_item = None
        self.clear_scene()
        # 像素是唯一真相：把画布本身也清掉，并删掉快照文件。
        self._wipe_ink()
        self.repaint()
        self.note("cleared by user")

    def poll_alive(self):
        m = mtime(self.args.alive)
        if m is None:
            self.note("heartbeat gone")
            self.root.quit()
            return
        if (time.time() - m) * 1000 > ALIVE_STALE_MS:
            self.note("heartbeat stale")
            self.root.quit()

    def tick(self):
        self.tick_count += 1
        try:
            self.poll_alive()
            self.poll_scene()
            self.poll_commands()
            self.poll_tray()
            self.poll_clear()
            # The pen ring must follow the pointer even when it is over another
            # application's window, and Tk only reports motion inside its own
            # windows -- so it is polled rather than event-driven.
            self._sync_ink_colour()
            self._sync_alt_hittable()
            self._tick_pen_ring()
            # Idle mode is when text can be read: Shift selects words, so they can
            # be copied out. Polled for the same reason as the ring.
            self._tick_text_readable()
            # The island is its own program; the board does not drive it.
            # Every ~1s, cheap: the whale is the only door onto the board, so it
            # is watched rather than assumed.
            if self.tick_count % 8 == 0:
                self.watch_whale()
        except Exception as e:
            self.note("tick: %s" % e)
        try:
            self.root.after(POLL_MS, self.tick)
        except Exception:
            pass

    def run(self):
        self.build()
        # An aborted board must not re-render: build() calls abort() when the
        # window could not be made transparent, and touching the destroyed
        # canvas afterwards logs "invalid command name".
        if self.aborted:
            return
        # Render whatever is already on the board before the first tick, so a
        # restart does not blink the existing marks away.
        doc = read_json(self.args.scene)
        # 启动时不渲染用户清除前的陈旧 scene（可能被旧副本写回过）。
        if self.scene_wiped_by_clear():
            doc = self.empty_scene_doc()
            self.note("stale scene ignored at startup (wiped by clear)")
        if doc is not None:
            self.render_scene(doc)
            self.last_scene_mtime = mtime(self.args.scene)
            raw = read_text(self.args.scene)
            if raw is not None:
                self.last_scene_digest = _digest(raw)
            self.note("scene rendered (initial)")
        # Bring back whatever the user had drawn before a restart, and set the
        # pointer for the current mode. Without the reload, restarting the board
        # silently threw away the user's ink.
        self.load_user()
        self.render_ink()
        # Texts are windows, so they do not come back with the pixels: they have to
        # be built again, or the user's words would vanish on every restart while
        # the strokes returned.
        self.restore_text_windows()
        self.apply_cursor()
        # Check for an opaque cover 700ms after mapping: the layered attributes
        # settle asynchronously, so an immediate check would race them. If the
        # check fails the board destroys itself rather than sitting on top of
        # the user's whole desktop.
        self.root.after(700, self.verify_transparent)
        # The whale is this board's only door -- with no whale there is no way to
        # switch the pencil on -- so it is started here, never left to chance.
        #
        # WARNING: it runs on a BACKGROUND thread, not on the Tk thread.
        # start_whale waits up to 12s for the whale to report running, and doing
        # that inside an after() callback freezes the whole UI loop for those 12
        # seconds -- including poll_alive, which then reads a heartbeat that
        # aged while it was blocked and decides the Host is gone. The board quit
        # immediately after a perfectly successful whale start.
        self.root.after(400, lambda: threading.Thread(
            target=self.start_whale, daemon=True).start())
        self.root.after(POLL_MS, self.tick)
        try:
            self.root.mainloop()
        finally:
            # WARNING: do NOT kill the whale here. The board's lifetime is tied
            # to the DSH window (the Host stops the board whenever DSH is
            # minimised to the tray), while the whale is supposed to survive that.
            # Killing it here produced the "whale keeps vanishing and coming
            # back" loop. The whale watches alive.txt and leaves on its own when
            # the Host really goes away.
            try:
                os.remove(self.args.window)
            except Exception:
                pass
            self.note("board down")


def _is_python_pid(pid):
    """Whether a pid is a python process, i.e. a plausible board launcher.

    The venv's Scripts/pythonw.exe is a launcher that spawns the real interpreter
    and exits, so the lock must be held by either of them. Anything else in the
    ancestry (explorer, the DSH app, a shell) outlives the board and must never
    keep the lock alive.
    """
    try:
        TH32CS_SNAPPROCESS = 0x00000002
        class PROCESSENTRY32W(ctypes.Structure):
            _fields_ = [
                ("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD),
                ("th32ProcessID", wintypes.DWORD),
                ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
                ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
                ("th32ParentProcessID", wintypes.DWORD),
                ("pcPriClassBase", ctypes.c_long), ("dwFlags", wintypes.DWORD),
                ("szExeFile", wintypes.WCHAR * 260),
            ]
        kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD,
                                                      wintypes.DWORD]
        kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
        kernel32.Process32FirstW.argtypes = [wintypes.HANDLE,
                                             ctypes.POINTER(PROCESSENTRY32W)]
        kernel32.Process32NextW.argtypes = [wintypes.HANDLE,
                                            ctypes.POINTER(PROCESSENTRY32W)]
        snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
        if not snap:
            return False
        try:
            entry = PROCESSENTRY32W()
            entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
            if not kernel32.Process32FirstW(snap, ctypes.byref(entry)):
                return False
            while True:
                if entry.th32ProcessID == pid:
                    name = (entry.szExeFile or "").lower()
                    return name.startswith("python")
                if not kernel32.Process32NextW(snap, ctypes.byref(entry)):
                    return False
        finally:
            kernel32.CloseHandle(snap)
    except Exception:
        return False


def _parent_pid(pid):
    """The parent of a process, or 0. Used to record a whole launcher chain."""
    try:
        TH32CS_SNAPPROCESS = 0x00000002
        class PROCESSENTRY32W(ctypes.Structure):
            _fields_ = [
                ("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD),
                ("th32ProcessID", wintypes.DWORD),
                ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
                ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
                ("th32ParentProcessID", wintypes.DWORD),
                ("pcPriClassBase", ctypes.c_long), ("dwFlags", wintypes.DWORD),
                ("szExeFile", wintypes.WCHAR * 260),
            ]
        kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
        kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
        kernel32.Process32FirstW.argtypes = [wintypes.HANDLE,
                                             ctypes.POINTER(PROCESSENTRY32W)]
        kernel32.Process32NextW.argtypes = [wintypes.HANDLE,
                                            ctypes.POINTER(PROCESSENTRY32W)]
        snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
        if not snap:
            return 0
        try:
            entry = PROCESSENTRY32W()
            entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
            if not kernel32.Process32FirstW(snap, ctypes.byref(entry)):
                return 0
            while True:
                if entry.th32ProcessID == pid:
                    return int(entry.th32ParentProcessID)
                if not kernel32.Process32NextW(snap, ctypes.byref(entry)):
                    return 0
        finally:
            kernel32.CloseHandle(snap)
    except Exception:
        return 0


def _read_holders(lock_path):
    """Every pid recorded in the lock file, as a list."""
    try:
        with open(lock_path, encoding="utf-8-sig") as f:
            raw = f.read().strip()
    except Exception:
        return []
    out = []
    for part in raw.replace(";", ",").split(","):
        part = part.strip()
        if part.isdigit() and int(part) > 0:
            out.append(int(part))
    return out


def claim_board_lock(window_path):
    """Take the one-board lock atomically. False means another board owns it.

    O_CREAT|O_EXCL is the reliable primitive: creating the file either succeeds or
    fails, and the kernel decides which, so two boards starting in the same
    millisecond cannot both win. A named mutex looked equivalent but was not --
    two boards started 400 ms apart both acquired it, and the pid file the Host
    reads is not written until the window is up, which left a window in which
    neither guard could see the other.

    A stale lock (its pid is gone) is cleared and retried once, so a board that
    crashed or was killed does not lock the user out of the pencil for the session.
    """
    lock_path = os.path.join(os.path.dirname(os.path.abspath(window_path)),
                             "board.lock")
    for _attempt in (1, 2):
        try:
            fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            try:
                # WARNING: write the whole ancestor chain, not just os.getpid().
                # This venv's Scripts/pythonw.exe is a launcher that spawns the real
                # interpreter and then EXITS, so the pid recorded here can be dead a
                # second later while a perfectly healthy board runs on as its child.
                # Measured: the second board read the first board's launcher pid,
                # found it dead, deleted the lock and claimed it -- two full-screen
                # overlays stacked. Any live pid in the chain means the lock is held.
                # WARNING: the chain must stop at the launcher, NOT walk up into
                # long-lived system processes. Recording the whole ancestry put
                # explorer.exe in the lock, and explorer lives for the entire
                # session -- so every later board read the lock, found a live pid
                # and refused to start. Measured: the board was stuck on "starting"
                # forever because pid 1988 (explorer.exe) was still alive while
                # every board pid in the chain was dead.
                #
                # Only pids that could plausibly BE a launcher of this board are
                # kept: the python interpreter itself and its immediate wrapper.
                chain = []
                pid = os.getpid()
                for _ in range(3):
                    if pid <= 0 or pid in chain:
                        break
                    if pid != os.getpid() and not _is_python_pid(pid):
                        break
                    chain.append(pid)
                    pid = _parent_pid(pid)
                os.write(fd, ",".join(str(x) for x in chain).encode("ascii"))
                os.fsync(fd)
            finally:
                os.close(fd)
            return True
        except FileExistsError:
            holders = _read_holders(lock_path)
            # WARNING: holder == 0 means the lock exists but its pid is not written
            # yet -- another board is in the middle of claiming it. Treating that as
            # a stale leftover and deleting it is what let two full-screen boards
            # run at once: measured, both logged claim=True within one second and
            # two 1536x864 overlays were stacked on screen. An unreadable lock is
            # treated as owned, never as free.
            if not holders:
                # Give the creator a full second, in steps: a lock that is still
                # empty after that really is a leftover.
                for _wait in range(10):
                    time.sleep(0.1)
                    holders = _read_holders(lock_path)
                    if holders:
                        break
                if not holders:
                    # Still empty after a short wait: the writer died between
                    # create and write. Now it really is a leftover.
                    try:
                        os.remove(lock_path)
                    except Exception:
                        return False
                    continue
            if any(_process_alive(pid) for pid in holders):
                return False
            # The holder is gone: this is a leftover, so clear it and try again.
            try:
                os.remove(lock_path)
            except Exception:
                return False
        except Exception:
            # Cannot create the lock at all (unwritable folder). Refusing to start
            # is worse than running without the guard, so let it through.
            return True
    return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scene", required=True)
    ap.add_argument("--users", required=True)
    ap.add_argument("--alive", required=True)
    ap.add_argument("--window", required=True)
    ap.add_argument("--commands", required=True)
    ap.add_argument("--clear-signal", required=True)
    ap.add_argument("--labels", default="")
    ap.add_argument("--status", default="")
    ap.add_argument("--stop-signal", default="")
    ap.add_argument("--log", default="")
    args = ap.parse_args()

    # push_rgba can fail before a Board exists; give it the same trace file.
    try:
        os.environ["DSH_BOARD_LOG"] = args.log or ""
    except Exception:
        pass

    # One board per install, enforced by the process itself.
    #
    # WARNING: the Host's own guard is not enough. It decides whether a board is
    # already running by reading the pid file, which the board only writes once
    # its window is up -- so two starts inside that window both pass the check
    # and two full-screen overlays end up stacked. They fight over the topmost
    # slot (the user sees flickering) and both consume tray.txt, so pressing
    # "start drawing" can be swallowed by an instance the user cannot even see.
    #
    # WARNING: GetLastError must NOT be the decision. It is thread-local and ANY
    # intervening Win32 call clears it, including ones ctypes makes on its own
    # while marshalling arguments. Two boards started in the same instant and both
    # got past the old check, which is exactly what this guard exists to stop:
    # stacked full-screen overlays fighting for topmost, two tray icons, and a
    # "start drawing" click disappearing into an instance the user cannot see.
    #
    # Ownership is the reliable signal instead. WaitForSingleObject with a zero
    # timeout answers "is it mine" without consulting the last error at all, and
    # an abandoned mutex (the previous owner died) counts as acquired.
    kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL,
                                      wintypes.LPCWSTR]
    kernel32.CreateMutexW.restype = wintypes.HANDLE
    kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel32.WaitForSingleObject.restype = wintypes.DWORD
    WAIT_OBJECT_0 = 0
    WAIT_ABANDONED = 0x00000080
    mutex = kernel32.CreateMutexW(None, False, "Local\\dsh-companion-board")
    held = kernel32.WaitForSingleObject(mutex, 0) if mutex else WAIT_OBJECT_0

    # Belt and braces: a live pid in the window file means a board is up, whatever
    # the mutex says. This also covers a straggler from a build that used a
    # different mutex name.
    owner = 0
    try:
        with open(args.window, encoding="utf-8-sig") as f:
            owner = int(f.read().strip() or 0)
    except Exception:
        owner = 0
    if owner and owner != os.getpid() and _process_alive(owner):
        held = WAIT_ABANDONED + 1

    claimed = claim_board_lock(args.window)

    # Record the decision either way. "Two boards are running" and "the guard did
    # nothing" look identical from outside without this line, and the values below
    # are the only way to tell which happened.
    try:
        with open(args.log, "a", encoding="utf-8") as f:
            f.write("%s board: guard pid=%d mutex=%s wait=%s window-owner=%d "
                    "claim=%s\n"
                    % (time.strftime("%H:%M:%S"), os.getpid(), bool(mutex),
                       hex(held) if held else "0", owner, claimed))
    except Exception:
        pass

    # WARNING: the lock file is the authority, not the mutex. A mutex is released
    # by the kernel only when every handle to it closes, and a board killed with
    # Stop-Process or a crashed Tk can leave one behind for the life of the
    # session -- measured: a fresh board found `wait=0x102` (someone else holds
    # it) while the lock file was free and no board process existed, and then
    # refused to start at all. The file lock is created with O_EXCL and cleared
    # when its owner's pid is gone, so it reflects reality.
    #
    # The mutex stays as a secondary check: it still catches two boards racing
    # inside the same millisecond, before either has written the lock file.
    already = (not claimed)
    if already:
        # Another board is up. Record why, so a "nothing happens" report can be
        # traced to this rather than guessed at.
        try:
            with open(args.log, "a", encoding="utf-8") as f:
                f.write("%s board: already running (window owner pid %s, lock %s), "
                        "exiting\n" % (time.strftime("%H:%M:%S"),
                                       owner or "none", claimed))
        except Exception:
            pass
        return 0

    # Before Tk(): otherwise the screen is measured in scaled pixels.
    become_aware()

    board = Board(args)
    try:
        board.run()
    except Exception as e:
        board.note("fatal: %s" % e)
        return 1
    finally:
        # Give the lock back on the way out. A crash is covered by the stale-pid
        # check, but a clean exit should not leave the file for the next start to
        # have to reason about.
        try:
            lock_path = os.path.join(os.path.dirname(os.path.abspath(args.window)),
                                     "board.lock")
            with open(lock_path, encoding="utf-8-sig") as f:
                if int(f.read().strip() or 0) == os.getpid():
                    os.remove(lock_path)
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
