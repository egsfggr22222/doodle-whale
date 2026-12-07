// ============================================================
//  MarkdownRenderer.cs —— 历史对话区的轻量 Markdown 渲染（纯 GDI+）
//  ------------------------------------------------------------
//  历史消息文本本来就是 Markdown（agent 的回复就是 MD），但覆盖层
//  以前把它当纯文本画，满屏 #、**、``` 这些符号。这里在**绘制阶段**
//  把语法符号翻译成视觉样式：标题放大加粗、引用/列表/代码块、
//  粗体/斜体、行内代码、链接、删除线、水平线。
//
//  ★ 只碰显示层：
//    · 不改 /history 取数、不改 ParseHistory、不改懒加载与折行缓存；
//    · 输入是 TextLayout 已经折好的视觉行，逐行解析样式后绘制。
// ============================================================

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;

namespace AIControl
{
    internal static class MarkdownRenderer
    {
        // 字体缓存：绘制循环可能高频调用，绝不每帧 new Font。
        private static readonly Dictionary<string, Font> _fonts
            = new Dictionary<string, Font>();

        /// <summary>取基础字体的加粗版（供外部给「用户消息」加粗用，走缓存不每帧 new）。</summary>
        public static Font GetBoldFont(Font baseFont)
        {
            return GetFont(baseFont, true, false, false, 1f);
        }

        private static Font GetFont(Font baseFont, bool bold, bool italic,
                                    bool mono, float scale)
        {
            string family = mono ? "Consolas" : baseFont.FontFamily.Name;
            float size = baseFont.Size * scale;
            FontStyle style = FontStyle.Regular;
            if (bold) style |= FontStyle.Bold;
            if (italic) style |= FontStyle.Italic;
            string key = family + "|" + size.ToString("0.##", CultureInfo.InvariantCulture)
                       + "|" + ((int)style).ToString(CultureInfo.InvariantCulture);
            Font f;
            if (!_fonts.TryGetValue(key, out f))
            {
                f = new Font(family, size, style);
                _fonts[key] = f;
            }
            return f;
        }

        [Flags]
        private enum RunStyle
        {
            None = 0,
            Bold = 1,
            Italic = 2,
            Code = 4,
            Strike = 8,
            Link = 16,
        }

        /// <summary>
        /// 画一个已折好的视觉行，按 Markdown 语法套样式。
        /// inCodeBlock 在消息的各行之间传递（``` 开 / 关）。
        /// </summary>
        public static void DrawLine(Graphics g, string line, Font baseFont,
            Color baseColor, float x, float y, ref bool inCodeBlock,
            float availWidth = 0f)
        {
            if (string.IsNullOrEmpty(line)) return;

            string s = line;
            string t = s.Trim();

            // 代码围栏：切换状态，本身不画
            if (t.StartsWith("```", StringComparison.Ordinal))
            {
                inCodeBlock = !inCodeBlock;
                return;
            }

            // 水平线
            if (t == "---" || t == "***" || t == "___")
            {
                using (var pen = new Pen(Color.FromArgb(
                           Math.Min(150, (int)baseColor.A),
                           baseColor.R, baseColor.G, baseColor.B)))
                    g.DrawLine(pen, x, y + 8f, x + 240f, y + 8f);
                return;
            }

            // 表格分隔行：|---|---| / | :--- | ---: | —— 画成一条横线，
            // 不再把 |---| 这些原始符号显示出来。
            // ★ 行高 24，线放在行底附近(y+21)，不要压到文字（文字画在 y）。
            if (IsTableSeparator(t))
            {
                float lineW = availWidth > 0f ? availWidth : 300f;
                using (var pen = new Pen(Color.FromArgb(
                           Math.Min(110, (int)baseColor.A),
                           baseColor.R, baseColor.G, baseColor.B)))
                    g.DrawLine(pen, x, y + 21f, x + lineW, y + 21f);
                return;
            }

            // 表格数据/表头行：| a | b | c | —— 竖线画成分隔线，格子按列排。
            if (IsTableRow(t) && availWidth > 0f)
            {
                DrawTableRow(g, t, baseFont, baseColor, x, y, availWidth);
                return;
            }

            float curX = x;
            Font font = baseFont;
            Color color = baseColor;

            if (inCodeBlock)
            {
                font = GetFont(baseFont, false, false, true, 1f);
                color = Color.FromArgb(baseColor.A, 176, 214, 205);
            }
            else if (s.StartsWith("### ", StringComparison.Ordinal))
            {
                s = s.Substring(4);
                font = GetFont(baseFont, true, false, false, 1.10f);
            }
            else if (s.StartsWith("## ", StringComparison.Ordinal))
            {
                s = s.Substring(3);
                font = GetFont(baseFont, true, false, false, 1.22f);
            }
            else if (s.StartsWith("# ", StringComparison.Ordinal))
            {
                s = s.Substring(2);
                font = GetFont(baseFont, true, false, false, 1.38f);
            }
            else if (s.StartsWith("> ", StringComparison.Ordinal))
            {
                s = s.Substring(2);
                curX += 12f;
                color = Color.FromArgb(baseColor.A, 150, 170, 195);
                using (var pen = new Pen(Color.FromArgb(
                           Math.Min(200, (int)baseColor.A), 100, 150, 215), 2f))
                    g.DrawLine(pen, x + 3f, y + 1f, x + 3f, y + 15f);
            }
            else if (s.StartsWith("- ", StringComparison.Ordinal)
                  || s.StartsWith("* ", StringComparison.Ordinal)
                  || s.StartsWith("+ ", StringComparison.Ordinal))
            {
                s = "• " + s.Substring(2);
            }

            DrawInline(g, s, font, color, baseColor, curX, y);
        }

        // ---- 表格辅助 ----
        private static bool IsTableRow(string t)
        {
            // 以 | 开头且至少还有一根 |（首尾各一根，或表格行）
            return t.Length >= 2 && t[0] == '|' && t.IndexOf('|', 1) > 0;
        }

        private static bool IsTableSeparator(string t)
        {
            if (!IsTableRow(t)) return false;
            // 去掉所有 |、:、-、空格后应为空，且至少含一个 '-'
            bool hasDash = false;
            foreach (char c in t)
            {
                if (c == '-') hasDash = true;
                else if (c != '|' && c != ':' && !char.IsWhiteSpace(c)) return false;
            }
            return hasDash;
        }

        /// <summary>
        /// 表格行占两个视觉行位时，紧跟在它后面的占位行标记。
        /// 渲染循环看到它就跳过（本体在上一格已按两行高画完）。
        /// </summary>
        public const string TableExtraSentinel = "\u0001TABLE2";

        /// <summary>这一行是不是需要额外占一个行位的表格数据/表头行。</summary>
        public static bool NeedsExtraHeight(string line)
        {
            if (string.IsNullOrEmpty(line)) return false;
            string t = line.Trim();
            return IsTableRow(t) && !IsTableSeparator(t);
        }

        private static void DrawTableRow(Graphics g, string t, Font baseFont,
            Color baseColor, float x, float y, float availWidth)
        {
            // 按 | 切格；首尾的 | 会产生空段，去掉它们，否则第一列会整体右移一格。
            string[] raw = t.Split('|');
            int start = 0, end = raw.Length;
            if (start < end && raw[start].Trim().Length == 0) start++;
            if (end > start && raw[end - 1].Trim().Length == 0) end--;
            int nCols = end - start;
            if (nCols < 1) return;

            float colW = availWidth / nCols;
            if (colW < 24f) colW = 24f;

            // ★ 表格行在折行阶段已经额外占了一个行位（见 NeedsExtraHeight），
            //   所以这里有两行的高度（2*LINE_H=48px）可用，用正常字号画两行，
            //   不再压缩字号硬塞。底线贴两行底部。
            Font cellFont = baseFont;
            float rowH = 46f;                       // 两行总高，底部留 2px
            float lineStep = 21f;                   // 两行文字的行距

            var gridColor = Color.FromArgb(
                Math.Min(85, (int)baseColor.A),
                baseColor.R, baseColor.G, baseColor.B);
            using (var pen = new Pen(gridColor))
            {
                for (int c = 0; c <= nCols; c++)
                {
                    float gx = x + c * colW;
                    g.DrawLine(pen, gx, y + 2f, gx, y + rowH);
                }
                // 行下边框（贴两行底部，不压字）
                g.DrawLine(pen, x, y + rowH, x + nCols * colW, y + rowH);
            }

            for (int c = 0; c < nCols; c++)
            {
                string cell = raw[start + c].Trim();
                if (cell.Length == 0) continue;
                // 单元格按列宽折行（最多两行，超出的末行加省略号）。
                float cx = x + c * colW + 4f;
                float cellW = colW - 8f;
                var lines = WrapCell(g, cell, cellFont, cellW, 2);
                for (int li = 0; li < lines.Count; li++)
                    DrawInline(g, lines[li], cellFont, baseColor, baseColor,
                               cx, y + li * lineStep + 1f);
            }
        }

        /// <summary>
        /// 把一个单元格的文字按列宽折成最多 maxLines 行。
        /// 仍有剩余则在最后一行尾加省略号。单字符宽度缓存，避免每字符反复 MeasureString。
        /// </summary>
        private static List<string> WrapCell(Graphics g, string text, Font font,
            float maxW, int maxLines)
        {
            var result = new List<string>();
            if (string.IsNullOrEmpty(text)) return result;
            if (maxW < 8f) maxW = 8f;

            var cwCache = new Dictionary<char, float>();
            int i = 0;
            while (i < text.Length && result.Count < maxLines)
            {
                float w = 0f;
                int end = i;
                while (end < text.Length)
                {
                    char ch = text[end];
                    float cw;
                    if (!cwCache.TryGetValue(ch, out cw))
                    {
                        cw = g.MeasureString(ch.ToString(), font).Width;
                        cwCache[ch] = cw;
                    }
                    if (w + cw > maxW && end > i) break;
                    w += cw;
                    end++;
                }
                result.Add(text.Substring(i, end - i));
                i = end;
            }

            // 折不完：最后一行砍一个字符加省略号，明确表示被截断。
            if (i < text.Length && result.Count > 0)
            {
                string last = result[result.Count - 1];
                if (last.Length > 1)
                    result[result.Count - 1] = last.Substring(0, last.Length - 1) + "…";
            }
            return result;
        }

        private static void DrawInline(Graphics g, string s, Font font,
            Color color, Color baseColor, float x, float y)
        {
            RunStyle style = RunStyle.None;
            var sb = new System.Text.StringBuilder();
            int i = 0;

            while (i < s.Length)
            {
                // 链接 [label](url)
                if (s[i] == '[')
                {
                    int close = s.IndexOf(']', i + 1);
                    if (close > i + 1 && close + 1 < s.Length && s[close + 1] == '(')
                    {
                        int end = s.IndexOf(')', close + 2);
                        if (end > close)
                        {
                            Flush(g, sb, font, style, color, baseColor, ref x, y);
                            var label = new System.Text.StringBuilder(
                                s.Substring(i + 1, close - i - 1));
                            Flush(g, label, font, RunStyle.Link,
                                Color.FromArgb(color.A, 96, 165, 245),
                                baseColor, ref x, y);
                            i = end + 1;
                            continue;
                        }
                    }
                }

                // 粗体 **
                if (i + 1 < s.Length && s[i] == '*' && s[i + 1] == '*')
                { Flush(g, sb, font, style, color, baseColor, ref x, y); style ^= RunStyle.Bold; i += 2; continue; }
                // 删除线 ~~
                if (i + 1 < s.Length && s[i] == '~' && s[i + 1] == '~')
                { Flush(g, sb, font, style, color, baseColor, ref x, y); style ^= RunStyle.Strike; i += 2; continue; }
                // 行内代码 `
                if (s[i] == '`')
                { Flush(g, sb, font, style, color, baseColor, ref x, y); style ^= RunStyle.Code; i++; continue; }
                // 斜体 *
                if (s[i] == '*')
                { Flush(g, sb, font, style, color, baseColor, ref x, y); style ^= RunStyle.Italic; i++; continue; }

                sb.Append(s[i]);
                i++;
            }
            Flush(g, sb, font, style, color, baseColor, ref x, y);
        }

        private static void Flush(Graphics g, System.Text.StringBuilder sb,
            Font font, RunStyle style, Color color, Color baseColor,
            ref float x, float y)
        {
            if (sb == null || sb.Length == 0) return;
            string text = sb.ToString();
            bool bold = (style & RunStyle.Bold) != 0;
            bool italic = (style & RunStyle.Italic) != 0;
            bool code = (style & RunStyle.Code) != 0;
            bool strike = (style & RunStyle.Strike) != 0;
            bool link = (style & RunStyle.Link) != 0;

            Font f = font;
            if (bold || italic || code)
                f = GetFont(font, bold, italic, code, 1f);

            if (code)
            {
                float cw = g.MeasureString(text, f).Width + 6f;
                using (var bb = new SolidBrush(Color.FromArgb(
                           Math.Min(90, (int)baseColor.A), 70, 95, 125)))
                    g.FillRectangle(bb, x, y + 1f, cw, 15f);
            }

            using (var b = new SolidBrush(color))
                g.DrawString(text, f, b, new PointF(x, y));

            float adv = g.MeasureString(text, f).Width;
            if (strike || link)
            {
                float ly = y + (link ? 19f : 9f);
                using (var pen = new Pen(color))
                    g.DrawLine(pen, x, ly, x + adv, ly);
            }
            x += adv;
            sb.Length = 0;
        }
    }
}
