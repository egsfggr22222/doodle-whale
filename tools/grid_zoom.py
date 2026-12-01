"""坐标网格与逐级放大。

两个动作：
  grid   整图铺网格，每格间距 N 个**原图像素**，每个交点标自己的原图坐标
  zoom   以 (cx,cy) 为中心取一块、放大显示，但网格**仍按原图像素**画，
         所以放大后读到的新数字还是原图坐标，不需要任何换算

放大只是把同一段原图坐标拆得更细：
  原图   |-------75-------|            标 0, 75
  放大2x |-------75-------|  屏幕同长   标 0, 37, 75
  放大4x |-------75-------|            标 0, 19, 38, 56, 75

用法:
  python grid_zoom.py grid <图> <输出.png> [--grid 75]
  python grid_zoom.py zoom <图> <输出.png> --cx 937 --cy 1087 --factor 4 --grid 75

输出:
  crop     本次显示的原图区域 (x,y,w,h)，拿它算下一级中心
  grid     本次实际上画的格距（原图像素）
  OUT      图片路径
"""
import argparse
import os
import sys

os.environ.setdefault("PYTHONIOENCODING", "utf-8")

from loader import Image, ImageDraw, ImageFont

GRID_COLOR = (0, 224, 255)
LABEL_BG = (8, 10, 16)
LABEL_FG = (255, 214, 0)
MAX_SIDE = 1600          # 放大后的显示上限，避免生成超大图

# 整图叠网格的两个基准量。
#
# ⚠ 这两个数决定的是「格子在眼睛里的观感」，不是「格子有几个」。
#
#   用户的原话：格子密集不是固定行列数，而是**每张图上的格子看起来一样大**。
#   之前按行列数反算（TARGET_CELLS）也能出图，但 1920 宽的图和 392 宽的图
#   格子数一样、视觉大小差 5 倍 —— 小图上的格子看起来像一大块地砖，读数
#   反而更粗。错在把「数量」当成了「密度」。
#
#   正确做法分两步：
#     1. 先把**画布**放大到至少 MIN_GRID_CANVAS 宽（小图放大，大图不动）
#     2. 再按**显示像素**固定 CELL_PX 画格线
#   这样任何图铺出来，一格都是 CELL_PX 个屏幕像素，观感完全一致；
#   大图的格子自然更多（因为它本来就大），但那正是它该有的样子。
#
# CELL_PX = 56：横向 1920 宽约 34 格、840 宽约 15 格。
#   再小（40）刻度数字会挤在一起；再大（75）小图又只剩十几格，定位变粗。
CELL_PX = 56
MIN_GRID_CANVAS = 840
# 小图最多放大几倍。8 倍能把 100px 的缩略图拉到 800px 够看，
# 同时不至于把一张 20x20 的图标拉成糊成一片的马赛克（那种图本来也读不出位置）。
MAX_GRID_GROW = 8.0


def pick_step(span, base, screen_scale):
    """选一个格距（单位：原图像素），目标是屏幕上一格约 70~90 像素。

    screen_scale = 显示像素 / 原图像素。
    所以一格的屏幕宽度 = step * screen_scale，要控制在 ~80 像素：
        step ≈ 80 / screen_scale
    但不超过 base（整图时不比 base 密）。
    """
    if screen_scale <= 0:
        return float(base)
    ideal = 80.0 / screen_scale
    step = min(float(base), ideal)
    # 落到好看档位
    for nice in (75, 50, 40, 25, 20, 10, 5, 2, 1):
        if step >= nice:
            return float(nice)
    return 1.0


def step_for_display(span, shown_px):
    """按「显示像素」定格距，让任何图铺出来的格子观感都一样大。

    span     —— 这块区域在原图里的宽（原图像素）
    shown_px —— 它最终显示成多少像素

    返回值是**原图坐标下的格距**，保证一格显示为 CELL_PX 屏幕像素：
        一格显示宽度 = step * (shown_px / span) = CELL_PX
    =>  step = CELL_PX * span / shown_px

    ⚠ 以前这里会「落档到 1/2/5 × 10^n」，看着整齐，实际把格距抬大了：
      算出来要 45 就取 50，算出来要 75 就取 100 —— 一格立刻胖一圈，
      于是 392px 的图和 1920px 的图一格分别是 107px 和 83px 屏幕像素，
      观感差 30%，正是用户说的「有的图格子看着特别大」。
      整齐是给眼睛看的，一致才是给读坐标用的。所以现在**不落档**，
      取整到整数像素即可（格距必须整数，否则刻度数字出现小数）。
    """
    if span <= 0 or shown_px <= 0:
        return 75.0
    scale = shown_px / float(span)          # 显示像素 / 原图像素
    raw = CELL_PX / scale
    return max(1.0, float(int(round(raw))))


def draw_grid(img, ox, oy, scale, step, label_font):
    """在已放大的图上画网格。ox/oy 是这块区域左上角在原图里的坐标。"""
    draw = ImageDraw.Draw(img)
    W, H = img.size

    # 竖线：原图坐标从 ox 开始，按 step 递增
    start_x = (int(ox / step) + 1) * step
    x = start_x
    while x <= ox + W / scale:
        px = (x - ox) * scale
        draw.line([(px, 0), (px, H)], fill=GRID_COLOR, width=1)
        draw.text((px + 2, 2), f"{int(x)}", font=label_font, fill=LABEL_FG,
                  stroke_width=2, stroke_fill=LABEL_BG)
        x += step

    start_y = (int(oy / step) + 1) * step
    y = start_y
    while y <= oy + H / scale:
        py = (y - oy) * scale
        draw.line([(0, py), (W, py)], fill=GRID_COLOR, width=1)
        draw.text((2, py + 1), f"{int(y)}", font=label_font, fill=LABEL_FG,
                  stroke_width=2, stroke_fill=LABEL_BG)
        y += step


def load_font(size):
    for name in ("consola.ttf", "arial.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["grid", "zoom"])
    ap.add_argument("image")
    ap.add_argument("out")
    # 默认 None = 让程序按图片大小自适应（见 step_for_cells）。
    # 显式传数字则固定用这个像素格距。
    ap.add_argument("--grid", type=float, default=None)
    ap.add_argument("--cx", type=float, default=0)
    ap.add_argument("--cy", type=float, default=0)
    ap.add_argument("--factor", type=float, default=4.0)
    # ⚠ --exact：网格图保持**原尺寸**，一张像素都不缩。
    #
    #   为什么需要它：默认会把大图缩到 MAX_SIDE 以内（1920 宽 → scale 0.833）。
    #   对「只用眼睛读刻度」来说没问题，刻度数字仍按原图坐标标。
    #   但对「在网格图上继续画东西」就是灾难 —— 画的坐标是原图坐标，
    #   底图却被缩过，落地整体偏 17%，而且偏得很安静（图看着没问题）。
    #
    #   runmark 就是在网格图上画，所以 find grid 必须传 --exact。
    ap.add_argument("--exact", action="store_true")
    args = ap.parse_args()

    src = Image.open(args.image).convert("RGB")
    W, H = src.size

    if args.action == "grid":
        ox, oy = 0.0, 0.0
        view_w, view_h = float(W), float(H)

        # ① 先把小图放大到至少 MIN_GRID_CANVAS 宽。
        #
        #   这一步是「让小图的格子也能看清」的全部关键：392x234 的缩略图
        #   直接铺网格，格线本身就占掉一格的不小比例，刻度数字也挤成一团。
        #
        #   ⚠ 与 --exact 的关系（这里踩过一次坑）：
        #     --exact 最初的目的是「底图不要被**缩小**，否则 runmark 按原图
        #     坐标画上去会整体偏」。但把它写成「exact = 不缩放」之后，
        #     小图也拿不到放大 —— 于是 392px 的图上格子又大又糊。
        #
        #     正确的区分是：
        #       缩小 —— 永远禁止（会让画上去的坐标偏掉）
        #       放大 —— 允许，而且小图必须要它（坐标不会偏，见 draw_grid
        #               用 scale 把原图坐标映射到显示像素）
        #     所以 --exact 现在只禁缩小，不放大。
        base_scale = min(1.0, MAX_SIDE / max(W, H))
        grow = 1.0
        if W > 0 and W < MIN_GRID_CANVAS:
            grow = min(float(MAX_GRID_GROW), MIN_GRID_CANVAS / float(W))
        if W > 0 and H > 0:
            # 放大后总尺寸别超过 MAX_SIDE，免得生成超大图
            grow = min(grow, MAX_SIDE / float(max(W, H)))
        scale = base_scale * max(1.0, grow)

        # ② 格距按**显示像素**算，保证任何图一格都是 CELL_PX 观感一致。
        if args.grid is not None and args.grid > 0:
            step = float(args.grid)
        else:
            step = step_for_display(view_w, view_w * scale)
    else:
        factor = max(1.0, args.factor)
        view_w = W / factor
        view_h = H / factor
        ox = min(max(0.0, args.cx - view_w / 2), W - view_w)
        oy = min(max(0.0, args.cy - view_h / 2), H - view_h)
        scale = min(factor, MAX_SIDE / max(view_w, view_h), 8.0)
        # 放大后网格自动加密：屏幕上一格始终约 CELL_PX。
        # 没显式传 --grid 时，按这块区域「原图宽 → 显示宽」的显示比例反算。
        if args.grid is not None:
            step = pick_step(view_w, float(args.grid), scale)
        else:
            step = step_for_display(view_w, view_w * scale)

    box = (int(round(ox)), int(round(oy)),
           int(round(ox + view_w)), int(round(oy + view_h)))
    crop = src.crop(box)
    shown = crop.resize((max(1, int(round(view_w * scale))),
                         max(1, int(round(view_h * scale)))), Image.LANCZOS)

    font = load_font(max(11, int(13 * min(scale, 2))))
    draw_grid(shown, ox, oy, scale, step, font)
    shown.save(args.out)

    print(f"ACTION {args.action}")
    print(f"CROP {int(ox)} {int(oy)} {int(round(view_w))} {int(round(view_h))}")
    print(f"SCALE {scale:.3f}  STEP {step:.2f}  SHOWN {shown.size[0]}x{shown.size[1]}")
    print(f"OUT {args.out}")


if __name__ == "__main__":
    main()
