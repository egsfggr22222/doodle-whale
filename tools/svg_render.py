"""SVG -> PNG renderer backed by headless Chrome.

Drop-in alternative to tools/mark.py for the "code drawing" pipeline:
same spec in (code / source / output), same JSON result out
(ok / path / width / height / drawn).

The SVG is laid over `source` (the original, or the grid preview) at 1:1
pixel coordinates, so an SVG written against the image pixel grid lines up
exactly like a JSON shape table does.
"""

import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

CHROME_CANDIDATES = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]


def find_chrome():
    for p in CHROME_CANDIDATES:
        if p and os.path.isfile(p):
            return p
    for name in ("chrome", "msedge"):
        found = shutil.which(name)
        if found:
            return found
    return ""


def image_size(path):
    """Get width/height of an image file using Pillow (already bundled)."""
    try:
        from loader import Image
        with Image.open(path) as im:
            return int(im.width), int(im.height)
    except Exception:
        return 0, 0


def svg_declared_size(svg):
    """Read width/height off the root <svg> tag when they are plain pixels."""
    head = svg[:4000]
    m = re.search(r"<svg\b[^>]*>", head, re.I | re.S)
    tag = m.group(0) if m else head

    def pick(attr):
        mm = re.search(r"\b%s\s*=\s*[\"']\s*([\d.]+)\s*(?:px)?\s*[\"']" % attr,
                       tag, re.I)
        if mm:
            try:
                v = float(mm.group(1))
                if v > 0:
                    return int(round(v))
            except ValueError:
                pass
        return 0

    return pick("width"), pick("height")


def inject_size(svg, width, height):
    """Make sure the root <svg> has explicit pixel width/height."""
    m = re.search(r"<svg\b[^>]*>", svg[:4000], re.I | re.S)
    if not m:
        return svg
    tag = m.group(0)
    new = tag
    if not re.search(r"\bwidth\s*=", new, re.I):
        new = new[:-1] + ' width="%d">' % width
    if not re.search(r"\bheight\s*=", new, re.I):
        new = new[:-1] + ' height="%d">' % height
    return svg[:m.start()] + new + svg[m.end():]


def count_shapes(svg):
    tags = "rect|circle|ellipse|path|line|polygon|polyline|text|image|use"
    return len(re.findall(r"<(?:%s)\b" % tags, svg, re.I))


def escape_for_attribute(text):
    return (text.replace("&", "&amp;").replace('"', "&quot;")
                .replace("<", "&lt;").replace(">", "&gt;"))


def render(doc):
    code = str(doc.get("code", "") or "")
    if "<svg" not in code.lower():
        raise RuntimeError("svg_render: code 里没有 <svg> 标签")
    if "</svg>" not in code.lower():
        raise RuntimeError("svg_render: code 缺少 </svg> 结束标签")

    output = str(doc.get("output", "") or "")
    if not output:
        raise RuntimeError("svg_render: 缺少 output")

    source = str(doc.get("source", "") or "")
    sw, sh = image_size(source) if source and os.path.isfile(source) else (0, 0)
    dw, dh = svg_declared_size(code)
    width = int(doc.get("width", 0) or 0) or dw or sw or 1200
    height = int(doc.get("height", 0) or 0) or dh or sh or 800
    if width <= 0 or height <= 0:
        raise RuntimeError("svg_render: 画布尺寸无效")

    # Pin the SVG to the full canvas so its own coordinates map 1:1 to pixels.
    svg = inject_size(code, width, height)

    bg = ""
    if source and os.path.isfile(source):
        with open(source, "rb") as f:
            data_uri = "data:image/png;base64," + base64.b64encode(f.read()).decode("ascii")
        bg = ('<img src="%s" style="position:absolute;left:0;top:0;'
              'width:%dpx;height:%dpx;image-rendering:auto">' % (data_uri, width, height))

    html = (
        '<!doctype html><html><head><meta charset="utf-8"><style>'
        'html,body{margin:0;padding:0;width:%dpx;height:%dpx;overflow:hidden;background:#000}'
        '</style></head><body>%s<div style="position:absolute;left:0;top:0">%s</div>'
        '</body></html>'
    ) % (width, height, bg, svg)

    chrome = find_chrome()
    if not chrome:
        raise RuntimeError("svg_render: 找不到 Chrome/Edge，无法渲染 SVG")

    out_dir = os.path.dirname(output)
    if out_dir and not os.path.isdir(out_dir):
        os.makedirs(out_dir, exist_ok=True)

    tmpdir = tempfile.mkdtemp(prefix="dsh-svg-")
    try:
        html_path = os.path.join(tmpdir, "art.html")
        with open(html_path, "w", encoding="utf-8") as f:
            f.write(html)
        url = "file:///" + html_path.replace("\\", "/")
        cmd = [
            chrome,
            "--headless=new",
            "--disable-gpu",
            "--hide-scrollbars",
            "--no-sandbox",
            "--force-device-scale-factor=1",
            "--user-data-dir=" + os.path.join(tmpdir, "profile"),
            "--screenshot=" + output,
            "--window-size=%d,%d" % (width, height),
            url,
        ]
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              timeout=120)
        if not os.path.isfile(output):
            err = (proc.stderr or b"").decode("utf-8", "replace").strip()[-400:]
            raise RuntimeError("svg_render: Chrome 没出图 - " + err)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)

    return {
        "ok": True,
        "path": output,
        "width": width,
        "height": height,
        "drawn": count_shapes(svg),
        "skipped": [],
        "renderer": "chrome",
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--spec", required=True)
    args = ap.parse_args()
    try:
        if args.spec == "-":
            raw = sys.stdin.read()
        else:
            with open(args.spec, "r", encoding="utf-8") as f:
                raw = f.read()
        doc = json.loads(raw)
    except Exception as e:
        sys.stderr.write("svg_render: unreadable spec: %s\n" % e)
        return 2
    try:
        result = render(doc)
    except Exception as e:
        sys.stderr.write("%s\n" % e)
        return 3
    sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    import argparse
    sys.exit(main())
